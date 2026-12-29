"""Sketch Pixaroma - every decision the node makes, in one pure module.

No torch and no ComfyUI import: plain Python + Pillow + numpy, so all of it is
testable without a GPU.

The browser MIRRORS parts of this and the two must never drift
(js/sketch/core.mjs + js/sketch/draw.mjs):
  - COLORS, WIDTHS and the geometry constants below,
  - build_prompt, including the left/right wording for repeated marks,
  - the freehand curve (smooth_path) and the arrow head (arrow_geometry).
Whether a freehand stroke is a CLOSED loop is decided once, in the browser,
when the stroke is drawn, and stored on the mark ("closed"). Python trusts that
flag, so it can never judge the same stroke differently from what the user saw.

Coordinates arrive normalised: x as a fraction of the picture's width, y of its
height. Line width is a fraction of the picture's LONG side, so a mark looks the
same on a 512 and on a 4K picture.
"""

import json
import math
import re
from functools import lru_cache

import numpy as np
from PIL import Image, ImageDraw, ImageFont

try:
    from .bezier_path import curve_geometry, parse_curve, sample_bezier_with_feather, has_feather
except ImportError:  # standalone import via importlib.util.spec_from_file_location
    import os
    import sys
    _here = os.path.dirname(os.path.abspath(__file__))
    if _here not in sys.path:
        sys.path.insert(0, _here)
    from bezier_path import curve_geometry, parse_curve, sample_bezier_with_feather, has_feather

# name -> RGB. The NAME is what the prompt says, so it must be a word an edit
# model understands. MUST match js/sketch/core.mjs.
COLORS = {
    "red": (255, 43, 43),
    "blue": (43, 123, 255),
    "green": (22, 195, 90),
    "purple": (160, 70, 255),
    "yellow": (255, 210, 26),
    "white": (255, 255, 255),
    "black": (17, 17, 17),
}
# line width as a fraction of the picture's long side. MUST match core.mjs.
WIDTHS = {"S": 0.003, "M": 0.010, "L": 0.016, "XL": 0.030}
# continuous stroke width (fraction of the picture's long side), overrides w when present.
STROKE_MIN = 0.001
STROKE_MAX = 0.05
TYPES = ("box", "ellipse", "pen", "arrow", "text", "roto")

# Hard rails. /prompt is unauthenticated, so the hidden state is untrusted
# input: every list is capped before it is walked.
MAX_MARKS = 64
MAX_POINTS = 4000
MAX_TEXT = 60
MAX_NOTE = 400

MIN_LINE_PX = 2.0
TEXT_SCALE = 5.2      # text height = line width x this
TEXT_BASELINE = 0.35  # the click is the text's vertical middle: baseline = y + size x this
HEAD_SCALE = 4.2      # arrow head length = line width x this
HEAD_HALF = 0.45      # arrow head half-angle, radians
HEAD_MIN = 6.0        # px
PAD = 2.0             # px of slack around every mark's box, for anti-aliasing
ROTO_AA = 16          # roto mask 超采样倍率上限：16× BOX 覆盖率降到 1/256 步进（≈1/255 连续灰度）
ROTO_AA_BUDGET = 160_000_000  # 单 tile 高分辨率像素预算：大尺寸 roto 自动降倍率，防止内存爆掉

REMOVE_LINE = "Remove all the colored marks and keep everything else the same."

# Supersampling budget for the anti-aliased edges: the coverage layer of one
# mark may hold at most this many pixels at the raised resolution (8-bit, so
# 48 MB), which caps a full-frame box on an 8K picture without refusing it.
_SS_BUDGET = 48_000_000


# ── reading the hidden state ────────────────────────────────────────────────
def _num(v):
    if isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _point(p):
    if not isinstance(p, (list, tuple)) or len(p) < 2:
        return None
    x, y = _num(p[0]), _num(p[1])
    if x is None or y is None:
        return None
    return (min(1.0, max(0.0, x)), min(1.0, max(0.0, y)))


# The browser's whitespace set (ECMAScript WhiteSpace + LineTerminator), copied
# from _prompt_each_helpers._JS_WS where it was verified code point by code
# point against V8. Python's own str.split() uses a DIFFERENT set (it adds
# U+001C..U+001F and U+0085, and leaves out U+FEFF), so splitting with it would
# let the prompt Python writes differ from the preview the node shows.
# Written as escapes: this file stays pure ASCII (convention #25).
_JS_WS = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_WS_RUN = re.compile("[" + re.escape(_JS_WS) + "]+")


def _one_line(s, cap):
    """Collapse every run of whitespace to one space and cap the length, the
    same way js/sketch/core.mjs oneLine() does (cap counted in code points)."""
    if not isinstance(s, str):
        return ""
    return " ".join(p for p in _WS_RUN.split(s) if p)[:cap]


def parse_state(raw):
    """Whatever arrives on the hidden input -> {"marks": [...], "remove_marks": bool}.

    Anything unreadable is DROPPED, never raised: a broken mark must not stop a
    run, and with no marks at all the node simply passes the picture through.
    """
    data = raw
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", "replace")
    if isinstance(raw, str):
        try:
            data = json.loads(raw or "{}")
        except (ValueError, TypeError):
            data = {}
    if not isinstance(data, dict):
        data = {}

    marks = []
    items = data.get("marks")
    if isinstance(items, list):
        for m in items[:MAX_MARKS]:
            if not isinstance(m, dict):
                continue
            t = m.get("type")
            if t not in TYPES:
                continue
            raw_pts = m.get("pts")
            if not isinstance(raw_pts, list):
                continue
            pts = [q for q in (_point(p) for p in raw_pts[:MAX_POINTS]) if q is not None]
            if len(pts) < (1 if t == "text" else 2):
                continue
            if t in ("box", "ellipse", "arrow", "roto"):
                pts = pts[:2]
            elif t == "text":
                pts = pts[:1]
            mark = {
                "type": t,
                "color": m.get("color") if m.get("color") in COLORS else "red",
                "w": m.get("w") if m.get("w") in WIDTHS else "M",
                "pts": pts,
                "note": _one_line(m.get("note"), MAX_NOTE),
            }
            # rot: rotation in radians around the mark's bounding-box center.
            #Finite & clamped to [-2pi, 2pi]; absent/invalid -> 0 so old
            #workflows stay bit-identical (parse_state output shape unchanged
            #for a mark that never rotated, even though the key is now present).
            rot = _num(m.get("rot"))
            mark["rot"] = 0.0 if rot is None else max(-2 * math.pi, min(2 * math.pi, rot))
            # pivot: normalized rotation/scaling pivot, same semantics as
            # H_Transform's center_x/y; absent -> bbox center (old workflows
            # stay bit-identical).
            pv = m.get("pivot")
            if isinstance(pv, (list, tuple)) and len(pv) >= 2:
                px, py = _num(pv[0]), _num(pv[1])
                if px is not None and py is not None:
                    mark["pivot"] = [max(-2.0, min(3.0, px)), max(-2.0, min(3.0, py))]
            # stroke: continuous width as a fraction of the long side; overrides w.
            stroke = _num(m.get("stroke"))
            if stroke is not None:
                mark["stroke"] = max(STROKE_MIN, min(STROKE_MAX, stroke))
            # outline: 描边模式（只画轮廓不填内部，线宽仍按 stroke/w）；缺省 = 填充。
            if t in ("box", "ellipse", "roto", "pen") and m.get("outline") is True:
                mark["outline"] = True
            # opacity: 蒙版/标注不透明度 0..1；缺省或 1 不写入（旧 state 输出不变）。
            opacity = _num(m.get("opacity"))
            if opacity is not None and opacity < 1.0:
                mark["opacity"] = max(0.0, min(1.0, opacity))
            # curve: 2D cubic Bezier path for box/ellipse/arrow; absent -> legacy geometry.
            # roto is a pure mask region: it needs a valid closed curve or it is dropped.
            if t in ("box", "ellipse", "arrow", "roto"):
                curve = parse_curve(m.get("curve"))
                if curve is not None:
                    if t == "roto":
                        curve = dict(curve, closed=True)
                    mark["curve"] = curve
                elif t == "roto":
                    continue
            if t == "text":
                text = _one_line(m.get("text"), MAX_TEXT)
                if not text:
                    continue
                mark["text"] = text
            if t == "pen":
                mark["closed"] = m.get("closed") is True
            marks.append(mark)

    rm = data.get("removeMarks")
    # paint 是像素蒙版层（前端画板新增），原样透传给 sketch_mask.build_final_mask
    # 校验与容错；老 state 无此字段时保持返回结构不变（旧工作流零回归）。
    # promptOn=False：前端「提示词：关」，仅令 prompt 输出为空串，不影响 mask/image。
    # blur：前端顶层「模糊」滑杆（0..32）——只羽化矢量标注的 MASK，不改彩色
    # 标注渲染（render_layers 保持锐利）。老 state 无此字段 -> 0.0，逐位不变。
    blur = _num(data.get("blur"))
    blur = 0.0 if blur is None else max(0.0, min(64.0, blur))
    return {
        "marks": marks,
        "remove_marks": rm is not False,
        "paint": data.get("paint"),
        "prompt_on": data.get("promptOn") is not False,
        "blur": blur,
        "fill_holes": data.get("fillHoles") is True,
        # rotoStroke: 前端「roto 描边」开关；缺省 True 保持旧工作流逐位一致。
        # False 时 roto 在 MASK 中只写填充区域，不画描边环与轮廓外扩。
        "roto_stroke": data.get("rotoStroke") is not False,
    }


# ── the prompt ──────────────────────────────────────────────────────────────
_ORDINALS = ("first", "second", "third", "fourth", "fifth",
             "sixth", "seventh", "eighth", "ninth", "tenth")


def _ordinal(n):
    if 1 <= n <= len(_ORDINALS):
        return _ORDINALS[n - 1]
    if 10 <= n % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def _phrase_key(m):
    """Marks that would be described with the SAME words share a key."""
    t = m["type"]
    if t == "text":
        return ("text", m["color"], m["text"])
    if t == "pen":
        return ("pen", m["color"], bool(m.get("closed")))
    return (t, m["color"])


def _center(m):
    if m["type"] == "arrow":
        return m["pts"][1]                    # where it points is what it means
    xs = [p[0] for p in m["pts"]]
    ys = [p[1] for p in m["pts"]]
    return ((min(xs) + max(xs)) / 2.0, (min(ys) + max(ys)) / 2.0)


def _positions(marks):
    """Position words for marks that would otherwise read the same.

    Two red boxes would both be "the red box", which an edit model cannot tell
    apart, so repeated marks are told apart by where they are: along whichever
    axis they are spread more. Returns, per mark, (before, after) wording.
    """
    groups = {}
    for i, m in enumerate(marks):
        groups.setdefault(_phrase_key(m), []).append(i)
    pos = [("", "")] * len(marks)
    for idx in groups.values():
        if len(idx) < 2:
            continue
        cs = [_center(marks[i]) for i in idx]
        xs = [c[0] for c in cs]
        ys = [c[1] for c in cs]
        horizontal = (max(xs) - min(xs)) >= (max(ys) - min(ys))
        a = 0 if horizontal else 1
        order = sorted(range(len(idx)), key=lambda k: (cs[k][a], cs[k][1 - a], idx[k]))
        n = len(idx)
        if n == 2:
            words = ("left", "right") if horizontal else ("top", "bottom")
        elif n == 3:
            words = ("left", "middle", "right") if horizontal else ("top", "middle", "bottom")
        else:
            words = None
        for rank, k in enumerate(order):
            if words:
                pos[idx[k]] = (words[rank] + " ", "")
            else:
                pos[idx[k]] = (_ordinal(rank + 1) + " ",
                               " from the left" if horizontal else " from the top")
    return pos


def _where(m, pos):
    before, after = pos
    c = m["color"]
    t = m["type"]
    if t == "box":
        return f"Inside the {before}{c} box{after}"
    if t == "ellipse":
        return f"Inside the {before}{c} circle{after}"
    if t == "pen":
        if m.get("closed"):
            return f"Inside the {before}{c} outline{after}"
        return f"The {before}{c} sketch{after}"
    if t == "arrow":
        return f"Where the {before}{c} arrow{after} points"
    return f'Where the {before}{c} text{after} says "{m["text"]}"'


def build_prompt(marks, remove_marks=True):
    """The instruction for the edit model: one sentence per mark with a note.

    Marks without a note are left out (the user may be writing their own
    prompt), and the closing "remove the marks" sentence is only added when at
    least one sentence came before it - on its own it would be the whole prompt.
    """
    pos = _positions(marks)
    lines = []
    for i, m in enumerate(marks):
        if m["type"] == "roto":
            continue                          # roto only writes the mask, never the prompt
        # strip(_JS_WS), NOT a bare strip(): Python's own set also strips U+0085
        # and U+001C..U+001F, which the browser keeps - the preview and the run
        # then disagree about the closing period (caught by _sketch_parity.py).
        note = (m.get("note") or "").strip(_JS_WS)
        if not note:
            continue
        end = "" if note[-1] in ".!?" else "."
        lines.append(f"{_where(m, pos[i])}: {note}{end}")
    if lines and remove_marks:
        lines.append(REMOVE_LINE)
    return " ".join(lines)


# ── geometry shared with the browser ────────────────────────────────────────
def line_px(w_key, long_side, stroke=None):
    width = stroke if stroke is not None else WIDTHS.get(w_key, WIDTHS["M"])
    return max(MIN_LINE_PX, float(width) * float(long_side))


def smooth_path(P):
    """The freehand stroke as a dense polyline - the SAME curve the browser
    draws with quadraticCurveTo: through the midpoints of consecutive points,
    each original point acting as the control point, then straight to the end."""
    n = len(P)
    if n < 3:
        return list(P)
    out = [P[0]]
    cur = P[0]
    for i in range(1, n - 1):
        ctrl = P[i]
        end = ((P[i][0] + P[i + 1][0]) / 2.0, (P[i][1] + P[i + 1][1]) / 2.0)
        seg = math.hypot(ctrl[0] - cur[0], ctrl[1] - cur[1]) + math.hypot(end[0] - ctrl[0], end[1] - ctrl[1])
        steps = max(2, min(48, int(seg / 2.0) + 1))
        for k in range(1, steps + 1):
            t = k / steps
            a, b, c = (1 - t) * (1 - t), 2 * (1 - t) * t, t * t
            out.append((a * cur[0] + b * ctrl[0] + c * end[0],
                        a * cur[1] + b * ctrl[1] + c * end[1]))
        cur = end
    out.append(P[-1])
    return out


def arrow_geometry(p0, p1, lw):
    """(shaft_end, (tip, corner1, corner2)). The shaft stops at the head's base
    so its round end never pokes out past the tip. A head is never longer than
    two thirds of the arrow, so a short arrow still reads as one."""
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    length = math.hypot(dx, dy)
    ang = math.atan2(dy, dx)
    hl = max(lw * HEAD_SCALE, HEAD_MIN)
    if length > 0:
        hl = min(hl, length / 1.5)
    tip = p1
    c1 = (tip[0] - hl * math.cos(ang - HEAD_HALF), tip[1] - hl * math.sin(ang - HEAD_HALF))
    c2 = (tip[0] - hl * math.cos(ang + HEAD_HALF), tip[1] - hl * math.sin(ang + HEAD_HALF))
    back = hl * math.cos(HEAD_HALF)
    base = (tip[0] - back * math.cos(ang), tip[1] - back * math.sin(ang))
    return base, (tip, c1, c2)


def _half_up(x):
    """Round half UP, like the browser's Math.round. Python's round() is
    banker's rounding and would make text one pixel different at exact halves."""
    return int(math.floor(x + 0.5))


def text_size_px(lw):
    return max(8, _half_up(lw * TEXT_SCALE))


def text_outline_px(size):
    return max(1, _half_up(max(2.0, size / 7.0) / 2.0))


# ── drawing ─────────────────────────────────────────────────────────────────
@lru_cache(maxsize=32)
def _font(path, size):
    """Inter at weight 700, the optical size following the font size - what the
    browser draws.

    Axes are set by NAME: Inter's optical-size axis comes BEFORE its weight
    axis, so a bare set_variation_by_axes([700]) set the optical size and left
    the weight Regular - the run drew thin words beside a bold node preview.
    The optical size is the font size in px, clamped to the axis: MEASURED in
    Chrome's canvas with the font genuinely loaded (10 and 12 px -> 14, 16 -> 16,
    20 -> 20, 28 -> 28, 40 -> 32). Same rule as _text_render_helpers._set_axes.
    """
    f = ImageFont.truetype(path, size=int(size))
    try:
        values = []
        for axis in f.get_variation_axes():
            name = axis.get("name", b"")
            name = (name.decode("utf-8", "ignore") if isinstance(name, bytes) else str(name)).lower()
            if name.startswith("weight"):
                want = 700
            elif name.startswith("optical"):
                want = int(size)
            else:
                want = axis.get("default", axis["minimum"])
            values.append(max(axis["minimum"], min(axis["maximum"], want)))
        if values:
            f.set_variation_by_axes(values)
    except Exception:
        pass                                  # a static font simply stays as it is
    return f


def _outline_rgba(color):
    return (0, 0, 0, 191) if color in ("white", "yellow") else (255, 255, 255, 217)


def _mark_px(m, W, H):
    return [(x * W, y * H) for x, y in m["pts"]]


def _rot_center(m, W, H):
    """Rotation pivot in pixel space: explicit pivot if set, else bbox center.

    Same rule the browser uses, so a rotated mark lands in the same place in
    the node preview and in the rendered output. For an arrow the pivot is the
    whole segment's middle (both points), not the tip. A Bezier curve rotates
    around its own sampled bbox center, not the stale diagonal pts.
    """
    pv = m.get("pivot")
    if pv is not None and len(pv) >= 2:
        return (pv[0] * W, pv[1] * H)
    cg = curve_geometry(m, W, H)
    P = cg[0] if cg else _mark_px(m, W, H)
    xs = [p[0] for p in P]
    ys = [p[1] for p in P]
    return ((min(xs) + max(xs)) / 2.0, (min(ys) + max(ys)) / 2.0)


def _rotated_px(m, W, H, already_px=False, center=None):
    """Pixels of the mark with rotation applied around its bbox center.

    Canvas y grows downward, so a positive angle rotates clockwise on screen;
    the formula below (x'=cos*x - sin*y, y'=sin*x + cos*y) is the CSS/canvas
    convention and the browser mirrors it exactly.
    already_px=True: pts already holds pixel coordinates (Bezier sampled polyline).
    """
    P = list(m["pts"]) if already_px else _mark_px(m, W, H)
    ang = m.get("rot", 0.0) or 0.0
    if not ang:
        return P
    cx, cy = center if center is not None else _rot_center(m, W, H)
    c, s = math.cos(ang), math.sin(ang)
    out = []
    for x, y in P:
        dx, dy = x - cx, y - cy
        out.append((cx + dx * c - dy * s, cy + dx * s + dy * c))
    return out


def _bbox(points, grow):
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return min(xs) - grow, min(ys) - grow, max(xs) + grow, max(ys) + grow


def _clip_box(box, W, H):
    x0 = max(0, int(math.floor(box[0])))
    y0 = max(0, int(math.floor(box[1])))
    x1 = min(W, int(math.ceil(box[2])))
    y1 = min(H, int(math.ceil(box[3])))
    if x1 <= x0 or y1 <= y0:
        return None
    return x0, y0, x1, y1


def _shape_layer(m, W, H, lw, as_float=False):
    """One anti-aliased stroked shape as (x0, y0, coverage HxW), or None.

    as_float=True keeps the supersampled coverage in float32 0..1 instead of
    quantising each supersample to 8-bit before the BOX reduction.

    Rotation is applied by rotating the geometry around the mark's bbox center
    BEFORE rasterising. box becomes a 4-corner polygon outline, ellipse is
    rasterised upright on a padded tile and then rotated, pen/arrow use the
    rotated points directly. The browser mirrors exactly this geometry.
    """
    P = _rotated_px(m, W, H)
    ang = m.get("rot", 0.0) or 0.0
    hw = lw / 2.0
    t = m["type"]
    cg = curve_geometry(m, W, H)
    if cg is not None:
        # Bezier curve: sample to a dense polyline, then rotate with the exact
        # same pivot/formula as legacy marks before feeding the AA pipeline.
        cpath, cclosed = cg
        cpx = _rotated_px(dict(m, pts=cpath), W, H, already_px=True,
                          center=_rot_center(m, W, H))
        path = None
        head = None
        if t == "arrow" and len(cpx) >= 2:
            base, head = arrow_geometry(cpx[-2], cpx[-1], lw)
            path = cpx[:-1] + [base]
            box = _bbox(cpx + list(head), hw + PAD)
        else:
            path = cpx + ([cpx[0]] if cclosed else [])
            box = _bbox(path, hw + PAD)
    elif t == "ellipse" and ang:
        return _ellipse_rotated_layer(m, W, H, lw, P, ang, as_float=as_float)
    else:
        path = None
        head = None
        if t == "pen":
            path = smooth_path(P)
            box = _bbox(path, hw + PAD)
        elif t == "arrow":
            base, head = arrow_geometry(P[0], P[1], lw)
            box = _bbox([P[0], *head], hw + PAD)
        elif t == "box" and ang:
            # Rotated rectangle: four corners from the two rotated diagonal points.
            (ax, ay), (bx, by) = P
            corners = [(ax, ay), (bx, ay), (bx, by), (ax, by)]
            path = corners + [corners[0]]
            box = _bbox(corners, hw + PAD)
        else:
            box = _bbox(P, hw + PAD)
    clip = _clip_box(box, W, H)
    if not clip:
        return None
    x0, y0, x1, y1 = clip
    bw, bh = x1 - x0, y1 - y0
    area = bw * bh
    s = 3 if area * 9 <= _SS_BUDGET else (2 if area * 4 <= _SS_BUDGET else 1)

    fill = 1.0 if as_float else 255
    cov = Image.new("F" if as_float else "L", (bw * s, bh * s), 0.0 if as_float else 0)
    d = ImageDraw.Draw(cov)

    def q(p):
        return ((p[0] - x0) * s, (p[1] - y0) * s)

    width = max(1, int(round(lw * s)))
    r = lw * s / 2.0

    def cap(p):
        c = q(p)
        d.ellipse([c[0] - r, c[1] - r, c[0] + r, c[1] + r], fill=fill)

    if cg is not None:
        if path and len(path) >= 2:
            d.line([q(p) for p in path], fill=fill, width=width, joint="curve")
        if t == "arrow" and head:
            cap(path[0])
            d.polygon([q(v) for v in head], fill=fill)
        elif not cclosed:
            cap(path[0])
            cap(path[-1])
    elif t == "box" and ang:
        d.line([q(p) for p in path], fill=fill, width=width, joint="curve")
    elif t in ("box", "ellipse"):
        (ax, ay), (bx, by) = P
        lo = q((min(ax, bx) - hw, min(ay, by) - hw))
        hi = q((max(ax, bx) + hw, max(ay, by) + hw))
        # Pillow draws a border INWARD from the box it is given, so growing the
        # box by half a line centres the line on the path, as a canvas stroke is.
        if t == "box":
            d.rectangle([lo[0], lo[1], hi[0], hi[1]], outline=fill, width=width)
        else:
            d.ellipse([lo[0], lo[1], hi[0], hi[1]], outline=fill, width=width)
    elif t == "pen":
        pts = [q(p) for p in path]
        if len(pts) >= 2:
            d.line(pts, fill=fill, width=width, joint="curve")
        cap(path[0])
        cap(path[-1])
    elif t == "arrow":
        d.line([q(P[0]), q(base)], fill=fill, width=width)
        cap(P[0])
        d.polygon([q(v) for v in head], fill=fill)

    if s > 1:
        cov = cov.resize((bw, bh), Image.BOX)
    arr = np.asarray(cov, dtype=np.float32 if as_float else np.uint8)
    return x0, y0, np.clip(arr, 0.0, 1.0) if as_float else arr


def _ellipse_rotated_layer(m, W, H, lw, P, ang, as_float=False):
    """Rotated ellipse: draw upright on a square tile centred on the mark, then
    rotate the coverage tile by the same angle. Returns the cropped (x0,y0,cov)."""
    cx, cy = _rot_center(m, W, H)
    (ax, ay), (bx, by) = _mark_px(m, W, H)
    rx, ry = abs(bx - ax) / 2.0, abs(by - ay) / 2.0
    pad = lw + PAD * 2
    side = int(math.ceil(2 * max(rx, ry) + 2 * pad)) + 4
    side = max(side, 8)
    tile = Image.new("F" if as_float else "L", (side, side), 0.0 if as_float else 0)
    d = ImageDraw.Draw(tile)
    hw = lw / 2.0
    box = [side / 2 - rx - hw, side / 2 - ry - hw, side / 2 + rx + hw, side / 2 + ry + hw]
    width = max(1, int(round(lw)))
    d.ellipse(box, outline=1.0 if as_float else 255, width=width)
    # rotate expands canvas; keep the tile centred via expand + recompute offset
    rot = tile.rotate(-math.degrees(ang), resample=Image.BICUBIC, expand=True,
                      fillcolor=0.0 if as_float else 0)
    rw, rh = rot.size
    # Top-left of the rotated tile in pixel space (tile was centred on cx,cy).
    x0 = int(math.floor(cx - rw / 2.0))
    y0 = int(math.floor(cy - rh / 2.0))
    clip = _clip_box((x0, y0, x0 + rw, y0 + rh), W, H)
    if not clip:
        return None
    ox, oy, ex, ey = clip
    sub = rot.crop((ox - x0, oy - y0, ex - x0, ey - y0))
    arr = np.asarray(sub, dtype=np.float32 if as_float else np.uint8)
    return ox, oy, np.clip(arr, 0.0, 1.0) if as_float else arr


def _text_layer(m, W, H, lw, font_path):
    """Bold text with a thin contrasting outline, as (x0, y0, rgba uint8), or None."""
    size = text_size_px(lw)
    try:
        font = _font(font_path, size)
    except Exception:
        return None
    sw = text_outline_px(size)
    x, y = _mark_px(m, W, H)[0]
    anchor_xy = (x, y + size * TEXT_BASELINE)          # text baseline
    probe = ImageDraw.Draw(Image.new("L", (1, 1)))
    l, tt, r, b = probe.textbbox(anchor_xy, m["text"], font=font, anchor="ls", stroke_width=sw)
    clip = _clip_box((l - PAD, tt - PAD, r + PAD, b + PAD), W, H)
    if not clip:
        return None
    x0, y0, x1, y1 = clip
    layer = Image.new("RGBA", (x1 - x0, y1 - y0), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.text((anchor_xy[0] - x0, anchor_xy[1] - y0), m["text"], font=font, anchor="ls",
           fill=COLORS[m["color"]] + (255,), stroke_width=sw, stroke_fill=_outline_rgba(m["color"]))
    ang = m.get("rot", 0.0) or 0.0
    if ang:
        # Rotate the whole text tile around the mark's anchor point, so the
        # anchor (the single stored point) stays put - same as the browser.
        # PIL rotate pivot defaults to the tile centre; we shift the layer so
        # the anchor sits at that centre, rotate, then shift back.
        ax, ay = anchor_xy[0] - x0, anchor_xy[1] - y0
        cw, ch = layer.width, layer.height
        pcx, pcy = cw / 2.0, ch / 2.0
        pad = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        pad.paste(layer, (int(round(pcx - ax)), int(round(pcy - ay))))
        rot = pad.rotate(-math.degrees(ang), resample=Image.BICUBIC, expand=False, fillcolor=(0, 0, 0, 0))
        # Undo the shift: the point that was at (pcx,pcy) is still at (pcx,pcy).
        back = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        back.paste(rot, (int(round(ax - pcx)), int(round(ay - pcy))))
        return x0, y0, np.array(back, dtype=np.uint8)
    # np.array, not np.asarray: Pillow hands back a READ-ONLY view, and torch
    # warns (and may misbehave) when a tensor is made from one.
    return x0, y0, np.array(layer, dtype=np.uint8)


def render_layers(W, H, marks, font_path):
    """Every mark as (x0, y0, rgba uint8 array), in drawing order.

    Each layer covers only the pixels its mark touches, so the node composites
    just those - every other pixel of the picture stays bit-identical to the
    input. A mark that falls entirely outside the picture yields nothing.
    """
    long_side = max(W, H)
    layers = []
    for m in marks:
        if m["type"] == "roto":
            continue                          # roto only writes the mask, no colored layer
        lw = line_px(m["w"], long_side, m.get("stroke"))
        op = max(0.0, min(1.0, float(m.get("opacity", 1.0))))
        if m["type"] == "text":
            got = _text_layer(m, W, H, lw, font_path)
            if got:
                if op < 1.0:
                    x0, y0, rgba = got
                    rgba = rgba.copy()
                    rgba[..., 3] = np.rint(rgba[..., 3].astype(np.float32) * op).astype(np.uint8)
                layers.append((x0, y0, rgba))
            continue
        got = _shape_layer(m, W, H, lw)
        if not got:
            continue
        x0, y0, cov = got
        rgba = np.zeros(cov.shape + (4,), dtype=np.uint8)
        rgba[..., :3] = COLORS[m["color"]]
        if op < 1.0:
            rgba[..., 3] = np.rint(cov.astype(np.float32) * op).astype(np.uint8)
        else:
            rgba[..., 3] = cov
        layers.append((x0, y0, rgba))
    return layers


def _draw_mask_fill(img, d, m, W, H, lw, P, ang, stroke_outline=True):
    """Draw the filled mask region of one mark onto a Pillow "L" draw context."""
    hw = lw / 2.0
    t = m["type"]
    cg = curve_geometry(m, W, H)
    if cg is not None and t != "arrow":
        cpath, cclosed = cg
        cpx = _rotated_px(dict(m, pts=cpath), W, H, already_px=True,
                          center=_rot_center(m, W, H))
        if cclosed and len(cpx) >= 3:
            d.polygon(cpx, fill=255)
            if stroke_outline or t != "roto":
                d.line(cpx + [cpx[0]], fill=255, width=max(1, int(round(lw)) + 1), joint="curve")
        elif len(cpx) >= 2:
            band = max(1, int(round(lw * 3)))
            d.line(cpx, fill=255, width=band, joint="curve")
            r = band / 2.0
            for p in (cpx[0], cpx[-1]):
                d.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=255)
    elif t == "box":
        if ang:
            (ax, ay), (bx, by) = P
            corners = [(ax, ay), (bx, ay), (bx, by), (ax, by)]
            d.polygon(corners, fill=255)
            d.line(corners + [corners[0]], fill=255, width=max(1, int(round(lw)) + 1), joint="curve")
        else:
            (ax, ay), (bx, by) = P
            d.rectangle([min(ax, bx) - hw, min(ay, by) - hw, max(ax, bx) + hw, max(ay, by) + hw], fill=255)
    elif t == "ellipse":
        if ang:
            (ax, ay), (bx, by) = _mark_px(m, W, H)
            cx, cy = _rot_center(m, W, H)
            rx, ry = abs(bx - ax) / 2.0, abs(by - ay) / 2.0
            side = int(math.ceil(2 * max(rx, ry) + 2 * (lw + PAD))) + 4
            tile = Image.new("L", (side, side), 0)
            td = ImageDraw.Draw(tile)
            td.ellipse([side / 2 - rx - hw, side / 2 - ry - hw,
                        side / 2 + rx + hw, side / 2 + ry + hw], fill=255)
            rot = tile.rotate(-math.degrees(ang), resample=Image.BICUBIC, expand=False)
            img.paste(255, (int(round(cx - side / 2.0)), int(round(cy - side / 2.0))), rot)
        else:
            (ax, ay), (bx, by) = P
            d.ellipse([min(ax, bx) - hw, min(ay, by) - hw, max(ax, bx) + hw, max(ay, by) + hw], fill=255)
    elif t == "pen":
        path = smooth_path(P)
        if m.get("closed") and len(path) >= 3:
            d.polygon(path, fill=255)
            width = max(1, int(round(lw)) + 1)
            d.line(path + [path[0]], fill=255, width=width, joint="curve")
        else:
            band = max(1, int(round(lw * 3)))
            if len(path) >= 2:
                d.line(path, fill=255, width=band, joint="curve")
            r = band / 2.0
            for p in (path[0], path[-1]):
                d.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=255)


def _aa_scale(w, h):
    """按 tile 面积自适应超采样倍率：覆盖率精度与内存上限兼顾。"""
    if w <= 0 or h <= 0:
        return ROTO_AA
    return max(2, min(ROTO_AA, int(math.sqrt(ROTO_AA_BUDGET / float(w * h)))))


def _downsample_coverage(img_hi, w, h):
    """ROTO_AA 倍分辨率覆盖率图 -> 原尺寸 float32 0..1（BOX 面积平均抗锯齿，不降回 8-bit）。"""
    f = np.asarray(img_hi, dtype=np.float32) / 255.0
    if img_hi.size == (w, h):
        return f
    return np.asarray(Image.fromarray(f, "F").resize((w, h), Image.BOX), dtype=np.float32)


def _roto_core_aa(m, W, H, lw, stroke_outline=True, outline_only=False):
    """roto 核心填充/轮廓环的超采样抗锯齿覆盖率 tile，返回 (x0, y0, alpha[0..1]) 或 None。"""
    cg = curve_geometry(m, W, H, steps=96)
    if cg is None:
        return None
    cpath, cclosed = cg
    cpx = _rotated_px(dict(m, pts=cpath), W, H, already_px=True,
                      center=_rot_center(m, W, H))
    if len(cpx) < 2:
        return None
    pad = int(math.ceil(lw + PAD)) + 2
    x0 = max(0, int(math.floor(min(p[0] for p in cpx))) - pad)
    y0 = max(0, int(math.floor(min(p[1] for p in cpx))) - pad)
    x1 = min(W, int(math.ceil(max(p[0] for p in cpx))) + pad + 1)
    y1 = min(H, int(math.ceil(max(p[1] for p in cpx))) + pad + 1)
    if x1 <= x0 or y1 <= y0:
        return None
    w, h = x1 - x0, y1 - y0
    s = _aa_scale(w, h)
    img = Image.new("L", (w * s, h * s), 0)
    d = ImageDraw.Draw(img)
    hi = [((p[0] - x0) * s, (p[1] - y0) * s) for p in cpx]
    if cclosed and len(hi) >= 3:
        if not outline_only:
            d.polygon(hi, fill=255)
        if stroke_outline:
            d.line(hi + [hi[0]], fill=255, width=max(1, int(round(lw * s)) + 1), joint="curve")
    else:
        band = max(1, int(round(lw * 3 * s)))
        d.line(hi, fill=255, width=band, joint="curve")
        r = band / 2.0
        for p in (hi[0], hi[-1]):
            d.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=255)
    return x0, y0, _downsample_coverage(img, w, h)


def _roto_feather_layer(m, W, H, steps=64, K=64, as_float=False):
    """roto 的逐点羽化软边蒙版：沿闭环向外偏移多层多边形，由外到内递增填充。

    在 ROTO_AA 倍分辨率下合成再 BOX 降采样，消除每层硬边多边形叠出的可见台阶；
    返回 (x0, y0, alpha[0..1]) 或 None（无羽化/非法）；与前端 featherRampPolygons 同算法。
    """
    curve = parse_curve(m.get("curve"))
    if not curve or not curve.get("closed") or not has_feather(curve):
        return None
    long_side = max(W, H)
    raw = [(x * W, y * H, f * long_side)
           for x, y, f in sample_bezier_with_feather(curve, steps)]
    if len(raw) < 3:
        return None
    if abs(raw[0][0] - raw[-1][0]) < 1e-6 and abs(raw[0][1] - raw[-1][1]) < 1e-6:
        raw.pop()
    if len(raw) < 3 or max(p[2] for p in raw) <= 0.4:
        return None
    pts = [(p[0], p[1]) for p in raw]
    radii = [p[2] for p in raw]
    n = len(pts)
    area = sum(pts[i][0] * pts[(i + 1) % n][1] - pts[(i + 1) % n][0] * pts[i][1]
               for i in range(n))
    sign = 1.0 if area >= 0 else -1.0
    normals = []
    for i in range(n):
        qx, qy = pts[(i - 1) % n]
        rx, ry = pts[(i + 1) % n]
        tx, ty = rx - qx, ry - qy
        ln = math.hypot(tx, ty)
        normals.append((sign * ty / ln, -sign * tx / ln) if ln > 1e-6 else (0.0, 0.0))
    ox = [pts[i][0] + normals[i][0] * radii[i] for i in range(n)]
    oy = [pts[i][1] + normals[i][1] * radii[i] for i in range(n)]
    pad = int(PAD) + 2
    x0 = max(0, int(math.floor(min(ox))) - pad)
    y0 = max(0, int(math.floor(min(oy))) - pad)
    x1 = min(W, int(math.ceil(max(ox))) + pad + 1)
    y1 = min(H, int(math.ceil(max(oy))) + pad + 1)
    if x1 <= x0 or y1 <= y0:
        return None
    w, h = x1 - x0, y1 - y0
    kk = max(2, min(64, int(K)))
    s = ROTO_AA
    img = Image.new("L", (w * s, h * s), 0)
    d = ImageDraw.Draw(img)
    for k in range(kk - 1, 0, -1):
        sc = k / kk
        poly = [((pts[i][0] + normals[i][0] * radii[i] * sc - x0) * s,
                 (pts[i][1] + normals[i][1] * radii[i] * sc - y0) * s) for i in range(n)]
        d.polygon(poly, fill=max(1, int(round(255.0 * (1.0 - k / kk)))))
    d.polygon([((p[0] - x0) * s, (p[1] - y0) * s) for p in pts], fill=255)
    return x0, y0, _downsample_coverage(img, w, h)


def _is_roto_feather(m):
    if m["type"] != "roto" or m.get("outline") is True:
        return False
    return has_feather(parse_curve(m.get("curve")))


def build_mask(W, H, marks, roto_stroke=True, as_float=False):
    """White where an inpaint should work, as a Pillow "L" image.

    A box, a circle and a closed loop give their inside plus their own line (so
    the line itself is repainted too). An open freehand stroke gives a wide band
    along the stroke: it is a sketch of something to add, not a boundary.
    Arrows and text point at things rather than enclose them, so they are left
    out. Rotated marks (m["rot"]) use the same rotated geometry as render_layers.

    Mark flags: outline=True keeps only the stroked ring (width = lw) instead of
    filling the inside; opacity 0..1 scales its mask strength (alpha-over in
    drawing order); roto curve feather expands a soft ramp outward from the path.
    roto_stroke=False suppresses roto's outline ring and contour dilation, keeping
    only the filled region (including feather). Without any flag the legacy
    painter runs unchanged. as_float=True returns a float32 array in 0..1 without
    quantising the coverage accumulation to 8-bit.
    """
    if roto_stroke is False:
        eff = []
        for m in marks:
            if m["type"] == "roto" and m.get("outline") is True:
                m = dict(m)
                m.pop("outline", None)
            eff.append(m)
        marks = eff
    long_side = max(W, H)
    blend = any(
        m.get("outline") is True or float(m.get("opacity", 1.0)) < 1.0 or _is_roto_feather(m)
        for m in marks if m["type"] in ("box", "ellipse", "pen", "roto")
    )
    if not blend:
        img = Image.new("L", (W, H), 0)
        d = ImageDraw.Draw(img)
        roto_tiles = []
        for m in marks:
            lw = line_px(m["w"], long_side, m.get("stroke"))
            if m["type"] == "roto":
                got = _roto_core_aa(m, W, H, lw, stroke_outline=roto_stroke)
                if got:
                    roto_tiles.append(got)
                continue
            P = _rotated_px(m, W, H)
            ang = m.get("rot", 0.0) or 0.0
            _draw_mask_fill(img, d, m, W, H, lw, P, ang, stroke_outline=roto_stroke)
        if roto_tiles:
            acc = np.asarray(img, dtype=np.float32) / 255.0
            for x0, y0, alpha in roto_tiles:
                h, w = alpha.shape
                tile = acc[y0:y0 + h, x0:x0 + w]
                acc[y0:y0 + h, x0:x0 + w] = np.maximum(tile, alpha)
            if as_float:
                return np.clip(acc, 0.0, 1.0).astype(np.float32)
            img = Image.fromarray(np.clip(np.rint(acc * 255.0), 0, 255).astype(np.uint8), "L")
        return np.asarray(img, dtype=np.float32) / 255.0 if as_float else img

    acc = np.zeros((H, W), dtype=np.float32)
    for m in marks:
        t = m["type"]
        if t not in ("box", "ellipse", "pen", "roto"):
            continue
        lw = line_px(m["w"], long_side, m.get("stroke"))
        op = max(0.0, min(1.0, float(m.get("opacity", 1.0))))
        if t == "roto":
            got = (_roto_feather_layer(m, W, H, as_float=as_float)
                   if m.get("outline") is not True and _is_roto_feather(m)
                   else _roto_core_aa(m, W, H, lw, stroke_outline=roto_stroke,
                                      outline_only=m.get("outline") is True))
            if got:
                x0, y0, alpha = got
                h, w = alpha.shape
                src = alpha.astype(np.float32) * op
                tile = acc[y0:y0 + h, x0:x0 + w]
                acc[y0:y0 + h, x0:x0 + w] = tile + src * (1.0 - tile)
                continue
        if m.get("outline") is True:
            got = _shape_layer(m, W, H, lw, as_float=as_float)
            if not got:
                continue
            x0, y0, cov = got
            h, w = cov.shape
            src = (cov.astype(np.float32) if as_float else cov.astype(np.float32) / 255.0) * op
            tile = acc[y0:y0 + h, x0:x0 + w]
            acc[y0:y0 + h, x0:x0 + w] = tile + src * (1.0 - tile)
        else:
            tmp = Image.new("L", (W, H), 0)
            d = ImageDraw.Draw(tmp)
            P = _rotated_px(m, W, H)
            ang = m.get("rot", 0.0) or 0.0
            _draw_mask_fill(tmp, d, m, W, H, lw, P, ang, stroke_outline=roto_stroke)
            src = (np.asarray(tmp, dtype=np.float32) / 255.0) * op
            acc = acc + src * (1.0 - acc)
    if as_float:
        return np.clip(acc, 0.0, 1.0).astype(np.float32)
    out = np.clip(np.rint(acc * 255.0), 0, 255).astype(np.uint8)
    return Image.fromarray(out, "L")
