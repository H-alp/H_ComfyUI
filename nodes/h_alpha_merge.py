# -*- coding: utf-8 -*-
"""H_alphaMerge —— Nuke ChannelMerge 的「Alpha 合并」内核，自研。

A / B 两路任意输入自动取 alpha 或直接用 MASK，做 14 种 Nuke operation 运算，
输出合并后的 MASK。operation 与 Foundry 官方文档逐条对应（小写 a/b 为两路 alpha）：
union(a+b-ab) / plus(a+b) / minus(a-b) / from(b-a) / multiply(ab) / max / min /
absminus / divide(a/b) / xor(a+b-2ab) / in(a*b) / out(a*(1-b)) / stencil(b*(1-a)) /
b if not a(A?A:B)。默认 union，与 Nuke 一致。

mix 在原始 B(0) 与完全合并(1) 间溶解；可选 mask 限制在蒙版非黑区。
尺寸以 B 为基准，A 不同则居中贴入（空白 alpha=0，不拉伸）；batch 末帧补齐；空输入不抛异常。
"""
import logging

import torch

from .any_exists import ANY

logger = logging.getLogger(__name__)

# Nuke ChannelMerge 的 14 种 operation，顺序即下拉顺序，union 为默认（Nuke 默认）。
OPERATIONS = [
    "union", "plus", "minus", "from", "multiply", "max", "min",
    "absminus", "divide", "xor", "in", "out", "stencil", "b if not a",
]


def _to_alpha(t):
    """ANY 输入 -> [B,H,W] alpha/mask；IMAGE 取 alpha（3 通道补 1），MASK 直接用。"""
    if not isinstance(t, torch.Tensor) or t.numel() == 0:
        return None
    if t.dim() >= 4:
        c = t.shape[-1]
        if c >= 4:
            return t[..., 3]
        return torch.ones((t.shape[0], t.shape[1], t.shape[2]), dtype=t.dtype, device=t.device)
    if t.dim() == 3:
        return t
    if t.dim() == 2:
        return t.unsqueeze(0)
    return None


def _fit_center(m, height, width):
    """[B,H,W] 掩码放进目标画布：同尺寸直返，不同尺寸居中贴入，空白 0。"""
    if m.shape[1:3] == (height, width):
        return m
    mh, mw = m.shape[1], m.shape[2]
    out = torch.zeros((m.shape[0], height, width), dtype=m.dtype, device=m.device)
    ox, oy = (width - mw) // 2, (height - mh) // 2
    x0, y0 = max(0, ox), max(0, oy)
    x1, y1 = min(width, ox + mw), min(height, oy + mh)
    sx0, sy0 = max(0, -ox), max(0, -oy)
    cw, ch = x1 - x0, y1 - y0
    if cw > 0 and ch > 0:
        out[:, y0:y1, x0:x1] = m[:, sy0:sy0 + ch, sx0:sx0 + cw]
    return out


def _align_batch(m, batch):
    """batch 不足时以末帧补齐；多出的帧截掉。"""
    if m.shape[0] == batch:
        return m
    if m.shape[0] > batch:
        return m[:batch]
    tail = m[-1:].expand(batch - m.shape[0], -1, -1)
    return torch.cat((m, tail), dim=0)


def apply_operation(a, b, operation):
    """14 种 alpha 运算的纯函数内核；未知 operation 告警后回退 union。"""
    if operation == "union":
        return a + b - a * b
    if operation == "plus":
        return a + b
    if operation == "minus":
        return a - b
    if operation == "from":
        return b - a
    if operation == "multiply":
        return a * b
    if operation == "max":
        return torch.max(a, b)
    if operation == "min":
        return torch.min(a, b)
    if operation == "absminus":
        return torch.abs(a - b)
    if operation == "divide":
        # Nuke: A/B, 0 if A<0 and B<0；alpha 非负，eps 防除零即可。
        return torch.where(b > 0, a / (b + 1e-7), torch.zeros_like(a))
    if operation == "xor":
        return a + b - 2 * a * b
    if operation == "in":
        return a * b
    if operation == "out":
        return a * (1 - b)
    if operation == "stencil":
        return b * (1 - a)
    if operation == "b if not a":
        return torch.where(a > 0, a, b)
    logger.warning("[H_alphaMerge] 未知 operation %r，回退 union", operation)
    return a + b - a * b


class HAlphaMerge:
    DESCRIPTION = (
        "Nuke ChannelMerge 的 Alpha 合并内核：把 A、B 两路的 alpha（或 MASK）按指定运算"
        "合并成一张 MASK。A / B 可接任意图像或蒙版——图像自动取其 alpha（3 通道图视为全不透明），"
        "蒙版直接使用。默认 union（a+b-ab），另有 plus / minus / multiply / max / min / xor / "
        "in / out / stencil 等共 14 种 Nuke 运算。mix 在原始 B 与合并结果之间溶解，"
        "可选 mask 把合并限制在蒙版区域。画布以 B 为准，A 尺寸不同则居中贴入不拉伸。"
    )
    CATEGORY = "⚙️ HXD/🎭 Mask"
    FUNCTION = "merge_alpha"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "A": (ANY, {"tooltip": "第一路：IMAGE 取 alpha，或 MASK 直接用；Nuke 的 A 输入"}),
                "B": (ANY, {"tooltip": "第二路：IMAGE 取 alpha，或 MASK 直接用；画布基准，Nuke 的 B 输入"}),
                "operation": (OPERATIONS, {"default": "union", "tooltip": "Nuke ChannelMerge 的合并运算，默认 union"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "0=原始 B，1=完全合并；在两者之间溶解"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "可选：把合并限制在蒙版非黑区域，与 mix 叠加"}),
            },
        }

    RETURN_TYPES = ("MASK",)
    RETURN_NAMES = ("MASK",)
    OUTPUT_TOOLTIPS = ("合并后的 MASK，值域 [0,1]，可直接接蒙版链路。",)

    def merge_alpha(self, A=None, B=None, operation="union", mix=1.0, mask=None):
        a_raw = _to_alpha(A)
        b_raw = _to_alpha(B)
        if a_raw is None and b_raw is None:
            return (torch.zeros((1, 1, 1), dtype=torch.float32),)

        # 画布基准：优先 B（Nuke 的 output 从 B 拷贝），B 未接则退用 A。
        base = b_raw if b_raw is not None else a_raw
        batch, height, width = base.shape[0], base.shape[1], base.shape[2]

        def place(m):
            if m is None:
                return None
            return _align_batch(_fit_center(m, height, width), batch)

        a = place(a_raw)
        b = place(b_raw)
        if a is None:
            a = b  # Nuke: A 未接时两通道都取自 B
        if b is None:
            b = a  # B 未接（仅 A 有效）时对称兜底

        merged = apply_operation(a, b, operation)
        eff = float(mix) if mix is not None else 1.0
        m_mask = place(_to_alpha(mask))
        if m_mask is not None:
            eff = eff * m_mask.to(merged.dtype)
        result = b + (merged - b) * eff
        return (result.clamp(0.0, 1.0),)


NODE_CLASS_MAPPINGS = {"H_alphaMerge": HAlphaMerge}
NODE_DISPLAY_NAME_MAPPINGS = {"H_alphaMerge": "H_alphaMerge"}
