# -*- coding: utf-8 -*-
"""直方图分析节点 H_HistogramAnalysis —— 统计输入图的 RGB 色调分布。

对标 WAS Image Analyze：按亮度/三通道统计分箱，输出直方图 JSON 供下游节点（曲线等）使用，
并生成一张直方图图表 IMAGE 可直接预览。只统计 batch 的第一帧（与同类节点一致）。
纯 torch 分箱 + PIL 绘图，无额外依赖。
"""
import json

import torch

from .helpers.color_engine import luma
from .helpers.panel_source import panel_ui

CAT_COLOR = "⚙️ HXD/🎨 Color"
BINS = 256


def histogram_data(image, mask=None, bins=BINS):
    """统计 RGB 分箱与亮度统计；返回 {bins,r,g,b,peak,mean,median,black,white,pixels}。

    image [B,H,W,3] ∈[0,1]；mask [B,H,W] 可选，白区参与统计。只取第一帧。
    """
    n = max(2, int(bins))
    img = image[0][..., :3].float().clamp(0.0, 1.0)
    weights = None
    if mask is not None:
        m = mask[0]
        if m.ndim == 3:
            m = m[..., 0]
        m01 = m.float().clamp(0.0, 1.0)
        if m01.shape[:2] == img.shape[:2] and float(m01.max()) > 0.0:
            weights = m01

    def _bin(plane):
        q = (plane * (n - 1)).round().long().clamp(0, n - 1)
        if weights is None:
            return torch.bincount(q.reshape(-1), minlength=n).float()
        flat_w = weights.reshape(-1).to(plane.dtype)
        return torch.bincount(q.reshape(-1), weights=flat_w, minlength=n).float()

    r = _bin(img[..., 0]); g = _bin(img[..., 1]); b = _bin(img[..., 2])
    Y = luma(img, "rec709")
    yh = _bin(Y)
    total = float(yh.sum().item()) or 1.0
    peak = max(float(r.max()), float(g.max()), float(b.max()), float(yh.max()))

    lum = Y.reshape(-1)
    if weights is not None:
        w = weights.reshape(-1)
        keep = w > 0
        lum = lum[keep] if bool(keep.any()) else lum
    mean = float(lum.mean()) if lum.numel() else 0.0
    srt = torch.sort(lum).values
    median = float(srt[srt.numel() // 2]) if srt.numel() else 0.0

    def _quantile(q):
        if not srt.numel():
            return 0.0
        cum = torch.cumsum(yh, 0) / total
        idx = int(torch.searchsorted(cum, q).item())
        return min(n - 1, max(0, idx)) / (n - 1)

    return {
        "bins": n,
        "r": [round(v, 3) for v in r.tolist()],
        "g": [round(v, 3) for v in g.tolist()],
        "b": [round(v, 3) for v in b.tolist()],
        "y": [round(v, 3) for v in yh.tolist()],
        "peak": round(peak, 3),
        "mean": round(mean, 4),
        "median": round(median, 4),
        "black": round(_quantile(0.001), 4),
        "white": round(_quantile(0.999), 4),
        "pixels": int(lum.numel()),
    }


def draw_chart(data, width=512, height=256):
    """把直方图数据绘成 RGB 叠加曲线图 [1,H,W,3]，无 PIL 时回退纯色图。"""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return torch.zeros((1, height, width, 3), dtype=torch.float32)
    canvas = Image.new("RGB", (width, height), (24, 26, 30))
    d = ImageDraw.Draw(canvas)
    for i in range(1, 4):
        x = width * i // 4
        d.line((x, 0, x, height), fill=(52, 56, 64), width=1)
        y = height * i // 4
        d.line((0, y, width, y), fill=(52, 56, 64), width=1)
    peak = max(1.0, float(data["peak"]))
    for key, color in (("r", (255, 96, 96)), ("g", (96, 214, 111)),
                       ("b", (96, 157, 255)), ("y", (235, 235, 235))):
        bins = data.get(key) or []
        if not bins:
            continue
        # Y 单独按自身峰值归一化：亮度直方图不能用 RGB 叠加峰值，否则画成贴底细线。
        ch_peak = max(1.0, max(float(v) for v in bins)) if key == "y" else peak
        pts = []
        for i, v in enumerate(bins):
            x = i / (len(bins) - 1) * (width - 1)
            y = height - 1 - (float(v) / ch_peak) * (height - 1) * 0.92
            pts.append((x, y))
        d.line(pts, fill=color, width=2)
    import numpy as np
    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    return torch.from_numpy(arr).unsqueeze(0)


class HHistogramAnalysis:
    TITLE = "H_HistogramAnalysis"
    DESCRIPTION = (
        "直方图分析：统计输入图第一帧的 RGB 与亮度分布（256 分箱），"
        "输出直方图 JSON 供曲线等节点使用，并生成一张可直接预览的直方图图表。"
        "可选 mask 只统计白区。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "analyze"
    # 作为分析终点：可直接被「运行节点 / 局部执行」选中，不依赖再连 PreviewImage。
    OUTPUT_NODE = True
    RETURN_TYPES = ("STRING", "IMAGE", "FLOAT", "FLOAT", "FLOAT", "FLOAT")
    RETURN_NAMES = ("histogram", "chart", "mean", "median", "black", "white")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]；只统计第一帧"}),
            },
            "optional": {
                "bins": ("INT", {"default": BINS, "min": 16, "max": 1024, "step": 16,
                                 "tooltip": "分箱数（默认 256）"}),
                "mask": ("MASK", {"tooltip": "可选：只统计白区"}),
            },
        }

    def analyze(self, image, bins=BINS, mask=None, unique_id=None):
        data = histogram_data(image, mask, bins)
        chart = draw_chart(data)
        text = json.dumps(data, ensure_ascii=False)
        result = (text, chart, data["mean"], data["median"], data["black"], data["white"])
        # 同时把源图与直方图 JSON 回传：前端优先读 JSON，源图供曲线等共享控件被动刷新。
        return panel_ui(image, unique_id, result, extra={
            "histogram": [text], "mean": [data["mean"]], "median": [data["median"]],
        })


NODE_CLASS_MAPPINGS = {"H_HistogramAnalysis": HHistogramAnalysis}
NODE_DISPLAY_NAME_MAPPINGS = {"H_HistogramAnalysis": "H_HistogramAnalysis"}
