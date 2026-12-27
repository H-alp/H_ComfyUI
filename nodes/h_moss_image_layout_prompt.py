# -*- coding: utf-8 -*-
"""H_MossImageLayoutPrompt — 带清洗/翻译/可选增强的 MOSS-Image 布局提示词。

衍生来源：ComfyUI 核心 ``comfy_extras/nodes_moss_image.py`` :: MOSSImageLayoutPrompt
  （GPL-3.0，见 licenses/ComfyUI-LICENSE.txt）。本节点逐位复刻其布局 JSON 组装逻辑
  （0..1000 yxyx -> abs_centralized 绝对像素、label/palette 规则、紧凑 JSON），
  使其输出可直接替换官方节点喂给下游 MOSS 文本编码链。

在官方逻辑之前插入三段独立可控的管线：
  1. 清洗（默认开）：text 逐字保留只做体检警告；desc 里的 text 回声剔除；bbox 越界/过小警告；
     样式词本地化（仅翻译关闭时生效）。
  2. 翻译英文（默认开）：用内置 Qwen GGUF 的 raw 模式把 caption + desc 翻成 MOSS 惯用的
     英文样式术语。**关键安全设计：只把 caption/desc 发给模型，text 字段从不参与调用，
     回填时 text 永远取自原 element，物理上不可能被改写。**
  3. 增强提示词（默认关）：受控词表，只允许从白名单追加至多 2 个样式短语，防止模型自由
     扩写把描述混进文字。

许可证：GPL-3.0 衍生，保留上游声明。
"""
from __future__ import annotations

import json
import math
import re

from .helpers.dim_output import emit_dimensions
from .qwen_prompt_optimizer import _all_choices, _default_choice, _resolve
from .qwen_resources.qwen_runtime import QwenImageRuntime, UNLOAD_KEEP, UNLOAD_AFTER
from .h_box_reverse_prompt import _extract_json


# --------------------------------------------------------------------------
# 常量：受控词表 / 正则 / system prompt
# --------------------------------------------------------------------------

# 本节点默认模型：H_Box Reverse Prompt (Qwen-VL) 的默认模型。
# Qwen-Image-2.1-PE 的 9B 模型输出过长，翻译场景改用 4B Aggressive（关思考后输出简短）。
# 仅本节点用此常量；两个 QwenPromptOptimizer 节点仍用 qwen_prompt_optimizer.T2I_DEFAULT（PE）。
# folder_paths 在 Windows 下返回反斜杠相对路径，须与下拉项逐字一致。
MOSS_T2I_DEFAULT = "Q35-4B-U-HauhauCS\\Qwen3.5-4B-Uncensored-HauhauCS-Aggressive-Q6_K.gguf"

# 翻译关闭时的本地样式词归一化（不做中译英，只统一中文写法）
_STYLE_DICT = {
    "无衬线": "无衬线", "黑体": "黑体", "粗体": "粗体", "艺术字": "艺术字",
    "书法": "书法", "手写": "手写", "竖排": "竖排", "大写": "大写",
}

# text 字段里出现这些词说明用户把"样式描述"错填进了"要渲染的文字"
_TEXT_HINT_RE = re.compile(
    r"字体|字形|粗体|黑体|书法|艺术字|手写|样式|风格|颜色|红色字|金色字|"
    r"bold|font|calligraph|style|sans-serif|serif|lettering|text\s*:",
    re.IGNORECASE,
)

# 增强白名单：模型只允许从这些短语里挑，不得自造（防止描述混进文字）
_STYLE_WHITELIST = (
    "studio lighting", "soft shadow", "high detail", "clean composition",
    "cinematic", "matte texture", "metallic sheen", "gradient background",
    "bold sans-serif", "vertical writing", "golden ornament", "red accent",
)

_TRANSLATE_SYSTEM = (
    "You normalize layout descriptions for MOSS-Image layout prompt generation.\n"
    "INPUT: JSON {\"caption\": str, \"items\": [{\"id\": int, \"desc\": str}, ...]}.\n"
    "OUTPUT: ONLY a JSON object with the SAME structure: "
    "{\"caption\": str, \"items\": [{\"id\": int, \"desc\": str}, ...]}.\n"
    "RULES:\n"
    "- Translate caption and every desc into concise English; keep English as-is.\n"
    "- Keep the SAME number of items in the SAME order, with ids 1..N unchanged.\n"
    "- These are VISUAL STYLE descriptions (font style, color, material, pose, lighting), "
    "NEVER text to render. Use short noun phrases, e.g. 'bold black sans-serif lettering', "
    "'vertical red calligraphy', 'golden papercut ornament'.\n"
    "- Max 12 words per desc. No sentences, no explanations, no markdown fences.\n"
    "- NEVER output a 'text' key. Do not mention or repeat any rendered text."
)

_ENHANCE_SUFFIX = (
    "\nENHANCEMENT (only this run): after translating, append at most 2 phrases to each "
    "desc, chosen ONLY from this whitelist and only if not already present: "
    + ", ".join('"%s"' % s for s in _STYLE_WHITELIST)
    + ". Never invent other phrases. Max 16 words per desc."
)


# --------------------------------------------------------------------------
# 纯函数：清洗 / 复刻官方组装 / 翻译回填（全部可离线测试）
# --------------------------------------------------------------------------

def _localize_style(desc: str) -> str:
    """翻译关闭时统一中文样式词的写法；不改变语义、不增删内容。"""
    value = str(desc or "").strip()
    for word in _STYLE_DICT:
        value = value.replace(word, _STYLE_DICT[word])
    return value


def _strip_text_echo(desc: str, text: str) -> str:
    """从样式描述里剔除与 text 完全相同的片段，避免 MOSS 重复渲染同一串字。"""
    value = str(desc or "").strip()
    needle = str(text or "").strip()
    if not needle or needle not in value:
        return value
    value = value.replace(needle, "")
    # 清理剔除后残留的连接标点/空白
    value = re.sub(r"[\s,，、:：;；]+$", "", re.sub(r"^[\s,，、:：;；]+", "", value))
    return value.strip()


def _check_element(el: dict, width: int, height: int, index: int):
    """体检单个 element，返回警告列表。只警告，绝不修改 text。"""
    warnings = []
    if not isinstance(el, dict):
        return ["框%d：非法元素，已跳过" % index]

    bbox = el.get("bbox")
    if not (isinstance(bbox, (list, tuple)) and len(bbox) == 4):
        warnings.append("框%d：bbox 必须是 [y0,x0,y1,x1] 四个数" % index)
    else:
        try:
            y0, x0, y1, x1 = [float(v) for v in bbox]
        except (TypeError, ValueError):
            warnings.append("框%d：bbox 含非数值" % index)
        else:
            if min(y0, x0, y1, x1) < 0 or max(y0, x0, y1, x1) > 1000:
                warnings.append("框%d：bbox 越界（应在 0..1000），实得 %s" % (index, list(bbox)))
            if y1 <= y0 or x1 <= x0:
                warnings.append("框%d：bbox 高或宽为 0/反向（y1>x0 需为正）" % index)
            if el.get("type") == "text":
                px_w = (x1 - x0) * int(width) / 1000.0
                px_h = (y1 - y0) * int(height) / 1000.0
                if 0 < px_w < 24 or 0 < px_h < 16:
                    warnings.append("框%d：文字框仅 %.0f×%.0f px，可能放不下字" % (index, px_w, px_h))

    if el.get("type") == "text":
        text = str(el.get("text") or "").strip()
        if len(text) > 40:
            warnings.append("框%d：text 长 %d 字，MOSS 逐字渲染超长句易失败（建议 ≤24）" % (index, len(text)))
        if "\n" in text or "\r" in text:
            warnings.append("框%d：text 含换行，MOSS 无法渲染多行" % index)
        if _TEXT_HINT_RE.search(text):
            warnings.append("框%d：text 疑似混入样式描述词（如'粗体/字体/bold'），请只填要渲染的字" % index)
    return warnings


def _sanitize(elements, width: int, height: int, clean: bool):
    """返回 (cleaned_elements, warnings)。clean=False 时原样返回（text 仍不参与任何改写）。"""
    src = elements if isinstance(elements, list) else []
    if not clean:
        return ([dict(el) if isinstance(el, dict) else el for el in src], [])

    cleaned, warnings = [], []
    for i, el in enumerate(src):
        warnings.extend(_check_element(el, int(width), int(height), i + 1))
        if not isinstance(el, dict):
            cleaned.append(el)
            continue
        item = dict(el)
        text = str(item.get("text") or "")
        desc = _strip_text_echo(item.get("desc"), text)
        # 翻译会覆盖 desc；这里只在本地层做样式词归一化，不增删语义
        item["desc"] = _localize_style(desc)
        # text 字段：原样保留，一行未动
        cleaned.append(item)
    return cleaned, warnings


def build_moss_prompt(prompt, elements, width: int, height: int, character_boxes=""):
    """逐位复刻官方 MOSSImageLayoutPrompt.execute 的 JSON 组装（GPL-3.0 衍生）。"""
    characters = {int(i) for i in re.findall(r"\d+", str(character_boxes or ""))}
    items = []
    for i, el in enumerate(elements if isinstance(elements, list) else []):
        label = "text" if el.get("type") == "text" else ("character" if i + 1 in characters else "object")
        item = {"label": label, "caption": el.get("desc", "")}
        if item["label"] == "text":
            item["text"] = el.get("text", "")
        if el.get("color_palette"):
            item["palette"] = el["color_palette"]
        # 0-1000 [y0,x0,y1,x1] -> pixel edges enclosing the box, origin at canvas centre
        y0, x0, y1, x1 = el["bbox"]
        item["bbox"] = [
            math.floor(round(y0 * int(height) / 1000, 9)) - int(height) // 2,
            math.floor(round(x0 * int(width) / 1000, 9)) - int(width) // 2,
            math.ceil(round(y1 * int(height) / 1000, 9)) - int(height) // 2,
            math.ceil(round(x1 * int(width) / 1000, 9)) - int(width) // 2,
        ]
        items.append(item)
    if not items:
        return str(prompt or "").strip()
    layout = {
        "summary": {"caption": str(prompt or "").strip()},
        "items": items,
        "bbox_coord_space": "abs_centralized",
        "bbox_format": "yxyx",
    }
    return json.dumps(layout, ensure_ascii=False, separators=(",", ":"))


def build_translate_payload(prompt, elements):
    """只含 caption + id/desc —— text 字段物理上不进入 LLM 调用。"""
    items = []
    for i, el in enumerate(elements if isinstance(elements, list) else []):
        items.append({"id": i + 1, "desc": str(el.get("desc") or "")})
    return json.dumps({"caption": str(prompt or "").strip(), "items": items},
                      ensure_ascii=False, separators=(",", ":"))


def apply_translation(prompt, elements, raw_text):
    """把模型返回的 caption/desc 按位置回填；text 全程不碰。

    返回 (new_prompt, new_elements, ok)。解析失败时 ok=False，调用方给警告并保留原文。
    """
    parsed = _extract_json(str(raw_text or ""))
    if not isinstance(parsed, dict):
        return prompt, elements, False
    out = [dict(el) if isinstance(el, dict) else el for el in (elements if isinstance(elements, list) else [])]
    items = parsed.get("items")
    descs = []
    if isinstance(items, list):
        for it in items:
            if isinstance(it, dict) and isinstance(it.get("desc"), str) and it["desc"].strip():
                descs.append(it["desc"].strip())
            else:
                descs.append(None)
    for i, el in enumerate(out):
        if i < len(descs) and descs[i] is not None and isinstance(el, dict):
            el["desc"] = descs[i]
    cap = parsed.get("caption")
    new_prompt = cap.strip() if isinstance(cap, str) and cap.strip() else str(prompt or "").strip()
    return new_prompt, out, True


# --------------------------------------------------------------------------
# 节点
# --------------------------------------------------------------------------

class HMossImageLayoutPrompt:
    DESCRIPTION = (
        "MOSS-Image 布局提示词（带清洗/翻译/增强）。输出与官方 MOSSImageLayoutPrompt 完全同构，"
        "可直接替换。清洗只体检不改写要渲染的文字；翻译把描述转英文术语；增强为可选受控词表。"
        "铁律：text 字段逐字保留，任何开关都不改它。"
        "另把生成宽高原样透传为 width/height 出口，下游无需绕回上游取值。"
    )
    CATEGORY = "⚙️ HXD/📝 Prompt"
    FUNCTION = "run"
    RETURN_TYPES = ("STRING", "STRING", "ARRAY", "INT", "INT")
    RETURN_NAMES = ("prompt", "warnings", "elements", "width", "height")
    OUTPUT_TOOLTIPS = (
        "官方 MOSS 布局 JSON（abs_centralized/yxyx），直连下游 MOSS 文本编码链。",
        "体检/翻译/增强的警告与状态；全部正常时为 OK。",
        "处理后的官方 element 数组（text 逐字保留），供备份或回写画板。",
        "生成图宽（像素），原样透传 width 入参，供下游取用。",
        "生成图高（像素），原样透传 height 入参，供下游取用。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        llms, _ = _all_choices()
        if not llms:
            llms = ["未找到 GGUF 模型"]
        return {
            "required": {
                "prompt": ("STRING", {
                    "default": "", "multiline": True, "dynamicPrompts": False,
                    "tooltip": "整体图像描述（可中文）；翻译开启时转英文术语。",
                }),
                "element": ("ARRAY", {
                    "tooltip": "官方 element 数组，直连 H_layoutBBox 的 elements 口。"
                               "每项 {type,bbox:[y0,x0,y1,x1] 0..1000,text?,desc,color_palette?}。",
                }),
                "width": ("INT", {"default": 1024, "min": 16, "max": 16384, "step": 16,
                                  "tooltip": "生成图宽（像素），bbox 按它换算绝对坐标；接 H_layoutBBox.width。"}),
                "height": ("INT", {"default": 1024, "min": 16, "max": 16384, "step": 16,
                                   "tooltip": "生成图高（像素）；接 H_layoutBBox.height。"}),
                "character_boxes": ("STRING", {
                    "default": "", "tooltip": "角色框序号串（如 '1, 3'），接 H_layoutBBox.character_boxes。",
                }),
            },
            "optional": {
                "gguf_model": (llms, {
                    "default": _default_choice(llms, MOSS_T2I_DEFAULT),
                    "tooltip": "翻译/增强用的本地 Qwen GGUF（纯文本，不加载视觉投影）。翻译关闭时不用。",
                }),
                "清洗": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "开：text 体检 + desc 里的文字回声剔除 + bbox 越界/过小警告 "
                               "+ 样式词归一化。text 本身只警告不改写。",
                }),
                "翻译英文": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "开：把整体描述与各框样式描述翻成 MOSS 惯用英文术语；"
                               "只发 desc/caption 给模型，text 从不参与（逐字保留）。",
                }),
                "增强提示词": ("BOOLEAN", {
                    "default": False,
                    "tooltip": "可选：在翻译后从受控白名单追加至多 2 个样式短语（灯光/质感/排版）。"
                               "默认关；MOSS 把描述混进文字时请勿开。",
                }),
                "种子值": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFF, "step": 1,
                                   "tooltip": "翻译/增强的随机种子；相同输入+相同种子命中缓存。"}),
                "卸载模型": ([UNLOAD_KEEP, UNLOAD_AFTER], {
                    "default": UNLOAD_KEEP,
                    "tooltip": "保持加载=快；运行后自动卸载=省显存。",
                }),
                "CLIP模型": ("CLIP", {
                    "tooltip": (
                        "接核心 CLIPLoader（type 选 qwen_image / moss_image）加载的 CLIP，"
                        "翻译/增强直接复用它，不再加载内置 GGUF、不占额外显存（白嫖生图链路的 CLIP）。"
                        "接入后 gguf_model 与卸载模型两项失效（节点上会自动隐藏，不占面板高度）；"
                        "种子值 / 清洗 / 翻译英文 / 增强提示词仍生效。不接则走原 GGUF 快链。"
                    ),
                }),
                "共享引擎": ("H_QWEN_ENGINE", {
                    "tooltip": (
                        "接「H_Qwen 共享引擎加载器」输出：复用 llama.cpp 引擎做翻译/增强，"
                        "多节点共用一份模型。接入后 gguf_model 与卸载模型失效（CLIP模型 仍优先）。"
                        "引擎被卸载会明确报错，需重跑加载器。"
                    ),
                }),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        # 连线输入在 IS_CHANGED 阶段为 None；int(None) 会让全图缓存永久失效。
        try:
            return int(kwargs.get("种子值") or 0)
        except (TypeError, ValueError):
            return 0

    def run(self, prompt="", element=None, width=1024, height=1024, character_boxes="",
            gguf_model=None, 清洗=True, 翻译英文=True, 增强提示词=False,
            种子值=0, 卸载模型=UNLOAD_KEEP, CLIP模型=None, 共享引擎=None, unique_id=None):
        width, height = int(width), int(height)
        elements, notes = _sanitize(element, width, height, bool(清洗))

        if bool(翻译英文):
            system = _TRANSLATE_SYSTEM + (_ENHANCE_SUFFIX if bool(增强提示词) else "")
            payload = build_translate_payload(prompt, elements)
            try:
                if CLIP模型 is not None:
                    # 复用生图链路已加载的 CLIP：纯文本翻译，不送图、不加载内置 GGUF。
                    # 延迟 import 避免与 h_qwen_prompt_optimizer 形成导入环。
                    from .h_qwen_prompt_optimizer import _clip_text
                    raw_text = _clip_text(
                        CLIP模型, system_prompt=system, prompt_input=payload,
                        images=[], seed=int(种子值 or 0),
                    )
                elif 共享引擎 is not None:
                    # 复用共享引擎（自带 handler）：纯文本翻译，不加载视觉投影。
                    result = QwenImageRuntime.complete(
                        model_path=str(getattr(共享引擎, "config", {}).get("model_path", "") or ""),
                        mmproj_path=None,
                        system_prompt=system,
                        user_prompt=payload,
                        images=[],
                        prompt_mode="T2I",
                        seed=int(种子值 or 0),
                        unload_mode=UNLOAD_KEEP,   # 共享引擎生命周期由池管理
                        format_mode="raw",
                        engine=共享引擎,
                    )
                    raw_text = result.get("raw_text")
                else:
                    result = QwenImageRuntime.complete(
                        model_path=_resolve(gguf_model, mmproj=False),
                        mmproj_path=None,            # 纯文本：不加载视觉投影
                        system_prompt=system,
                        user_prompt=payload,
                        images=[],
                        prompt_mode="T2I",
                        seed=int(种子值 or 0),
                        unload_mode=卸载模型 or UNLOAD_KEEP,
                        format_mode="raw",
                    )
                    raw_text = result.get("raw_text")
                prompt, elements, ok = apply_translation(prompt, elements, raw_text)
                notes.append("英文翻译完成" + ("（含受控增强）" if bool(增强提示词) else "") if ok
                             else "翻译输出无法解析，已保留原始描述")
            except Exception as exc:
                notes.append("翻译失败，已保留原始描述：%s" % exc)

        out = build_moss_prompt(prompt, elements, width, height, character_boxes)
        emit_dimensions(unique_id, width, height)
        return (out, "\n".join(notes) if notes else "OK", elements, width, height)


NODE_CLASS_MAPPINGS = {"HMossImageLayoutPrompt": HMossImageLayoutPrompt}
NODE_DISPLAY_NAME_MAPPINGS = {"HMossImageLayoutPrompt": "H_MossImageLayoutPrompt"}
