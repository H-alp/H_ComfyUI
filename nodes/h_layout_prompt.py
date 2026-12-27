# -*- coding: utf-8 -*-
"""H_Layout Prompt —— 多格式布局提示词（清洗 / 英文翻译 / 受控增强 + 目标格式输出）。

与 H_MossImageLayoutPrompt 共用同一套清洗/翻译管线，但不再绑定 MOSS：
  - MOSS-Image：与核心 MOSSImageLayoutPrompt 完全同构（abs_centralized / yxyx）；
  - Ideogram 4.6：官方 text_to_image_v1 的 compositional_deconstruction 结构（0..1000 yxyx）；
  - FLUX 3 Klein Layout：官方单行训练格式「全局 caption（含 <id>）+ 空格 + JSON 数组」（0..1000 yxyx）。

输入 element 统一为 H_layoutBBox 的官方数组：每项
{type: object|character|text, bbox:[y0,x0,y1,x1] 0..1000, desc, text?, color_palette?}。
铁律：text 字段逐字保留，任何清洗/翻译/增强/格式转换都不改写它。
"""
from __future__ import annotations

import json
import math
import re

from .helpers.dim_output import emit_dimensions
from .h_moss_image_layout_prompt import (
    HMossImageLayoutPrompt, UNLOAD_KEEP, _resolve, _sanitize,
    _ENHANCE_SUFFIX, build_moss_prompt,
)
from .qwen_resources.qwen_runtime import QwenImageRuntime

FORMAT_MOSS = "MOSS-Image"
FORMAT_IDEOGRAM = "Ideogram 4.6"
FORMAT_FLUX = "FLUX 3 Klein Layout"
TARGET_FORMATS = [FORMAT_MOSS, FORMAT_IDEOGRAM, FORMAT_FLUX]

_FORMAT_ALIASES = {
    "moss": FORMAT_MOSS, "moss-image": FORMAT_MOSS, "moss_image": FORMAT_MOSS,
    "ideogram": FORMAT_IDEOGRAM, "ideogram 4.6": FORMAT_IDEOGRAM, "ideogram4.6": FORMAT_IDEOGRAM,
    "flux": FORMAT_FLUX, "flux 3 klein layout": FORMAT_FLUX, "flux3": FORMAT_FLUX,
}

_TRANSLATE_SYSTEM = (
    "You normalize layout descriptions for structured layout prompt generation.\n"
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

_MOSS_ONLY_WARN_RE = re.compile(r"^框\d+：text (长|含换行)")


def _cjk(text):
    return bool(re.search(r"[\u3400-\u9fff\uf900-\ufaff]", str(text or "")))


def _box_1000(el):
    """取 0..1000 [y0,x0,y1,x1]；非法返回 None。"""
    bbox = el.get("bbox")
    if not (isinstance(bbox, (list, tuple)) and len(bbox) == 4):
        return None
    try:
        vals = [int(round(float(v))) for v in bbox]
    except (TypeError, ValueError):
        return None
    y0, x0, y1, x1 = [min(max(v, 0), 1000) for v in vals]
    if y1 <= y0 or x1 <= x0:
        return None
    return [y0, x0, y1, x1]


def build_ideogram_prompt(prompt, elements, width=1024, height=1024, character_boxes=""):
    """Ideogram 4.6 text_to_image_v1 布局 JSON（0..1000 yxyx，左上原点）。

    官方 element 的 bbox 本身就是 [y0,x0,y1,x1]（yxyx），与 Ideogram 的 [y1,x1,y2,x2]
    数字顺序一致，故直接取整夹逼即可；background 暂以整体 caption 填充供人工微调。
    """
    caption = str(prompt or "").strip()
    w, h = max(1, int(width)), max(1, int(height))
    g = math.gcd(w, h)
    ratio = "%d:%d" % (w // g, h // g)
    out = []
    for el in elements if isinstance(elements, list) else []:
        if not isinstance(el, dict):
            continue
        is_text = el.get("type") == "text"
        desc = str(el.get("desc", "") or "").strip()
        entry = {"type": "text" if is_text else "obj"}
        box = _box_1000(el)
        if box is not None:
            entry["bbox"] = box
        if is_text:
            entry["text"] = str(el.get("text", "") or "")
            entry["desc"] = desc or "Visible text"
        else:
            entry["desc"] = desc
        out.append(entry)
    return json.dumps({
        "aspect_ratio": ratio,
        "high_level_description": caption,
        "compositional_deconstruction": {"background": caption, "elements": out},
    }, ensure_ascii=False, separators=(",", ":"))


def build_flux_prompt(prompt, elements, width=1024, height=1024, character_boxes=""):
    """FLUX 3 Klein Layout Upsampler 官方单行训练格式。

    全局 caption（每个表项以 <id> 引用）+ 一个空格 + JSON 数组；
    表项 {id, bbox:[y_min,x_min,y_max,x_max] 0..1000, desc}，文字原文带引号写进 desc。
    """
    caption = re.sub(r"\s+", " ", str(prompt or "").strip())
    rows, counters = [], {}
    for el in elements if isinstance(elements, list) else []:
        if not isinstance(el, dict):
            continue
        is_text = el.get("type") == "text"
        text = str(el.get("text", "") or "")
        el_type = str(el.get("type", "") or "object").lower()
        prefix = ("Zh_Text_" if _cjk(text) else "En_Text_") if is_text else (
            "character_" if el_type == "character" else "object_"
        )
        counters[prefix] = counters.get(prefix, 0) + 1
        rid = "%s%d" % (prefix, counters[prefix])
        desc = str(el.get("desc", "") or "").strip()
        if is_text:
            quoted = '"%s"' % text.replace('"', '\\"')
            desc = ("%s reading %s" % (desc, quoted)) if desc else quoted
        row = {"id": rid}
        box = _box_1000(el)
        if box is not None:
            row["bbox"] = box
        row["desc"] = desc
        rows.append(row)
    if not rows:
        return caption
    missing = " ".join("<%s>" % r["id"] for r in rows if ("<%s>" % r["id"]) not in caption)
    if missing:
        caption = (caption + " " + missing).strip()
    return caption + " " + json.dumps(rows, ensure_ascii=False, separators=(",", ":"))


def _sanitize_for_format(elements, width, height, clean, target_format):
    cleaned, warnings = _sanitize(elements, width, height, clean)
    # MOSS 对 text 长度/换行的硬限制不适用于 Ideogram / FLUX，避免误报
    if target_format != FORMAT_MOSS:
        warnings = [w for w in warnings if not _MOSS_ONLY_WARN_RE.match(w)]
    return cleaned, warnings


class HLayoutPrompt:
    DESCRIPTION = (
        "多格式布局提示词（清洗 / 英文翻译 / 受控增强）。输入统一接 H_layoutBBox 的 "
        "elements / width / height / character_boxes，按「目标格式」输出可直接使用的布局提示词：\n"
        "· MOSS-Image：与核心 MOSSImageLayoutPrompt 完全同构（abs_centralized / yxyx）；\n"
        "· Ideogram 4.6：官方 text_to_image_v1 的 compositional_deconstruction JSON（0..1000 yxyx）；\n"
        "· FLUX 3 Klein Layout：官方单行训练格式「全局 caption（含 <id>）+ 空格 + JSON 数组」（0..1000 yxyx）。\n"
        "清洗只体检不改写要渲染的文字；翻译把整体描述与各框样式描述转成英文术语；"
        "增强为可选受控词表。铁律：text 字段逐字保留，任何开关都不改它。"
    )
    CATEGORY = "⚙️ HXD/📝 Prompt"
    FUNCTION = "run"
    RETURN_TYPES = ("STRING", "STRING", "ARRAY", "INT", "INT")
    RETURN_NAMES = ("prompt", "warnings", "elements", "width", "height")
    OUTPUT_TOOLTIPS = (
        "按目标格式组装的布局提示词（MOSS / Ideogram 4.6 / FLUX 3 Klein Layout）。",
        "体检/翻译/增强的警告与状态；全部正常时为 OK。",
        "处理后的 element 数组（text 逐字保留），供备份或回写画板。",
        "生成图宽（像素），原样透传 width 入参。",
        "生成图高（像素），原样透传 height 入参。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        spec = HMossImageLayoutPrompt.INPUT_TYPES()
        # target_format 置顶（required 首位），其余输入沿用 H_MossImageLayoutPrompt 顺序与翻译管线
        spec["required"] = {
            "target_format": (TARGET_FORMATS, {
                "default": FORMAT_MOSS,
                "tooltip": "输出布局格式：MOSS-Image / Ideogram 4.6 / FLUX 3 Klein Layout。",
            }),
            **spec["required"],
        }
        return spec

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        try:
            return int(kwargs.get("种子值") or 0)
        except (TypeError, ValueError):
            return 0

    def run(self, prompt="", element=None, width=1024, height=1024, character_boxes="",
            gguf_model=None, 清洗=True, 翻译英文=True, 增强提示词=False,
            种子值=0, 卸载模型=UNLOAD_KEEP, CLIP模型=None, 共享引擎=None,
            target_format=FORMAT_MOSS, unique_id=None):
        fmt = _FORMAT_ALIASES.get(str(target_format or "").strip().lower(), FORMAT_MOSS)
        width, height = int(width), int(height)
        elements, notes = _sanitize_for_format(element, width, height, bool(清洗), fmt)

        if bool(翻译英文):
            system = _TRANSLATE_SYSTEM + (_ENHANCE_SUFFIX if bool(增强提示词) else "")
            payload = json.dumps({
                "caption": str(prompt or "").strip(),
                "items": [{"id": i + 1, "desc": str(el.get("desc") or "")}
                          for i, el in enumerate(elements if isinstance(elements, list) else [])
                          if isinstance(el, dict)],
            }, ensure_ascii=False, separators=(",", ":"))
            try:
                if CLIP模型 is not None:
                    from .h_qwen_prompt_optimizer import _clip_text
                    raw_text = _clip_text(
                        CLIP模型, system_prompt=system, prompt_input=payload,
                        images=[], seed=int(种子值 or 0),
                    )
                elif 共享引擎 is not None:
                    result = QwenImageRuntime.complete(
                        model_path=str(getattr(共享引擎, "config", {}).get("model_path", "") or ""),
                        mmproj_path=None, system_prompt=system, user_prompt=payload,
                        images=[], prompt_mode="T2I", seed=int(种子值 or 0),
                        unload_mode=UNLOAD_KEEP, format_mode="raw", engine=共享引擎,
                    )
                    raw_text = result.get("raw_text")
                else:
                    result = QwenImageRuntime.complete(
                        model_path=_resolve(gguf_model, mmproj=False), mmproj_path=None,
                        system_prompt=system, user_prompt=payload, images=[],
                        prompt_mode="T2I", seed=int(种子值 or 0),
                        unload_mode=卸载模型 or UNLOAD_KEEP, format_mode="raw",
                    )
                    raw_text = result.get("raw_text")
                from .h_moss_image_layout_prompt import apply_translation
                prompt, elements, ok = apply_translation(prompt, elements, raw_text)
                notes.append("英文翻译完成" + ("（含受控增强）" if bool(增强提示词) else "") if ok
                             else "翻译输出无法解析，已保留原始描述")
            except Exception as exc:
                notes.append("翻译失败，已保留原始描述：%s" % exc)

        if fmt == FORMAT_IDEOGRAM:
            out = build_ideogram_prompt(prompt, elements, width, height, character_boxes)
            notes.append("Ideogram 4.6：背景字段取自整体描述，可按需手改")
        elif fmt == FORMAT_FLUX:
            out = build_flux_prompt(prompt, elements, width, height, character_boxes)
            notes.append("FLUX 3 Klein Layout：<id> 引用为自动追加，建议人工对齐到首次提及处")
        else:
            out = build_moss_prompt(prompt, elements, width, height, character_boxes)
        emit_dimensions(unique_id, width, height)
        return (out, "\n".join(notes) if notes else "OK", elements, width, height)


NODE_CLASS_MAPPINGS = {"HLayoutPrompt": HLayoutPrompt}
NODE_DISPLAY_NAME_MAPPINGS = {"HLayoutPrompt": "H_Layout Prompt (清洗/翻译/增强)"}
