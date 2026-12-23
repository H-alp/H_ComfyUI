# -*- coding: utf-8 -*-
"""H_Label —— 单图黑底白字标签（纯自研，与图像拼接标签共用渲染实现）。"""
import torch

from .any_exists import ANY
from .helpers.image_label import append_label_canvas, overlay_label

CAT_IMAGE = "⚙️ HXD/🖼️ Image"


class HLabel:
    """给单张图像/遮罩底部叠加黑底白字标签，并原样透传输出。"""

    DESCRIPTION = (
        "在图像或遮罩底部叠加黑底白字标签，不改变输出尺寸，便于在 H_DisplayAny 预览或 "
        "H_Save_Image (path) 保存前标注提示词/说明。\n"
        "text 可手填，也可直接接入提示词字符串；标签高度随图高自适应，中英文混排自动换行、"
        "字号自适应、超长截断。show_label 控制总开关，文本为空时不画黑条。"
        "expand_canvas 打开后改为在图像底部扩展黑条（原图完整保留、输出高度增加）；"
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
                                   "tooltip": "底部黑底白字标签，可手填或接入提示词"}),
                "show_label": ("BOOLEAN", {"default": True,
                                           "tooltip": "是否叠加黑色文字标签（不改变输出尺寸）"}),
                "expand_canvas": ("BOOLEAN", {"default": False,
                                              "tooltip": "扩展画布：在图像底部新增黑条写标签，不遮挡原图（输出高度增加）"}),
            },
        }

    def label(self, image, text="", show_label=True, expand_canvas=False):
        if not show_label or not text or not str(text).strip() or not isinstance(image, torch.Tensor):
            return (image,)
        if expand_canvas:
            return (append_label_canvas(image, text, show_label),)
        out = image.clone()
        overlay_label(out, text, show_label)
        return (out,)


NODE_CLASS_MAPPINGS = {"H_Label": HLabel}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Label": "H_Label"}
