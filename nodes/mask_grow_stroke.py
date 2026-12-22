# H_ComfyUI — Mask Grow / Mask Stroke
# 移植自 ComfyUI_LayerStyle（MIT License, Copyright (c) 2023 chflame163）
# 源文件：py/mask_grow.py、py/mask_stroke.py；依赖纯函数取自 py/imagefunc.py
# 许可证全文：licenses/ComfyUI_LayerStyle-LICENSE.txt
#
# 只内置四个纯函数（tensor2pil / image2mask / expand_mask / subtract_mask），
# 不导入 imagefunc.py —— 后者会连带 torchvision / transformers / skimage。
# 注册名加 HXD 后缀：原插件仍在 custom_nodes 加载，键会冲突。

import numpy as np
import torch
from PIL import Image, ImageFilter

try:
    import scipy.ndimage as _snd
except Exception:  # pragma: no cover - 环境缺 scipy 时走 numpy 兜底
    _snd = None

CAT_MASK = "⚙️ HXD/🎭 Mask"

# 与 LayerStyle expand_mask 完全相同的十字结构核（中心 + 四邻域）
_CROSS = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], dtype=bool)


def tensor2pil(t_image: torch.Tensor) -> Image.Image:
    """与 LayerStyle imagefunc.tensor2pil 等价：float tensor → uint8 PIL。"""
    if t_image.dtype != torch.float32:
        t_image = t_image.float()
    arr = np.clip(255.0 * t_image.detach().cpu().numpy().squeeze(), 0, 255).astype(np.uint8)
    return Image.fromarray(arr)


def image2mask(image: Image.Image) -> torch.Tensor:
    """与 LayerStyle imagefunc.image2mask 等价：PIL → (1,H,W) float 0~1 mask。"""
    gray = image if image.mode == "L" else image.convert("L")
    arr = np.asarray(gray, dtype=np.float32) / 255.0
    return torch.from_numpy(np.ascontiguousarray(arr[None, ...]))


def _morph_numpy(m: np.ndarray, grow: int) -> np.ndarray:
    """scipy 缺失时的兜底：十字核 repeat 膨胀/腐蚀，reflect 边界。"""
    out = m
    for _ in range(abs(grow)):
        padded = np.pad(out, 1, mode="reflect")
        h, w = out.shape
        acc = padded[1:1 + h, 1:1 + w] if grow > 0 else None
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if not _CROSS[dy + 1, dx + 1]:
                    continue
                window = padded[1 + dy:1 + dy + h, 1 + dx:1 + dx + w]
                if grow > 0:
                    acc = np.maximum(acc, window)
                else:
                    acc = window.copy() if acc is None else np.minimum(acc, window)
        out = acc
    return out


def expand_mask(mask: torch.Tensor, grow: int, blur: int) -> torch.Tensor:
    """LayerStyle imagefunc.expand_mask：先十字核膨胀/腐蚀 |grow| 次，再高斯模糊。"""
    grow = int(grow or 0)
    blur = int(blur or 0)
    out = []
    for m in mask.reshape((-1, mask.shape[-2], mask.shape[-1])):
        arr = m.detach().cpu().numpy().astype(np.float32)
        if grow:
            if _snd is not None:
                op = _snd.grey_dilation if grow > 0 else _snd.grey_erosion
                for _ in range(abs(grow)):
                    arr = op(arr, footprint=_CROSS)
            else:
                arr = _morph_numpy(arr, grow)
        pil = tensor2pil(torch.from_numpy(arr)).filter(ImageFilter.GaussianBlur(blur))
        out.append(image2mask(pil))
    return torch.cat(out, dim=0)


def subtract_mask(masks_a: torch.Tensor, masks_b: torch.Tensor) -> torch.Tensor:
    """LayerStyle imagefunc.subtract_mask：A - B 截下界（上限 255 对 0~1 mask 无效）。"""
    return torch.clamp(masks_a - masks_b, 0, 255)


def _apply(mask: torch.Tensor, invert_mask: bool, fn, node_name: str) -> torch.Tensor:
    """两个节点共用的 batch 循环：可选反相 → tensor→PIL→mask → 逐张变换 → cat。"""
    m = mask.detach().cpu().float()
    if m.dim() == 2:
        m = m.unsqueeze(0)
    ret = []
    for one in m:
        if invert_mask:
            one = 1.0 - one
        pil = tensor2pil(one.unsqueeze(0)).convert("L")
        ret.append(fn(image2mask(pil)))
    result = torch.cat(ret, dim=0)
    print(f"[HXD] {node_name}: processed {len(ret)} mask(s).")
    return result


class MaskGrowHXD:
    """按像素扩张（grow 可负＝收缩）并高斯模糊蒙版，对应 LayerStyle MaskGrow。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "mask": ("MASK",),
                "invert_mask": ("BOOLEAN", {"default": True}),
                "grow": ("INT", {"default": 4, "min": -999, "max": 999, "step": 1}),
                "blur": ("INT", {"default": 4, "min": 0, "max": 999, "step": 1}),
            },
        }

    RETURN_TYPES = ("MASK",)
    RETURN_NAMES = ("mask",)
    FUNCTION = "mask_grow"
    CATEGORY = CAT_MASK

    def mask_grow(self, mask, invert_mask, grow, blur):
        return (_apply(
            mask, invert_mask,
            lambda m: expand_mask(m, grow, blur),
            "MaskGrow",
        ),)


class MaskStrokeHXD:
    """生成环形描边蒙版：外轮廓减去内轮廓，对应 LayerStyle MaskStroke。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "mask": ("MASK",),
                "invert_mask": ("BOOLEAN", {"default": True}),
                "stroke_grow": ("INT", {"default": 0, "min": -999, "max": 999, "step": 1}),
                "stroke_width": ("INT", {"default": 20, "min": 0, "max": 999, "step": 1}),
                "blur": ("INT", {"default": 6, "min": 0, "max": 100, "step": 1}),
            },
        }

    RETURN_TYPES = ("MASK",)
    RETURN_NAMES = ("mask",)
    FUNCTION = "mask_stroke"
    CATEGORY = CAT_MASK

    def mask_stroke(self, mask, invert_mask, stroke_grow, stroke_width, blur):
        def _stroke(m):
            grow_offset = int(stroke_width / 2)
            inner_stroke = stroke_grow - grow_offset
            outer_stroke = inner_stroke + stroke_width
            inner_mask = expand_mask(m, inner_stroke, blur)
            outer_mask = expand_mask(m, outer_stroke, blur)
            return subtract_mask(outer_mask, inner_mask)

        return (_apply(mask, invert_mask, _stroke, "MaskStroke"),)


NODE_CLASS_MAPPINGS = {
    "MaskGrowHXD": MaskGrowHXD,
    "MaskStrokeHXD": MaskStrokeHXD,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "MaskGrowHXD": "Mask Grow (HXD)",
    "MaskStrokeHXD": "Mask Stroke (HXD)",
}
