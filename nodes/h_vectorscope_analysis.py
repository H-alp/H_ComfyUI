# -*- coding: utf-8 -*-
"""矢量图分析节点 H_VectorscopeAnalysis —— Rec.709 矢量示波器。

对标 WAS Image Vectorscope：色相=角度、饱和度=离圆心距离，叠加 75%/100%
彩条靶标与肤色线。只统计 batch 的第一帧（与同类分析节点一致）。

数据走两条路：
  1. 后端 PIL 绘一张带靶标/肤色线的图表 IMAGE，可直接预览/接下游；
  2. 回传 log 归一化的 uint8 密度网格（base64 紧凑编码）供节点内嵌 canvas 即时绘制。
纯 torch 分箱 + PIL 绘图，无第三方依赖。
"""
import base64
import json
import math

import torch

from .helpers.panel_source import panel_ui

CAT_COLOR = "⚙️ HXD/🎨 Color"
DEFAULT_SIZE = 256
LUMA = (0.2126, 0.7152, 0.0722)
CB_DIV = 2.0 * (1.0 - LUMA[2])
CR_DIV = 2.0 * (1.0 - LUMA[0])
FULL_SCALE = 0.6       # 外圈对应的色度幅度
CIRCLE_SHARE = 0.92    # 外圈占半径的比例
SKIN_ANGLE = 123.0     # 肤色线角度（从 +Cb 轴逆时针）
TARGETS = (
    ("R", (1.0, 0.0, 0.0)), ("Mg", (1.0, 0.0, 1.0)), ("B", (0.0, 0.0, 1.0)),
    ("Cy", (0.0, 1.0, 1.0)), ("G", (0.0, 1.0, 0.0)), ("Yl", (1.0, 1.0, 0.0)),
)


def _encode(values):
    return base64.b64encode(bytes(values)).decode("ascii")


def luma_cbcr(rgb):
    """Rec.709 的 Y' / Cb / Cr；rgb 为 (...,3) 图码，返回 float64 三元组。"""
    codes = rgb[..., :3].to(torch.float64)
    r, g, b = codes.unbind(-1)
    y = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b
    return y, (b - y) / CB_DIV, (r - y) / CR_DIV


def target_points():
    """六个彩条靶标在 75% / 100% 两档的 (label, level, cb, cr)。"""
    pts = []
    for label, color in TARGETS:
        _y, cb, cr = luma_cbcr(torch.tensor(color, dtype=torch.float64))
        for level in (0.75, 1.0):
            pts.append((label, level, float(cb) * level, float(cr) * level))
    return pts


def _beyond_gamut(cb, cr):
    """100% 靶标六边形之外的像素数。"""
    corners = [(p[2], p[3]) for p in target_points() if p[1] == 1.0]
    outside = torch.zeros_like(cb, dtype=torch.bool)
    for (x0, y0), (x1, y1) in zip(corners, corners[1:] + corners[:1]):
        side = (x1 - x0) * (cr - y0) - (y1 - y0) * (cb - x0)
        centre = (x1 - x0) * (0.0 - y0) - (y1 - y0) * (0.0 - x0)
        outside |= side * centre < -1e-9
    return int(outside.sum())


def vectorscope_data(image, size=DEFAULT_SIZE, mask=None):
    """统计 Rec.709 Cb/Cr 密度网格；只取第一帧。

    image [B,H,W,3] ∈[0,1]；mask [B,H,W] 可选，白区参与统计。
    返回 {size,density,density_peak,pixels,beyond,skin,max_chroma,scale}。
    """
    s = max(64, min(512, int(size)))
    frame = image[0][..., :3].float().clamp(0.0, 1.0)
    h, w = frame.shape[:2]
    _y, cb, cr = luma_cbcr(frame)
    cb = cb.reshape(-1)
    cr = cr.reshape(-1)

    weights = None
    if mask is not None:
        m = mask[0]
        if m.ndim == 3:
            m = m[..., 0]
        if m.shape[:2] == (h, w):
            wts = m.float().clamp(0.0, 1.0).reshape(-1)
            if float(wts.max()) > 0:
                weights = wts

    scale = (s / 2.0) * CIRCLE_SHARE / FULL_SCALE
    x = (s / 2.0 + cb * scale) - 0.5
    y = (s / 2.0 - cr * scale) - 0.5
    left = torch.floor(x).to(torch.int64)
    top = torch.floor(y).to(torch.int64)
    fx = x - left
    fy = y - top

    density = torch.zeros(s * s, dtype=torch.float64, device=frame.device)
    for dx, dy, wgt in ((0, 0, (1 - fx) * (1 - fy)), (1, 0, fx * (1 - fy)),
                        (0, 1, (1 - fx) * fy), (1, 1, fx * fy)):
        gx = left + dx
        gy = top + dy
        inside = (gx >= 0) & (gx < s) & (gy >= 0) & (gy < s)
        idx = (gy * s + gx)[inside]
        val = wgt[inside] if weights is None else (wgt * weights)[inside]
        density.index_add_(0, idx, val)

    density = density.reshape(s, s)
    peak = float(density.max())
    byte_grid = [0] * (s * s)
    if peak > 0:
        k = 255.0 / math.log1p(peak)
        byte_grid = (torch.log1p(density) * k).round().clamp(0, 255).to(torch.uint8).reshape(-1).tolist()

    chroma = torch.sqrt(cb * cb + cr * cr)
    skin_rad = math.radians(SKIN_ANGLE)
    skin_vec = torch.tensor([math.cos(skin_rad) * FULL_SCALE, math.sin(skin_rad) * FULL_SCALE],
                            dtype=torch.float64)
    dot = cb * skin_vec[0] + cr * skin_vec[1]
    norm = skin_vec[0] ** 2 + skin_vec[1] ** 2
    skin_share = float(((dot / norm > 0.8) & (chroma > 0.06)).float().mean())

    return {
        "size": s,
        "density": _encode(byte_grid),
        "density_peak": round(peak, 3),
        "pixels": int(cb.numel()),
        "beyond": _beyond_gamut(cb, cr),
        "skin": round(skin_share, 4),
        "max_chroma": round(float(chroma.max()), 4),
        "scale": scale,
    }


def draw_chart(data, width=512, height=512):
    """把矢量图数据绘成带靶标/肤色线的图表 [1,H,W,3]，无 PIL 时回退纯色图。"""
    try:
        import numpy as np
        from PIL import Image, ImageDraw
    except ImportError:
        return torch.zeros((1, height, width, 3), dtype=torch.float32)

    s = int(data["size"])
    side = min(width, height)
    canvas = Image.new("RGB", (side, side), (16, 18, 22))
    d = ImageDraw.Draw(canvas)
    cx = cy = side / 2.0
    scale = (side / 2.0) * CIRCLE_SHARE / FULL_SCALE

    # 密度点：log 亮度 → 淡绿轨迹
    raw = base64.b64decode(data["density"])
    grid = np.frombuffer(raw, dtype=np.uint8).reshape(s, s)
    ys, xs = np.nonzero(grid)
    vals = grid[ys, xs].astype(np.float32)
    px = cx + (xs - s / 2.0) * (side / s)
    py = cy - (ys - s / 2.0) * (side / s)
    for x0, y0, v in zip(px, py, vals):
        a = int(40 + v / 255.0 * 190)
        d.point((int(x0), int(y0)), fill=(int(a * 0.55), a, int(a * 0.55)))

    # 网格圆（25/50/75/100%）
    for frac in (0.25, 0.5, 0.75, 1.0):
        r = frac * (side / 2.0) * CIRCLE_SHARE
        d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=(70, 72, 78), width=1)
    d.line((0, cy, side, cy), fill=(52, 54, 60), width=1)
    d.line((cx, 0, cx, side), fill=(52, 54, 60), width=1)

    # 肤色线
    rad = math.radians(SKIN_ANGLE)
    r = (side / 2.0) * CIRCLE_SHARE
    d.line((cx, cy, cx + math.cos(rad) * r, cy - math.sin(rad) * r), fill=(210, 140, 110), width=2)

    # 彩条靶标：75% 方框 + 100% 圆环
    for label, level, cb, cr in target_points():
        x0 = cx + cb * scale
        y0 = cy - cr * scale
        rr = 3
        if level == 0.75:
            d.rectangle((x0 - rr, y0 - rr, x0 + rr, y0 + rr), outline=(180, 150, 70), width=1)
        else:
            d.ellipse((x0 - rr, y0 - rr, x0 + rr, y0 + rr), outline=(180, 150, 70), width=1)

    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    return torch.from_numpy(arr).unsqueeze(0)


class HVectorScopeAnalysis:
    TITLE = "H_VectorscopeAnalysis"
    DESCRIPTION = (
        "矢量示波器分析（对标 WAS Image Vectorscope）：Rec.709 Cb/Cr 平面，"
        "色相为角度、饱和度为离圆心距离，叠加 75%/100% 彩条靶标与肤色线，"
        "统计色域外占比。可选 mask 只统计白区。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "analyze"
    OUTPUT_NODE = True
    RETURN_TYPES = ("STRING", "IMAGE")
    RETURN_NAMES = ("vectorscope", "chart")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]；只统计第一帧"}),
            },
            "optional": {
                "size": ("INT", {"default": DEFAULT_SIZE, "min": 64, "max": 512, "step": 32,
                                 "tooltip": "密度网格边长（默认 256）"}),
                "mask": ("MASK", {"tooltip": "可选：只统计白区"}),
            },
        }

    def analyze(self, image, size=DEFAULT_SIZE, mask=None, unique_id=None):
        data = vectorscope_data(image, size, mask)
        chart = draw_chart(data)
        text = json.dumps(data, ensure_ascii=False)
        result = (text, chart)
        return panel_ui(image, unique_id, result, extra={"vectorscope": [text]})


NODE_CLASS_MAPPINGS = {"H_VectorscopeAnalysis": HVectorScopeAnalysis}
NODE_DISPLAY_NAME_MAPPINGS = {"H_VectorscopeAnalysis": "H_VectorscopeAnalysis"}
