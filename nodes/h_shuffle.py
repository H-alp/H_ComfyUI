# -*- coding: utf-8 -*-
"""H_Shuffle —— Nuke 风格通道重映射（通道拷贝），自研。

Nuke 的 Shuffle 把输入层的通道重新分配到输出层的通道。新版（Shuffle1）
的「Input Layer → Output Layer 连线」与旧版（Shuffle2）的「矩阵表」功能等价：
每个输出通道选一个来源通道（或常量 0/1）。本节点取这一共同内核，
用 V1 combo 下拉表达来源（矩阵的一行），不硬复刻拖拽连线 UI。

与项目内 H_Transform / H_Merge 同属 ⚙️ HXD/🎬 Composite。相对 Nuke 的缩减：
  1. 通道集固定为 RGBA（ComfyUI IMAGE 的原生通道），不支持任意命名通道/多层；
  2. 两个输入 IMAGE（A / B）各贡献 4 个来源通道，另有常量 0 / 1；
  3. 输出固定 RGBA IMAGE + 一份 MASK（= alpha 通道，便于直接接遮罩链路）。

ComfyUI 的 IMAGE 为 [B,H,W,3|4]；3 通道时 alpha 视为 1。B 与 A 尺寸不同时
居中贴入（与 H_Merge 的语义一致，不拉伸）；batch 不同时短的一方以末帧补齐。
"""
import logging

import torch

logger = logging.getLogger(__name__)

# 来源下拉项；每个输出通道独立选择。解析时逐字匹配，不做模糊匹配。
CHANNEL_NAMES = ("red", "green", "blue", "alpha")
SOURCE_CHOICES = (
    "A.red", "A.green", "A.blue", "A.alpha",
    "B.red", "B.green", "B.blue", "B.alpha",
    "0", "1",
)


def _valid(t):
    return isinstance(t, torch.Tensor) and t.numel() > 0 and t.dim() >= 3


def _rgba(t):
    """[B,H,W,3|4] -> [B,H,W,4]；3 通道补 alpha=1，单通道当灰度。"""
    if t.dim() == 3:
        t = t.unsqueeze(0)
    c = t.shape[-1]
    if c >= 4:
        return t[..., :4]
    if c == 3:
        ones = torch.ones_like(t[..., :1])
        return torch.cat((t, ones), dim=-1)
    if c == 1:
        return t.repeat(1, 1, 1, 4)
    # 异常通道数（0/2）：补到 4，alpha=1，不抛异常
    pad = t.new_ones((t.shape[0], t.shape[1], t.shape[2], 4 - c))
    return torch.cat((t, pad[..., :max(0, 4 - c)]), dim=-1) if c < 4 else t[..., :4]


def _fit_center(t, height, width):
    """把 [B,H,W,4] 放进目标画布：同尺寸直返，不同尺寸居中贴入，空白 alpha=0。"""
    if t.shape[1:3] == (height, width):
        return t
    th, tw = t.shape[1], t.shape[2]
    out = torch.zeros((t.shape[0], height, width, 4), dtype=t.dtype, device=t.device)
    out[..., 3] = 0.0
    ox, oy = (width - tw) // 2, (height - th) // 2
    x0, y0 = max(0, ox), max(0, oy)
    x1, y1 = min(width, ox + tw), min(height, oy + th)
    sx0, sy0 = max(0, -ox), max(0, -oy)
    cw, ch = x1 - x0, y1 - y0
    if cw > 0 and ch > 0:
        out[:, y0:y1, x0:x1, :] = t[:, sy0:sy0 + ch, sx0:sx0 + cw, :]
    return out


def _align_batch(t, batch):
    """batch 不足时以末帧补齐；多出的帧截掉。"""
    if t.shape[0] == batch:
        return t
    if t.shape[0] > batch:
        return t[:batch]
    tail = t[-1:].expand(batch - t.shape[0], -1, -1, -1)
    return torch.cat((t, tail), dim=0)


def _empty_rgba():
    return torch.zeros((1, 1, 1, 4), dtype=torch.float32)


class HShuffle:
    DESCRIPTION = (
        "Nuke 风格通道重映射（Shuffle）：把 A / B 两路图像的 R/G/B/Alpha 通道"
        "按需拷贝进输出的四个通道，也可填常量 0（黑）或 1（白）。"
        "默认 A.red→R、A.green→G、A.blue→B、A.alpha→A，即原样透传 A；"
        "典型用法：A 的 RGB + B 的 red 当 Alpha（用 B 的蒙版抠 A）。"
        "输出 RGBA IMAGE 与一份 MASK（= Alpha 通道）。"
        "画布以 A 为准；B 尺寸不同则居中贴入（不拉伸），batch 不同以末帧补齐。"
    )
    CATEGORY = "⚙️ HXD/🎬 Composite"
    FUNCTION = "shuffle"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image_a": ("IMAGE", {"tooltip": "画布与尺寸基准；默认其 RGBA 原样输出"}),
                "red_from": (list(SOURCE_CHOICES), {"default": "A.red", "tooltip": "输出 R 通道取自哪一路"}),
                "green_from": (list(SOURCE_CHOICES), {"default": "A.green", "tooltip": "输出 G 通道取自哪一路"}),
                "blue_from": (list(SOURCE_CHOICES), {"default": "A.blue", "tooltip": "输出 B 通道取自哪一路"}),
                "alpha_from": (list(SOURCE_CHOICES), {"default": "A.alpha", "tooltip": "输出 Alpha 通道取自哪一路"}),
            },
            "optional": {
                "image_b": ("IMAGE", {"tooltip": "第二个输入层；不接时所有 B.* 来源取 0（Alpha 为 0）"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "MASK")
    OUTPUT_TOOLTIPS = (
        "重映射后的 RGBA 图像",
        "输出 Alpha 通道作为灰度 MASK，可直接接蒙版链路",
    )

    def shuffle(self, image_a, red_from="A.red", green_from="A.green",
                blue_from="A.blue", alpha_from="A.alpha", image_b=None):
        a_valid, b_valid = _valid(image_a), _valid(image_b)
        if not a_valid and not b_valid:
            empty = _empty_rgba()
            return (empty, empty[..., 3])

        a = _rgba(image_a) if a_valid else None
        b = _rgba(image_b) if b_valid else None
        base = a if a is not None else b
        batch = base.shape[0]
        height, width = base.shape[1], base.shape[2]
        dtype, device = base.dtype, base.device

        a = _align_batch(_fit_center(a, height, width), batch) if a is not None else None
        b = _align_batch(_fit_center(b, height, width), batch) if b is not None else None
        if a is None:
            # A 为空而 B 有效：A.* 来源取 0（Alpha=0）
            a = torch.zeros((batch, height, width, 4), dtype=dtype, device=device)
        if b is None:
            # B 未接：B.* 来源取 0（Alpha=0），与 Nuke 空输入层语义一致
            b = torch.zeros((batch, height, width, 4), dtype=dtype, device=device)

        pool = {}
        for layer, tensor in (("A", a), ("B", b)):
            for idx, ch in enumerate(CHANNEL_NAMES):
                pool[layer + "." + ch] = tensor[..., idx]

        def pick(source):
            if source == "0":
                return torch.zeros((batch, height, width), dtype=dtype, device=device)
            if source == "1":
                return torch.ones((batch, height, width), dtype=dtype, device=device)
            channel = pool.get(source)
            if channel is None:
                logger.warning("[H_Shuffle] 未知来源 %r，按常量 0 处理", source)
                return torch.zeros((batch, height, width), dtype=dtype, device=device)
            return channel

        out = torch.stack(
            (pick(red_from), pick(green_from), pick(blue_from), pick(alpha_from)), dim=-1
        )
        return (out, out[..., 3])


NODE_CLASS_MAPPINGS = {"H_Shuffle": HShuffle}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Shuffle": "H_Shuffle"}
