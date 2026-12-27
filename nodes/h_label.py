# -*- coding: utf-8 -*-
"""H_Label —— 单图标签（纯自研，与图像拼接标签共用渲染实现）。"""
import torch

from .any_exists import ANY
from .helpers.image_label import (
    LABEL_ALIGNS, LABEL_BG_COLORS, append_label_canvas, overlay_label,
)

CAT_IMAGE = "⚙️ HXD/🖼️ Image"


class HLabel:
    """给单张图像/遮罩底部叠加标签，并原样透传输出。"""

    DESCRIPTION = (
        "在图像或遮罩底部叠加文字标签，不改变输出尺寸，便于在 H_DisplayAny 预览或 "
        "H_Save_Image (path) 保存前标注提示词/说明。\n"
        "text 可手填，也可直接接入提示词字符串；标签高度随图高自适应，中英文混排自动换行、"
        "字号自适应、超长截断。label_align 可选左对齐/居中/右对齐；bg_color 可选黑色或"
        "白色，黑底自动白字、白底自动黑字。show_label 控制总开关，文本为空时不画标签条。"
        "expand_canvas 打开后改为在图像底部扩展标签条（原图完整保留、输出高度增加）；"
        "关闭时按原方式直接覆盖底部像素、输出尺寸不变。"
    )
    CATEGORY = CAT_IMAGE
    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("output",)
    FUNCTION = "label"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": (ANY, {"tooltip": "输入 IMAGE 或 MASK；标签叠加后原样透传"}),
                "text": ("STRING", {"default": "", "multiline": False,
                                   "tooltip": "底部文字标签，可手填或接入提示词"}),
                "show_label": ("BOOLEAN", {"default": True,
                                           "tooltip": "是否叠加文字标签（不改变输出尺寸）"}),
                "expand_canvas": ("BOOLEAN", {"default": False,
                                              "tooltip": "扩展画布：在图像底部新增标签条写标签，不遮挡原图（输出高度增加）"}),
                "label_align": (list(LABEL_ALIGNS), {"default": "左对齐",
                                                     "tooltip": "标签文字对齐方式"}),
                "bg_color": (list(LABEL_BG_COLORS), {"default": "黑色",
                                                     "tooltip": "标签底色；白底自动黑字，黑底自动白字"}),
            },
        }

    def label(self, image, text="", show_label=True, expand_canvas=False,
              label_align="左对齐", bg_color="黑色"):
        if not show_label or not text or not str(text).strip() or not isinstance(image, torch.Tensor):
            return (image,)
        if expand_canvas:
            return (append_label_canvas(image, text, show_label,
                                        align=label_align, bg_color=bg_color),)
        out = image.clone()
        overlay_label(out, text, show_label, align=label_align, bg_color=bg_color)
        return (out,)


NODE_CLASS_MAPPINGS = {"H_Label": HLabel}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Label": "H_Label"}
