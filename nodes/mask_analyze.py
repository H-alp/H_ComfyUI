# -*- coding: utf-8 -*-
"""遮罩分析 —— 移植自 Goohaitools-comfyui 的「遮罩分析.py」。

Derivative work of Goohaitools-comfyui, licensed under the GNU General
Public License v3.0. This file is a derivative work: the mask bounding-box
measurement, percentage expansion/shrink logic and all returned metrics are
preserved from the original `nodes/遮罩分析.py`. The GPL-3.0 notice is
retained (see LICENSE of the original plugin).

HXD changes:
  - node id 孤海遮罩分析 -> MaskAnalyze; display name -> "Mask Analyze"
  - category -> ⚙️ HXD/🎭 Mask; input/output keys and RETURN_NAMES -> English
  - DESCRIPTION added for the node-info sidebar (beginner guidance)
"""
import numpy as np
import torch


class MaskAnalyze:
    """量出遮罩有效区域的外接矩形，按四边百分比扩/缩后输出矩形遮罩与坐标。"""

    DESCRIPTION = (
        "遮罩分析：量出 MASK 里有效区域（亮度≥0.5）的外接矩形，按上/下/左/右四个"
        "百分比把它扩大或缩小，输出一个矩形遮罩和它的尺寸、中心坐标。\n\n"
        "输入：mask 为任意遮罩（全黑则原样返回，尺寸按整张画布报）；四个百分比"
        "相对遮罩自身的宽/高计算，正数向外扩、负数向内缩（最小 -90），收缩过多"
        "时会自动限量，至少保留 10%。\n\n"
        "输出：mask 是扩缩后的实心矩形遮罩（注意不是原蒙版形状的膨胀）；"
        "canvas_width/height 是原画布尺寸；mask_width/height 是新矩形尺寸；"
        "center_x/center_y 是新矩形中心的像素坐标，可直接给裁剪/局部重绘节点定位。\n\n"
        "典型用法：画一个大致蒙版 → 用本节点微调四边范围 → 把尺寸与中心接到裁剪"
        "或局部重绘节点。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "mask": ("MASK",),
                "expand_top_pct": ("INT", {"default": 0, "min": -90, "max": 1000, "step": 1, "display": "上扩%"}),
                "expand_bottom_pct": ("INT", {"default": 0, "min": -90, "max": 1000, "step": 1, "display": "下扩%"}),
                "expand_left_pct": ("INT", {"default": 0, "min": -90, "max": 1000, "step": 1, "display": "左扩%"}),
                "expand_right_pct": ("INT", {"default": 0, "min": -90, "max": 1000, "step": 1, "display": "右扩%"}),
            }
        }

    RETURN_TYPES = ("MASK", "INT", "INT", "INT", "INT", "INT", "INT")
    RETURN_NAMES = ("mask", "canvas_width", "canvas_height", "mask_width", "mask_height", "center_x", "center_y")
    CATEGORY = "⚙️ HXD/🎭 Mask"
    FUNCTION = "analyze_mask"

    def analyze_mask(self, mask, expand_top_pct, expand_bottom_pct, expand_left_pct, expand_right_pct):
        # 转换原始遮罩
        mask_np = mask.cpu().numpy()[0]
        orig_h, orig_w = mask_np.shape
        new_mask = np.zeros_like(mask_np)

        # 获取原始有效区域
        y_indices, x_indices = np.where(mask_np >= 0.5)

        if len(x_indices) == 0 or len(y_indices) == 0:
            new_mask = mask_np
            return (mask, int(orig_w), int(orig_h), int(orig_w), int(orig_h),
                    int(orig_w // 2), int(orig_h // 2))

        # 计算原始有效区域
        x_min, x_max = np.min(x_indices), np.max(x_indices)
        y_min, y_max = np.min(y_indices), np.max(y_indices)
        orig_mask_w = x_max - x_min + 1
        orig_mask_h = y_max - y_min + 1

        # 初始化扩展/收缩量
        top_ext = 0
        bottom_ext = 0
        left_ext = 0
        right_ext = 0

        # 处理垂直方向（上下）
        if expand_top_pct < 0 or expand_bottom_pct < 0:
            # 计算垂直方向的总收缩百分比（取正值）
            total_vertical_shrink = max(0, -expand_top_pct) + max(0, -expand_bottom_pct)

            if total_vertical_shrink > 0:
                # 计算最大允许收缩量（保留至少10%）
                max_shrink_h = orig_mask_h * 0.9

                if total_vertical_shrink > max_shrink_h:
                    # 按比例分配收缩量
                    scale = max_shrink_h / total_vertical_shrink
                    top_ext = -int(max(0, -expand_top_pct) * scale)
                    bottom_ext = -int(max(0, -expand_bottom_pct) * scale)
                else:
                    top_ext = expand_top_pct
                    bottom_ext = expand_bottom_pct
        else:
            top_ext = expand_top_pct
            bottom_ext = expand_bottom_pct

        # 处理水平方向（左右）
        if expand_left_pct < 0 or expand_right_pct < 0:
            # 计算水平方向的总收缩百分比（取正值）
            total_horizontal_shrink = max(0, -expand_left_pct) + max(0, -expand_right_pct)

            if total_horizontal_shrink > 0:
                # 计算最大允许收缩量（保留至少10%）
                max_shrink_w = orig_mask_w * 0.9

                if total_horizontal_shrink > max_shrink_w:
                    # 按比例分配收缩量
                    scale = max_shrink_w / total_horizontal_shrink
                    left_ext = -int(max(0, -expand_left_pct) * scale)
                    right_ext = -int(max(0, -expand_right_pct) * scale)
                else:
                    left_ext = expand_left_pct
                    right_ext = expand_right_pct
        else:
            left_ext = expand_left_pct
            right_ext = expand_right_pct

        # 处理正扩展和负收缩
        top_ext_val = int(orig_mask_h * abs(top_ext) / 100) * (-1 if top_ext < 0 else 1)
        bottom_ext_val = int(orig_mask_h * abs(bottom_ext) / 100) * (-1 if bottom_ext < 0 else 1)
        left_ext_val = int(orig_mask_w * abs(left_ext) / 100) * (-1 if left_ext < 0 else 1)
        right_ext_val = int(orig_mask_w * abs(right_ext) / 100) * (-1 if right_ext < 0 else 1)

        # 计算新区域边界（限制在画布范围内）
        new_y_min = max(0, y_min - (top_ext_val if top_ext_val > 0 else 0) + (abs(top_ext_val) if top_ext_val < 0 else 0))
        new_y_max = min(orig_h - 1, y_max + (bottom_ext_val if bottom_ext_val > 0 else 0) - (abs(bottom_ext_val) if bottom_ext_val < 0 else 0))
        new_x_min = max(0, x_min - (left_ext_val if left_ext_val > 0 else 0) + (abs(left_ext_val) if left_ext_val < 0 else 0))
        new_x_max = min(orig_w - 1, x_max + (right_ext_val if right_ext_val > 0 else 0) - (abs(right_ext_val) if right_ext_val < 0 else 0))

        # 确保边界有效
        if new_y_min > new_y_max:
            new_y_min, new_y_max = y_min, y_max
        if new_x_min > new_x_max:
            new_x_min, new_x_max = x_min, x_max

        # 创建扩展/收缩后的遮罩
        new_mask[new_y_min:new_y_max + 1, new_x_min:new_x_max + 1] = 1.0

        # 转换回tensor格式
        new_mask_tensor = torch.from_numpy(new_mask).unsqueeze(0)

        # 计算新参数
        new_mask_w = new_x_max - new_x_min + 1
        new_mask_h = new_y_max - new_y_min + 1
        new_center_x = (new_x_min + new_x_max) // 2
        new_center_y = (new_y_min + new_y_max) // 2

        return (
            new_mask_tensor,
            int(orig_w),
            int(orig_h),
            int(new_mask_w),
            int(new_mask_h),
            int(new_center_x),
            int(new_center_y)
        )


NODE_CLASS_MAPPINGS = {"MaskAnalyze": MaskAnalyze}
NODE_DISPLAY_NAME_MAPPINGS = {"MaskAnalyze": "Mask Analyze"}
