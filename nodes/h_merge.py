# -*- coding: utf-8 -*-
"""H_Merge —— Nuke 风格 A over B 合成，A 为前景、B 为背景。

移植自 nuke-nodes-comfyui/merge_nodes.py 的 Porter-Duff / 混合模式（MIT）。
原作 Copyright (c) 2025 Sumit Chatterjee，许可证全文见
licenses/nuke-nodes-comfyui-LICENSE.txt。相对上游的改动：
  1. 注册名 H_Merge / 菜单 ⚙️ HXD/🎬 Composite；
  2. 不做 A->B 拉伸：前景按 B 的 format 画布左上角对齐贴入（Nuke 语义），
     这样 H_Transform 的位移不会被插值拉伸；尺寸不一致时居中对齐；
  3. 经 panel_ui 回传 A/B 的固定名源图供前端画板叠加预览；
  4. v0.8.5：画板收进「高级 ▾」默认隐藏；operation 补齐 Nuke 的
     from / conjoint-over / disjoint-over / geometric；
  5. v0.8.6：输出不再 clamp(0,1)，保留 Nuke 浮点范围（负值/超界值），
     由保存/显示端各自 clip。
"""
import logging

import torch
import torch.nn.functional as F

from .helpers.panel_source import panel_ui

logger = logging.getLogger(__name__)

OPERATIONS = [
    # Nuke Merge operation 全集（下划线对应 UI 的连字符）。
    # from / conjoint-over / disjoint-over / geometric 为 v0.8.5 补齐项。
    "over", "under", "plus", "minus", "from", "multiply", "screen", "overlay",
    "soft_light", "hard_light", "color_dodge", "color_burn", "darken",
    "lighten", "difference", "exclusion", "conjoint_over", "disjoint_over",
    "geometric", "average", "divide", "min", "max",
    "mask", "stencil", "matte", "hypot", "in", "out", "atop", "xor", "copy",
]


def _ensure_batch(t):
    return t.unsqueeze(0) if t is not None and t.dim() == 3 else t


def _rgba(t):
    """拆成 [rgb(...,3), alpha(...,1)]；无 alpha 通道时 alpha=1。"""
    if t.shape[-1] >= 4:
        return t[..., :3], t[..., 3:4]
    if t.shape[-1] == 1:
        return t.repeat(1, 1, 1, 3), torch.ones_like(t[..., :1])
    return t[..., :3], torch.ones_like(t[..., :1])


def _prepare_merge_mask(mask, bh, bw, invert=False):
    """把 ComfyUI MASK 规整为 [B,H,W,1] float 并对齐到 (bh,bw)。

    ComfyUI 的 MASK 是 3D [B,H,W]（无通道维），与 IMAGE 的 [B,H,W,C] 不同。
    **不可复用 _ensure_batch**：那会把 [B,H,W] 误判成缺通道 IMAGE 而 unsqueeze
    成 [1,B,H,W]，随后按通道切片会截掉整张遮罩只留第一列 -> 遮罩完全失效。

    - 2D [H,W] / 3D [B,H,W] / 4D [B,H,W,1] 均可；4D 且末维>1 取首通道。
    - 尺寸不符用 bilinear 插值；batch=1 广播到目标 batch，其余按 repeat/截断对齐。
    - invert=True 时 1-m（白区↔黑区）；全程 clamp(0,1)。
    """
    if not isinstance(mask, torch.Tensor) or mask.numel() == 0:
        return None
    m = mask
    if m.dim() == 2:
        m = m.unsqueeze(0)             # [H,W] -> [1,H,W]
    if m.dim() == 3:
        m = m.unsqueeze(-1)            # [B,H,W] -> [B,H,W,1]（ComfyUI 标准）
    elif m.dim() == 4:
        if m.shape[-1] > 1:            # 误传 RGBA 时取首通道
            m = m[..., :1]
    else:
        return None
    if m.shape[1:3] != (bh, bw):
        m = F.interpolate(m.permute(0, 3, 1, 2), size=(bh, bw),
                          mode="bilinear", align_corners=False).permute(0, 2, 3, 1)
    m = m.clamp(0.0, 1.0)
    if invert:
        m = 1.0 - m
    return m


def _match_mask_batch(m, batch):
    """把 [B,H,W,1] 的遮罩 batch 对齐到目标 batch（1 广播，多余截断，不足循环）。"""
    b = m.shape[0]
    if b == batch:
        return m
    if b == 1:
        return m.expand(batch, -1, -1, -1)
    if b > batch:
        return m[:batch]
    reps = (batch + b - 1) // b
    return m.repeat(reps, 1, 1, 1)[:batch]


def _fit_foreground(a, bh, bw):
    """把 A 放进目标画布 (bh,bw)：同尺寸直接用；不同尺寸居中贴入，空白 alpha=0。

    只做整数像素居中平移 + 补边/裁剪，**不做缩放**（不拉伸 A）。
    A 比画布大时被裁的多余部分由调用方通过画幅规则避免（见 merge 的 use_a）。
    """
    if a.shape[1:3] == (bh, bw):
        return a
    ah, aw = a.shape[1], a.shape[2]
    out = torch.zeros((a.shape[0], bh, bw, a.shape[3]), dtype=a.dtype, device=a.device)
    ox, oy = (bw - aw) // 2, (bh - ah) // 2
    x0, y0 = max(0, ox), max(0, oy)
    x1, y1 = min(bw, ox + aw), min(bh, oy + ah)
    sx0, sy0 = max(0, -ox), max(0, -oy)
    cw, ch = x1 - x0, y1 - y0
    if cw > 0 and ch > 0:
        out[:, y0:y1, x0:x1, :] = a[:, sy0:sy0 + ch, sx0:sx0 + cw, :]
    return out


def _rgba_rgba(t):
    """确保 4 通道 RGBA（无 alpha 的 IMAGE 补 alpha=1；灰度/单通道转 RGB+alpha）。"""
    if t.shape[-1] >= 4:
        return t[..., :4]
    rgb, alpha = _rgba(t)
    return torch.cat([rgb, alpha], dim=3)


def _decide_canvas(ah, aw, bh, bw):
    """输出画幅规则：A 任一维大于 B -> 整张用 A 画幅；否则用 B（旧行为，零回归）。

    返回 (oh, ow, use_a)。逐位整数比较，不做面积/比例判断。
    """
    use_a = (aw > bw) or (ah > bh)
    return (ah, aw, True) if use_a else (bh, bw, False)


def _blend(a_rgb, b_rgb, a_alpha, b_alpha, operation):
    """返回 (result_rgb, result_alpha)，公式与 nuke-nodes-comfyui 逐字一致。"""
    if operation == "over":
        return a_rgb * a_alpha + b_rgb * (1 - a_alpha), a_alpha + b_alpha * (1 - a_alpha)
    if operation == "under":
        return b_rgb * b_alpha + a_rgb * (1 - b_alpha), b_alpha + a_alpha * (1 - b_alpha)
    if operation == "plus":
        return a_rgb + b_rgb, a_alpha + b_alpha
    if operation == "minus":
        # 历史语义：本插件的 minus 一直是 B-A（兼容旧工作流，不改）。
        return b_rgb - a_rgb, b_alpha
    if operation == "from":
        # Nuke: from = B-A（"Image A is subtracted from B"）。RGB 与 alpha 同式。
        return b_rgb - a_rgb, b_alpha - a_alpha
    if operation in ("conjoint_over", "disjoint_over"):
        # Nuke: conjoint-over = A+B(1-a)/b，a>b 时取 A；
        #       disjoint-over = A+B(1-a)/b，a+b<1 时取 A+B。
        # b≈0 时按「B 不可见」处理，直接取 A，避免除零爆值。
        b = b_alpha.clamp_min(1e-4)
        no_b = b_alpha <= 1e-4
        if operation == "conjoint_over":
            use_a = (a_alpha > b_alpha) | no_b
            blended = torch.where(use_a, a_rgb, a_rgb + b_rgb * (1 - a_alpha) / b)
            alpha = torch.where(use_a, a_alpha, a_alpha + b_alpha * (1 - a_alpha) / b)
        else:
            no_overlap = ((a_alpha + b_alpha) < 1) & (~no_b)
            blended = torch.where(no_b, a_rgb,
                                  torch.where(no_overlap, a_rgb + b_rgb,
                                              a_rgb + b_rgb * (1 - a_alpha) / b))
            alpha = torch.where(no_b, a_alpha,
                                torch.where(no_overlap, a_alpha + b_alpha,
                                            a_alpha + b_alpha * (1 - a_alpha) / b))
        return blended, alpha
    if operation == "copy":
        return a_rgb, a_alpha
    if operation == "in":
        return a_rgb * b_alpha, a_alpha * b_alpha
    if operation == "out":
        return a_rgb * (1 - b_alpha), a_alpha * (1 - b_alpha)
    if operation == "atop":
        return a_rgb * a_alpha * b_alpha + b_rgb * (1 - a_alpha), b_alpha
    if operation == "xor":
        return (a_rgb * (1 - b_alpha) + b_rgb * (1 - a_alpha),
                a_alpha * (1 - b_alpha) + b_alpha * (1 - a_alpha))
    if operation == "mask":
        return a_rgb, a_alpha * b_alpha
    if operation == "stencil":
        return a_rgb, a_alpha * (1 - b_alpha)
    if operation == "matte":
        return b_rgb * a_alpha, b_alpha * a_alpha

    if operation == "geometric":
        # Nuke: geometric = 2AB/(A+B)（两图及 alpha 同式）。
        denom = (a_rgb + b_rgb).clamp_min(1e-4)
        blended = 2 * a_rgb * b_rgb / denom
        aden = (a_alpha + b_alpha).clamp_min(1e-4)
        alpha = 2 * a_alpha * b_alpha / aden
        return blended, alpha

    if operation == "multiply":
        blended = a_rgb * b_rgb
    elif operation == "screen":
        blended = 1 - (1 - a_rgb) * (1 - b_rgb)
    elif operation == "overlay":
        blended = torch.where(b_rgb < 0.5, 2 * a_rgb * b_rgb, 1 - 2 * (1 - a_rgb) * (1 - b_rgb))
    elif operation == "soft_light":
        blended = torch.where(
            a_rgb < 0.5,
            b_rgb - (1 - 2 * a_rgb) * b_rgb * (1 - b_rgb),
            b_rgb + (2 * a_rgb - 1) * (torch.sqrt(b_rgb.clamp(0, 1)) - b_rgb),
        )
    elif operation == "hard_light":
        blended = torch.where(a_rgb < 0.5, 2 * a_rgb * b_rgb, 1 - 2 * (1 - a_rgb) * (1 - b_rgb))
    elif operation == "color_dodge":
        blended = torch.where(a_rgb >= 1, torch.ones_like(b_rgb), torch.clamp(b_rgb / (1 - a_rgb + 1e-7), 0, 1))
    elif operation == "color_burn":
        blended = torch.where(a_rgb <= 0, torch.zeros_like(b_rgb), 1 - torch.clamp((1 - b_rgb) / (a_rgb + 1e-7), 0, 1))
    elif operation == "darken" or operation == "min":
        blended = torch.min(a_rgb, b_rgb)
    elif operation == "lighten" or operation == "max":
        blended = torch.max(a_rgb, b_rgb)
    elif operation == "difference":
        blended = torch.abs(a_rgb - b_rgb)
    elif operation == "exclusion":
        blended = a_rgb + b_rgb - 2 * a_rgb * b_rgb
    elif operation == "average":
        blended = (a_rgb + b_rgb) / 2
    elif operation == "divide":
        blended = torch.clamp(b_rgb / (a_rgb + 1e-7), 0, 1)
    elif operation == "hypot":
        blended = torch.clamp(torch.sqrt(a_rgb * a_rgb + b_rgb * b_rgb), 0, 1)
    else:
        blended = a_rgb
    return blended * a_alpha + b_rgb * (1 - a_alpha), a_alpha + b_alpha * (1 - a_alpha)


class HMerge:
    DESCRIPTION = (
        "Nuke 风格合成：A（前景，接 H_Transform）over B（背景）。"
        "A 按 B 的 format 画布居中贴入，不做拉伸，H_Transform 的位移语义得以保留。"
        "节点内嵌画板显示 A/B 叠加，收在「高级 ▾」中默认隐藏，点开后可在前景上拖动手柄修改上游 H_Transform 的平移与缩放。"
        "输出保留浮点范围（from/minus 可出负值、plus 可超 1），不在节点内 clamp；保存/显示端自行 clip。"
    )
    CATEGORY = "⚙️ HXD/🎬 Composite"
    FUNCTION = "merge"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "A": ("IMAGE", {"tooltip": "前景图层（建议接 H_Transform 输出，带 alpha）"}),
                "B": ("IMAGE", {"tooltip": "背景图层，决定输出 format 尺寸"}),
                "operation": (OPERATIONS, {"default": "over"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
            },
            "optional": {
                "mask": ("MASK",),
                "invert_mask": ("BOOLEAN", {"default": False, "tooltip": "反相遮罩：反向选择合成生效区域（白区↔黑区）"}),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    OUTPUT_TOOLTIPS = ("合成结果 IMAGE（A 带 alpha 时输出 RGBA）。",)

    def merge(self, A, B, operation, mix, mask=None, invert_mask=False, unique_id=None):
        if not isinstance(B, torch.Tensor) or B.numel() == 0:
            empty = torch.zeros((1, 1, 1, 3), dtype=torch.float32)
            return panel_ui(empty, unique_id, (empty,), extra={"hxd_merge_meta": [{}]})
        b = _ensure_batch(B)
        a = _ensure_batch(A) if isinstance(A, torch.Tensor) and A.numel() else torch.zeros_like(b)
        bh, bw = b.shape[1], b.shape[2]
        ah, aw = a.shape[1], a.shape[2]
        oh, ow, use_a = _decide_canvas(ah, aw, bh, bw)
        # A 画幅：A 本身就是 oh×ow（H_Transform 输出恒为 format 尺寸），原生铺满不缩放；
        #   B 居中贴入并补透明边（RGB 的 B 也补 alpha，保证留空是真透明而非黑边）。
        # B 画幅（旧行为）：A 居中贴入 B，尺寸不一致时裁剪/补边，逐位不变。
        a = _fit_foreground(a, oh, ow)
        b = _fit_foreground(_rgba_rgba(b) if use_a else b, oh, ow)
        a_rgb, a_alpha = _rgba(a)
        b_rgb, b_alpha = _rgba(b)
        result_rgb, result_alpha = _blend(a_rgb, b_rgb, a_alpha, b_alpha, operation)
        result = torch.cat([result_rgb, result_alpha], dim=3)
        original = torch.cat([b_rgb, b_alpha], dim=3)
        result = original + (result - original) * float(mix)
        m = _prepare_merge_mask(mask, oh, ow, invert=bool(invert_mask))
        if m is not None:
            m = _match_mask_batch(m, result.shape[0])
            result = original + (result - original) * m.to(result.dtype)
        # 不做 clamp(0,1)：Nuke 的浮点管线允许 from/minus 产生负值、plus 产生 >1，
        # 中间链路必须保留符号才能往返还原（from→plus 回到原图）。PNG/JPEG 保存
        # 端各自 clip 到 0..255，EXR 则保留扩展值；显示节点也普遍 clip，无需在此截断。
        if not (a.shape[-1] >= 4 or b.shape[-1] >= 4):
            result = result[..., :3]
        meta = {
            "bw": bw, "bh": bh,
            "aw": a.shape[2], "ah": a.shape[1],
            "ow": ow, "oh": oh, "use_a": use_a,
            "operation": operation, "mix": float(mix),
        }
        # 源图存 B（背景）：前端画板加载 B + 上游 H_Transform 的源图，纯前端 2D 叠加预览。
        return panel_ui(b, unique_id, (result,), out_image=result,
                        extra={"hxd_merge_meta": [meta]})


NODE_CLASS_MAPPINGS = {"H_Merge": HMerge}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Merge": "H_Merge"}
