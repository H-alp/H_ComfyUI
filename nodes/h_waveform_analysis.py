# -*- coding: utf-8 -*-
"""波形图分析节点 H_WaveformAnalysis —— 广播级 RGB 波形 / RGB parade。

对标 WAS Image Waveform：横轴=画面列位置，纵轴=该列所有像素的亮度，
亮度越高越亮。R/G/B 三通道各自一张波形，可并排成 parade 看偏色与削波。
只统计 batch 的第一帧（与同类分析节点一致）。

数据走两条路：
  1. 后端 PIL 绘一张高分辨率 parade 图表 IMAGE，可直接预览/接下游；
  2. 回传 log 归一化的 uint8 密度网格（base64 紧凑编码）供节点内嵌 canvas 即时绘制。
纯 torch 分箱 + PIL 绘图，无第三方依赖。
"""
import base64
import json
import math

import torch

from .helpers.panel_source import panel_ui

CAT_COLOR = "⚙️ HXD/🎨 Color"
DEFAULT_COLS = 256
DEFAULT_LEVELS = 128
IRE_LINES = (0, 0.25, 0.5, 0.75, 1.0)
CHANNELS = (("r", 0, (255, 80, 80)), ("g", 1, (80, 220, 100)), ("b", 2, (90, 150, 255)))


def _encode(values):
    """uint8 网格 → base64 ASCII 字符串（前端 atob 直接解成 Uint8Array）。"""
    return base64.b64encode(bytes(values)).decode("ascii")


def _log_grid(density, shape):
    """计数网格 → log 归一化 0-255 uint8 列表；返回 (列表, 峰值)。"""
    peak = float(density.max()) if density.numel() else 0.0
    if peak <= 0:
        return [0] * (shape[0] * shape[1]), 0.0
    scale = 255.0 / math.log1p(peak)
    vals = (torch.log1p(density.float()) * scale).round().clamp(0, 255).to(torch.uint8)
    return vals.reshape(-1).tolist(), peak


def waveform_data(image, cols=DEFAULT_COLS, levels=DEFAULT_LEVELS, mask=None):
    """统计三通道波形密度网格与逐通道统计；只取第一帧。

    image [B,H,W,3] ∈[0,1]；mask [B,H,W] 可选，白区参与统计。
    返回 {cols,levels,r,g,b,r_peak,...,stats,pixels,clipped}。
    """
    c = max(8, min(512, int(cols)))
    n = max(8, min(256, int(levels)))
    frame = image[0][..., :3].float().clamp(0.0, 1.0)
    h, w = frame.shape[:2]
    xs = torch.arange(w, device=frame.device)
    col_idx = (xs.float() * c / w).long().clamp(0, c - 1)  # [W]

    weights = None
    if mask is not None:
        m = mask[0]
        if m.ndim == 3:
            m = m[..., 0]
        if m.shape[:2] == (h, w):
            wts = m.float().clamp(0.0, 1.0)
            if float(wts.max()) > 0:
                weights = wts

    def _stats(ch):
        v = ch.reshape(-1)
        if weights is not None:
            keep = weights.reshape(-1) > 0
            v = v[keep] if bool(keep.any()) else v
        if not v.numel():
            return {"min": 0.0, "max": 0.0, "mean": 0.0, "std": 0.0, "median": 0.0}
        return {
            "min": round(float(v.min()), 4),
            "max": round(float(v.max()), 4),
            "mean": round(float(v.mean()), 4),
            "std": round(float(v.std(unbiased=False)), 4),
            "median": round(float(v.median()), 4),
        }

    out = {"cols": c, "levels": n, "stats": {}, "pixels": 0, "clipped": 0}
    for name, ci, _color in CHANNELS:
        ch = frame[..., ci]
        lev = (ch * (n - 1)).round().long().clamp(0, n - 1)
        flat = (col_idx.unsqueeze(0).expand(h, -1) * n + lev).reshape(-1)
        if weights is None:
            dens = torch.bincount(flat, minlength=c * n).float()
        else:
            dens = torch.bincount(flat, weights=weights.reshape(-1), minlength=c * n).float()
        dens = dens.reshape(c, n)
        byte_grid, peak = _log_grid(dens, (c, n))
        out[name] = _encode(byte_grid)
        out[name + "_peak"] = round(peak, 3)
        out["stats"][name] = _stats(ch)
        out["pixels"] = int(ch.numel())
        out["clipped"] += int(((ch <= 0) | (ch >= 1)).sum())

    return out


def draw_chart(data, width=768, height=320):
    """把波形数据绘成 RGB parade 图表 [1,H,W,3]，无 PIL 时回退纯色图。"""
    try:
        import numpy as np
        from PIL import Image, ImageDraw
    except ImportError:
        return torch.zeros((1, height, width, 3), dtype=torch.float32)

    c = int(data["cols"]); n = int(data["levels"])
    gap = 6
    pad = 10
    cell_w = max(1, (width - pad * 2 - gap * 2) // 3)
    canvas = Image.new("RGB", (pad * 2 + cell_w * 3 + gap * 2, height), (22, 24, 28))
    d = ImageDraw.Draw(canvas)

    for idx, (name, _ci, color) in enumerate(CHANNELS):
        x0 = pad + idx * (cell_w + gap)
        top = pad
        plot_h = height - pad * 2
        raw = base64.b64decode(data[name])
        grid = np.frombuffer(raw, dtype=np.uint8).reshape(c, n).T  # (levels, cols)
        img = Image.fromarray(grid, "L").resize((cell_w, plot_h), Image.Resampling.NEAREST)
        tint = np.zeros((plot_h, cell_w, 3), dtype=np.uint8)
        tint[..., idx] = np.asarray(img, dtype=np.uint8)
        canvas.paste(Image.fromarray(tint, "RGB"), (x0, top))
        # IRE 网格：0/25/50/75/100 横线
        for lvl in IRE_LINES:
            y = top + plot_h - 1 - int(lvl * (plot_h - 1))
            d.line((x0, y, x0 + cell_w - 1, y), fill=(60, 64, 72), width=1)
        d.text((x0 + 3, top + 3), name.upper(), fill=color)

    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    return torch.from_numpy(arr).unsqueeze(0)


class HWaveformAnalysis:
    TITLE = "H_WaveformAnalysis"
    DESCRIPTION = (
        "波形图分析（对标 WAS Image Waveform）：横轴为画面列位置，纵轴为该列像素亮度，"
        "R/G/B 三通道各自一张波形并排成 parade。偏色读作三条波形高低错位，"
        "削波读作波形贴顶/贴底。可选 mask 只统计白区。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "analyze"
    OUTPUT_NODE = True
    RETURN_TYPES = ("STRING", "IMAGE")
    RETURN_NAMES = ("waveform", "chart")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]；只统计第一帧"}),
            },
            "optional": {
                "cols": ("INT", {"default": DEFAULT_COLS, "min": 8, "max": 512, "step": 8,
                                 "tooltip": "波形横向列数（默认 256）"}),
                "levels": ("INT", {"default": DEFAULT_LEVELS, "min": 8, "max": 256, "step": 8,
                                   "tooltip": "亮度分级数（默认 128）"}),
                "mask": ("MASK", {"tooltip": "可选：只统计白区"}),
            },
        }

    def analyze(self, image, cols=DEFAULT_COLS, levels=DEFAULT_LEVELS, mask=None, unique_id=None):
        data = waveform_data(image, cols, levels, mask)
        chart = draw_chart(data)
        text = json.dumps(data, ensure_ascii=False)
        result = (text, chart)
        return panel_ui(image, unique_id, result, extra={"waveform": [text]})


NODE_CLASS_MAPPINGS = {"H_WaveformAnalysis": HWaveformAnalysis}
NODE_DISPLAY_NAME_MAPPINGS = {"H_WaveformAnalysis": "H_WaveformAnalysis"}
