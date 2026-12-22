# -*- coding: utf-8 -*-
"""图像按宽高比缩放 V2 / 图像缩放恢复 V2：从 ComfyUI_LayerStyle 移植。

衍生来源：chflame163/ComfyUI_LayerStyle（MIT License）
  py/image_scale_by_aspect_ratio_v2.py::ImageScaleByAspectRatioV2
  py/image_scale_restore_v2.py::ImageScaleRestoreV2
移植方式：逻辑与参数逐项保留；原插件 imagefunc.py 中的纯函数（tensor2pil /
pil2tensor / image2mask / fit_resize_image / num_round_up_to_multiple /
is_valid_mask / log）内置到本文件，避免依赖原插件与其重型第三方库。
只改注册名（避开与原插件的 NODE_CLASS_MAPPINGS 键冲突）和菜单分类（归入 HXD）。

原实现 Copyright (c) 2024 chflame163，按 MIT 授权；
本衍生修改同样保留 MIT 许可证声明，见 licenses/ComfyUI_LayerStyle-LICENSE.txt。
"""
import math

import numpy as np
import torch
from PIL import Image

CAT_COMPOSITE = "⚙️ HXD/🎬 Composite"

_RATIO_LIST = ['original', 'custom', '1:1', '3:2', '4:3', '16:9', '2:3', '3:4', '9:16']
_FIT_MODES = ['letterbox', 'crop', 'fill']
_METHOD_MODES = ['lanczos', 'bicubic', 'hamming', 'bilinear', 'box', 'nearest']
# 默认项排在首位（ComfyUI combo 取列表首项为默认）：按最长边缩放、32 倍数取整。
_MULTIPLE_LIST = ['32', '8', '16', '64', '128', '256', '512', 'None']
_SCALE_TO_LIST = ['longest', 'None', 'shortest', 'width', 'height', 'total_pixel(kilo pixel)']
_SCALE_BY_LIST = ['by_scale', 'longest', 'shortest', 'width', 'height', 'total_pixel(kilo pixel)']

_SAMPLERS = {
    'lanczos': Image.LANCZOS,
    'bicubic': Image.BICUBIC,
    'hamming': Image.HAMMING,
    'bilinear': Image.BILINEAR,
    'box': Image.BOX,
    'nearest': Image.NEAREST,
}


def _log(message, node_name, message_type='info'):
    tag = {'error': 'ERROR', 'warning': 'WARN', 'finish': 'OK'}.get(message_type, 'INFO')
    print(f"[HXD {node_name}] {tag}: {message}")


def _tensor2pil(t_image):
    """LayerStyle imagefunc.tensor2pil 的等价实现（对 batch=1 的退化尺寸更稳）。"""
    if t_image.dtype != torch.float32:
        t_image = t_image.float()
    array = t_image.detach().cpu().numpy()
    if array.ndim == 4:
        array = array[0]
    if array.ndim == 3:
        if array.shape[-1] in (3, 4):
            pass  # HWC 图像
        elif array.shape[0] == 1:
            array = array[0]  # (1,H,W) 蒙版批次
        elif array.shape[-1] == 1:
            array = array[..., 0]
    return Image.fromarray(np.clip(255.0 * array, 0, 255).astype(np.uint8))


def _pil2tensor(image):
    return torch.from_numpy(np.array(image).astype(np.float32) / 255.0).unsqueeze(0)


def _image2mask(image):
    return _pil2tensor(image.convert('L'))


def _is_valid_mask(tensor):
    return not bool(torch.all(tensor == 0).item())


def _num_round_up_to_multiple(number, multiple):
    remainder = number % multiple
    if remainder == 0:
        return number
    return ((number + multiple - 1) // multiple) * multiple


def _fit_resize_image(image, target_width, target_height, fit, resize_sampler, background_color='#000000'):
    """letterbox 留边 / crop 居中裁切 / fill 直接拉伸，输出恒为目标尺寸。"""
    image = image.convert('RGB')
    orig_width, orig_height = image.size
    if fit == 'letterbox':
        if orig_width / orig_height > target_width / target_height:
            fit_width = target_width
            fit_height = int(target_width / orig_width * orig_height)
        else:
            fit_height = target_height
            fit_width = int(target_height / orig_height * orig_width)
        fit_image = image.resize((fit_width, fit_height), resize_sampler)
        ret_image = Image.new('RGB', size=(target_width, target_height), color=background_color)
        ret_image.paste(fit_image, box=((target_width - fit_width) // 2, (target_height - fit_height) // 2))
    elif fit == 'crop':
        if orig_width / orig_height > target_width / target_height:
            fit_width = int(orig_height * target_width / target_height)
            fit_image = image.crop((
                (orig_width - fit_width) // 2, 0,
                (orig_width - fit_width) // 2 + fit_width, orig_height))
        else:
            fit_height = int(orig_width * target_height / target_width)
            fit_image = image.crop((
                0, (orig_height - fit_height) // 2,
                orig_width, (orig_height - fit_height) // 2 + fit_height))
        ret_image = fit_image.resize((target_width, target_height), resize_sampler)
    else:
        ret_image = image.resize((target_width, target_height), resize_sampler)
    return ret_image


def _target_size(ratio, scale_to_side, scale_to_length, orig_width, orig_height):
    """按 ratio + scale_to_side 计算目标尺寸（与 LayerStyle V2 的计算顺序一致）。"""
    if ratio > 1:
        if scale_to_side in ('longest', 'width'):
            target_width = scale_to_length
            target_height = int(target_width / ratio)
        elif scale_to_side == 'shortest':
            target_height = scale_to_length
            target_width = int(target_height * ratio)
        elif scale_to_side == 'height':
            target_height = scale_to_length
            target_width = int(target_height * ratio)
        elif scale_to_side == 'total_pixel(kilo pixel)':
            target_width = int(math.sqrt(ratio * scale_to_length * 1000))
            target_height = int(target_width / ratio)
        else:
            target_width = orig_width
            target_height = int(target_width / ratio)
    else:
        if scale_to_side in ('longest', 'height'):
            target_height = scale_to_length
            target_width = int(target_height * ratio)
        elif scale_to_side == 'shortest':
            target_width = scale_to_length
            target_height = int(target_width / ratio)
        elif scale_to_side == 'width':
            target_width = scale_to_length
            target_height = int(target_width / ratio)
        elif scale_to_side == 'total_pixel(kilo pixel)':
            target_width = int(math.sqrt(ratio * scale_to_length * 1000))
            target_height = int(target_width / ratio)
        else:
            target_height = orig_height
            target_width = int(target_height * ratio)
    return max(1, int(target_width)), max(1, int(target_height))


class ImageScaleByAspectRatioV2:
    """按宽高比把图像/蒙版缩放到指定边长或像素总量，并回传原尺寸。"""

    def __init__(self):
        self.NODE_NAME = 'ImageScaleByAspectRatio V2'

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "aspect_ratio": (_RATIO_LIST,),
                "proportional_width": ("INT", {"default": 1, "min": 1, "max": 1e8, "step": 1}),
                "proportional_height": ("INT", {"default": 1, "min": 1, "max": 1e8, "step": 1}),
                "fit": (_FIT_MODES,),
                "method": (_METHOD_MODES,),
                "round_to_multiple": (_MULTIPLE_LIST,),
                "scale_to_side": (_SCALE_TO_LIST,),
                "scale_to_length": ("INT", {"default": 1024, "min": 4, "max": 1e8, "step": 1}),
                "background_color": ("STRING", {"default": "#000000"}),
            },
            "optional": {
                "image": ("IMAGE",),
                "mask": ("MASK",),
            }
        }

    RETURN_TYPES = ("IMAGE", "MASK", "BOX", "INT", "INT")
    RETURN_NAMES = ("image", "mask", "original_size", "width", "height")
    FUNCTION = 'image_scale_by_aspect_ratio'
    CATEGORY = CAT_COMPOSITE

    def image_scale_by_aspect_ratio(self, aspect_ratio, proportional_width, proportional_height,
                                    fit, method, round_to_multiple, scale_to_side, scale_to_length,
                                    background_color, image=None, mask=None):
        orig_images, orig_masks = [], []
        orig_width = orig_height = 0
        ret_images, ret_masks = [], []

        if image is not None:
            for i in image:
                orig_images.append(torch.unsqueeze(i, 0))
            orig_width, orig_height = _tensor2pil(orig_images[0]).size
        if mask is not None:
            if mask.dim() == 2:
                mask = torch.unsqueeze(mask, 0)
            for m in mask:
                m = torch.unsqueeze(m, 0)
                if not _is_valid_mask(m) and tuple(m.shape) == (1, 64, 64):
                    _log("input mask is empty, ignore it.", self.NODE_NAME, 'warning')
                else:
                    orig_masks.append(m)
            if orig_masks:
                mask_width, mask_height = _tensor2pil(orig_masks[0]).size
                if (orig_width > 0 and orig_width != mask_width) or (orig_height > 0 and orig_height != mask_height):
                    _log("execute failed, because the mask doesn't match image.", self.NODE_NAME, 'error')
                    return (None, None, None, 0, 0)
                elif orig_width + orig_height == 0:
                    orig_width, orig_height = mask_width, mask_height

        if orig_width + orig_height == 0:
            _log("execute failed, because the image or mask at least one must be input.", self.NODE_NAME, 'error')
            return (None, None, None, 0, 0)

        if aspect_ratio == 'original':
            ratio = orig_width / orig_height
        elif aspect_ratio == 'custom':
            ratio = proportional_width / proportional_height
        else:
            parts = aspect_ratio.split(':')
            ratio = int(parts[0]) / int(parts[1])

        target_width, target_height = _target_size(
            ratio, scale_to_side, scale_to_length, orig_width, orig_height)
        if round_to_multiple != 'None':
            multiple = int(round_to_multiple)
            target_width = _num_round_up_to_multiple(target_width, multiple)
            target_height = _num_round_up_to_multiple(target_height, multiple)

        resize_sampler = _SAMPLERS.get(method, Image.LANCZOS)
        for i in orig_images:
            resized = _fit_resize_image(
                _tensor2pil(i).convert('RGB'), target_width, target_height,
                fit, resize_sampler, background_color)
            ret_images.append(_pil2tensor(resized))
        for m in orig_masks:
            resized = _fit_resize_image(
                _tensor2pil(m).convert('L'), target_width, target_height,
                fit, resize_sampler).convert('L')
            ret_masks.append(_image2mask(resized))

        if not ret_images and not ret_masks:
            _log("skipped, because the available image or mask is not found.", self.NODE_NAME, 'error')
            return (None, None, None, 0, 0)
        _log(f"Processed {max(len(ret_images), len(ret_masks))} item(s).", self.NODE_NAME, 'finish')
        return (
            torch.cat(ret_images, dim=0) if ret_images else None,
            torch.cat(ret_masks, dim=0) if ret_masks else None,
            [orig_width, orig_height],
            target_width,
            target_height,
        )


class ImageScaleRestoreV2:
    """按倍率/边长/像素总量或 original_size 把图像与蒙版恢复尺寸。"""

    def __init__(self):
        self.NODE_NAME = 'ImageScaleRestore V2'

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "scale": ("FLOAT", {"default": 1, "min": 0.01, "max": 100, "step": 0.01}),
                "method": (_METHOD_MODES,),
                "scale_by": (_SCALE_BY_LIST,),
                "scale_by_length": ("INT", {"default": 1024, "min": 4, "max": 99999999, "step": 1}),
            },
            "optional": {
                "mask": ("MASK",),
                "original_size": ("BOX",),
            }
        }

    RETURN_TYPES = ("IMAGE", "MASK", "BOX", "INT", "INT")
    RETURN_NAMES = ("image", "mask", "original_size", "width", "height")
    FUNCTION = 'image_scale_restore'
    CATEGORY = CAT_COMPOSITE

    def image_scale_restore(self, image, scale, method, scale_by, scale_by_length,
                            mask=None, original_size=None):
        l_images, l_masks = [], []
        for item in image:
            l_images.append(torch.unsqueeze(item, 0))
            pil = _tensor2pil(item)
            if pil.mode == 'RGBA':
                l_masks.append(pil.split()[-1])
        if mask is not None:
            if mask.dim() == 2:
                mask = torch.unsqueeze(mask, 0)
            l_masks = [_tensor2pil(torch.unsqueeze(m, 0)).convert('L') for m in mask]

        max_batch = max(len(l_images), len(l_masks))
        orig_width, orig_height = _tensor2pil(l_images[0]).size
        if original_size is not None:
            target_width, target_height = int(original_size[0]), int(original_size[1])
        else:
            target_width = int(orig_width * scale)
            target_height = int(orig_height * scale)
            if scale_by == 'longest':
                if orig_width > orig_height:
                    target_width = scale_by_length
                    target_height = int(target_width * orig_height / orig_width)
                else:
                    target_height = scale_by_length
                    target_width = int(target_height * orig_width / orig_height)
            elif scale_by == 'shortest':
                if orig_width < orig_height:
                    target_width = scale_by_length
                    target_height = int(target_width * orig_height / orig_width)
                else:
                    target_height = scale_by_length
                    target_width = int(target_height * orig_width / orig_height)
            elif scale_by == 'width':
                target_width = scale_by_length
                target_height = int(target_width * orig_height / orig_width)
            elif scale_by == 'height':
                target_height = scale_by_length
                target_width = int(target_height * orig_width / orig_height)
            elif scale_by == 'total_pixel(kilo pixel)':
                ratio = orig_width / orig_height
                target_width = int(math.sqrt(ratio * scale_by_length * 1000))
                target_height = int(target_width / ratio)
        target_width, target_height = max(4, target_width), max(4, target_height)

        resize_sampler = _SAMPLERS.get(method, Image.LANCZOS)
        ret_images, ret_masks = [], []
        for i in range(max_batch):
            current = l_images[i] if i < len(l_images) else l_images[-1]
            ret_image = _tensor2pil(current).convert('RGB').resize(
                (target_width, target_height), resize_sampler)
            ret_mask = Image.new('L', size=ret_image.size, color='white')
            if l_masks:
                current_mask = l_masks[i] if i < len(l_masks) else l_masks[-1]
                ret_mask = current_mask.resize((target_width, target_height), resize_sampler)
            ret_images.append(_pil2tensor(ret_image))
            ret_masks.append(_image2mask(ret_mask))

        _log(f"Processed {len(ret_images)} image(s).", self.NODE_NAME, 'finish')
        return (
            torch.cat(ret_images, dim=0),
            torch.cat(ret_masks, dim=0),
            [orig_width, orig_height],
            target_width,
            target_height,
        )


NODE_CLASS_MAPPINGS = {
    "ImageScaleByAspectRatioV2HXD": ImageScaleByAspectRatioV2,
    "ImageScaleRestoreV2HXD": ImageScaleRestoreV2,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "ImageScaleByAspectRatioV2HXD": "Image Scale By Aspect Ratio V2 (HXD)",
    "ImageScaleRestoreV2HXD": "Image Scale Restore V2 (HXD)",
}
