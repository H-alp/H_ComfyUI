# -*- coding: utf-8 -*-
"""提示词库检索节点：从本地 YouMind 真提示词快照里挑风格锚点。

数据源：YouMind-OpenLab/ai-image-prompts-skill（MIT，23100 条，47MB 本地快照）
快照与许可见 prompt_data/来源与许可.md，许可全文见 licenses/。

使用说明：
- 纯后端、零第三方依赖，检索只读本地 JSON，不联网。
- 输出是「风格锚点」而不是最终提示词：必须接到 QwenPromptOptimizer 的
  「自定义skill」入口做二次改写，模板里的占位符/图生图指令由 LLM 清掉。
- 前端可在不 Run 的情况下调用 preview 路由看候选；点选只改「选用序号」，
  最终 Run 一次由本节点给出确定结果。
"""

from __future__ import annotations

import asyncio
import hashlib
import html
import json
import re
import unicodedata
import urllib.parse
import urllib.request
from functools import lru_cache
from pathlib import Path

from aiohttp import web

try:
    from server import PromptServer
except ImportError:  # 离线测试可导入
    PromptServer = None

_DATA = Path(__file__).resolve().parent.parent / "prompt_data"
_MANIFEST = _DATA / "manifest.json"
_MAX_CONTENT = 3600  # p99 正文约 3200 字符，截断上限避免灌爆 Qwen 上下文
_MAX_CANDIDATES = 10  # 候选条数上限：超过十个前端难浏览，风格去重也会稀释差异
_ANCHOR_MODES = ("仅摄影风格", "保留场景服装道具")
# 第二模式按字段名归类（token 精确匹配，避免 dress 命中 address 这类误判）。
# 主体整类丢弃——这是历史坑：主体/身份/外貌会让 Qwen 覆盖用户自己的主题。
_ENTITY_SUBJECT_TOKENS = frozenset({
    "subject", "person", "people", "character", "protagonist", "model",
    "face", "hair", "eyes", "skin", "body", "expression", "pose",
    "gender", "age", "identity", "appearance", "demographics", "makeup",
    "emotion", "figure", "hairstyle", "facial", "gesture", "action",
})
_ENTITY_SCENE_TOKENS = frozenset({
    "environment", "scene", "setting", "location", "background", "backdrop",
    "surroundings", "place", "ground", "architecture", "weather", "venue",
})
_ENTITY_ATTIRE_TOKENS = frozenset({
    "clothing", "clothes", "outfit", "wardrobe", "attire", "costume", "dress",
    "accessories", "accessory", "jewelry", "props", "prop", "item", "bag",
    "shoes", "hat", "jacket", "coat", "skirt",
})
_STOP = {
    "a", "an", "the", "of", "and", "or", "with", "in", "on", "at", "by", "to", "from",
    "is", "are", "was", "were", "be", "being", "been", "as", "into", "this", "that",
    "it", "its", "for", "photo", "photograph", "image", "picture", "prompt", "style",
    "using", "want", "need", "make", "generate", "create",
    "there", "here", "them", "their", "only", "also", "just", "very",
}
_EN_WORD = re.compile(r"[a-z][a-z0-9_-]{1,}")
_ARG_PLACEHOLDER = re.compile(r"\{argument\b", re.I)
_ARG_DEFAULT = re.compile(
    r"\{argument\b[^}]*?default\s*=\s*['\"]([^'\"]*)['\"][^}]*\}", re.I)
_ARG_ANY = re.compile(r"\{argument\b[^}]*\}", re.I)
_UPLOAD_HINT = re.compile(r"UPLOAD_[A-Z_]+\s*(\([^)]*\))?", re.I)
_I2I_HINT = re.compile(r"please attach|attached images?|image\s*\d\s*=", re.I)
# 库里的模板 schema 五花八门（generation_request / scene+camera+vibe / 纯文本），
# 按固定路径取值会大量落空。通用做法是从原文里抓摄影风格短语。
_STYLE_PATTERNS = (
    (r"\b(?:soft|warm|natural|ambient|direct|diffused|harsh|golden[- ]hour|cinematic|dramatic|studio|indoor|sunlit)\s+(?:light(?:ing)?|sunlight|tones?)\b", "光线"),
    (r"\b(?:shallow|deep)\s+depth of field\b", "景别"),
    (r"\b(?:macro|close[- ]?up|medium shot|full[- ]?body|wide[- ]?angle|overhead|eye[- ]level)\b", "景别"),
    (r"\b\d{2,3}\s?mm\b", "镜头"),
    (r"\b(?:photorealistic|hyper[- ]?realistic|realistic|cinematic|documentary|lifestyle|candid|unposed|editorial|street photography|film photography|smartphone[- ]photo feel|UGC)\b", "风格"),
    (r"\b(?:3d|pixar|disney|cartoon|anime|cyberpunk|watercolor|illustration|isometric|low[- ]poly|stylized|claymation)\b", "风格"),
    (r"\b(?:film grain|color grading|bokeh|soft background blur)\b", "质感"),
)

# 免费翻译端点：实测直连与 socks 代理都可用、无需 key。
# 失败一律降级返回原文，绝不把网络异常抛进执行队列。
_TRANSLATE_ENDPOINT = "https://api.mymemory.translated.net/get"
_TRANSLATE_TIMEOUT = 8
_TRANSLATE_MAX = 450  # 免费端点单次上限 500 字符，留余量


_TRANSLATE_CACHE: dict[tuple[str, str, str], str] = {}
_TRANSLATE_CACHE_MAX = 512


def _translate(text: str, src: str, dst: str) -> str:
    """翻译文本；网络失败/超限/非 200 回退原文，但失败绝不缓存。

    早期用 lru_cache 把失败也缓存了：一次瞬时断网会让同一句话永远不重试，
    检索词一直为空、候选退化成 id 最小的随机几条（截图里的地狱/烤面包）。
    现在只缓存成功结果；zh→en 成功时顺带清掉 _search 缓存，让那句话重算。
    """
    raw = " ".join(str(text or "").split())
    if not raw or src == dst:
        return raw
    key = (raw, src, dst)
    hit = _TRANSLATE_CACHE.get(key)
    if hit is not None:
        return hit
    for _attempt in range(2):
        try:
            url = _TRANSLATE_ENDPOINT + "?" + urllib.parse.urlencode(
                {"q": raw[:_TRANSLATE_MAX], "langpair": f"{src}|{dst}"})
            request = urllib.request.Request(url, headers={"User-Agent": "HXD-ComfyUI/1.0"})
            with urllib.request.urlopen(request, timeout=_TRANSLATE_TIMEOUT) as response:
                data = json.loads(response.read().decode("utf-8"))
            if int(data.get("responseStatus", 0)) != 200:
                continue
            translated = html.unescape(str(data.get("responseData", {}).get("translatedText", ""))).strip()
            if not translated:
                continue
            if len(_TRANSLATE_CACHE) >= _TRANSLATE_CACHE_MAX:
                _TRANSLATE_CACHE.clear()
            _TRANSLATE_CACHE[key] = translated
            if src == "zh-CN" and dst == "en":
                search = globals().get("_search")
                if hasattr(search, "cache_clear"):
                    search.cache_clear()
            return translated
        except Exception:
            continue
    return raw


# 类别中文名 → slug。combo 显示用「中文（英文标题）」，映射在 _category_options 里生成。
_CATEGORY_ZH = {
    "profile-avatar": "头像人像",
    "social-media-post": "社交媒体",
    "infographic-edu-visual": "信息图",
    "youtube-thumbnail": "视频封面",
    "comic-storyboard": "漫画分镜",
    "product-marketing": "产品营销",
    "ecommerce-main-image": "电商主图",
    "game-asset": "游戏素材",
    "poster-flyer": "海报传单",
    "app-web-design": "App网页",
    "others": "其他",
}

# 中文需求 → 英文检索词。库里全是英文且没有 tags，这张表是中文可用的关键。
_ZH_SYNONYMS = {
    "头像": ("portrait", "avatar", "headshot"),
    "人像": ("portrait", "headshot", "person"),
    "自拍": ("selfie", "mirror", "portrait"),
    "美女": ("woman", "female", "portrait"),
    "帅哥": ("man", "male", "portrait"),
    "证件照": ("id photo", "headshot", "professional"),
    "海报": ("poster", "flyer", "banner"),
    "传单": ("flyer", "poster"),
    "封面": ("thumbnail", "cover", "youtube"),
    "缩略图": ("thumbnail", "youtube"),
    "商品": ("product", "marketing", "commercial"),
    "产品": ("product", "marketing"),
    "广告": ("advertisement", "promo", "marketing"),
    "电商": ("ecommerce", "product photo", "listing"),
    "主图": ("main image", "ecommerce", "product"),
    "详情页": ("listing", "ecommerce", "product"),
    "社媒": ("social media", "instagram", "post"),
    "社交媒体": ("social media", "instagram", "post"),
    "朋友圈": ("social media", "post"),
    "信息图": ("infographic", "diagram", "chart"),
    "图表": ("chart", "infographic", "data"),
    "教育": ("education", "infographic", "learning"),
    "漫画": ("comic", "manga", "illustration"),
    "分镜": ("storyboard", "comic", "panel"),
    "游戏": ("game", "asset", "character"),
    "角色": ("character", "game", "asset"),
    "立绘": ("character", "illustration", "full body"),
    "界面": ("ui", "interface", "web"),
    "网页": ("web", "website", "ui"),
    "应用": ("app", "ui", "interface"),
    "插画": ("illustration", "art", "painting"),
    "写实": ("realistic", "photorealistic", "photo"),
    "摄影": ("photography", "camera", "photo"),
    "电影": ("cinematic", "film", "dramatic"),
    "赛博": ("cyberpunk", "neon", "futuristic"),
    "二次元": ("anime", "manga", "illustration"),
    "极简": ("minimal", "minimalist", "clean"),
    "复古": ("vintage", "retro", "film"),
    "暗黑": ("dark", "moody", "noir"),
    "美食": ("food", "culinary", "restaurant"),
    "建筑": ("architecture", "building", "interior"),
    "动物": ("animal", "pet", "wildlife"),
    "宠物": ("pet", "animal", "cute"),
    "风景": ("landscape", "nature", "scenery"),
    "夜景": ("night", "city lights", "neon"),
    "透明底": ("transparent background", "isolated"),
    "白底": ("white background", "isolated"),
    "三视图": ("three view", "turnaround", "character sheet"),
    "手办": ("figure", "toy", "product"),
}

# 明确的画风词（用户点名风格，如「3D迪士尼」）。这类词必须主导候选排序，
# 否则「星巴克+咖啡+靠窗」十几个场景词会把 disney/pixar 淹没，候选看不出风格差异。
# 同时进 _score 加权和锚点提取，保证选中 3D 候选后输出仍带画风。
_STYLE_INTENT = {
    "3d": ("3d",),
    "迪士尼": ("disney", "pixar", "3d"),
    "迪斯尼": ("disney", "pixar", "3d"),
    "皮克斯": ("pixar", "disney", "3d"),
    "动漫": ("anime", "cartoon"),
    "卡通": ("cartoon",),
    "二次元": ("anime",),
    "赛博朋克": ("cyberpunk",),
    "赛博": ("cyberpunk",),
    "水彩": ("watercolor",),
    "油画": ("oil", "painting"),
    "插画": ("illustration",),
    "像素": ("pixel",),
    "黏土": ("claymation",),
    "写实": ("realistic", "photorealistic"),
    "电影感": ("cinematic",),
}
_STYLE_INTENT_WORDS: tuple[str, ...] = tuple(
    dict.fromkeys(word for words in _STYLE_INTENT.values() for word in words))
_STYLE_SCORE_BOOST = 10.0  # 画风词命中一次顶普通词十次，确保风格能压过场景词


@lru_cache(maxsize=1)
def _manifest() -> dict:
    with _MANIFEST.open("r", encoding="utf-8") as fh:
        return json.load(fh)


@lru_cache(maxsize=1)
def _category_options() -> tuple[tuple[str, ...], dict[str, str]]:
    """返回 (combo 选项, 显示名→slug)。自动 = 搜索全部类别。"""
    options = ["自动"]
    mapping = {"自动": ""}
    for cat in _manifest().get("categories", []):
        slug = str(cat.get("slug", ""))
        title = str(cat.get("title", slug))
        label = f"{_CATEGORY_ZH.get(slug, title)}（{title}）"
        options.append(label)
        mapping[label] = slug
    return tuple(options), mapping


@lru_cache(maxsize=16)
def _category_items(slug: str) -> tuple[dict, ...]:
    if not slug:
        items: list[dict] = []
        for cat in _manifest().get("categories", []):
            items.extend(_category_items(str(cat.get("slug", ""))))
        return tuple(items)
    path = _DATA / f"{slug}.json"
    if not path.is_file():
        return ()
    with path.open("r", encoding="utf-8") as fh:
        return tuple(json.load(fh))


def _to_english(text: str) -> str:
    """中文整句翻英；翻译失败原样返回。给检索与前端展示共用。"""
    source = str(text or "")
    if any("\u4e00" <= ch <= "\u9fff" for ch in source):
        translated = _translate(source.lower(), "zh-CN", "en")
        if translated and translated.lower() != source.lower():
            return translated
    return source


def _expand_query(text: str, category_slug: str = "") -> tuple[str, ...]:
    """中文需求先整句翻英再提词；翻译失败回退同义词表；无词时用类别名兜底。

    只靠同义词表永远补不全中文词汇（截图里"星巴克/靠窗/女孩"全没收录），
    所以把整句需求翻成英文后再抽词，才是通用的中文检索路径。
    """
    source = str(text or "").lower()
    english = _to_english(source)
    if english and english.lower() != source:
        source = source + " " + english.lower()
    # café → cafe：不归一化的话正则会把 café 截成 caf，白占一个检索词名额。
    ascii_source = unicodedata.normalize("NFKD", source).encode("ascii", "ignore").decode("ascii")
    tokens: list[str] = []
    for word in _EN_WORD.findall(ascii_source):
        if word in _STOP or len(word) < 2:
            continue
        if word not in tokens:
            tokens.append(word)
    for zh, words in _ZH_SYNONYMS.items():
        if zh in source:
            for word in words:
                for part in _EN_WORD.findall(word):
                    if part in _STOP or part in tokens:
                        continue
                    tokens.append(part)
    # 画风词走独立映射：翻译失败时中文「3D迪士尼」靠这里也能拿到 disney/pixar，
    # 翻译成功时英文 paragraphs 里已有 disney，这里补齐 pixar/3d，不重复。
    style_tokens: list[str] = []
    for zh, words in _STYLE_INTENT.items():
        if zh.lower() in source:
            for word in words:
                if word in _STOP or word in tokens or word in style_tokens:
                    continue
                style_tokens.append(word)
    if not tokens:
        # 没有可用检索词时，至少按类别名给一组稳定词，避免返回随机结果。
        cat = next((c for c in _manifest().get("categories", [])
                    if str(c.get("slug", "")) == category_slug), None)
        for word in _EN_WORD.findall(str(cat.get("title", "")).lower()) if cat else ():
            if word not in _STOP and word not in tokens:
                tokens.append(word)
    # 画风词前置且不被 12 词上限截断：场景词常先占满额度，
    # 若把 disney/pixar 丢在尾部，用户点名的风格就白写了。
    return tuple((style_tokens + [w for w in tokens if w not in style_tokens])[:12])


def _score(item: dict, tokens: tuple[str, ...]) -> float:
    title = str(item.get("title", "")).lower()
    desc = str(item.get("description", "")).lower()
    content = str(item.get("content", "")).lower()
    score = 0.0
    hit = 0
    for token in tokens:
        n_title = min(title.count(token), 3)
        n_desc = min(desc.count(token), 4)
        n_content = min(content.count(token), 6)
        if n_title or n_desc or n_content:
            hit += 1
        weight = _STYLE_SCORE_BOOST if token in _STYLE_INTENT_WORDS else 1.0
        score += (n_title * 8 + n_desc * 3 + n_content) * weight
    if tokens:
        score += 5.0 * hit / len(tokens)  # 覆盖度：多词查询要尽量都沾边
    # 参数化模板和图生图指令作为风格锚点可读性差，轻微降权但不剔除。
    if _ARG_PLACEHOLDER.search(content):
        score -= 1.5
    if _I2I_HINT.search(content):
        score -= 1.0
    return score


@lru_cache(maxsize=64)
def _search(query: str, category_label: str, limit: int) -> tuple[dict, ...]:
    _, mapping = _category_options()
    slug = mapping.get(category_label, "")
    tokens = _expand_query(query, slug)
    items = _category_items(slug)
    scored = []
    for item in items:
        scored.append((_score(item, tokens), int(item.get("id", 0)), item))
    scored.sort(key=lambda row: (-row[0], row[1]))
    # 全库 23100 条跑风格正则要 6 秒，只给前 60 条算并加权。
    # 有权重的候选即使标题命中少也能排前面，避免选中无风格的纯文本模板后锚点为空。
    shortlist = scored[:max(limit * 12, 60)]
    relevant_ids = {row[1] for row in scored if row[0] > 0}
    boosted = []
    for score, item_id, item in shortlist:
        styles = _extract_style(str(item.get("content", "")))
        boosted.append((score + min(len(styles), 8) * 4.0, item_id, item, styles))
    boosted.sort(key=lambda row: (-row[0], row[1]))
    tail = [(score, item_id, item, ()) for score, item_id, item in scored[len(shortlist):]]
    ordered = boosted + tail
    # 同一条提示词会出现在不同类别文件里；按 id 与正文去重，候选位别浪费在重复项上。
    # 还要按风格去重：实测同主题的三条候选有两条风格短语完全一样（close-up/35mm/
    # photorealistic/bokeh），用户根本没得挑。用 Jaccard 相似度贪心挑风格不同的，
    # 第二轮放宽阈值补位，避免窄类别凑不够 limit。
    seen_ids: set[int] = set()
    seen_texts: set[str] = set()
    seen_titles: set[str] = set()
    seen_tagsets: set[tuple[str, ...]] = set()
    picked: list[tuple[float, int, dict, tuple]] = []
    used_styles: set[str] = set()
    # 多轮逐步放宽：先挑风格差异大的，凑不够再放宽，保证窄类别也能出满 limit。
    for threshold in (0.4, 0.7, 1.01):
        for row in ordered:
            if len(picked) >= limit:
                break
            item = row[2]
            item_id = row[1]
            text = " ".join(str(item.get("content", "")).split())
            title = " ".join(str(item.get("title", "")).split()).lower()
            tagset = tuple(_style_tags(row[3]))
            if (item_id in seen_ids or (text and text in seen_texts)
                    or (title and title in seen_titles)
                    or (tagset and tagset in seen_tagsets)):
                continue
            styles = {value.lower() for _, value in row[3]}
            if styles and used_styles:
                overlap = len(styles & used_styles) / len(styles | used_styles)
                if overlap >= threshold:
                    continue
            picked.append(row)
            seen_ids.add(item_id)
            seen_texts.add(text)
            seen_titles.add(title)
            seen_tagsets.add(tagset)
            used_styles |= styles
        if len(picked) >= limit:
            break
    matched = any(row[1] in relevant_ids for row in picked)
    results = []
    for index, (score, _item_id, item, styles) in enumerate(picked, 1):
        content = str(item.get("content", ""))
        results.append({
            "index": index,
            "id": int(item.get("id", 0)),
            "title": str(item.get("title", "")) or f"提示词 {item.get('id', '')}",
            "description": str(item.get("description", "")),
            "content": content[:_MAX_CONTENT],
            "truncated": len(content) > _MAX_CONTENT,
            "score": round(score, 2),
            "category": slug,
            "matched": matched,
            "styles": list(styles[:8]),
            "style_tags": _style_tags(styles),
            "has_style": bool(styles),
        })
    return tuple(results)


def _summary(results: tuple[dict, ...], tokens: tuple[str, ...]) -> str:
    head = "检索词：" + (" ".join(tokens) if tokens else "（无）")
    if results and not results[0].get("matched"):
        head += " · 未命中关键词，展示该类别前几条"
    lines = [head]
    for row in results:
        desc = " ".join(row["description"].split())[:70]
        lines.append(f"[{row['index']}] {row['title']} — {desc}")
    return "\n".join(lines)


def _clean_value(value) -> str:
    """把模板里的占位符/上传指令清掉，保留可读文字。"""
    text = str(value or "")
    text = _ARG_DEFAULT.sub(lambda match: match.group(1), text)
    text = _ARG_ANY.sub("", text)
    text = _UPLOAD_HINT.sub("", text)
    return " ".join(text.split()).strip(" ;,，、")


def _get_path(obj, path: str, default=""):
    cur = obj
    for part in path.split("."):
        if not isinstance(cur, dict):
            return default
        cur = cur.get(part)
    return default if cur is None else cur


def _leaves(obj) -> list[str]:
    """把服装/配饰这类嵌套字典拍平成值列表，丢掉键名噪音。"""
    out: list[str] = []
    if isinstance(obj, dict):
        for value in obj.values():
            out.extend(_leaves(value))
    elif isinstance(obj, (list, tuple)):
        for value in obj:
            out.extend(_leaves(value))
    else:
        text = _clean_value(obj)
        if text:
            out.append(text)
    return out


def _extract_style(text: str) -> list[tuple[str, str]]:
    """从任意模板文本里抓摄影风格短语，不依赖固定 JSON schema。"""
    found: list[tuple[str, str]] = []
    seen: set[str] = set()
    for pattern, label in _STYLE_PATTERNS:
        for match in re.findall(pattern, str(text or ""), re.I):
            value = " ".join(str(match).split()) if isinstance(match, str) else " ".join(match)
            key = value.lower()
            if not key or key in seen:
                continue
            seen.add(key)
            found.append((label, value))
    return found


def _append_style_lines(lines: list[str], styles: list[tuple[str, str]]) -> None:
    grouped: dict[str, list[str]] = {}
    for label, value in styles:
        grouped.setdefault(label, []).append(value)
    for label, values in grouped.items():
        lines.append(f"- {label}：" + "；".join(values))


def _style_tags(styles, max_n: int = 3) -> list[str]:
    """给候选面板用的短风格标签：每类各取一个，避免全是同类的近似词。"""
    grouped: dict[str, list[str]] = {}
    for label, value in styles:
        grouped.setdefault(label, []).append(value)
    tags: list[str] = []
    depth = 0
    while len(tags) < max_n:
        added = False
        for label in ("风格", "镜头", "景别", "质感", "光线"):
            values = grouped.get(label, ())
            if depth < len(values) and len(tags) < max_n:
                tags.append(values[depth])
                added = True
        if not added:
            break
        depth += 1
    return tags


def _entity_group(key) -> str:
    """按字段名 token 归类：attire > subject > scene，未识别返回空串。

    token 精确匹配而非子串，否则 `dress` 会命中 `address`、`item` 命中 `itemized`。
    """
    tokens = set(re.findall(r"[a-z]+", str(key or "").lower()))
    if tokens & _ENTITY_ATTIRE_TOKENS:
        return "服装/道具"
    if tokens & _ENTITY_SUBJECT_TOKENS:
        return "主体"
    if tokens & _ENTITY_SCENE_TOKENS:
        return "场景"
    return ""


def _collect_entities(obj, out: dict, prefix: str = "") -> None:
    """递归收集 JSON 里的场景/服装道具叶子值；主体整棵子树跳过。

    库里 schema 极不统一（environment.setting / wardrobe_accessories / scene.location…），
    绑定固定路径会大量落空，所以按字段名归类而非按路径取值。
    """
    if isinstance(obj, dict):
        for key, value in obj.items():
            if set(re.findall(r"[a-z]+", str(key or "").lower())) & _STYLE_ENTITY_KEYS:
                continue  # 风格字段已在白名单行输出，别在实体行重复
            group = _entity_group(key)
            if group == "主体":
                continue  # 主体及其所有后代都不要，避免覆盖用户主题
            _collect_entities(value, out, group or prefix)
    elif isinstance(obj, (list, tuple)):
        for value in obj:
            _collect_entities(value, out, prefix)
    elif prefix:
        text = _clean_value(obj)
        if text:
            out.setdefault(prefix, []).append(text)


_STYLE_ENTITY_KEYS = frozenset({
    "lighting", "camera", "lens", "framing", "mood", "style", "styles",
    "style_keywords", "time", "quality", "texture", "color", "colors",
    "composition", "camera_angle", "depth_of_field", "shot_type",
    "aspect_ratio", "aesthetic", "post_processing", "focus", "angle",
})


def _append_entities(lines: list[str], data, raw_text: str, mode: str) -> None:
    """第二模式专用：在摄影风格之后追加场景/服装道具，主体始终不给。

    这是给用户做 A/B 对比用的开关，默认关闭。开启后模板实体可能覆盖用户
    主题，所以行内显式标注「非用户要求」，提醒 Qwen 以用户的主题为准。
    """
    if mode != "保留场景服装道具":
        return
    out: dict[str, list[str]] = {}
    if isinstance(data, dict):
        _collect_entities(data, out)
    else:
        # 非结构化文本只能按 "Key: value" 行抓，抓不到就明说，绝不倒原文。
        for line in str(raw_text or "").splitlines():
            match = re.match(r"^\s*[-*]?\s*([A-Za-z][A-Za-z /_-]{1,40})\s*[:：]\s*(.+)$", line)
            if not match:
                continue
            group = _entity_group(match.group(1))
            if group and group != "主体":
                out.setdefault(group, []).append(match.group(2))
    if not out:
        lines.append("- 场景/服装道具：本模板未分离出实体，仍以用户提示词为准。")
        return
    for group in ("场景", "服装/道具"):
        values: list[str] = []
        seen: set[str] = set()
        for value in out.get(group, []):
            value = " ".join(str(value).split())[:120]
            key = value.lower()
            if not value or key in seen:
                continue
            seen.add(key)
            values.append(value)
            if len(values) >= 6:
                break
        if values:
            lines.append(f"- {group}（模板原设定，非用户要求）：" + "；".join(values))


def _clean_anchor(content: str, mode: str = "仅摄影风格") -> str:
    """把库里面向 NanoBanana/Gemini 的 JSON 请求转成可读风格锚点。

    原模板含 `meta_data`、`UPLOAD_REFERENCE_IMAGE`、`{argument ...}` 这类
    只对原工具有效的字段，直接接文本编码器会污染提示词。

    默认只取**摄影风格**（氛围/风格词/光线/镜头/取景），绝不输出模板里的
    主体、场景、服装、配饰等具体实体——实测这些会劫持用户原话（历史坑）。
    `mode="保留场景服装道具"` 时额外输出场景/服装道具供 A/B 对比，主体仍丢。
    """
    raw = str(content or "")
    # 库里的占位符把引号直接嵌进 JSON 字符串（"{argument name="x" default="y"}"），
    # 原样不是合法 JSON。先把占位符换成默认值，再解析结构。
    prepared = _ARG_DEFAULT.sub(lambda match: match.group(1), raw)
    prepared = _ARG_ANY.sub("", prepared)
    try:
        data = json.loads(prepared)
    except Exception:
        data = None
    if not isinstance(data, dict):
        # 纯文本 / 非标准 JSON：不倒原文，只抓摄影风格短语。
        lines = ["风格锚点（原文非结构化，仅提取摄影风格）：" if mode == "仅摄影风格"
                 else "风格锚点（原文非结构化；模式：保留场景服装道具）："]
        styles = _extract_style(prepared)
        if styles:
            _append_style_lines(lines, styles)
        else:
            lines.append("- 本模板没有可提取的摄影风格，请完全按用户提示词改写。")
        _append_entities(lines, None, prepared, mode)
        return "\n".join(lines)[:3600]

    req = data.get("generation_request", data)
    if not isinstance(req, dict):
        req = {}
    lines = ["风格锚点（只取风格；人物/地点/动作/道具以用户提示词为准）：" if mode == "仅摄影风格"
             else "风格锚点（摄影风格 + 模板场景/服装道具；主体仍丢弃）："]

    mood = _clean_value(_get_path(req, "creative_direction.mood"))
    if mood:
        lines.append(f"- 氛围：{mood}")
    style = _clean_value(_get_path(req, "creative_direction.style_keywords"))
    if style:
        lines.append(f"- 风格关键词：{style}")

    light_bits = []
    for path in ("scene.lighting", "scene.time"):
        text = _clean_value(_get_path(req, path))
        if text and text not in light_bits:
            light_bits.append(text)
    if light_bits:
        lines.append("- 光线：" + "；".join(light_bits))

    photo_bits = []
    for path in ("photography.camera_style", "photography.lens", "photography.framing"):
        text = _clean_value(_get_path(req, path))
        if text and text not in photo_bits:
            photo_bits.append(text)
    if photo_bits:
        lines.append("- 摄影语言：" + "；".join(photo_bits))

    if len(lines) == 1:
        # scene+camera+vibe 这类扁平 schema 不走 generation_request 路径，
        # 兜底从整段原文抓风格短语，别再输出空锚点。
        styles = _extract_style(prepared)
        if styles:
            _append_style_lines(lines, styles)
        else:
            lines.append("- 本模板没有可提取的摄影风格，请完全按用户提示词改写。")
    _append_entities(lines, data, prepared, mode)
    return "\n".join(lines)[:3600]


def _with_theme(anchor: str, theme: str) -> str:
    """把用户的原始需求放进锚点开头：风格只是修饰，主题才是提示词主体。

    Qwen 的「自定义skill」是系统提示词、「用户提示词」才是用户消息；
    只连前者时若不带主题，模型只能凭风格词瞎编主体。这里把主题写进锚点，
    同时另开「主题要求」输出供接到 Qwen 的「用户提示词」。
    """
    theme = " ".join(str(theme or "").split())
    if not theme:
        return anchor
    head, sep, body = anchor.partition("\n")
    # 保留 _clean_anchor 写的模式标识（仅摄影风格 / 含场景服装道具），
    # 但统一补上「主题以主题要求为准」，避免系统提示词里的实体被当成硬需求。
    if "风格锚点" in head:
        header = head.replace("）：", "，主题以「主题要求」为准）：")
    else:
        header = "风格锚点（主题以「主题要求」为准）："
    return (f"{header}\n- 主题要求：{theme}\n" + body)[:3600] if sep else (
        f"{header}\n- 主题要求：{theme}")


class PromptLibrarySearch:
    """从本地提示词库挑一条风格锚点，接到 QwenPromptOptimizer 做二次改写。"""

    @classmethod
    def INPUT_TYPES(cls):
        options, _ = _category_options()
        return {
            "required": {
                "需求描述": ("STRING", {
                    "default": "", "multiline": False, "dynamicPrompts": False,
                    "tooltip": "用一句话描述想要什么图，中文即可；节点内嵌面板可不 Run 先看候选。",
                }),
                "风格类别": (options, {
                    "default": "自动",
                    "tooltip": "自动 = 搜全部类别；选定类别检索更准、首次加载更快。",
                }),
                "返回条数": ("INT", {
                    "default": 3, "min": 1, "max": _MAX_CANDIDATES, "step": 1}),
                "选用序号": ("INT", {
                    "default": 1, "min": 1, "max": _MAX_CANDIDATES, "step": 1,
                    "tooltip": "节点内嵌面板点选候选会自动改这里；也可手动填。",
                }),
                "锚点模式": (_ANCHOR_MODES, {
                    "default": "仅摄影风格",
                    "tooltip": "仅摄影风格=只借光线/镜头/风格，主题用你自己的（推荐）；"
                               "保留场景服装道具=A/B 对比用，模板实体可能覆盖你的主题，主体始终丢弃。",
                }),
            },
            "optional": {
                "英文检索词": ("STRING", {
                    "default": "", "multiline": False, "dynamicPrompts": False,
                    "tooltip": "可选：手动补英文关键词，与需求描述一起参与检索。",
                }),
            },
        }

    # 第一个输出保持原来的插槽位置，但内容改为清洗后的风格锚点；
    # 原始 JSON 追加到末尾，老工作流连线不用动。
    RETURN_TYPES = ("STRING", "STRING", "INT", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("模板正文", "候选摘要", "模板ID", "检索词", "原始模板", "主题要求")
    FUNCTION = "search"
    CATEGORY = "⚙️ HXD/📝 Prompt"
    OUTPUT_NODE = True

    @classmethod
    def IS_CHANGED(cls, 需求描述="", 风格类别="自动", 返回条数=3, 选用序号=1, 英文检索词="",
                   锚点模式="仅摄影风格", **kwargs):
        raw = "\x1f".join(str(x) for x in (
            需求描述, 风格类别, 返回条数, 选用序号, 英文检索词, 锚点模式))
        return hashlib.sha1(raw.encode("utf-8")).hexdigest()

    def search(self, 需求描述="", 风格类别="自动", 返回条数=3, 选用序号=1, 英文检索词="",
               锚点模式="仅摄影风格", **kwargs):
        theme = " ".join(str(需求描述 or "").split())
        combined = " ".join(str(x or "").strip() for x in (需求描述, 英文检索词)).strip()
        limit = max(1, min(_MAX_CANDIDATES, int(返回条数)))
        results = _search(combined, str(风格类别), limit)
        if not results:
            return {
                "ui": {"hxd_prompt_library": [{"error": "提示词库为空或类别文件缺失"}]},
                "result": ("", "未找到候选", 0, "", "", theme),
            }
        index = max(1, min(len(results), int(选用序号)))
        chosen = results[index - 1]
        tokens = _expand_query(combined, _category_options()[1].get(str(风格类别), ""))
        summary = _summary(results, tokens)
        content = chosen["content"]
        if chosen["truncated"]:
            content += "\n[风格锚点已截断]"
        payload = {
            "selected": index,
            "candidates": [
                {"index": r["index"], "id": r["id"], "title": r["title"],
                 "description": " ".join(r["description"].split())[:120],
                 "has_style": r.get("has_style", False)}
                for r in results
            ],
            "summary": summary,
        }
        anchor = _clean_anchor(content, 锚点模式)
        if "本模板没有可提取的摄影风格" in anchor:
            # 选中的纯文本模板没有摄影词时，用本轮其他候选的风格兜底，
            # 否则用户点哪条都拿不到风格，看起来像插件没工作。
            merged: list[tuple[str, str]] = []
            seen: set[tuple[str, str]] = set()
            for row in results:
                for label, value in row.get("styles", []):
                    key = (label, value.lower())
                    if key not in seen:
                        seen.add(key)
                        merged.append((label, value))
            if merged:
                lines = ["风格锚点（综合本轮候选，仅提取摄影风格）："]
                _append_style_lines(lines, merged)
                anchor = "\n".join(lines)[:3600]
        return {
            "ui": {"hxd_prompt_library": [payload]},
            "result": (_with_theme(anchor, theme), summary, chosen["id"],
                       " ".join(tokens), content, theme),
        }


def preview(query: str, category: str, limit: int = 3) -> dict:
    """供前端不 Run 预览；只回摘要，不回整条正文。"""
    _, mapping = _category_options()
    label = str(category or "自动")
    if label not in mapping:
        label = "自动"
    count = max(1, min(_MAX_CANDIDATES, int(limit or 3)))
    combined = str(query or "")[:500]
    results = _search(combined, label, count)
    tokens = _expand_query(combined, mapping.get(label, ""))
    return {
        "success": True,
        "category": label,
        "query_en": _to_english(combined),
        "tokens": list(tokens),
        "candidates": [
            {"index": r["index"], "id": r["id"], "title": r["title"],
             "description": " ".join(r["description"].split())[:120],
             "preview": " ".join(r["content"].split())[:180],
             "matched": r["matched"],
             "has_style": r.get("has_style", False),
             "style_count": len(r.get("styles", [])),
             "style_tags": r.get("style_tags", [])}
            for r in results
        ],
        "summary": _summary(results, tokens),
    }


if PromptServer is not None:
    try:
        @PromptServer.instance.routes.post("/hxd/api/prompt_library/preview")
        async def _prompt_library_preview(request):
            try:
                body = await request.json()
            except Exception:
                body = {}
            try:
                # 翻译是阻塞网络调用，放线程里，别卡住 ComfyUI 的事件循环。
                result = await asyncio.to_thread(
                    preview, body.get("query", ""), body.get("category", "自动"), body.get("limit", 3))
                return web.json_response(result)
            except Exception as error:
                return web.json_response({"success": False, "message": str(error)}, status=500)

        @PromptServer.instance.routes.post("/hxd/api/prompt_library/translate")
        async def _prompt_library_translate(request):
            """把候选英文描述翻成中文，供节点面板显示；失败回退原文。"""
            try:
                body = await request.json()
            except Exception:
                body = {}
            texts = body.get("texts", [])
            if not isinstance(texts, list):
                texts = []
            texts = [str(item)[:_TRANSLATE_MAX] for item in texts[:10]]
            translations = await asyncio.to_thread(
                lambda: [_translate(item, "en", "zh-CN") for item in texts])
            return web.json_response({"success": True, "translations": translations})
    except (AttributeError, TypeError, RuntimeError):
        pass


NODE_CLASS_MAPPINGS = {"PromptLibrarySearch": PromptLibrarySearch}
NODE_DISPLAY_NAME_MAPPINGS = {"PromptLibrarySearch": "Prompt library search"}
