"""H_layoutBBox 的纯函数层：状态解析、boxes 载荷、标注预览。

从 ComfyUI-Pixaroma 的 _layout_boxes_helpers.py 移植其经过验证的部分
（parse_state 的健壮 rails、render_preview 的标注绘制），改为本项目的
boxes 输出（供提示词拼装），去掉 FLUX.3 elements 那套。

纯 Python + Pillow + numpy，不 import torch / ComfyUI，离线可测。
MIT 衍生声明见 licenses/ComfyUI-Pixaroma-LICENSE.txt。
"""

import json
import math
import re

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFont

# 与 web/hxd_layout_bbox.js 的常量必须一致。/prompt 未鉴权，hidden 状态不可信：
# 每个列表、字符串都先限额再遍历。
MAX_BOXES = 64
MAX_DESC = 2000
MAX_TEXT = 500

# 框类型对齐 MOSS 官方 label 语义（object / character / text），与前端 TYPES 一致。
TYPES = ("object", "character", "text")
DEFAULT_TYPE = "object"


def parse_type(v):
    return v if v in TYPES else DEFAULT_TYPE


def element_type(box):
    """官方 element.type：text 框 -> "text"，其余 -> "obj"（character 归 obj）。"""
    return "text" if box.get("type") == "text" else "obj"


# 框 N 取 COLORS[(N-1) % 8]，必须与 web/hxd_layout_bbox.js 的 COLORS 一致。
COLORS = (
    (255, 72, 72),     # red
    (56, 132, 255),    # blue
    (34, 197, 94),     # green
    (168, 85, 247),    # purple
    (250, 204, 21),    # yellow
    (6, 182, 212),     # cyan
    (236, 72, 153),    # pink
    (249, 115, 22),    # orange
)

PREVIEW_LONG_EDGE = 1024   # 与前端预览同一上限
BG_DIM = 0.6               # 背景压暗，让框和文字读得清
EMPTY_RGB = (38, 38, 38)
MAX_COORD = 1e6            # 远超 0..1 画布，x1000 仍不会溢出


def color_of(index):
    return COLORS[index % len(COLORS)]


_HEX6 = re.compile(r"^#[0-9a-fA-F]{6}$")


def parse_color(v):
    """每框自选色 "#RRGGBB" -> 小写 hex；空 / 非法一律返回 ""（自动色），不抛异常。"""
    if not isinstance(v, str):
        return ""
    s = v.strip()
    return s.lower() if _HEX6.match(s) else ""


def hex_rgb(hex_color):
    """小写 hex -> (r, g, b)；无效返回 None。"""
    h = parse_color(hex_color)
    if not h:
        return None
    return (int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16))


def box_color(box, index):
    """框 N 的实际颜色：自选色优先，否则回退 COLORS[N % 8]。"""
    return hex_rgb(box.get("color")) or color_of(index)


def _num(v):
    """有限 float 且在 MAX_COORD 内才接受；bool / None 一律拒绝。"""
    if isinstance(v, bool) or v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return f if math.isfinite(f) and abs(f) <= MAX_COORD else None


def _text(v, cap):
    return v[:cap].strip() if isinstance(v, str) else ""


def parse_state(raw):
    """hidden LayoutState（str / bytes / dict / None）-> {"boxes": [...]}。

    永不抛异常：读不懂的东西一律丢弃。坐标原样保留（不在这一步 clamp），
    _norm_fraction / render_preview 各自 clamp，先 clamp 会挪动越界的框。
    None 兜底是 1.59 铁律：验证阶段 hidden 取不到值会被传 None。
    """
    data = raw
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = bytes(raw).decode("utf-8", "ignore")
        except Exception:
            return {"boxes": []}
    if isinstance(raw, str):
        try:
            data = json.loads(raw) if raw.strip() else {}
        except (ValueError, TypeError, RecursionError):
            data = {}
    if not isinstance(data, dict):
        data = {}
    items = data.get("boxes")
    boxes = []
    if isinstance(items, list):
        for b in items[:MAX_BOXES]:
            if not isinstance(b, dict):
                continue
            x, y, w, h = (_num(b.get(k)) for k in ("x", "y", "w", "h"))
            if None in (x, y, w, h):
                continue
            boxes.append({
                "x": x, "y": y, "w": w, "h": h,
                "type": parse_type(b.get("type")),
                "desc": _text(b.get("desc"), MAX_DESC),
                "text": _text(b.get("text"), MAX_TEXT),
                "color": parse_color(b.get("color")),
            })
    return {"boxes": boxes}


# ---- 连线输入 JSON → boxes（与 web/hxd_layout_bbox.js 内联的 jsonToBoxes 语义对齐）----
_IMPORT_KEYS = ("boxes", "elements", "layout", "layoutBoxes", "layout_boxes", "regions", "items")


def _imp_first(obj, keys):
    for k in keys:
        if k in obj and obj[k] is not None:
            return obj[k]
    return None


def _coord_unit(values):
    """所有 |v|<=1.5 视作 0..1 比例，否则视作 0..1000 网格（官方 bbox 单位）。"""
    for v in values:
        n = _num(v)
        if n is not None and abs(n) > 1.5:
            return 1000.0
    return 1.0


def _rect_from_bbox(b, unit):
    """官方 bbox=[y0,x0,y1,x1]。返回 0..1 的 [x,y,w,h] 或 None。"""
    if not isinstance(b, (list, tuple)) or len(b) < 4:
        return None
    y0, x0, y1, x1 = (_num(b[i]) for i in range(4))
    if None in (y0, x0, y1, x1):
        return None
    k = 1.0 / unit
    return [x0 * k, y0 * k, (x1 - x0) * k, (y1 - y0) * k]


def _rect_from_xywh(o, unit):
    x = _num(_imp_first(o, ("x", "left")))
    y = _num(_imp_first(o, ("y", "top")))
    w = _num(_imp_first(o, ("w", "width")))
    h = _num(_imp_first(o, ("h", "height")))
    if None in (x, y, w, h):
        return None
    k = 1.0 / unit
    return [x * k, y * k, w * k, h * k]


def _decentral(v, size):
    """中心化像素 -> 0..1：官方存 px - size//2，原点在画布中心。"""
    return (v + size / 2.0) / size


def _rect_from_centralized(item, fmt, cw, ch):
    """MOSSImageLayoutPrompt 的 abs_centralized 像素坐标 -> 0..1 [x,y,w,h]。

    fmt=yxyx（默认）时 bbox=[y0,x0,y1,x1]；xyxy 时 [x0,y0,x1,y1]。
    值可为负（画布中心左侧/上方），先加半画布再除画布尺寸。
    """
    b = item.get("bbox")
    if isinstance(b, (list, tuple)) and len(b) >= 4:
        a, bb, c, d = (_num(b[i]) for i in range(4))
        if None in (a, bb, c, d):
            return None
        if fmt in ("xyxy", "xyxy_pixel"):
            x0, y0, x1, y1 = a, bb, c, d
        else:
            y0, x0, y1, x1 = a, bb, c, d
        x0, x1 = _decentral(x0, cw), _decentral(x1, cw)
        y0, y1 = _decentral(y0, ch), _decentral(y1, ch)
        return [x0, y0, x1 - x0, y1 - y0]
    # 少见：中心化的 x/y/w/h（x/y 是中心偏移，w/h 是尺寸）。
    x = _num(_imp_first(item, ("x", "left")))
    y = _num(_imp_first(item, ("y", "top")))
    w = _num(_imp_first(item, ("w", "width")))
    h = _num(_imp_first(item, ("h", "height")))
    if None in (x, y, w, h):
        return None
    return [_decentral(x - w / 2.0, cw), _decentral(y - h / 2.0, ch), w / cw, h / ch]


def json_to_boxes(raw, max_boxes=MAX_BOXES, img_w=None, img_h=None):
    """连线输入（str / dict / list / None）→ {"boxes": [...], "warnings": [...]}。

    全格式兼容：官方 element（bbox 0..1000）、本节点 boxes（x/y/w/h 0..1）、
    MOSSImageLayoutPrompt 输出（abs_centralized 中心化像素 + yxyx）、
    {boxes|elements|layout|layoutBoxes|layout_boxes|regions|items:[...]} 包装。
    img_w/img_h 为生成时画布尺寸（还原中心化坐标用），缺省 1024。
    输出字段与 parse_state 一致，可直接喂 build_boxes / build_elements / render_preview。
    1.59 铁律：永不抛异常，脏输入返回空 boxes + warnings，由前端提示。
    """
    warnings = []
    data = raw
    if isinstance(data, (bytes, bytearray)):
        try:
            data = bytes(data).decode("utf-8", "ignore")
        except Exception:
            return {"boxes": [], "warnings": ["输入解码失败"]}
    if isinstance(data, str):
        try:
            data = json.loads(data) if data.strip() else []
        except (ValueError, TypeError, RecursionError):
            return {"boxes": [], "warnings": ["JSON 解析失败：不是合法的 JSON 文本"]}
    # MOSSImageLayoutPrompt 输出带元信息：{summary,items,bbox_coord_space,bbox_format}。
    # 必须在提取数组前读标志，否则 abs_centralized 像素会被当 0..1000 缩到角落。
    coord_space = data.get("bbox_coord_space", "").lower() if isinstance(data, dict) and isinstance(data.get("bbox_coord_space"), str) else ""
    bbox_fmt = data.get("bbox_format", "").lower() if isinstance(data, dict) and isinstance(data.get("bbox_format"), str) else ""
    centralized = coord_space == "abs_centralized"
    cw = _num(img_w) or 1024.0
    ch = _num(img_h) or 1024.0
    if isinstance(data, dict):
        key = next((k for k in _IMPORT_KEYS if isinstance(data.get(k), list)), None)
        cd = data.get("compositional_deconstruction") if key is None else None
        if isinstance(cd, dict):
            # Ideogram 4.6 text_to_image_v1 的框在 compositional_deconstruction.elements 内；
            # 仅当既有白名单未命中时才解包，MOSS 等格式完全走原路径。
            cd_key = next((k for k in _IMPORT_KEYS if isinstance(cd.get(k), list)), None)
            data = cd[cd_key] if cd_key is not None else cd
        else:
            data = data[key] if key else []
    if not isinstance(data, list):
        return {"boxes": [], "warnings": ["未找到框数组（期望数组或 boxes/elements/layout 字段）"]}

    cap = max_boxes if isinstance(max_boxes, int) and max_boxes > 0 else MAX_BOXES
    boxes = []
    for item in data[:cap + 1]:
        if len(boxes) >= cap:
            warnings.append("框数超过上限 %d，已截断" % cap)
            break
        if not isinstance(item, dict):
            continue
        if centralized:
            rect = _rect_from_centralized(item, bbox_fmt, cw, ch)
        elif isinstance(item.get("bbox"), (list, tuple)):
            unit = _coord_unit(item["bbox"])
            rect = _rect_from_bbox(item["bbox"], unit)
        else:
            unit = _coord_unit([_imp_first(item, ("x", "left")), _imp_first(item, ("y", "top")),
                                _imp_first(item, ("w", "width")), _imp_first(item, ("h", "height"))])
            rect = _rect_from_xywh(item, unit)
        if not rect:
            continue
        nx, ny, nw, nh = _norm_fraction({"x": rect[0], "y": rect[1], "w": rect[2], "h": rect[3]})
        if nw <= 0 or nh <= 0:
            continue

        raw_type = item.get("type").lower() if isinstance(item.get("type"), str) else ""
        label = item.get("label").lower() if isinstance(item.get("label"), str) else ""
        btype = "object"
        if raw_type == "text" or label == "text":
            btype = "text"
        elif raw_type == "character" or label == "character":
            btype = "character"

        color = ""
        cp = item.get("color_palette") or item.get("palette")
        if isinstance(cp, (list, tuple)):
            for c in cp:
                color = parse_color(c)
                if color:
                    break
        if not color:
            color = parse_color(_imp_first(item, ("color", "fill")))

        boxes.append({
            "x": nx, "y": ny, "w": nw, "h": nh, "type": btype,
            "desc": _text(_imp_first(item, ("desc", "description", "caption")), MAX_DESC),
            "text": _text(_imp_first(item, ("text", "content")), MAX_TEXT),
            "color": color,
        })
    if not boxes and not warnings:
        warnings.append("没有识别到有效的框（需 bbox 或 x/y/w/h）")
    return {"boxes": boxes, "warnings": warnings}


def _norm_fraction(box):
    """归一化到 0..1 且宽高为正；反向拖拽（负 w/h）在此翻正。"""
    x, y = box.get("x", 0.0), box.get("y", 0.0)
    w, h = box.get("w", 0.0), box.get("h", 0.0)
    x0, x1 = sorted((x, x + w))
    y0, y1 = sorted((y, y + h))
    x0, x1 = max(0.0, min(1.0, x0)), max(0.0, min(1.0, x1))
    y0, y1 = max(0.0, min(1.0, y0)), max(0.0, min(1.0, y1))
    return [x0, y0, x1 - x0, y1 - y0]


def build_boxes(boxes):
    """节点 boxes 输出：一个 JSON-ready 的 list，每项一框。

    id 从 1 开始（预览徽章上的号）、tag 供提示词直接引用（<obj_1>）、
    x/y/w/h 是画布比例 0..1（配合 width/height 换像素）。
    type 是 MOSS label（object/character/text）、text 是文字框标注文字、
    color 是该框的自选色（"#rrggbb"）或 ""（自动配色）。
    """
    out = []
    for i, box in enumerate(boxes):
        x, y, w, h = _norm_fraction(box)
        # 浮点脏尾（0.4-0.0=0.3999...）在提示词里没有意义，round 到 6 位。
        x, y, w, h = (round(v, 6) for v in (x, y, w, h))
        item = {
            "id": i + 1,
            "tag": "<obj_%d>" % (i + 1),
            "x": x, "y": y, "w": w, "h": h,
            "cx": round(x + w / 2.0, 6), "cy": round(y + h / 2.0, 6),
            "type": parse_type(box.get("type")),
            "desc": box.get("desc", ""),
            "color": parse_color(box.get("color")),
        }
        if item["type"] == "text":
            item["text"] = box.get("text", "")
        out.append(item)
    return out


def boxes_to_json(boxes):
    return json.dumps(boxes, ensure_ascii=False, separators=(",", ":"))


# ── 官方 MOSS element（直连 MOSSImageLayoutPrompt.element） ───────────────

def _grid(value):
    """0..1 比例 -> 0..1000 网格整数，clamp 后取整（官方 bbox 单位）。"""
    return max(0, min(1000, round(float(value) * 1000)))


def build_elements(boxes):
    """转成官方 CreateBoundingBoxes.build_elements 同款 element 数组。

    字段与 comfy_extras/nodes_bounding_boxes.py::build_elements 逐字一致：
      {type: "obj"|"text", bbox: [ymin, xmin, ymax, xmax] (0..1000),
       text: <仅 text 框>, desc: "...", color_palette: [...](可选)}
    角色（character）在官方里靠 character_boxes 序号标记，element.type 仍是 "obj"；
    本节点额外带 label="character" 供识别，不影响官方消费。
    """
    elements = []
    for box in boxes:
        if not isinstance(box, dict):
            continue
        x, y, w, h = _norm_fraction(box)
        etype = element_type(box)
        element = {"type": etype, "bbox": [_grid(y), _grid(x), _grid(y + h), _grid(x + w)]}
        if etype == "text":
            element["text"] = _text(box.get("text"), MAX_TEXT)
        element["desc"] = _text(box.get("desc"), MAX_DESC)
        # 自选色作为 color_palette 交给下游（官方 palette 是颜色列表）。
        color = parse_color(box.get("color"))
        if color:
            element["color_palette"] = [color]
        # 角色标记：官方 element 无此字段，但塞进去不影响其执行，供本项目识别。
        if parse_type(box.get("type")) == "character":
            element["label"] = "character"
        elements.append(element)
    return elements


def character_indices(boxes):
    """角色框的 1-based 序号串（"1, 3"），接官方 character_boxes 输入。"""
    return ", ".join(str(i + 1) for i, box in enumerate(boxes)
                     if isinstance(box, dict) and parse_type(box.get("type")) == "character")


# ── 标注预览图 ────────────────────────────────────────────────────────────

def _font(path, size, weight):
    """Inter 可变字体按名字设轴；失败回退 Pillow 自带字体。"""
    try:
        f = ImageFont.truetype(path, size=int(size))
    except Exception:
        try:
            return ImageFont.load_default(int(size))
        except Exception:
            return ImageFont.load_default()
    try:
        values = []
        for axis in f.get_variation_axes():
            name = axis.get("name", b"")
            name = (name.decode("utf-8", "ignore") if isinstance(name, bytes) else str(name)).lower()
            if name.startswith("weight"):
                want = weight
            elif name.startswith("optical"):
                want = int(size)
            else:
                want = axis.get("default", axis["minimum"])
            values.append(max(axis["minimum"], min(axis["maximum"], want)))
        if values:
            f.set_variation_by_axes(values)
    except Exception:
        pass
    return f


def preview_size(width, height, bg_size=None):
    """预览像素尺寸：跟随背景图（或画布）比例，长边不超过 PREVIEW_LONG_EDGE。"""
    w, h = bg_size if bg_size else (int(width), int(height))
    w, h = max(1, int(w)), max(1, int(h))
    scale = min(1.0, PREVIEW_LONG_EDGE / max(w, h))
    return max(1, round(w * scale)), max(1, round(h * scale))


def _wrap(draw, text, font, max_w):
    lines = []
    for para in text.split("\n"):
        line = ""
        for word in para.split():
            test = word if not line else line + " " + word
            if line and draw.textlength(test, font=font) > max_w:
                lines.append(line)
                line = word
            else:
                line = test
        if line:
            lines.append(line)
    return lines


def render_preview(boxes, width, height, bg=None, font_path=None):
    """把框画在背景（或暗底）上，编号徽章 + 描述文字。返回 HxWx3 uint8。"""
    bg_size = (bg.shape[1], bg.shape[0]) if bg is not None else None
    rw, rh = preview_size(width, height, bg_size)
    if bg is not None:
        base = Image.fromarray(bg, "RGB").resize((rw, rh), Image.LANCZOS)
        base = ImageEnhance.Brightness(base).enhance(BG_DIM).convert("RGBA")
    else:
        base = Image.new("RGBA", (rw, rh), EMPTY_RGB + (255,))

    overlay = Image.new("RGBA", (rw, rh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    short = min(rw, rh)
    lw = max(2, round(max(rw, rh) / 400))
    fs = max(11, round(short / 34))
    badge_font = _font(font_path, fs, 700)
    label_font = _font(font_path, fs, 600)

    for i, box in enumerate(boxes):
        r, g, b = box_color(box, i)
        btype = parse_type(box.get("type"))
        x0, y0, x1, y1 = _norm_fraction(box)
        x0, x1 = rw * x0, rw * (x0 + x1)
        y0, y1 = rh * y0, rh * (y0 + y1)
        x0, x1 = max(0, min(rw - 1, round(x0))), max(0, min(rw - 1, round(x1)))
        y0, y1 = max(0, min(rh - 1, round(y0))), max(0, min(rh - 1, round(y1)))
        draw.rectangle([x0, y0, x1, y1], fill=(r, g, b, 46), outline=(r, g, b, 255), width=lw)
        # character 框加内描边，与前端一致。
        if btype == "character":
            pad = lw + 2
            if x1 - x0 > pad * 2 and y1 - y0 > pad * 2:
                draw.rectangle([x0 + pad, y0 + pad, x1 - pad, y1 - pad],
                               outline=(r, g, b, 220), width=max(1, lw // 2))

        tag = str(i + 1)
        tw = draw.textlength(tag, font=badge_font)
        bw = max(fs + 8, round(tw) + 12)
        bh = fs + 8
        draw.rectangle([x0, y0, x0 + bw, y0 + bh], fill=(r, g, b, 255))
        dark = (0.299 * r + 0.587 * g + 0.114 * b) > 150
        draw.text((x0 + bw / 2, y0 + bh / 2), tag,
                  fill=(17, 17, 17, 255) if dark else (255, 255, 255, 255),
                  font=badge_font, anchor="mm")
        if btype != "object":
            draw.text((x0 + bw + 4, y0 + bh / 2), "文" if btype == "text" else "角",
                      fill=(r, g, b, 255), font=badge_font, anchor="lm")

        # 文字框：居中画要标注的文字（官方 text 字段）。
        txt = _text(box.get("text"), MAX_TEXT)
        if btype == "text" and txt and (x1 - x0) > fs * 2 and (y1 - y0) > fs + 8:
            tfs = max(fs, min(round((y1 - y0) / 3), 4 * fs))
            tfont = _font(font_path, tfs, 700)
            mid_x, mid_y = (x0 + x1) / 2, (y0 + y1) / 2
            draw.text((mid_x, mid_y), txt, fill=(255, 255, 255, 255), font=tfont,
                      anchor="mm", stroke_width=max(1, tfs // 8), stroke_fill=(0, 0, 0, 235))

        label = box.get("desc", "")
        if label and (x1 - x0) > 3 * fs:
            ty = y0 + bh + 4
            line_h = fs + 3
            for line in _wrap(draw, label, label_font, x1 - x0 - 10):
                if ty + line_h > y1:
                    break
                draw.text((x0 + 6, ty), line, fill=(255, 255, 255, 255), font=label_font,
                          stroke_width=max(1, fs // 8), stroke_fill=(0, 0, 0, 220))
                ty += line_h

    return np.asarray(Image.alpha_composite(base, overlay).convert("RGB"), dtype=np.uint8)
