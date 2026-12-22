# -*- coding: utf-8 -*-
"""预览帧拼图（网格）—— 把逐帧预览图序列拼成一张大图。

自研节点，配合 Get Preview Frames (HXD) 使用：把采样中抓取的 N 帧
（IMAGE batch，第 1 张 = 第 1 步）排成 rows × columns 网格，每格可按
原宽高比缩放并居中留边，左上角标步号，输出单张 IMAGE 供 Save Image (path)
一次保存。与 Image Concatenate (HXD) 的区别：后者是 batch 配对拼接（输出
仍是 N 张），本节点是把 N 帧摊开到一张画布上。
"""
import math

import torch
from PIL import Image, ImageDraw, ImageFont


CAT_COMPOSITE = "⚙️ HXD/🎬 Composite"


def build_grid(frames, columns=4, thumb_size=256, gap=8, label_steps=True):
    """把 IMAGE batch 排成一张网格 PIL 图（纯函数，便于离线测试）。

    frames: (N, H, W, C) float tensor，值域 0..1；N==0 时抛 ValueError。

    格子形状按帧尺寸自适应（IMAGE batch 各帧同尺寸）：
    最长边 = thumb_size，另一边按该比例的宽高比换算，故竖图得到竖格、
    横图得到横格，不再固定正方形。每帧按原比例 contain 进格子、居中放
    在深色底上（若某帧尺寸与 batch 不同仍留边，绝不变形）；label_steps=True 时在
    每格左上角写 "#步号"（带描边保证可读）。
    """
    if not isinstance(frames, torch.Tensor):
        raise TypeError("frames 必须是 torch.Tensor (IMAGE batch)")
    if frames.dim() != 4:
        raise ValueError("frames 必须为 4 维 (N,H,W,C)，实得 %d 维" % frames.dim())
    n = int(frames.shape[0])
    if n == 0:
        raise ValueError("没有可拼接的帧：请先运行采样，确认 Get Preview Frames (HXD) 取到帧")

    cols = max(1, int(columns))
    thumb = max(32, int(thumb_size))
    gutter = max(0, int(gap))

    # 格子形状取帧尺寸（IMAGE batch 各帧同尺寸）：最长边 = thumb，
    # 另一边按原比例换算：竖图 → 竖格，横图 → 横格。
    mh, mw = int(frames.shape[1]), int(frames.shape[2])
    if mw >= mh:  # 横图 / 方图：宽为长边
        cell_w = thumb
        cell_h = max(1, int(round(thumb * mh / mw)))
    else:  # 竖图：高为长边
        cell_h = thumb
        cell_w = max(1, int(round(thumb * mw / mh)))

    rows = math.ceil(n / cols)
    grid_w = cols * cell_w + (cols - 1) * gutter
    grid_h = rows * cell_h + (rows - 1) * gutter
    canvas = Image.new("RGB", (grid_w, grid_h), (24, 24, 24))
    draw = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.load_default(size=max(12, min(cell_w, cell_h) // 9))
    except TypeError:  # 老版 PIL 的 load_default 不接受 size
        font = ImageFont.load_default()

    for i in range(n):
        src = frames[i].detach().cpu().clamp(0.0, 1.0)
        if src.shape[-1] >= 3:
            src = src[..., :3]
        else:
            src = src.expand(-1, -1, 3)
        pil = Image.fromarray((src.numpy() * 255.0).astype("uint8"), "RGB")

        # 保持宽高比 contain 到格子（LANCZOS），居中贴在深色底上；比例
        # 不同的帧（如噪点首帧尺寸不同）仍留边，绝不变形。
        ratio = min(cell_w / pil.width, cell_h / pil.height)
        new_w = max(1, int(round(pil.width * ratio)))
        new_h = max(1, int(round(pil.height * ratio)))
        pil = pil.resize((new_w, new_h), Image.LANCZOS)
        cell_x = (i % cols) * (cell_w + gutter)
        cell_y = (i // cols) * (cell_h + gutter)
        x = cell_x + (cell_w - new_w) // 2
        y = cell_y + (cell_h - new_h) // 2
        canvas.paste(pil, (x, y))

        if label_steps:
            lx = cell_x + 5
            ly = cell_y + 4
            draw.text((lx, ly), "#%d" % (i + 1), fill=(255, 255, 255),
                      font=font, stroke_width=2, stroke_fill=(0, 0, 0))
    return canvas


class PreviewFramesGridHXD:
    """采样中逐帧预览图 → 一张带步号的网格大图。"""

    DESCRIPTION = (
        "预览帧拼图（网格）：把 Get Preview Frames (HXD) 输出的逐帧预览图"
        "（第 1 张 = 第 1 步）排成一张网格大图，可选每格标步号。\n\n"
        "与 Image Concatenate (HXD) 不同：后者按 batch 配对拼接、输出仍是多张；"
        "本节点把 N 帧摊开到同一画布，输出单张 IMAGE，可直接连 Save Image (path) "
        "一次保存全部步数的预览图。格子按帧的宽高比自适应：最长边 = thumb_size，"
        "竖图得到竖格、横图得到横格（格子形状按帧比例），每帧等比居中、深色留边。"
    )
    CATEGORY = CAT_COMPOSITE
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    FUNCTION = "make_grid"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "frames": ("IMAGE", {"tooltip": "Get Preview Frames (HXD) 输出的逐帧序列"}),
            },
            "optional": {
                "columns": ("INT", {"default": 4, "min": 1, "max": 64, "step": 1,
                                    "tooltip": "每行帧数；行数自动计算"}),
                "thumb_size": ("INT", {"default": 256, "min": 32, "max": 1024, "step": 8,
                                       "tooltip": "格子最长边（像素）；另一边按帧宽高比换算，竖图=高256、横图=宽256"}),
                "gap": ("INT", {"default": 8, "min": 0, "max": 64, "step": 1,
                                "tooltip": "格与格之间的间距（像素）"}),
                "label_steps": ("BOOLEAN", {"default": True,
                                            "tooltip": "在每格左上角标注步号 #1、#2…"}),
            },
        }

    def make_grid(self, frames, columns=4, thumb_size=256, gap=8, label_steps=True):
        canvas = build_grid(frames, columns, thumb_size, gap, label_steps)
        import numpy as np
        arr = np.asarray(canvas, dtype=np.float32) / 255.0
        return (torch.from_numpy(arr).unsqueeze(0),)


NODE_CLASS_MAPPINGS = {
    "PreviewFramesGridHXD": PreviewFramesGridHXD,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "PreviewFramesGridHXD": "预览帧拼图（网格）",
}
