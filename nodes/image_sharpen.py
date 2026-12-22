# -*- coding: utf-8 -*-
"""图像锐化 —— 移植自 ComfyUI-KJNodes 的 ImageSharpenKJ（rcas / adaptive_usm）。

GPL-3.0 衍生作品 · 源仓库 https://github.com/kijai/ComfyUI-KJNodes
Copyright (C) kijai / ComfyUI-KJNodes contributors。许可证全文见
licenses/ComfyUI-KJNodes-LICENSE.txt。

相对源实现的改动：
  1. V3 io.ComfyNode + DynamicCombo -> V1 schema（本插件统一 V1 映射；
     V3 entrypoint 在已有 V1 mapping 时会被 ComfyUI 忽略）；
  2. 注册名 ImageSharpenKJ -> ImageSharpenHXD（源插件仍在加载，避免
     NODE_CLASS_MAPPINGS 键冲突）；
  3. 菜单 KJNodes/image -> ⚙️ HXD/✨ Filter（与 Blur/Glow/Defocus/ZDefocus 同组），显示名加 (HXD)；
  4. V3 DynamicCombo 的方法级动态输入在 V1 无等价物，改为 combo + 三个
     平铺参数（rcas 只用 strength，radius/threshold 仅 adaptive_usm 使用）；
  5. V3 MatchType(img_or_mask) -> V1 AnyType("*")，保留源实现「IMAGE/MASK
     双类型、输出跟随输入」的语义（MASK 内部 BHW <-> BHWC 补维/去维）。

仅移植 rcas 与 adaptive_usm 两种日常方法；源节点的 high_pass / deconvolution
未纳入，算法 helper（_gaussian_blur / _gaussian_kernel_1d）已就位，可按需再加。

依赖：torch + comfy.model_management（ComfyUI 核心自带），无 cv2/kornia。
"""
import torch
import torch.nn.functional as F
from comfy import model_management

from .any_exists import ANY

CAT_IMAGE = "⚙️ HXD/✨ Filter"
METHODS = ["rcas", "adaptive_usm"]


def _gaussian_kernel_1d(sigma, device, dtype):
    """一维高斯核，归一化到和为 1（源实现逐字保留）。"""
    radius = max(int(3.0 * sigma + 0.5), 1)
    x = torch.arange(-radius, radius + 1, device=device, dtype=dtype)
    kernel = torch.exp(-0.5 * (x / sigma) ** 2)
    kernel.div_(kernel.sum())
    return kernel


def _gaussian_blur(img, sigma):
    """BCHW 上的可分离高斯模糊（源实现逐字保留）。"""
    kernel_1d = _gaussian_kernel_1d(sigma, img.device, img.dtype)
    k = kernel_1d.shape[0]
    c = img.shape[1]
    pad = k // 2

    kh = kernel_1d.view(1, 1, 1, k).expand(c, -1, -1, -1)
    blurred = F.conv2d(F.pad(img, (pad, pad, 0, 0), mode="reflect"), kh, groups=c)

    kv = kernel_1d.view(1, 1, k, 1).expand(c, -1, -1, -1)
    blurred = F.conv2d(F.pad(blurred, (0, 0, pad, pad), mode="reflect"), kv, groups=c)
    return blurred


def rcas(image, strength):
    """AMD FidelityFX RCAS：5 点十字滤波 + 对比度自适应 lobe。"""
    device = model_management.get_torch_device()
    intermediate_device = model_management.intermediate_device()
    dtype = model_management.intermediate_dtype()

    b, h, w, c = image.shape
    out = torch.empty(b, h, w, c, device=intermediate_device, dtype=dtype)
    attenuation = strength

    for i in range(b):
        img = image[i:i + 1].to(device=device, dtype=dtype).permute(0, 3, 1, 2)
        padded = F.pad(img, (1, 1, 1, 1), mode="reflect")

        n = padded[:, :, 0:h, 1:w + 1]
        s = padded[:, :, 2:h + 2, 1:w + 1]
        w_p = padded[:, :, 1:h + 1, 0:w]
        e = padded[:, :, 1:h + 1, 2:w + 2]
        center = img

        mn = torch.min(torch.min(torch.min(torch.min(n, s), w_p), e), center)
        mx = torch.max(torch.max(torch.max(torch.max(n, s), w_p), e), center)

        hit_min = mn.div(mx * 4.0 + 1e-6).neg_()
        hit_max = mx.neg().add_(1.0).div_(mn.neg().add_(1.0).mul_(4.0).add_(1e-6)).neg_()

        torch.max(hit_min, hit_max, out=hit_min)
        lobe = hit_min.min(dim=1, keepdim=True).values

        lobe.mul_(attenuation)
        lobe.clamp_(-0.1875, 0.0)

        norm = lobe.mul(4.0).add_(1.0).reciprocal_()
        neighbors = n + s
        neighbors.add_(e).add_(w_p)
        neighbors.mul_(lobe).add_(center).mul_(norm)
        neighbors.clamp_(0.0, 1.0)

        out[i:i + 1] = neighbors.permute(0, 2, 3, 1).to(device=intermediate_device)

    return out


def adaptive_usm(image, strength, radius, threshold):
    """自适应反锐化掩模：局部方差调制，锐纹理、跳过平坦/噪点区。"""
    device = model_management.get_torch_device()
    intermediate_device = model_management.intermediate_device()
    dtype = model_management.intermediate_dtype()

    b, h, w, c = image.shape
    out = torch.empty(b, h, w, c, device=intermediate_device, dtype=dtype)
    var_sigma = radius * 1.5

    for i in range(b):
        img = image[i:i + 1].to(device=device, dtype=dtype, copy=True).permute(0, 3, 1, 2)

        blurred = _gaussian_blur(img, radius)
        detail = img - blurred

        # 局部方差 E[x^2] - E[x]^2
        local_mean = _gaussian_blur(img, var_sigma)
        local_mean_sq = _gaussian_blur(img.square(), var_sigma)
        local_mean_sq.sub_(local_mean * local_mean).clamp_(min=0.0)

        # 转标准差，使 threshold 处于像素亮度量纲
        modulation = local_mean_sq.mean(dim=1, keepdim=True).sqrt_()

        if threshold > 0:
            modulation.div_(threshold).clamp_(0.0, 1.0)
        else:
            modulation.fill_(1.0)

        img.addcmul_(detail, modulation, value=strength).clamp_(0.0, 1.0)
        out[i:i + 1] = img.permute(0, 2, 3, 1).to(device=intermediate_device)

    return out


class ImageSharpenHXD:
    DESCRIPTION = (
        "图像锐化（KJNodes 移植）：两种 GPU 加速的锐化方法，仅用 torch，不依赖 cv2/kornia。\n\n"
        "方法：\n"
        "· rcas —— AMD FSR 的对比度自适应锐化，5 点十字滤波、按局部对比度自适应。"
        "伪影少、开箱即用，只需 strength（建议 0~1，默认 0.8）；radius/threshold 不使用。\n"
        "· adaptive_usm —— 自适应反锐化掩模，用局部方差调制：纹理多的地方多锐、"
        "平坦与噪点区少锐，比 rcas 更可控。strength 为锐化倍率（默认 0.5），"
        "radius 为高斯尺度（默认 1.0，越大越锐化粗细节），threshold 为噪声门"
        "（默认 0.05，越大越只锐有纹理处，0 = 全图锐化）。\n\n"
        "输入同时接受 IMAGE 与 MASK，输出类型跟随输入。strength = 0 时原样直通。"
    )
    CATEGORY = CAT_IMAGE
    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("output",)
    FUNCTION = "sharpen"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": (ANY, {"tooltip": "IMAGE 或 MASK；输出类型跟随输入"}),
                "method": (METHODS, {"default": "rcas", "tooltip":
                           "rcas 通用免调参；adaptive_usm 可控，需调 radius/threshold"}),
                "strength": ("FLOAT", {"default": 0.8, "min": 0.0, "max": 3.0,
                                       "step": 0.01, "tooltip":
                                       "rcas 建议 0~1；adaptive_usm 可到 3。0 = 不锐化"}),
                "radius": ("FLOAT", {"default": 1.0, "min": 0.5, "max": 5.0,
                                     "step": 0.1, "tooltip": "仅 adaptive_usm 使用"}),
                "threshold": ("FLOAT", {"default": 0.05, "min": 0.0, "max": 1.0,
                                        "step": 0.01, "tooltip":
                                        "仅 adaptive_usm 使用；噪声门，越大越只锐纹理区"}),
            },
        }

    def sharpen(self, image, method, strength, radius, threshold):
        if strength == 0:
            return (image,)

        is_mask = image.ndim == 3  # BHW
        if is_mask:
            image = image.unsqueeze(-1)  # BHW -> BHWC with C=1

        if method == "rcas":
            result = rcas(image, strength)
        elif method == "adaptive_usm":
            result = adaptive_usm(image, strength, radius, threshold)
        else:
            result = image

        if is_mask:
            result = result.squeeze(-1)  # BHWC -> BHW
        return (result,)


NODE_CLASS_MAPPINGS = {
    "ImageSharpenHXD": ImageSharpenHXD,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "ImageSharpenHXD": "Image Sharpen (HXD)",
}
