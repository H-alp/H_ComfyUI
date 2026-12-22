# -*- coding: utf-8 -*-
"""H_Inpaint —— Nuke Inpaint 风格「按蒙版擦除物体」节点，自研。

蒙版（alpha/matte 标记区）取周围像素向内传播填充，去掉跟踪点/电线/文字/瑕疵。
经典图像修复的等价重实现（非 Foundry 移植）：内核调 OpenCV cv2.inpaint（Apache-2.0），
对应 Telea 2004（快速行进法）与 Bertalmio 2001（等照度线 PDE）。不做 Nuke 的
Stretch 方向拉伸与 Detail 高频克隆，保留 mask 擦除+radius+平滑。

MASK 白区=要擦除区（invert_mask 反转）；radius 修复邻域半径；mask_grow 膨胀、
mask_blur 平滑。image [B,H,W,3] float[0,1] → 同形状；mask [B,H,W] 或 [H,W]。
IMAGE 为 channel-last RGB，cv2.inpaint 逐通道独立，不做 RGB/BGR 翻转。
空/None 原样返回不抛异常（防 NaN 全图重跑）；mask batch 末帧补齐、尺寸不符双线性缩放。
"""
import logging

import numpy as np
import torch

logger = logging.getLogger(__name__)

ALGORITHMS = ["Telea", "Navier-Stokes"]


def _align_mask(mask, batch, height, width):
    """MASK -> [B,H,W] float[0,1]：补 batch、缩放尺寸，供后续阈值化。"""
    if mask.dim() == 2:
        mask = mask.unsqueeze(0)
    m = mask.detach().cpu().to(torch.float32)
    b = m.shape[0]
    if b < batch:
        m = torch.cat((m, m[-1:].expand(batch - b, -1, -1)), dim=0)
    elif b > batch:
        m = m[:batch]
    out = torch.zeros((batch, height, width), dtype=torch.float32)
    for i in range(batch):
        plane = m[i]
        if plane.shape == (height, width):
            out[i] = plane
            continue
        arr = np.clip(plane.numpy(), 0.0, 1.0)
        try:
            import cv2
            arr = cv2.resize(arr, (width, height), interpolation=cv2.INTER_LINEAR)
        except Exception:
            from PIL import Image as PILImage
            im = PILImage.fromarray((arr * 255.0).astype(np.uint8))
            im = im.resize((width, height), PILImage.Resampling.BILINEAR)
            arr = np.asarray(im, dtype=np.float32) / 255.0
        out[i] = torch.from_numpy(np.asarray(arr, dtype=np.float32))
    return out


def inpaint_image(image, mask, algorithm="Telea", radius=3,
                  mask_grow=0, mask_blur=0, invert_mask=False):
    """纯函数内核：按 mask 擦除 image 中标记区域，返回同形状 float IMAGE。

    image: [B,H,W,3] float[0,1]；mask: [B,H,W] 或 [H,W] float[0,1]（白区擦除）。
    空输入 / cv2 缺失 / 单帧异常均兜底返回 image，不抛异常。
    """
    if not isinstance(image, torch.Tensor) or image.numel() == 0 or image.dim() != 4:
        return torch.zeros((1, 1, 1, 3), dtype=torch.float32)
    if not isinstance(mask, torch.Tensor) or mask.numel() == 0:
        return image

    try:
        import cv2
    except Exception as e:
        logger.warning("[H_Inpaint] cv2 不可用，原样返回：%s", e)
        return image

    device = image.device
    b, h, w = image.shape[0], image.shape[1], image.shape[2]
    rgb = image.detach().cpu().to(torch.float32).clamp(0.0, 1.0).numpy()[..., :3]
    m = _align_mask(mask, b, h, w).numpy()

    # 全黑蒙版且未反转：没有任何区域要修复，直接原样返回，避免 uint8
    # round-trip 的量化偏移（0.5 -> 128/255），保证逐位零回归。
    if not invert_mask and not np.any(m > 0.5):
        return image

    flag_name = "INPAINT_NS" if algorithm == "Navier-Stokes" else "INPAINT_TELEA"
    flag = getattr(cv2, flag_name, None)
    if flag is None:
        logger.warning("[H_Inpaint] cv2 无 %s，回退 TELEA", flag_name)
        flag = getattr(cv2, "INPAINT_TELEA", 0)

    out = np.empty_like(rgb)
    for i in range(b):
        src = (rgb[i] * 255.0).astype(np.uint8)  # [H,W,3]，不做 BGR 翻转
        mk = (m[i] > 0.5).astype(np.uint8) * 255
        if invert_mask:
            mk = 255 - mk
        grow = int(mask_grow)
        if grow > 0:
            kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
            mk = cv2.dilate(mk, kernel, iterations=grow)
        blur = int(mask_blur)
        if blur > 0:
            k = blur * 2 + 1  # 保证奇数
            mk = cv2.GaussianBlur(mk, (k, k), 0)
            mk = (mk > 127).astype(np.uint8) * 255
        if not np.any(mk):  # 全黑蒙版：无需修复
            out[i] = src
            continue
        try:
            out[i] = cv2.inpaint(src, mk, max(1, int(radius)), flag)
        except Exception as e:
            logger.warning("[H_Inpaint] 第 %d 帧修复失败，原样返回：%s", i, e)
            out[i] = src

    return torch.from_numpy(out.astype(np.float32) / 255.0).to(device)


class HInpaint:
    DESCRIPTION = (
        "Nuke Inpaint 风格的物体擦除：在蒙版标记（白区）内，用周围像素向内传播填充，"
        "去掉跟踪点、电线、文字、瑕疵等。两种修复算法：Telea 快速行进法（默认，"
        "细窄蒙版更快更稳）与 Navier-Stokes 流体 PDE（等照度线传播）。radius 控制"
        "修复邻域半径；mask_grow 先膨胀蒙版、mask_blur 平滑蒙版边缘；invert_mask "
        "反转擦除区域。输入 IMAGE + MASK，输出同尺寸 IMAGE。算法源自 Telea 2004 / "
        "Bertalmio 2001 论文，经 OpenCV cv2.inpaint（Apache-2.0）实现，非 Foundry "
        "闭源代码移植。无 Stretch / Detail 两项（需额外参考图）。"
    )
    CATEGORY = "⚙️ HXD/🎭 Mask"
    FUNCTION = "inpaint"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "mask": ("MASK", {"tooltip": "蒙版 [B,H,W]，白区=要擦除的区域；全黑则不改动"}),
                "algorithm": (ALGORITHMS, {"default": "Telea", "tooltip": "Telea 快速行进法 / Navier-Stokes 流体 PDE"}),
                "radius": ("INT", {"default": 3, "min": 1, "max": 50, "step": 1,
                                   "tooltip": "修复邻域半径，越大取越远的周围像素，通常 1-10"}),
            },
            "optional": {
                "mask_grow": ("INT", {"default": 0, "min": 0, "max": 64, "step": 1,
                                      "tooltip": "蒙版膨胀像素数，0=关闭；让擦除区包住物体边缘"}),
                "mask_blur": ("INT", {"default": 0, "min": 0, "max": 64, "step": 1,
                                      "tooltip": "蒙版边缘平滑强度，0=关闭；平滑后重新二值化"}),
                "invert_mask": ("BOOLEAN", {"default": False, "tooltip": "反转蒙版：黑区变为擦除区"}),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    OUTPUT_TOOLTIPS = ("擦除蒙版区域后的 IMAGE，尺寸与输入一致。",)

    def inpaint(self, image=None, mask=None, algorithm="Telea", radius=3,
                mask_grow=0, mask_blur=0, invert_mask=False):
        return (inpaint_image(image, mask, algorithm, radius,
                              mask_grow, mask_blur, invert_mask),)


NODE_CLASS_MAPPINGS = {"H_Inpaint": HInpaint}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Inpaint": "H_Inpaint"}
