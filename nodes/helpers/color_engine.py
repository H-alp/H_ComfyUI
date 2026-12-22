# -*- coding: utf-8 -*-
"""调色节点公共算法引擎 —— 自研，公开标准算法，无第三方许可证负担。

供 h_color.py 的 9 个节点（Nuke Grade/Saturation/Invert/Premult/Glow/
Constant/Mirror + PS 色阶/亮度对比度）复用。全部基于 torch，无 cv2/kornia。

统一约定：
  · IMAGE 形状 [B,H,W,3]，float32，值域 0~1；
  · MASK 形状 [B,H,W] 或 [B,H,W,1]，值域 0~1；
  · mix 是全局强度（0=原图，1=全效），mask 是局部权重，两者相乘后做 lerp：
        result = lerp(original, processed, mix * mask)
    mask 缺省视为全 1。这样"全局 mix + 局部 mask"互不打架。
"""
import torch
import torch.nn.functional as F


def as_bhwc(mask, frames, height, width, device, dtype):
    """把 MASK 归一化成 [B,H,W,1]，缺省(b None)返回全 1。

    接受 [B,H,W] / [B,H,W,1] / [B,H,W,C>1]（取首通道）。
    帧数不符时：单帧广播到 B，其余截断/补齐到 B（补 1，即不屏蔽）。
    """
    if mask is None:
        return torch.ones((frames, height, width, 1), device=device, dtype=dtype)
    m = mask.detach().to(device=device, dtype=dtype)
    if m.ndim == 4:
        m = m[..., 0] if m.shape[-1] > 1 else m[..., 0]
    if m.ndim == 3:
        m = m.unsqueeze(-1)
    if m.ndim != 4:
        return torch.ones((frames, height, width, 1), device=device, dtype=dtype)
    b = m.shape[0]
    if b == 1 and frames > 1:
        m = m.expand(frames, -1, -1, -1)
    elif b < frames:
        pad = torch.ones((frames - b, height, width, 1), device=device, dtype=dtype)
        m = torch.cat([m[:frames], pad], dim=0)
    elif b > frames:
        m = m[:frames]
    # 尺寸不符时缩放（双线性），保持 mask 与图像对齐
    if m.shape[1] != height or m.shape[2] != width:
        m = F.interpolate(m.permute(0, 3, 1, 2), size=(height, width),
                          mode="bilinear", align_corners=False).permute(0, 2, 3, 1)
    return m.clamp(0.0, 1.0)


def apply_mix(original, processed, mix, mask):
    """全局 mix × 局部 mask 的 lerp。original/processed 均 [B,H,W,3]。"""
    if mix is None or float(mix) >= 1.0:
        if mask is None:
            return processed
        w = mask
    else:
        w = mask * float(mix) if mask is not None else float(mix)
    return original + (processed - original) * w


def gaussian_blur(img, sigma, sigma_y=None):
    """BCHW 可分离高斯模糊，reflect 边界，sigma<=0 该方向原样返回。

    sigma 为水平方向；sigma_y=None 时垂直跟随 sigma（各向同性，旧调用兼容）；
    显式给 sigma_y 则做各向异性模糊（H_Defocus 旋转椭圆内核用）。
    """
    sx = 0.0 if sigma is None else float(sigma)
    sy = sx if sigma_y is None else float(sigma_y)
    if sx <= 0 and sy <= 0:
        return img
    h, w = img.shape[2], img.shape[3]
    device, dtype = img.device, img.dtype
    c = img.shape[1]
    # permute 来的通道尾张量是非连续的；conv2d 对 non-contiguous + expand 核会漏掉一维卷积，
    # 必须先 contiguous，否则"各向同性"只剩单方向模糊（HGlow 也踩过这个坑）。
    out = img.contiguous()

    def _kernel(sig, length):
        if sig <= 0:
            return None
        radius = max(int(3.0 * sig + 0.5), 1)
        # reflect padding 要求 pad < 对应维度；大 sigma 配小图会崩，截断核半径到尺寸内
        radius = min(radius, max(length - 1, 1))
        x = torch.arange(-radius, radius + 1, device=device, dtype=dtype)
        k = torch.exp(-0.5 * (x / sig) ** 2)
        return k / k.sum()

    kh = _kernel(sx, w)
    if kh is not None:
        k = kh.shape[0]
        pad = k // 2
        kernel_h = kh.view(1, 1, 1, k).expand(c, -1, -1, -1)
        out = F.conv2d(F.pad(out, (pad, pad, 0, 0), mode="reflect"), kernel_h, groups=c)
    kv = _kernel(sy, h)
    if kv is not None:
        k = kv.shape[0]
        pad = k // 2
        kernel_v = kv.view(1, 1, k, 1).expand(c, -1, -1, -1)
        out = F.conv2d(F.pad(out, (0, 0, pad, pad), mode="reflect"), kernel_v, groups=c)
    return out


def luma(img, mode="rec709"):
    """[B,H,W,3] → [B,H,W,1] 亮度。Rec601/Rec709 标准权重。"""
    if mode == "rec601":
        w = (0.299, 0.587, 0.114)
    else:
        w = (0.2126, 0.7152, 0.0722)
    return (img[..., 0:1] * w[0] + img[..., 1:2] * w[1] + img[..., 2:3] * w[2])


def parse_hex_color(text, default=(0.0, 0.0, 0.0)):
    """'#RRGGBB' / 'RRGGBB' → (r,g,b) 0~1；解析失败返回 default。"""
    if not isinstance(text, str):
        return default
    s = text.strip().lstrip("#")
    if len(s) != 6:
        return default
    try:
        return tuple(int(s[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    except ValueError:
        return default


def round_up_to_multiple(number, multiple):
    """向上取整到 multiple 的倍数。multiple 为 None/0/'None' 或非正数时原样返回。

    与 V2 image_scale_v2._num_round_up_to_multiple 同算法（公开标准取整）。
    """
    if multiple is None or str(multiple) == "None":
        return int(number)
    m = int(multiple)
    if m <= 0:
        return int(number)
    n = int(number)
    remainder = n % m
    return n if remainder == 0 else ((n + m - 1) // m) * m
