# -*- coding: utf-8 -*-
"""图像标签：拼接标签与 H_Label 单图标签共用的渲染/叠加实现。

支持左对齐/居中/右对齐、黑底白字或白底黑字切换；由共用渲染函数统一保证
三处节点（图像拼接 / 多图拼接 / H_Label）行为一致。
"""
import os

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFont

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_LABEL_FONTS = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\NotoSansSC-VF.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    os.path.join(_ROOT, "assets", "fonts", "Inter-Variable.ttf"),
]


def _label_font(size):
    """优先加载可显示中文的字体；找不到时退回 PIL 默认字体。"""
    for path in _LABEL_FONTS:
        if os.path.isfile(path):
            try:
                return ImageFont.truetype(path, size=size)
            except Exception:
                pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _wrap_label_lines(draw, text, font, max_width):
    """按像素宽度对中英文混排文本逐字换行，保留显式换行。"""
    lines = []
    for paragraph in str(text).splitlines() or [""]:
        current = ""
        for char in paragraph:
            candidate = current + char
            if current and draw.textlength(candidate, font=font) > max_width:
                lines.append(current)
                current = char
            else:
                current = candidate
        lines.append(current)
    return lines


LABEL_ALIGNS = ("左对齐", "居中", "右对齐")
LABEL_BG_COLORS = ("黑色", "白色")


def label_colors(bg_color="黑色"):
    """返回 (底色, 文字色)：黑底白字，白底自动黑字。"""
    white = str(bg_color or "黑色").strip().lower() in ("白色", "white", "#ffffff", "#fff")
    return ((255, 255, 255), (0, 0, 0)) if white else ((0, 0, 0), (255, 255, 255))


def _line_x(draw, line, font, width, pad, align):
    """按对齐方式计算一行文字的起始 x。"""
    a = str(align or "左对齐").strip().lower()
    if a in ("居中", "center", "centre"):
        return max(pad, int((width - draw.textlength(line, font=font)) // 2))
    if a in ("右对齐", "right"):
        return max(pad, int(width - pad - draw.textlength(line, font=font)))
    return pad


def render_label(text, width, height, align="左对齐", bg_color="黑色"):
    """生成 [height, width, 3] uint8 标签，支持对齐与黑/白底色，自动换行并缩减字号。"""
    bg, fg = label_colors(bg_color)
    canvas = Image.new("RGB", (max(1, width), max(1, height)), bg)
    content = str(text or "").strip()
    if not content or width < 8 or height < 8:
        return np.full((max(1, height), max(1, width), 3), bg, dtype=np.uint8)
    draw = ImageDraw.Draw(canvas)
    pad = max(3, height // 6)
    max_w = max(1, width - pad * 2)
    max_h = max(1, height - pad * 2)
    size = max(10, int(height * 0.62))
    font = _label_font(size)
    lines = _wrap_label_lines(draw, content, font, max_w)
    line_h = max(1, int(size * 1.22))
    while len(lines) * line_h > max_h and size > 10:
        size = max(10, size - max(2, size // 8))
        font = _label_font(size)
        lines = _wrap_label_lines(draw, content, font, max_w)
        line_h = max(1, int(size * 1.22))
    # 行数仍超出时截断，给末行加省略号
    capacity = max(1, max_h // line_h)
    if len(lines) > capacity:
        lines = lines[:capacity]
        last = lines[-1]
        while last and draw.textlength(last + "…", font=font) > max_w:
            last = last[:-1]
        lines[-1] = last + "…"
    y = max(pad, (height - len(lines) * line_h) // 2)
    for line in lines:
        draw.text((_line_x(draw, line, font, width, pad, align), y), line, fill=fg, font=font)
        y += line_h
    return np.asarray(canvas, dtype=np.uint8)


def label_height_for(image_height):
    """标签条高度随图像高度自适应，且不会超过图像本身。"""
    return min(max(20, int(round(image_height * 0.09))), 80, image_height)


def overlay_label(slot, text, show_label=True, align="左对齐", bg_color="黑色"):
    """把标签叠加到 [B,H,W,C] 张量（或其切片）的底部，原地写入。"""
    if not show_label or not text or not str(text).strip():
        return
    if slot.dim() == 3:
        slot = slot.unsqueeze(-1)
    B, H, W, C = slot.shape
    lh = min(label_height_for(H), H)
    if lh <= 0 or W < 1:
        return
    arr = render_label(str(text), W, lh, align=align, bg_color=bg_color)
    overlay = torch.from_numpy(arr.astype(np.float32) / 255.0).to(
        device=slot.device, dtype=slot.dtype
    )
    if C >= 3:
        slot[:, H - lh:, :, :3] = overlay.unsqueeze(0)
    else:
        slot[:, H - lh:, :, :C] = overlay[..., :1].unsqueeze(0).expand(-1, -1, -1, C)


def paint_label_bar(dst, text, align="左对齐", bg_color="黑色"):
    """把标签写入扩展条带 [B, lh, W, C]（原地写入）。"""
    if not text or not str(text).strip():
        return
    B, lh, W, C = dst.shape
    if lh <= 0 or W < 1:
        return
    overlay = torch.from_numpy(
        render_label(str(text), W, lh, align=align, bg_color=bg_color).astype(np.float32) / 255.0
    ).to(device=dst.device, dtype=dst.dtype)
    if C >= 3:
        dst[:, :, :, :3] = overlay.unsqueeze(0)
        if C > 3:
            dst[:, :, :, 3:] = 1.0
    else:
        dst[:, :, :, :C] = overlay[..., :1].unsqueeze(0).expand(-1, -1, -1, C)


def append_label_canvas(slot, text, show_label=True, align="左对齐", bg_color="黑色"):
    """在底部扩展标签条，不改动原图像素；返回与输入同维度的新张量。"""
    if not show_label or not text or not str(text).strip():
        return slot
    was_3d = slot.dim() == 3
    t = slot.unsqueeze(-1) if was_3d else slot
    B, H, W, C = t.shape
    lh = label_height_for(H)
    if lh <= 0 or W < 1:
        return slot
    out = torch.zeros((B, H + lh, W, C), device=t.device, dtype=t.dtype)
    out[:, :H, :, :] = t
    paint_label_bar(out[:, H:, :, :], text, align=align, bg_color=bg_color)
    return out.squeeze(-1) if was_3d else out
