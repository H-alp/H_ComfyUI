"""H_Box Reverse Prompt (Qwen-VL) — box-content reverse prompting with a local Qwen-VL GGUF.

移植自 ComfyUI-MOSS-QwenVL-Layout / nodes.py :: BoxReversePromptFromQwenVL
Original: Copyright (c) 2026 leroy989 — MIT License (see LICENSE in the source pack).
The copyright notice and permission notice are preserved below.

MIT License
Copyright (c) 2026 leroy989
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Self-contained: no import from the source plugin. Backend is llama-cpp-python
with a Qwen-VL GGUF + its paired mmproj; no model download. Feed it H_layoutBBox
`boxes`; it draws numbered boxes on the image and asks Qwen to identify each box.
"""
from __future__ import annotations

import base64
import gc
import io
import json
import math
import os
import random
import re

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFilter, ImageFont

from .helpers.dim_output import emit_dimensions

try:
    import comfy.model_management as mm
except Exception:  # allows importing outside ComfyUI for testing
    mm = None


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

def _tensor_to_pil(img: torch.Tensor) -> Image.Image:
    arr = (img[0].detach().cpu().numpy().clip(0, 1) * 255).astype(np.uint8)
    return Image.fromarray(arr[..., :3])


def _extract_json(text: str):
    """Pull the best JSON object/array out of a model response.
    - ignores thinking blocks (closed, lone </think>, or swallowed opening tag)
      via the SAME _strip_thinking used by QwenPromptOptimizer — one source of truth.
    - prefers the object holding the most items
    - if the answer was cut off mid-JSON, recovers every complete item (result has "_salvaged": True)
    """
    from .qwen_resources.qwen_runtime import _strip_thinking
    text = _strip_thinking(text)
    text = re.sub(r"```(?:json)?", "", text)
    dec = json.JSONDecoder()
    parsed, best, best_n, pos = [], None, -1, 0
    for m in re.finditer(r"[\{\[]", text):
        if m.start() < pos:          # nested inside an object we already parsed
            continue
        try:
            obj, end = dec.raw_decode(text[m.start():])
        except json.JSONDecodeError:
            continue
        pos = m.start() + end
        parsed.append(obj)
        if isinstance(obj, dict) and isinstance(obj.get("items"), list):
            n = len(obj["items"])
        elif isinstance(obj, list) and obj and all(isinstance(x, dict) for x in obj):
            n = len(obj)
        else:
            n = -1
        if n > best_n:
            best, best_n = obj, n
    if best_n >= 0:
        return best
    # cut-off answer: the outer object never closed, so recover the complete item objects inside it
    items = [o for o in parsed if isinstance(o, dict)
             and ("bbox_2d" in o or "bbox" in o or ("id" in o and "caption" in o))]
    if items:
        cap = ""
        mc = re.search(r'"caption"\s*:\s*("(?:[^"\\]|\\.)*")', text)
        if mc and 0 <= mc.start() < (text.find('"items"') if '"items"' in text else len(text)):
            try:
                cap = json.loads(mc.group(1))
            except Exception:
                cap = ""
        return {"caption": cap, "items": items, "_salvaged": True}
    return parsed[0] if parsed else None


# --------------------------------------------------------------------------
# GGUF backend: discovery / pairing / load / generate
# --------------------------------------------------------------------------

GGUF_NONE = "<none - use hf_model or clip>"
_GGUF_OPTIONS_CACHE = [GGUF_NONE]
_GGUF_PATHS = {}          # display label -> absolute .gguf path
_GGUF_LLM_CACHE = {}      # cache key -> (llm, handler)

# Only files whose name hints at a VL model are listed. Plain text GGUFs cannot see images.
_GGUF_VL_HINT = re.compile(r"qwen[_\-]?3[\.\-_]?5|qwen3[\.\-_]?vl|qwen2[\.\-_]?5[\.\-_]?vl|mmproj", re.I)


def _ensure_llm_folder_registry():
    """Make sure folder_paths knows the LLM folder (GGUF text encoders).

    The Qwen optimizer node does the same at import; repeating it here is idempotent
    and keeps this node usable even if that node is not installed.
    """
    try:
        import folder_paths
        registry = getattr(folder_paths, "folder_names_and_paths", {})
        roots = [
            str(os.path.join(folder_paths.models_dir, "LLM")),
            str(os.path.join(folder_paths.models_dir, "llm")),
        ]
        if "LLM" not in registry:
            folder_paths.folder_names_and_paths["LLM"] = (roots, {".gguf"})
        else:
            known, extensions = registry["LLM"]
            known, extensions = list(known), set(extensions)
            for root in roots:
                if root not in known:
                    known.append(root)
            extensions.add(".gguf")
            folder_paths.folder_names_and_paths["LLM"] = (known, extensions)
    except Exception:
        pass


_ensure_llm_folder_registry()


def _gguf_folders():
    """All folders ComfyUI knows for text_encoders / LLM (from extra_model_paths.yaml).
    llama-cpp GGUFs are not in the text_encoders extension whitelist, so we scan
    the folders ourselves instead of using folder_paths.get_filename_list()."""
    dirs = []
    try:
        import folder_paths
        for key in ("text_encoders", "LLM", "llm", "clip"):
            try:
                for d in folder_paths.get_folder_paths(key):
                    if d and os.path.isdir(d):
                        dirs.append(d)
            except Exception:
                pass
    except Exception:
        pass
    # de-dupe folders, preserve order (symlinked folders can appear twice)
    seen, out = set(), []
    for d in dirs:
        k = os.path.normcase(os.path.realpath(d))
        if k not in seen:
            seen.add(k)
            out.append(d)
    return out


def _find_mmproj(gguf_path):
    """Find the matching mmproj GGUF next to the main model.
    Match on the longest common basename prefix; the quantization tag differs."""
    if not gguf_path or not os.path.isfile(gguf_path):
        return None
    folder = os.path.dirname(gguf_path)
    base = os.path.basename(gguf_path)
    stem = re.sub(r"\.(gguf)$", "", base, flags=re.I)
    stem_core = re.split(r"\.(?:Q\d|IQ\d|Q[0-9]+_|BF16|F16|FP\d)", stem, flags=re.I)[0].rstrip("._-")
    candidates = []
    try:
        for fn in os.listdir(folder):
            if "mmproj" not in fn.lower() or not fn.lower().endswith(".gguf"):
                continue
            mstem = re.sub(r"\.(gguf)$", "", fn, flags=re.I)
            mcore = re.split(r"\.(?:Q\d|IQ\d|Q[0-9]+_|BF16|F16|FP\d|mmproj)", mstem, flags=re.I)[0].rstrip("._-")
            if not mcore:
                mcore = re.sub(r"[.\-]?mmproj.*$", "", mstem, flags=re.I).rstrip("._-")
            a, b = stem_core.lower(), mcore.lower()
            if a and b and (a == b or a.startswith(b) or b.startswith(a)):
                candidates.append(os.path.join(folder, fn))
    except Exception:
        return None
    return candidates[0] if candidates else None


def _discover_gguf():
    """Return (labels, label->path). Cached; call _refresh_gguf_options() to rescan."""
    global _GGUF_OPTIONS_CACHE, _GGUF_PATHS
    found = []
    for d in _gguf_folders():
        try:
            for root, _subdirs, files in os.walk(d):
                for fn in files:
                    if not fn.lower().endswith(".gguf") or "mmproj" in fn.lower():
                        continue
                    if not _GGUF_VL_HINT.search(fn):
                        continue
                    full = os.path.join(root, fn)
                    label = os.path.relpath(full, d).replace("\\", "/")
                    found.append((label, full))
        except Exception:
            continue
    # de-dupe by real path (folder symlinks expose the same file twice), keep first label.
    # Only list models that have a matching mmproj next to them: a Qwen VL GGUF without
    # its mmproj cannot see images, so showing it would only produce a runtime error.
    seen, pairs = set(), []
    for label, full in found:
        k = os.path.normcase(os.path.realpath(full))
        if k in seen:
            continue
        seen.add(k)
        if _find_mmproj(full) is None:
            continue
        pairs.append((label, full))
    pairs.sort(key=lambda p: p[0].lower())
    _GGUF_PATHS = {label: path for label, path in pairs}
    _GGUF_OPTIONS_CACHE = [GGUF_NONE] + [p[0] for p in pairs]
    return _GGUF_OPTIONS_CACHE, _GGUF_PATHS


def _refresh_gguf_options():
    return _discover_gguf()[0]


_discover_gguf()   # populate at import time (folders are known once ComfyUI starts)


def _gguf_handler_class(model_path):
    """Qwen3-VL needs Qwen3VLChatHandler; Qwen3.5-VL / Qwen2.5-VL have their own.
    Fall back to the generic multimodal handler if a specific one is unavailable."""
    name = os.path.basename(model_path).lower()
    try:
        from llama_cpp import llama_chat_format as hf
        if "qwen3.5" in name or "qwen35" in name:
            return getattr(hf, "Qwen35ChatHandler", None)
        if "qwen2.5" in name or "qwen25" in name:
            return getattr(hf, "Qwen25VLChatHandler", None)
        return getattr(hf, "Qwen3VLChatHandler", None)
    except Exception:
        return None


def _load_gguf(gguf_path, keep_loaded, n_ctx):
    """Load (or fetch cached) llama model + mmproj handler."""
    key = (gguf_path, int(n_ctx))
    if key in _GGUF_LLM_CACHE:
        return _GGUF_LLM_CACHE[key]
    from llama_cpp import Llama
    mmproj = _find_mmproj(gguf_path)
    if not mmproj:
        raise RuntimeError(
            f"No matching mmproj GGUF found next to {os.path.basename(gguf_path)}. "
            "Vision needs a mmproj file in the same folder."
        )
    cls = _gguf_handler_class(gguf_path)
    if cls is None:
        raise RuntimeError("This llama-cpp-python build has no Qwen VL chat handler; upgrade llama-cpp-python.")
    # 关思考必须在 handler 构造层做。Qwen35ChatHandler 默认 enable_thinking=True，
    # chat template 会写入 <think> 强制模型先推理；仅在 create_chat_completion 传
    # reasoning_budget=0 拦不住模板里已有的 <think>，max_tokens 仍被思考吃光 →
    # 正文 JSON 从未生成 → 反推结果为空。与 qwen_runtime.py 保持一致（双保险）。
    try:
        handler = cls(mmproj_path=mmproj, verbose=False, image_min_tokens=1024,
                      enable_thinking=False)
    except TypeError:
        try:
            handler = cls(mmproj_path=mmproj, verbose=False, enable_thinking=False)
        except TypeError:
            handler = cls(mmproj_path=mmproj, verbose=False)
    llm = Llama(
        model_path=gguf_path,
        chat_handler=handler,
        n_gpu_layers=-1,
        n_ctx=int(n_ctx),
        verbose=False,
    )
    result = (llm, handler)
    if keep_loaded:
        _GGUF_LLM_CACHE[key] = result
    return result


def _unload_gguf():
    _GGUF_LLM_CACHE.clear()
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    if mm is not None:
        mm.soft_empty_cache()


def _pil_to_data_uri(pil):
    buf = io.BytesIO()
    pil.convert("RGB").save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _generate_with_gguf(gguf_path, pil, prompt, max_new_tokens, temperature, seed, keep_loaded,
                        n_ctx, thinking=False):
    llm, _handler = _load_gguf(gguf_path, keep_loaded, n_ctx)
    content = []
    if pil is not None:
        content.append({"type": "image_url", "image_url": {"url": _pil_to_data_uri(pil)}})
    content.append({"type": "text", "text": prompt})
    messages = [{"role": "user", "content": content}]
    kwargs = dict(
        max_tokens=int(max_new_tokens),
        temperature=max(float(temperature), 1e-4) if temperature > 0 else 0.0,
        top_p=0.95,
        seed=int(seed),
        # 推理型 GGUF（如 Qwen3.5-4B-Aggressive）默认会输出 <think>，把 max_tokens
        # 吃光后停在未闭合思考 → 正文 JSON 从未生成 → 结果为空。默认显式关思考，
        # 与 QwenPromptOptimizer/qwen_runtime 一致；仅 thinking=True 时才放开。
        reasoning_budget=-1 if thinking else 0,
    )
    out = llm.create_chat_completion(messages=messages, **kwargs)
    try:
        text = out["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        text = ""
    if not keep_loaded:
        _GGUF_LLM_CACHE.clear()
        del llm
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        if mm is not None:
            mm.soft_empty_cache()
    return text


# --------------------------------------------------------------------------
# Box drawing / parsing
# --------------------------------------------------------------------------

# Bright, well-separated colors. Each box gets a black under-stroke, so they read on any image.
_PALETTE = [
    (255, 64, 64), (255, 196, 0), (0, 230, 118), (0, 200, 255), (255, 0, 200),
    (255, 128, 0), (160, 255, 0), (140, 120, 255), (0, 255, 220), (255, 120, 170),
]


def _get_font(size):
    for name in ("arialbd.ttf", "arial.ttf", "DejaVuSans-Bold.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _draw_numbered_boxes(pil, boxes):
    """Draw numbered boxes on the image so Qwen can map answers back by id."""
    W, H = pil.size
    d = ImageDraw.Draw(pil)
    short = min(W, H)
    lw = max(2, short // 300)
    font = _get_font(max(18, short // 32))
    for i, b in enumerate(boxes):
        x, y, w, h = b["bbox"]
        x1, y1, x2, y2 = x * W, y * H, (x + w) * W, (y + h) * H
        color = _PALETTE[i % len(_PALETTE)]
        d.rectangle([x1, y1, x2, y2], outline=(0, 0, 0), width=lw + 3)
        d.rectangle([x1, y1, x2, y2], outline=color, width=lw)
        label = str(b["id"])
        tb = d.textbbox((0, 0), label, font=font)
        tw, th = tb[2] - tb[0], tb[3] - tb[1]
        pad = max(3, th // 5)
        cw, ch = tw + 2 * pad, th + 2 * pad
        cxp = min(max(x1, 0), max(W - cw, 0))
        cyp = y1 - ch if y1 - ch >= 0 else y1
        d.rectangle([cxp, cyp, cxp + cw, cyp + ch], fill=color, outline=(0, 0, 0), width=2)
        d.text((cxp + pad - tb[0], cyp + pad - tb[1]), label, fill=(0, 0, 0), font=font)
    return pil


def _mask_outside_boxes(pil, boxes, radius=None):
    """Blur every pixel OUTSIDE the numbered boxes; keep box interiors pixel-identical.

    Outside text (logos, watermarks, unboxed titles) is blurred until unreadable so
    the model cannot copy it into a box entry. Unlike flat-grey fill, blurring keeps
    scene context, so small text boxes still have surroundings to locate against.

    radius defaults to max(6, min(W,H)//48). Pure function. bbox is normalised
    [x,y,w,h] 0..1, same convention as _draw_numbered_boxes, so the kept region
    matches the drawn border exactly. Caller draws boxes on the result.
    """
    W, H = pil.size
    r = radius if radius is not None else max(6, min(W, H) // 48)
    blurred = pil.filter(ImageFilter.GaussianBlur(radius=r))
    mask = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(mask)
    for b in boxes:
        x, y, w, h = b["bbox"]
        x1, y1 = int(round(x * W)), int(round(y * H))
        x2, y2 = int(round((x + w) * W)), int(round((y + h) * H))
        x1, y1 = max(0, min(W, x1)), max(0, min(H, y1))
        x2, y2 = max(0, min(W, x2)), max(0, min(H, y2))
        if x2 <= x1 or y2 <= y1:
            continue
        d.rectangle([x1, y1, x2, y2], fill=255)
    return Image.composite(pil, blurred, mask)


def _parse_boxes_json(boxes):
    """Parse H_layoutBBox `boxes` STRING into a clean list of box dicts.
    Tolerant of None / bad JSON / dirty fields; never raises."""
    if not boxes:
        return []
    try:
        data = json.loads(boxes) if isinstance(boxes, str) else boxes
    except (ValueError, TypeError):
        return []
    if isinstance(data, dict):
        data = data.get("boxes", [])
    if not isinstance(data, list):
        return []
    out = []
    for i, b in enumerate(data):
        if not isinstance(b, dict):
            continue
        try:
            x, y, w, h = (float(b.get(k, 0.0)) for k in ("x", "y", "w", "h"))
        except (ValueError, TypeError):
            continue
        # normalise to positive w/h in 0..1, same as H_layoutBBox build_boxes
        x0, x1 = sorted((x, x + w))
        y0, y1 = sorted((y, y + h))
        x0, x1 = max(0.0, min(1.0, x0)), max(0.0, min(1.0, x1))
        y0, y1 = max(0.0, min(1.0, y0)), max(0.0, min(1.0, y1))
        if x1 - x0 < 1e-4 or y1 - y0 < 1e-4:
            continue
        btype = str(b.get("type", "object")).strip().lower()
        if btype not in ("text", "character", "object"):
            btype = "object"
        out.append({
            "id": int(b.get("id", i + 1)),
            "type": btype,
            "bbox": [round(x0, 6), round(y0, 6), round(x1 - x0, 6), round(y1 - y0, 6)],
            "color": str(b.get("color", "") or ""),
            "hint_text": str(b.get("text", "") or "").strip(),
            "hint_desc": str(b.get("desc", "") or "").strip(),
        })
    return out


# --------------------------------------------------------------------------
# Reverse prompt (language + template + MOSS conversion)
# --------------------------------------------------------------------------

REVERSE_LANG_AUTO = "auto"
REVERSE_LANG_ZH = "中文 (Chinese)"
REVERSE_LANG_EN = "English"
REVERSE_LANG_MODES = [REVERSE_LANG_AUTO, REVERSE_LANG_ZH, REVERSE_LANG_EN]


def _reverse_lang_clause(mode):
    if mode == REVERSE_LANG_ZH:
        return "in Simplified Chinese (简体中文)"
    if mode == REVERSE_LANG_EN:
        return "in English"
    return ("in the dominant language visible in the image "
            "(use Simplified Chinese when the image shows Chinese text, otherwise English)")


def _box_position_hint(bbox):
    """Map a normalised [x,y,w,h] box to a coarse 3x3 position phrase.

    Used only to disambiguate which region of the image a box covers, so the
    model anchors each id to its spatial location instead of reassigning
    detections by reading order. Pure function, offline-testable.
    """
    try:
        x, y, w, h = (float(v) for v in bbox[:4])
    except (ValueError, TypeError):
        return ""
    cx, cy = x + w / 2.0, y + h / 2.0
    v = "top" if cy < 1.0 / 3.0 else ("bottom" if cy > 2.0 / 3.0 else "middle")
    hz = "left" if cx < 1.0 / 3.0 else ("right" if cx > 2.0 / 3.0 else "center")
    if v == "middle" and hz == "center":
        return "center of image"
    return "%s-%s" % (v, hz)


_REVERSE_PROMPT = """You are given an image with several numbered colored boxes drawn on it.
Each box has a number label in the same color as its border. Analyze the WHOLE image and EACH numbered box.

CRITICAL — BOX-TO-CONTENT BINDING: Each numbered box is an exact region of interest.
For every box, describe ONLY what lies INSIDE that box's borders. The box positions are given
below as "position: ..." (top-left / top-center / top-right / middle-left / center / ... / bottom-right).
Use the position to anchor each id to its real place on the image. NEVER reassign content between
boxes, NEVER fill boxes in reading order, and NEVER put text that is outside a box into any box.
Text outside all boxes (corner logos, watermarks, footers, headers, small print not enclosed by a
box) must be ignored for the box entries — they are NOT part of any box. It is correct and expected
that some boxes have no text and some visible text has no box.

First write a "caption" field: a complete, ready-to-use description of the WHOLE image in one to three rich sentences, as if you were reverse-engineering the image for an image generator. Weave together, naturally: what kind of picture it is (poster, photograph, illustration, ad, screenshot, etc.) and its topic/title; the main subject(s) and what they are doing, their pose and expression; the background and scene elements; and the overall color tone, lighting and mood. Quote any prominent readable title or words verbatim inside the caption. Do NOT mention box numbers, border colors, or the fact that boxes were drawn on the image.

For each box:
- If its type is "text": transcribe the EXACT visible text that lies INSIDE that box's borders, character for character (preserve spelling, numbers, punctuation and case). Never translate it, whatever language the descriptions use. If the box encloses no text, say "no text" — do NOT invent text or borrow text from outside the box. Also describe the text's VISUAL STYLE in a "style" field — font weight (bold / light), approximate size, and color (e.g. "bold white sans-serif text", "small black text", "yellow handwritten characters"). Do NOT put the box number or border color in the style.
- Otherwise (object / character): describe what is inside the box concisely but precisely — the object/person, its appearance, color, clothing, pose, and any notable detail. Do NOT repeat the box number or color in the description.

Write the caption, all object/character descriptions and all text style descriptions %s. Verbatim text transcription is NEVER translated.

Return ONLY a JSON object, no markdown, no explanation:
{"caption":"a complete one-to-three-sentence description of the whole image","items":[{"id":1,"content":"verbatim text","style":"bold white sans-serif text"},{"id":2,"content":"object description"}]}
One entry per box, using the EXACT box numbers shown. Include all boxes, never skip one. The "style" field is only required for text boxes.

Box specifications (id, type, your own notes if any):
%s
"""


def _canvas_wh(result):
    """从通用反推结果里取画布宽高，失败回退 512:512。"""
    try:
        cw, ch = str(result.get("canvas", "512:512")).split(":")
        return max(1, int(cw)), max(1, int(ch))
    except Exception:
        return 512, 512


def _norm_box_1000(bbox, W, H):
    """把 0..1 [x,y,w,h] 转成 0..1000 归一化 [y0,x0,y1,x1]（左上原点）。"""
    x, y, w, h = [float(v) for v in bbox[:4]]
    x1, x2 = sorted((x * 1000.0, (x + w) * 1000.0))
    y1, y2 = sorted((y * 1000.0, (y + h) * 1000.0))
    x1, x2 = min(max(x1, 0.0), 1000.0), min(max(x2, 0.0), 1000.0)
    y1, y2 = min(max(y1, 0.0), 1000.0), min(max(y2, 0.0), 1000.0)
    return [y1, x1, y2, x2]


def _reduced_ratio(W, H):
    """约分 W:H 供 Ideogram aspect_ratio 使用。"""
    a, b = max(1, int(W)), max(1, int(H))
    g = math.gcd(a, b)
    return "%d:%d" % (a // g, b // g)


def _reverse_to_moss_layout(result):
    """Convert the generic reverse result into the MOSS layout-prompt schema:
    {"summary":{...},"items":[{"label","caption","text?","bbox":[ymin,xmin,ymax,xmax]}],
     "bbox_coord_space":"abs_centralized","bbox_format":"yxyx"}
    bbox input is [x,y,w,h] in 0..1 -> absolute pixels centred on the canvas.
    """
    W, H = 512, 512
    try:
        cw, ch = result.get("canvas", "512:512").split(":")
        W, H = max(1, int(cw)), max(1, int(ch))
    except Exception:
        pass
    rows = []
    captions = []
    for it in result.get("items", []):
        try:
            x, y, w, h = [float(v) for v in it.get("bbox", [])[:4]]
        except (ValueError, TypeError):
            continue
        x1, x2 = sorted((x * W, (x + w) * W))
        y1, y2 = sorted((y * H, (y + h) * H))
        x1, x2 = min(max(x1, 0), W), min(max(x2, 0), W)
        y1, y2 = min(max(y1, 0), H), min(max(y2, 0), H)
        if (x2 - x1) < 2 or (y2 - y1) < 2:
            continue
        moss_bb = [int(round(y1 - H / 2)), int(round(x1 - W / 2)),
                   int(round(y2 - H / 2)), int(round(x2 - W / 2))]
        label = "text" if str(it.get("type", "")).lower() == "text" else "object"
        content = str(it.get("content", "") or "").strip()
        style = str(it.get("style", "") or "").strip()
        if label == "text":
            entry = {"label": "text", "caption": style or content, "text": content}
        else:
            entry = {"label": "object", "caption": content}
        entry["bbox"] = moss_bb
        rows.append(entry)
        if content and label != "text":
            captions.append(content)
    summary_cap = str(result.get("caption", "") or result.get("summary", "") or "").strip()
    if not summary_cap:
        summary_cap = captions[0] if captions else ""
    layout = {
        "summary": {"meta": [], "canvas": "single", "caption": summary_cap},
        "items": rows,
        "bbox_coord_space": "abs_centralized",
        "bbox_format": "yxyx",
    }
    return json.dumps(layout, ensure_ascii=False, indent=2)


def _reverse_to_ideogram_layout(result):
    """Ideogram 4.6 magic-prompt（text_to_image_v1）布局 JSON：
    {"aspect_ratio":"W:H","high_level_description":"...",
     "compositional_deconstruction":{"background":"...","elements":[
       {"type":"obj|text","bbox":[y1,x1,y2,x2],"desc":"...","text"?:...}]}}
    bbox 为 0..1000 归一化、左上原点、yxyx 顺序；background 暂由整体 caption 填充。
    """
    W, H = _canvas_wh(result)
    caption = str(result.get("caption", "") or result.get("summary", "") or "").strip()
    elements = []
    for it in result.get("items", []):
        try:
            y0, x0, y1, x1 = _norm_box_1000(it.get("bbox", []), W, H)
        except (ValueError, TypeError):
            continue
        if (x1 - x0) < 1 or (y1 - y0) < 1:
            continue
        content = str(it.get("content", "") or "").strip()
        style = str(it.get("style", "") or "").strip()
        is_text = str(it.get("type", "")).lower() == "text"
        bbox = [int(round(v)) for v in (y0, x0, y1, x1)]
        # 官方 CaptionVerifier 要求固定键顺序：obj=type,bbox,desc；text=type,bbox,text,desc
        if is_text:
            entry = {
                "type": "text",
                "bbox": bbox,
                "text": content,
                "desc": (style or content) or "Visible text",
            }
        else:
            entry = {
                "type": "obj",
                "bbox": bbox,
                "desc": content,
            }
        elements.append(entry)
    layout = {
        "aspect_ratio": _reduced_ratio(W, H),
        "high_level_description": caption,
        "compositional_deconstruction": {"background": caption, "elements": elements},
    }
    return json.dumps(layout, ensure_ascii=False, indent=2)


def _flux_text_id(text):
    """FLUX 3 Klein Layout 文字块 id：按主要文字语种选 Zh / En 前缀。"""
    if re.search(r"[\u3400-\u9fff\uf900-\ufaff]", str(text or "")):
        return "Zh_Text_"
    return "En_Text_"


def _reverse_to_flux_layout(result):
    """FLUX 3 Klein Layout Upsampler 官方单行训练格式：
    "<global caption citing <id>> [{"id","bbox","desc"}, ...]"
    bbox 为 0..1000 归一化、左上原点、[y_min,x_min,y_max,x_max]；文字原文带引号写在 desc 里。
    """
    W, H = _canvas_wh(result)
    caption = str(result.get("caption", "") or result.get("summary", "") or "").strip()
    caption = re.sub(r"\s+", " ", caption)
    rows, counters = [], {}
    for it in result.get("items", []):
        try:
            y0, x0, y1, x1 = _norm_box_1000(it.get("bbox", []), W, H)
        except (ValueError, TypeError):
            continue
        if (x1 - x0) < 1 or (y1 - y0) < 1:
            continue
        content = str(it.get("content", "") or "").strip()
        style = str(it.get("style", "") or "").strip()
        is_text = str(it.get("type", "")).lower() == "text"
        prefix = _flux_text_id(content) if is_text else (
            "character_" if str(it.get("type", "")).lower() == "character" else "object_"
        )
        counters[prefix] = counters.get(prefix, 0) + 1
        rid = "%s%d" % (prefix, counters[prefix])
        if is_text:
            quoted = '"%s"' % content.replace('"', '\\"')
            desc = ("%s reading %s" % (style, quoted)) if style else quoted
        else:
            desc = content
        rows.append({
            "id": rid,
            "bbox": [int(round(v)) for v in (y0, x0, y1, x1)],
            "desc": desc,
        })
    if not rows:
        return caption
    # 官方要求每个表 id 在全局 caption 中以 <id> 形式逐个引用；未出现则确定性地追加。
    missing = " ".join("<%s>" % r["id"] for r in rows if ("<%s>" % r["id"]) not in caption)
    if missing:
        caption = (caption + " " + missing).strip()
    return caption + " " + json.dumps(rows, ensure_ascii=False, separators=(",", ":"))


# --------------------------------------------------------------------------
# Node
# --------------------------------------------------------------------------

class HBoxReversePromptFromQwenVL:
    DESCRIPTION = (
        "框内内容反推：接 H_layoutBBox 的 boxes，人工画框定位后由 Qwen-VL 识别每个框里的内容"
        "（文字框逐字抄录+字体样式、物体/角色框写外观描述），并反推整体图像描述 caption；"
        "输出通用布局 JSON、MOSS 生图 JSON、Ideogram 4.6 布局 JSON、FLUX 3 Klein Layout 单行格式"
        "和整图 caption（画面类型+主体动作+背景+色调）。用 GGUF + mmproj 本地推理，不下载模型。"
    )
    CATEGORY = "⚙️ HXD/📝 Prompt"
    FUNCTION = "run"
    RETURN_TYPES = ("STRING", "STRING", "STRING", "STRING", "STRING", "STRING", "STRING", "INT", "INT")
    RETURN_NAMES = ("json", "moss_json", "flux3_json", "ideogram_json", "raw_output", "summary",
                    "caption", "width", "height")
    OUTPUT_TOOLTIPS = (
        "通用布局 JSON：{canvas,caption:整体图像描述,items:[{id,type,bbox:[x,y,w,h] 0..1,content,style?,color}]}。",
        "MOSS 生图格式 JSON：{summary.caption:整体描述,items:[label,caption(=字体样式),text(=原文),bbox yxyx 中心化绝对像素],bbox_coord_space,bbox_format}，直连 H_MossImageLayoutPrompt / MOSSImageLayoutPrompt。",
        "FLUX 3 Klein Layout 官方单行训练格式：全局 caption（含 <id> 引用）+ 空格 + [{id,bbox:[y_min,x_min,y_max,x_max] 0..1000,desc}]。",
        "Ideogram 4.6 布局 JSON：{aspect_ratio,high_level_description,compositional_deconstruction:{background,elements:[{type,bbox:[y1,x1,y2,x2] 0..1000,desc,text?}]}}，对应官方 text_to_image_v1。",
        "Qwen 原始回答（含思考块），便于调试。",
        "人类可读的回填结果摘要。",
        "整体图像描述 caption：一整句概括画面类型/主题、主体及其动作姿态、背景元素、整体色调氛围；"
        "可直接当整图反推词用。与 moss_json 的 summary.caption 同源。",
        "本次反推采用的画布宽（绝对像素）：显式 width>0 优先，否则取 image 真实宽，再否则 1024。",
        "本次反推采用的画布高（绝对像素）：显式 height>0 优先，否则取 image 真实高，再否则 1024。",
    )

    @classmethod
    def IS_CHANGED(cls, seed=0, seed_mode="固定", **kwargs):
        # 固定模式：seed 不变即命中缓存，不重复反推（boxes/image 变化仍会正常触发重跑）。
        # 随机模式：返回随机哨兵，强制每次运行。
        if seed_mode == "随机":
            return random.random()
        try:
            return max(0, min(0xFFFFFFFF, int(seed)))
        except (TypeError, ValueError):
            return 0

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "boxes": ("STRING", {"multiline": True, "default": "[]",
                                     "tooltip": "H_layoutBBox 的 boxes 输出直连（或手填同格式 JSON 数组）。"}),
            },
            "optional": {
                "image": ("IMAGE", {"tooltip": "要识别的原图；接 H_layoutBBox 的 background 上游即可。"}),
                "gguf_model": (_refresh_gguf_options(),
                               {"default": "Q35-4B-U-HauhauCS/Qwen3.5-4B-Uncensored-HauhauCS-Aggressive-Q6_K.gguf",
                                "tooltip": "本地 Qwen-VL GGUF（自动配对 mmproj，不下载）。"}),
                "output_lang": (REVERSE_LANG_MODES,
                                {"tooltip": "整体 caption 与物体/角色框的描述语言：auto 跟随图中文字语言 / 中文 / English。"
                                            "文字框始终逐字照抄原文，不受此选项影响。"}),
                "max_new_tokens": ("INT", {"default": 2048, "min": 256, "max": 8192, "step": 128,
                                           "tooltip": "每个框都要写描述，框多时可调大。"}),
                "temperature": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 2.0, "step": 0.05}),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffff}),
                "seed_mode": (["固定", "随机"], {"default": "固定",
                                                 "tooltip": "固定：seed 不变且输入不变时命中缓存、不重复反推；随机：每次都重新反推。"}),
                "keep_loaded": ("BOOLEAN", {"default": False,
                                            "tooltip": "把 GGUF 常驻显存，连续反推多框更快；默认关闭，每次释放。"}),
                "gguf_n_ctx": ("INT", {"default": 8192, "min": 2048, "max": 65536, "step": 1024,
                                       "tooltip": "llama.cpp 上下文窗口。"}),
                # 新 widget 必须追加在末尾：插在中间会让旧工作流 widgets_values 整体错位。
                "width": ("INT", {"default": 1024, "min": 0, "max": 16384, "step": 8,
                                  "tooltip": "画布宽（绝对像素），接 H_layoutBBox 的 width 口即可。"
                                             "默认 1024；设 0 则从 image 真实尺寸推导。"
                                             "MOSS bbox 是中心化绝对像素，尺寸不对会整框偏移。"}),
                "height": ("INT", {"default": 1024, "min": 0, "max": 16384, "step": 8,
                                   "tooltip": "画布高（绝对像素），接 H_layoutBBox 的 height 口即可。"
                                              "默认 1024；设 0 则从 image 真实尺寸推导。"}),
                # CLIP 口追加在末尾，不影响旧工作流 widgets_values 顺序。
                "CLIP模型": ("CLIP", {
                    "tooltip": (
                        "接核心 CLIPLoader（type 选 qwen_image / moss_image）加载的 CLIP，"
                        "逐框反推直接复用它、不再加载 GGUF+mmproj（白嫖生图链路的 CLIP）。"
                        "接图来自 image 口。接入后 gguf_model / keep_loaded / gguf_n_ctx / temperature 失效"
                        "（节点上会自动隐藏，不占面板高度）；max_new_tokens / seed / seed_mode / output_lang 仍生效。"
                        "不接则走原 GGUF+mmproj 快链。"
                    ),
                }),
                # 共享引擎口追加在末尾，不影响旧工作流 widgets_values 顺序。
                "共享引擎": ("H_QWEN_ENGINE", {
                    "tooltip": (
                        "接「H_Qwen 共享引擎加载器」的输出：复用已加载的 llama.cpp 引擎，"
                        "多个节点共用同一份模型、不再各自加载/卸载。接入后 gguf_model / keep_loaded / "
                        "gguf_n_ctx 失效（CLIP模型 仍优先）；引擎被卸载会明确报错，需重跑加载器。"
                    ),
                }),
                # 遮蔽框外追加在末尾，不影响旧工作流 widgets_values 顺序。
                "遮蔽框外": ("BOOLEAN", {"default": True,
                                      "tooltip": (
                                          "开启（默认）：把编号框以外的像素高斯模糊再送模型，框外文字（角落 logo/"
                                          "水印/未画框的标题）糊到不可读，杜绝被抄进框条目；相比纯灰涂满，模糊保留"
                                          "整体构图与色块，小字框仍有上下文、不易瞎猜重复词。整图 caption 仍用未遮蔽的"
                                          "完整图单独生成，不受影响。关闭：退回 v0.7.2 单阶段行为（整图直接反推）。"
                                          "注意：只模糊框外，框内像素不变；若目标文字本就落在你画的框内，此开关无效。"
                                      ),
                }),
                # 送模放大追加在末尾，不影响旧工作流 widgets_values 顺序。
                "送模最长边": ("INT", {"default": 1536, "min": 0, "max": 4096, "step": 64,
                                    "tooltip": (
                                        "送模型前按比例放大图像到该最长边（只放不缩，LANCZOS）。默认 1536："
                                        "小字在小图上模型认不出，放大后逐字转录更准。0=关闭放大。\n"
                                        "只影响送模型的像素，不改 width/height（bbox 还原基准）——输出框坐标不变，"
                                        "与宽高入参零冲突。已经 ≥ 该值的图跳过，不会缩小变慢。"
                                    ),
                }),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    def run(self, boxes, image=None, gguf_model=None, output_lang=REVERSE_LANG_AUTO,
            max_new_tokens=2048, temperature=0.0, seed=0, seed_mode="固定",
            keep_loaded=False, gguf_n_ctx=8192, width=1024, height=1024, CLIP模型=None,
            共享引擎=None, 遮蔽框外=True, 送模最长边=1536, unique_id=None):
        mask_on = bool(遮蔽框外)
        def _pos_int(v):
            try:
                n = int(v)
            except (TypeError, ValueError):
                return 0
            return n if n > 0 else 0

        if seed_mode == "随机":
            seed = random.randint(0, 0xffffffff)
        parsed = _parse_boxes_json(boxes)
        if not parsed:
            W, H = _pos_int(width) or 1024, _pos_int(height) or 1024
            canvas = "%d:%d" % (W, H)
            empty = json.dumps({"canvas": canvas, "caption": "", "items": []}, ensure_ascii=False)
            blank = {"canvas": canvas, "caption": "", "items": []}
            emit_dimensions(unique_id, W, H)
            return (empty, _reverse_to_moss_layout(blank), _reverse_to_flux_layout(blank),
                    _reverse_to_ideogram_layout(blank), "", "No valid boxes found in input.", "", W, H)

        # 画布尺寸真相：显式 width/height(>0) 优先 → image 真实尺寸 → 1024 兜底。
        # boxes 是 0..1 比例、与尺寸无关，故显式尺寸无需 resize image；只决定
        # blank canvas 与 MOSS 中心化绝对像素 bbox 的还原基准。
        pil = None
        if image is not None:
            try:
                pil = _tensor_to_pil(image).convert("RGB")
            except Exception:
                pil = None
        img_w, img_h = pil.size if pil is not None else (0, 0)
        W = _pos_int(width) or img_w or 1024
        H = _pos_int(height) or img_h or 1024
        if pil is None:
            pil = Image.new("RGB", (W, H), (245, 245, 245))

        # 送模放大（v0.7.6）：只放大"送模型的像素"，不动 W/H（bbox 还原基准）。
        # 小字在小图上占 patch 太少、模型认不出；放大后逐字转录更准。
        # 只放不缩：最长边已 ≥ 目标则跳过；0=关闭。LANCZOS 保细节。
        # 归一化 bbox(0..1) 与尺寸无关，故放大不影响画框/遮蔽/输出坐标——与 width/height 零冲突。
        target_side = _pos_int(送模最长边)
        if target_side > 0:
            longest = max(pil.size)
            if 0 < longest < target_side:
                scale = float(target_side) / longest
                new_size = (max(1, int(round(pil.width * scale))),
                            max(1, int(round(pil.height * scale))))
                pil = pil.resize(new_size, Image.LANCZOS)

        spec_lines = []
        for b in parsed:
            note = b["hint_desc"] or b["hint_text"]
            pos = _box_position_hint(b["bbox"])
            spec_lines.append("- id %d, type %s%s%s" %
                              (b["id"], b["type"],
                               (', position: %s' % pos) if pos else "",
                               (', note: "%s"' % note) if note else ""))
        prompt = _REVERSE_PROMPT % (_reverse_lang_clause(output_lang), "\n".join(spec_lines))

        marked = _draw_numbered_boxes(pil.copy(), parsed)

        def _call(pil_in, prompt_in, keep_cache=False):
            """Single engine dispatch, reused by both stages. Priority: CLIP > 共享引擎 > GGUF.
            keep_cache=True keeps the built-in GGUF loaded across the two stages so the
            model is loaded once, not twice (shared engine / CLIP already reuse by design)."""
            if CLIP模型 is not None:
                # 复用生图链路已加载的 CLIP：把画好编号框的图送进 clip.tokenize(images=...)。
                # _clip_text 约定 [H,W,C]（内部 unsqueeze 成 [1,H,W,C]），0-1 浮点；
                # 与 Optimizer 的 collect_images 送图形态一致。延迟 import 避免导入环。
                try:
                    from .h_qwen_prompt_optimizer import _clip_text
                    arr = np.asarray(pil_in.convert("RGB"), dtype=np.float32) / 255.0
                    marked_tensor = torch.from_numpy(arr)
                    return _clip_text(
                        CLIP模型, system_prompt="", prompt_input=prompt_in,
                        images=[marked_tensor], seed=int(seed),
                        max_length=max_new_tokens,
                    )
                except Exception as exc:
                    return "CLIP_ERROR: %s" % exc
            if 共享引擎 is not None:
                # 复用共享引擎池里的 llama.cpp 实例：不再加载/卸载，多节点共用一份。
                try:
                    from .qwen_engine import generate as _shared_generate
                    return _shared_generate(
                        共享引擎, pil=pil_in, prompt=prompt_in,
                        max_new_tokens=max_new_tokens, temperature=temperature, seed=int(seed),
                    )
                except Exception as exc:
                    return "SHARED_ENGINE_ERROR: %s" % exc
            if gguf_model and gguf_model != GGUF_NONE and gguf_model in _GGUF_PATHS:
                return _generate_with_gguf(_GGUF_PATHS[gguf_model], pil_in, prompt_in,
                                           max_new_tokens, temperature, seed,
                                           keep_loaded or keep_cache, gguf_n_ctx)
            return "NO_MODEL: no GGUF model selected; returning box skeleton with empty content."

        # 两阶段 grounding：整图 caption 用未遮蔽的画框图生成（保住全景描述），
        # 逐框 items 用遮蔽图生成（框外涂灰，模型读不到框外文字，杜绝抄进框）。
        # 关闭遮蔽则退回单阶段：一次调用整图直接反推（v0.7.2 行为）。
        raw_caption, raw = "", ""
        if mask_on:
            masked_base = _mask_outside_boxes(pil, parsed)          # 框外涂灰，框内像素不变
            marked_masked = _draw_numbered_boxes(masked_base, parsed)  # 灰底上重画编号框
            raw_caption = _call(marked, prompt, keep_cache=True)    # 阶段1：完整图 → caption（GGUF 保留缓存）
            raw = _call(marked_masked, prompt)                      # 阶段2：遮蔽图 → items（复用缓存，按 keep_loaded 清理）
        else:
            raw = _call(marked, prompt)

        data = _extract_json(raw) if raw else None
        by_id, style_by_id = {}, {}      # 阶段2（遮蔽图）：text 框逐字转录专用
        full_by_id = {}                  # 阶段1（完整图）：object 框描述 / caption 专用
        qwen_caption = ""
        # 两阶段分流（v0.7.5）：两张图各有强项，按框类型各取所需，不新增调用。
        #   阶段1 完整图 → caption + object 框（模糊图易把物体误判成 "no text"）
        #   阶段2 遮蔽图 → text 框（放大后小字清晰、框外 YOUR LOGO 物理不可读）
        if mask_on and raw_caption:
            cap_data = _extract_json(raw_caption)
            if isinstance(cap_data, dict):
                qwen_caption = str(cap_data.get("caption", "") or cap_data.get("summary", "") or "").strip()
                cap_items = cap_data.get("items", [])
                for it in cap_items if isinstance(cap_items, list) else []:
                    if isinstance(it, dict):
                        try:
                            iid = int(it.get("id"))
                        except (ValueError, TypeError):
                            continue
                        full_by_id[iid] = str(it.get("content", "") or "")
        if isinstance(data, dict):
            items = data.get("items", [])
            if not qwen_caption:
                # 单阶段回退 / 阶段1 未给出 caption：用 items 那次的 caption 兜底
                qwen_caption = str(data.get("caption", "") or data.get("summary", "") or "").strip()
        elif isinstance(data, list):
            items = data
        else:
            items = []
        for it in items if isinstance(items, list) else []:
            if isinstance(it, dict):
                try:
                    iid = int(it.get("id"))
                except (ValueError, TypeError):
                    continue
                by_id[iid] = str(it.get("content", "") or "")
                style_by_id[iid] = str(it.get("style", "") or "").strip()

        out_items = []
        for b in parsed:
            iid = b["id"]
            if mask_on and b["type"] != "text":
                # object/character：完整图描述优先；仅当阶段1 缺该 id 时才退回阶段2。
                content = full_by_id.get(iid, "") or by_id.get(iid, "")
            else:
                # text：只用阶段2（遮蔽图）的逐字转录。绝不回退阶段1 ——
                # 阶段1 完整图会把框外 YOUR LOGO 抄进框内（原始 bug）。
                content = by_id.get(iid, "")
            entry = {
                "id": iid,
                "type": b["type"],
                "bbox": b["bbox"],
                "content": content,
                "color": b["color"],
            }
            if b["type"] == "text":
                entry["style"] = style_by_id.get(iid, "")
            out_items.append(entry)
        # Whole-image caption is the dedicated 5th output. If the model omitted it,
        # fall back to the first described box so the port is never silently empty.
        caption_out = qwen_caption
        caption_note = ""
        if not caption_out:
            for it in out_items:
                if it["content"]:
                    caption_out = it["content"]
                    caption_note = " | caption: fallback to first described box"
                    break
        result = {"canvas": "%d:%d" % (W, H), "caption": caption_out, "items": out_items}
        out_json = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        moss_json = _reverse_to_moss_layout(result)
        filled = sum(1 for it in out_items if it["content"])
        summary = ("Filled %d/%d boxes. canvas=%dx%d%s%s%s%s" %
                   (filled, len(out_items), W, H,
                    " | overall caption from model" if qwen_caption else "",
                    caption_note,
                    " | model not selected" if raw.startswith("NO_MODEL") else "",
                    " | 2-stage: caption/object=full, text=outside-masked" if mask_on else ""))
        emit_dimensions(unique_id, W, H)
        return (out_json, moss_json, _reverse_to_flux_layout(result),
                _reverse_to_ideogram_layout(result), raw, summary, caption_out, W, H)


NODE_CLASS_MAPPINGS = {"HBoxReversePromptFromQwenVL": HBoxReversePromptFromQwenVL}
NODE_DISPLAY_NAME_MAPPINGS = {"HBoxReversePromptFromQwenVL": "H_Box Reverse Prompt (Qwen-VL)"}
