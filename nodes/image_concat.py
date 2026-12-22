# -*- coding: utf-8 -*-
"""图像合并 / 图像合并多个 —— 移植自 ComfyUI-KJNodes。

GPL-3.0 衍生作品 · 源仓库 https://github.com/kijai/ComfyUI-KJNodes
Copyright (C) kijai / ComfyUI-KJNodes contributors。许可证全文见
licenses/ComfyUI-KJNodes-LICENSE.txt。

相对源实现的改动：
  1. V3 io.ComfyNode -> V1 schema（本插件统一 V1 映射；V3 entrypoint 在已有
     V1 mapping 时会被 ComfyUI 忽略）；
  2. 注册名 ImageConcanate / ImageConcatMulti -> ImageConcatHXD /
     ImageConcatMultiHXD（源插件仍在加载，避免 NODE_CLASS_MAPPINGS 键冲突）；
  3. 菜单 KJNodes/image -> ⚙️ HXD/🎬 Composite，显示名加 (HXD)；
  4. 输入/输出用 AnyType("*") 保留源实现「IMAGE/MASK 双类型、输出跟随 image1」
     的语义（V1 无 MatchType）；Multi 的 accept_all_inputs 在 V1 侧用
     FlexibleOptionalInputType 等价实现；
  5. 前端动态 image_N 插槽独立为 web/hxd_image_concat.js，不引 KJNodes 的
     jsnodes.js / utility.js。
"""
import torch
import torch.nn.functional as F
from comfy import model_management
from comfy.utils import ProgressBar

from .any_exists import ANY
from .any_switch import FlexibleOptionalInputType

CAT_COMPOSITE = "⚙️ HXD/🎬 Composite"
DIRECTIONS = ["right", "down", "left", "up"]


def concatenate(image1, image2, direction, match_image_size, first_image_shape=None):
    """ImageConcanate.concatenate 的等价实现（逻辑逐项保留）。

    IMAGE 为 BHWC、MASK 为 BHW；输出类型跟随 image1，image2 先转换成同类型，
    再把 MASK 统一补一维到 BHW1，后续只按 BHWC 处理。
    """
    output_is_mask = image1.dim() == 3
    if output_is_mask and image2.dim() == 4:
        ch = min(3, image2.shape[-1])
        image2 = image2[..., :ch].mean(dim=-1)
    elif not output_is_mask and image2.dim() == 3:
        image2 = image2.unsqueeze(-1).expand(-1, -1, -1, image1.shape[-1])
    if output_is_mask:
        image1 = image1.unsqueeze(-1)
        image2 = image2.unsqueeze(-1)

    bs1 = image1.shape[0]
    bs2 = image2.shape[0]
    B = max(bs1, bs2)

    H1, W1 = image1.shape[1], image1.shape[2]
    C1, C2 = image1.shape[-1], image2.shape[-1]
    out_C = max(C1, C2)

    if match_image_size:
        target_shape = first_image_shape if first_image_shape is not None else image1.shape
        orig_aspect = image2.shape[2] / image2.shape[1]
        if direction in ('left', 'right'):
            H2 = target_shape[1]
            W2 = int(H2 * orig_aspect)
        else:
            W2 = target_shape[2]
            H2 = int(W2 / orig_aspect)
    else:
        H2, W2 = image2.shape[1], image2.shape[2]

    if direction in ('right', 'left'):
        out_H, out_W = max(H1, H2), W1 + W2
    else:
        out_H, out_W = H1 + H2, max(W1, W2)

    if direction == 'right':
        i1_y, i1_x, i2_y, i2_x = (out_H - H1) // 2, 0, (out_H - H2) // 2, W1
    elif direction == 'left':
        i1_y, i1_x, i2_y, i2_x = (out_H - H1) // 2, W2, (out_H - H2) // 2, 0
    elif direction == 'down':
        i1_y, i1_x, i2_y, i2_x = 0, (out_W - W1) // 2, H1, (out_W - W2) // 2
    else:  # 'up'
        i1_y, i1_x, i2_y, i2_x = H2, (out_W - W1) // 2, 0, (out_W - W2) // 2

    output = torch.zeros(
        (B, out_H, out_W, out_C),
        dtype=model_management.intermediate_dtype(),
        device=model_management.intermediate_device(),
    )

    def write(dst, src, src_C):
        if dst.shape[-1] == src_C:
            dst.copy_(src)
        else:
            dst[..., :src_C].copy_(src)
            dst[..., src_C:].fill_(1.0)

    slot1 = output[:, i1_y:i1_y + H1, i1_x:i1_x + W1, :]
    if bs1 == B:
        write(slot1, image1, C1)
    else:
        write(slot1[:bs1], image1, C1)
        write(slot1[bs1:], image1[-1:].expand(B - bs1, -1, -1, -1), C1)
    del slot1

    slot2 = output[:, i2_y:i2_y + H2, i2_x:i2_x + W2, :]
    if match_image_size:
        pbar = ProgressBar(B)
        device = model_management.get_torch_device()
        for i in range(B):
            src_i = min(i, bs2 - 1)
            frame = image2[src_i:src_i + 1].to(device, non_blocking=True).permute(0, 3, 1, 2)
            resized = F.interpolate(frame, size=(H2, W2), mode='bicubic', antialias=True).permute(0, 2, 3, 1)
            write(slot2[i:i + 1], resized, C2)
            del frame, resized
            pbar.update(1)
    else:
        if bs2 == B:
            write(slot2, image2, C2)
        else:
            write(slot2[:bs2], image2, C2)
            write(slot2[bs2:], image2[-1:].expand(B - bs2, -1, -1, -1), C2)
    del slot2

    if output_is_mask:
        return output.squeeze(-1)
    return output


class ImageConcatHXD:
    """Concatenates image2 to image1 in the specified direction."""

    DESCRIPTION = (
        "图像合并：把 image2 拼接到 image1 的指定方向（right/down/left/up）。\n\n"
        "两个输入都接受 IMAGE 或 MASK，输出类型跟随 image1；另一侧若类型不同会自动转换"
        "（图像转遮罩取 RGB 均值，遮罩转图像复制通道）。match_image_size=True 时按"
        "image2 原始宽高比缩放到 image1 的共享边长；False 时保持原尺寸，共享轴较短的"
        "图像居中补零，不会报错。"
    )
    CATEGORY = CAT_COMPOSITE
    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("output",)
    FUNCTION = "concat"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image1": (ANY, {"tooltip": "基准图；输出类型跟随它（IMAGE 或 MASK）"}),
                "image2": (ANY, {"tooltip": "被拼接的图，可独立为 IMAGE 或 MASK"}),
                "direction": (DIRECTIONS, {"default": "right"}),
                "match_image_size": ("BOOLEAN", {"default": True}),
            },
        }

    def concat(self, image1, image2, direction, match_image_size):
        return (concatenate(image1, image2, direction, match_image_size),)


class ImageConcatMultiHXD:
    """Creates an image from multiple images or masks (dynamic image_N slots)."""

    DESCRIPTION = (
        "图像合并多个：把多张图像/遮罩依次拼接到一起。\n\n"
        "在 inputcount 填输入数量后点「Update inputs」增减 image_N 插槽；插槽同时接受"
        "IMAGE 与 MASK。输出类型跟随 image_1，其余输入自动转换为相同类型。未连接的"
        "插槽按零张量参与拼接。direction 决定每次拼接方向，match_image_size 决定是否"
        "按 image_1 的共享边长缩放后续图像。"
    )
    CATEGORY = CAT_COMPOSITE
    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("output",)
    FUNCTION = "concat_multi"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "inputcount": ("INT", {"default": 2, "min": 2, "max": 1000, "step": 1}),
                "image_1": (ANY, {"tooltip": "基准图；输出类型跟随它"}),
                "direction": (DIRECTIONS, {"default": "right"}),
                "match_image_size": ("BOOLEAN", {"default": False}),
            },
            # V1 没有 V3 的 accept_all_inputs；用容器让前端动态添加的 image_3..N
            # 也能通过 prompt 校验并进入 kwargs。
            "optional": FlexibleOptionalInputType(ANY, {"image_2": (ANY,)}),
        }

    def concat_multi(self, inputcount, image_1, direction, match_image_size, image_2=None, **kwargs):
        kwargs["image_1"] = image_1
        if image_2 is not None:
            kwargs["image_2"] = image_2
        image = image_1
        first_image_shape = image.shape
        dtype = model_management.intermediate_dtype()
        device = model_management.intermediate_device()
        for c in range(1, inputcount):
            key = f"image_{c + 1}"
            new_image = kwargs.get(key)
            if new_image is None:
                new_image = torch.zeros(first_image_shape, dtype=dtype, device=device)
            image = concatenate(
                image, new_image, direction, match_image_size,
                first_image_shape=first_image_shape,
            )
        return (image,)


NODE_CLASS_MAPPINGS = {
    "ImageConcatHXD": ImageConcatHXD,
    "ImageConcatMultiHXD": ImageConcatMultiHXD,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "ImageConcatHXD": "Image Concatenate (HXD)",
    "ImageConcatMultiHXD": "Image Concatenate Multi (HXD)",
}
