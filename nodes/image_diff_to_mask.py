# -*- coding: utf-8 -*-
"""图像差异到遮罩 —— 移植自 Goohaitools-comfyui 的「图像差异到遮罩.py」。

Derivative work of Goohaitools-comfyui, licensed under the GNU General
Public License v3.0. This file is a derivative work: the RGB/luminance
difference merge, thresholding, small-region filtering, hole filling,
dilation/erosion and feathering are preserved from the original
`nodes/图像差异到遮罩.py`. The GPL-3.0 notice is retained (see LICENSE of
the original plugin).

HXD changes:
  - node id 孤海-图像差异到遮罩 -> ImageDiffToMask; display name -> "Image Diff To Mask"
  - category -> ⚙️ HXD/🎭 Mask; input keys -> English
  - DESCRIPTION added for the node-info sidebar (beginner guidance)
  - normalize both inputs to 3-channel RGB before ImageChops.difference so
    RGB vs RGBA (3 vs 4 channels) no longer raises ValueError: images do not match
"""
import cv2
import numpy as np
import torch
from PIL import Image, ImageChops, ImageOps
from skimage.measure import label, regionprops


class ImageDiffToMask:
    """比较两张图，把 RGB/亮度差异区域转成 MASK。"""

    DESCRIPTION = (
        "图像差异到遮罩：对比两张图，把不同的地方变成 MASK（白色=差异处）。\n\n"
        "输入：image1 为基准图、image2 为对比图，尺寸不同会自动缩放到 image1 大小。"
        "threshold 是差异阈值 0~255，越大越严格、只保留差异更明显的区域（默认 25）；"
        "min_area 是最小区域像素数，小于它的孤立差异块会被清掉（默认 100，填 0 不过滤）；"
        "fill_holes 用闭运算填小孔洞、连起邻近碎片；expand 正数扩张、负数收缩，单位是"
        " 3×3 椭圆核的迭代次数；feather 是高斯羽化半径，越大边缘越柔和（0 为硬边）。\n\n"
        "差异取 RGB 三通道与亮度差异的最大值。典型用法：原图 vs 修改图 → 得到改动区域"
        " → 接局部重绘/裁剪节点。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image1": ("IMAGE",),
                "image2": ("IMAGE",),
                "threshold": ("INT", {"default": 25, "min": 0, "max": 255, "step": 1}),
                "min_area": ("INT", {"default": 100, "min": 0, "max": 102400, "step": 1}),
                "fill_holes": ("BOOLEAN", {"default": True}),
                "expand": ("INT", {"default": 0, "min": -1024, "max": 1024, "step": 1}),
                "feather": ("INT", {"default": 0, "min": 0, "max": 1024, "step": 1}),
            }
        }

    RETURN_TYPES = ("MASK",)
    FUNCTION = "calculate_mask"
    CATEGORY = "⚙️ HXD/🎭 Mask"

    @staticmethod
    def _to_rgb(tensor):
        """IMAGE 张量 [B,H,W,C] -> RGB PIL（只取前 3 通道；灰度补 3 通道）。

        ImageChops.difference 要求两图 size 与 mode 同时一致；上游可能给出
        RGBA [B,H,W,4]（如 Qwen-Image-2.1 的 VAE 解码或抠图结果），而另一侧
        是常规 RGB [B,H,W,3]，若只对齐尺寸仍会因 mode 不同抛
        "ValueError: images do not match"。统一转 RGB 后仅比较可见色彩差异。
        """
        arr = np.clip(tensor[0].detach().cpu().numpy() * 255, 0, 255).astype(np.uint8)
        if arr.ndim == 2:
            arr = np.stack([arr, arr, arr], axis=-1)
        elif arr.shape[-1] < 3:
            arr = np.repeat(arr[..., :1], 3, axis=-1)
        else:
            arr = arr[..., :3]
        return Image.fromarray(np.ascontiguousarray(arr), "RGB")

    def calculate_mask(self, image1, image2, threshold, min_area, fill_holes, expand, feather):
        # 转换张量为 RGB PIL 图像（容忍 3/4 通道混用）
        img1 = self._to_rgb(image1)
        img2 = self._to_rgb(image2)

        # 确保图像尺寸一致
        if img1.size != img2.size:
            img2 = img2.resize(img1.size)

        # 计算差异（颜色和明度）
        diff_rgb = ImageChops.difference(img1, img2)
        diff_r = diff_rgb.getchannel(0)
        diff_g = diff_rgb.getchannel(1)
        diff_b = diff_rgb.getchannel(2)

        # 计算亮度差异
        gray1 = ImageOps.grayscale(img1)
        gray2 = ImageOps.grayscale(img2)
        diff_l = ImageChops.difference(gray1, gray2)

        # 合并差异（取最大值）
        final_diff = ImageChops.lighter(
            ImageChops.lighter(
                ImageChops.lighter(diff_r, diff_g),
                diff_b
            ),
            diff_l
        )

        # 应用阈值
        mask = final_diff.point(lambda p: 255 if p > threshold else 0).convert('1')

        # 转换为numpy数组处理
        mask_np = np.array(mask).astype(np.uint8) * 255

        # 过滤小区域（移动到填充漏洞之前）
        if min_area > 0:
            labeled = label(mask_np)
            regions = regionprops(labeled)
            for region in regions:
                if region.area < min_area:
                    mask_np[labeled == region.label] = 0

        # 填充漏洞
        if fill_holes:
            kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
            mask_np = cv2.morphologyEx(mask_np, cv2.MORPH_CLOSE, kernel)

        # 遮罩扩展/收缩
        if expand != 0:
            kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
            iterations = abs(expand)
            if expand > 0:
                mask_np = cv2.dilate(mask_np, kernel, iterations=iterations)
            else:
                mask_np = cv2.erode(mask_np, kernel, iterations=iterations)

        # 遮罩羽化
        if feather > 0:
            mask_np = cv2.GaussianBlur(mask_np, (0, 0), sigmaX=feather)

        # 转换为遮罩
        mask = Image.fromarray(mask_np).convert("L")
        mask_tensor = torch.from_numpy(np.array(mask).astype(np.float32) / 255.0)
        mask_tensor = mask_tensor.unsqueeze(0)

        return (mask_tensor,)


NODE_CLASS_MAPPINGS = {"ImageDiffToMask": ImageDiffToMask}
NODE_DISPLAY_NAME_MAPPINGS = {"ImageDiffToMask": "Image Diff To Mask"}
