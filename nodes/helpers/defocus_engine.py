# -*- coding: utf-8 -*-
"""散焦公共算法 —— 对标 Nuke Defocus，纯 torch，公开标准算法自研。

供 h_color.py 的 H_Defocus 复用：
  · defocus_blur  椭圆高斯散焦（size=长轴 sigma，aspect=短轴/长轴，angle=长轴角度）。
约定 IMAGE 为 [B,H,W,3] 0~1；内部卷积走 BCHW。
"""
import math

import torch
import torch.nn.functional as F

from .color_engine import gaussian_blur


def rotate_bchw(img, angle_deg):
    """BCHW 内容旋转 angle_deg 度（逆时针为正），输出同尺寸，界外边缘复制。

    用 affine_grid 的 output→input 映射：theta=[[cos, sin],[-sin, cos]] 对应内容正转。
    只用于 Defocus 的椭圆核朝向变换；角度为 0/180 时直接返回原张量避免插值损失。
    """
    a = float(angle_deg) % 180.0
    if min(a, 180.0 - a) < 1e-6:
        return img
    rad = math.radians(float(angle_deg))
    c, s = math.cos(rad), math.sin(rad)
    theta = torch.tensor([[c, s, 0.0], [-s, c, 0.0]], dtype=img.dtype, device=img.device)
    theta = theta.unsqueeze(0).expand(img.shape[0], -1, -1)
    grid = F.affine_grid(theta, list(img.shape), align_corners=False)
    return F.grid_sample(img, grid, mode="bilinear", padding_mode="border", align_corners=False)


def defocus_blur(img_bhwc, size, angle=0.0, aspect=1.0):
    """椭圆高斯散焦：size=长轴 sigma，aspect=短轴/长轴(0~1)，angle=长轴相对水平的角度。

    aspect=1 时退化为普通高斯（旋转不变），不做任何旋转；angle≈0 时直接各向异性
    可分离卷积；其余情况先逆旋到长轴水平、卷积、再正旋回来。size<=0 原样返回。
    """
    size = max(float(size), 0.0)
    if size <= 0:
        return img_bhwc
    aspect = min(max(float(aspect), 0.01), 1.0)
    angle = float(angle)
    bchw = img_bhwc.permute(0, 3, 1, 2)
    if aspect >= 0.999:
        out = gaussian_blur(bchw, size)
    else:
        a = angle % 180.0
        if min(a, 180.0 - a) < 1e-6:
            out = gaussian_blur(bchw, size, size * aspect)
        else:
            rotated = rotate_bchw(bchw, -angle)
            out = rotate_bchw(gaussian_blur(rotated, size, size * aspect), angle)
    return out.permute(0, 2, 3, 1)
