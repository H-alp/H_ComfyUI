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
     jsnodes.js / utility.js；
  6. 新增每张图底部的黑底白字标签（可手填或接提示词），渲染实现抽到自研
     helpers/image_label.py，与 H_Label 共用。
"""
import torch
import torch.nn.functional as F
from comfy import model_management
from comfy.utils import ProgressBar

from .any_exists import ANY
from .any_switch import FlexibleOptionalInputType
from .helpers.image_label import (
    LABEL_ALIGNS, LABEL_BG_COLORS, append_label_canvas, label_height_for,
    overlay_label, paint_label_bar, render_label,
)

CAT_COMPOSITE = "⚙️ HXD/🎬 Composite"
DIRECTIONS = ["right", "down", "left", "up"]


class ConcatMultiOptional(dict):
    """V1 侧动态可选输入容器：image_N 为 ANY，text_N 为 STRING。"""

    def __getitem__(self, key):
        if str(key).startswith("text_"):
            return ("STRING", {"default": "", "multiline": False})
        return (ANY,)

    def __contains__(self, key):
        return True


def concatenate(image1, image2, direction, match_image_size, first_image_shape=None,
                label1="", label2="", show_label=False, expand_canvas=False,
                label_align="左对齐", bg_color="黑色"):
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

    # 扩展画布模式：标签条计入各自图像的高度，原图像素完整保留在上方。
    has1 = bool(expand_canvas and show_label and label1 and str(label1).strip())
    has2 = bool(expand_canvas and show_label and label2 and str(label2).strip())
    lh1 = label_height_for(H1) if has1 else 0
    lh2 = label_height_for(H2) if has2 else 0
    E1, E2 = H1 + lh1, H2 + lh2

    if direction in ('right', 'left'):
        out_H, out_W = max(E1, E2), W1 + W2
    else:
        out_H, out_W = E1 + E2, max(W1, W2)

    if direction == 'right':
        i1_y, i1_x, i2_y, i2_x = (out_H - E1) // 2, 0, (out_H - E2) // 2, W1
    elif direction == 'left':
        i1_y, i1_x, i2_y, i2_x = (out_H - E1) // 2, W2, (out_H - E2) // 2, 0
    elif direction == 'down':
        i1_y, i1_x, i2_y, i2_x = 0, (out_W - W1) // 2, E1, (out_W - W2) // 2
    else:  # 'up'
        i1_y, i1_x, i2_y, i2_x = E2, (out_W - W1) // 2, 0, (out_W - W2) // 2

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

    slot1 = output[:, i1_y:i1_y + E1, i1_x:i1_x + W1, :]
    body1 = slot1[:, :H1, :, :]
    if bs1 == B:
        write(body1, image1, C1)
    else:
        write(body1[:bs1], image1, C1)
        write(body1[bs1:], image1[-1:].expand(B - bs1, -1, -1, -1), C1)
    if lh1:
        paint_label_bar(slot1[:, H1:, :, :], label1, align=label_align, bg_color=bg_color)
    else:
        overlay_label(body1, label1, show_label, align=label_align, bg_color=bg_color)
    del slot1, body1

    slot2 = output[:, i2_y:i2_y + E2, i2_x:i2_x + W2, :]
    body2 = slot2[:, :H2, :, :]
    if match_image_size:
        pbar = ProgressBar(B)
        device = model_management.get_torch_device()
        for i in range(B):
            src_i = min(i, bs2 - 1)
            frame = image2[src_i:src_i + 1].to(device, non_blocking=True).permute(0, 3, 1, 2)
            resized = F.interpolate(frame, size=(H2, W2), mode='bicubic', antialias=True).permute(0, 2, 3, 1)
            write(body2[i:i + 1], resized, C2)
            del frame, resized
            pbar.update(1)
    else:
        if bs2 == B:
            write(body2, image2, C2)
        else:
            write(body2[:bs2], image2, C2)
            write(body2[bs2:], image2[-1:].expand(B - bs2, -1, -1, -1), C2)
    if lh2:
        paint_label_bar(slot2[:, H2:, :, :], label2, align=label_align, bg_color=bg_color)
    else:
        overlay_label(body2, label2, show_label, align=label_align, bg_color=bg_color)
    del slot2, body2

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
        "图像居中补零，不会报错。\n"
        "text1 / text2 可手填或接入提示词，在各自图像底部叠加文字标签用于对比；"
        "label_align 可选左对齐/居中/右对齐，bg_color 可选黑/白底色（黑底白字、白底自动黑字）。"
        "show_label 控制标签总开关，文本为空时不画标签条。expand_canvas 打开后改为在每张图"
        "底部扩展标签条（原图完整保留、输出高度增加）；关闭时覆盖底部像素、输出尺寸不变。"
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
                "text1": ("STRING", {"default": "", "multiline": False,
                                    "tooltip": "image1 底部文字标签，可手填或接入提示词"}),
                "text2": ("STRING", {"default": "", "multiline": False,
                                    "tooltip": "image2 底部文字标签，可手填或接入提示词"}),
                "show_label": ("BOOLEAN", {"default": True,
                                           "tooltip": "是否叠加文字标签（不改变输出尺寸）"}),
                "expand_canvas": ("BOOLEAN", {"default": False,
                                              "tooltip": "扩展画布：在每张图底部新增标签条，不遮挡原图（输出高度增加）"}),
                "label_align": (list(LABEL_ALIGNS), {"default": "左对齐",
                                                     "tooltip": "标签文字对齐方式"}),
                "bg_color": (list(LABEL_BG_COLORS), {"default": "黑色",
                                                     "tooltip": "标签底色；白底自动黑字，黑底自动白字"}),
            },
        }

    def concat(self, image1, image2, direction, match_image_size,
               text1="", text2="", show_label=True, expand_canvas=False,
               label_align="左对齐", bg_color="黑色"):
        return (concatenate(
            image1, image2, direction, match_image_size,
            label1=text1, label2=text2, show_label=show_label,
            expand_canvas=expand_canvas, label_align=label_align, bg_color=bg_color,
        ),)


class ImageConcatMultiHXD:
    """Creates an image from multiple images or masks (dynamic image_N slots)."""

    DESCRIPTION = (
        "图像合并多个：把多张图像/遮罩依次拼接到一起。\n\n"
        "在 inputcount 填输入数量后点「Update inputs」增减 image_N 插槽与对应的 text_N "
        "文本口；插槽同时接受 IMAGE 与 MASK。输出类型跟随 image_1，其余输入自动转换为"
        "相同类型。未连接的插槽按零张量参与拼接。direction 决定每次拼接方向，"
        "match_image_size 决定是否按 image_1 的共享边长缩放后续图像。\n"
        "每张图对应一个 text_N 字符串输入（可手填或接入提示词），在各自图像底部叠加"
        "文字标签用于对比；label_align 可选左对齐/居中/右对齐，bg_color 可选黑/白底色"
        "（黑底白字、白底自动黑字）。show_label 控制标签总开关。expand_canvas 打开后改为"
        "在每张图底部扩展标签条（原图完整保留、输出高度增加）；关闭时覆盖底部像素、输出尺寸不变。"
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
                "text_1": ("STRING", {"default": "", "multiline": False,
                                     "tooltip": "image_1 底部文字标签，可手填或接入提示词"}),
                "text_2": ("STRING", {"default": "", "multiline": False,
                                     "tooltip": "image_2 底部文字标签，可手填或接入提示词"}),
                "show_label": ("BOOLEAN", {"default": True,
                                           "tooltip": "是否叠加文字标签（不改变输出尺寸）"}),
                "expand_canvas": ("BOOLEAN", {"default": False,
                                              "tooltip": "扩展画布：在每张图底部新增标签条，不遮挡原图（输出高度增加）"}),
                "label_align": (list(LABEL_ALIGNS), {"default": "左对齐",
                                                     "tooltip": "标签文字对齐方式"}),
                "bg_color": (list(LABEL_BG_COLORS), {"default": "黑色",
                                                     "tooltip": "标签底色；白底自动黑字，黑底自动白字"}),
            },
            # V1 没有 V3 的 accept_all_inputs；用容器让前端动态添加的 image_3..N
            # 与 text_3..N 也能通过 prompt 校验并进入 kwargs。
            "optional": ConcatMultiOptional({"image_2": (ANY,)}),
        }

    def concat_multi(self, inputcount, image_1, direction, match_image_size,
                     image_2=None, text_1="", text_2="", show_label=True,
                     expand_canvas=False, label_align="左对齐", bg_color="黑色", **kwargs):
        kwargs["image_1"] = image_1
        if image_2 is not None:
            kwargs["image_2"] = image_2
        texts = {"text_1": text_1, "text_2": text_2}
        for key, value in kwargs.items():
            if str(key).startswith("text_"):
                texts[key] = value
        # 基准图先单独处理标签，避免后续逐次拼接时重复覆盖已生成区域的标签。
        if expand_canvas:
            image = append_label_canvas(image_1, text_1, show_label,
                                        align=label_align, bg_color=bg_color)
        else:
            image = image_1.clone() if show_label and text_1 and str(text_1).strip() else image_1
            overlay_label(image, text_1, show_label, align=label_align, bg_color=bg_color)
        first_image_shape = image_1.shape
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
                label2=texts.get(f"text_{c + 1}", ""),
                show_label=show_label,
                expand_canvas=expand_canvas,
                label_align=label_align,
                bg_color=bg_color,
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
