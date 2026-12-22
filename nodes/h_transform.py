# -*- coding: utf-8 -*-
"""H_Transform —— Nuke 风格 2D 变换（MIT 衍生）。

移植自 nuke-nodes-comfyui/transform_nodes.py::NukeTransform 的变换矩阵与重采样，
原作 Copyright (c) 2025 Sumit Chatterjee，许可证全文见
licenses/nuke-nodes-comfyui-LICENSE.txt。相对上游的改动：
  1. 输出恒定 RGBA（alpha = 变换覆盖度），供 H_Merge 做 A over B；
  2. 新增 width/height 的 "format 画布"：先把输入图居中贴到 format 再变换，
     这样平移不会被裁在源图自身尺寸里（Nuke 的项目 format 语义）；
  3. CATEGORY 归 ⚙️ HXD/🎬 Composite，面板状态经 panel_ui 回传给前端手柄。
矩阵顺序与上游逐字一致：T2 @ R @ SK @ S @ T1；像素中心 +0.5，identity 逐位一致。
"""
import logging

import numpy as np
import torch

from .helpers.nuke_resample import (
    FILTER_NAMES, to_rgba_numpy, paste_centered, remap_image, identity_maps,
)
from .helpers.panel_source import panel_ui

logger = logging.getLogger(__name__)


def safe_inverse(matrix, what):
    try:
        return np.linalg.inv(matrix)
    except np.linalg.LinAlgError:
        logger.warning("[H_Transform] 奇异矩阵(%s)，退回未求逆矩阵", what)
        return matrix


def build_matrix(tx, ty, rotate, sx, sy, skx, sky, skew_order, cx, cy, invert=False):
    """Nuke 顺序的 3x3 正向矩阵；y 方向按图像坐标（向下为正）翻转 translate。"""
    rot = np.deg2rad(rotate)
    skx_rad, sky_rad = np.deg2rad(skx), np.deg2rad(sky)
    t1 = np.array([[1, 0, -cx], [0, 1, -cy], [0, 0, 1]], dtype=np.float64)
    s = np.array([[sx, 0, 0], [0, sy, 0], [0, 0, 1]], dtype=np.float64)
    sk_x = np.array([[1, np.tan(skx_rad), 0], [0, 1, 0], [0, 0, 1]], dtype=np.float64)
    sk_y = np.array([[1, 0, 0], [np.tan(sky_rad), 1, 0], [0, 0, 1]], dtype=np.float64)
    sk = sk_y @ sk_x if skew_order == "XY" else sk_x @ sk_y
    c, sn = np.cos(rot), np.sin(rot)
    r = np.array([[c, sn, 0], [-sn, c, 0], [0, 0, 1]], dtype=np.float64)
    t2 = np.array([[1, 0, cx + tx], [0, 1, cy - ty], [0, 0, 1]], dtype=np.float64)
    m = t2 @ r @ sk @ s @ t1
    return safe_inverse(m, "invert") if invert else m


def source_maps(matrix, height, width):
    """每个输出像素中心 -> 源坐标（逆矩阵），供 remap_image 采样。"""
    inv = safe_inverse(matrix, "sampling")
    xs, ys = identity_maps(height, width)
    xs64, ys64 = xs.astype(np.float64), ys.astype(np.float64)
    src_x = inv[0, 0] * xs64 + inv[0, 1] * ys64 + inv[0, 2]
    src_y = inv[1, 0] * xs64 + inv[1, 1] * ys64 + inv[1, 2]
    return src_x.astype(np.float32), src_y.astype(np.float32)


class HTransform:
    DESCRIPTION = (
        "Nuke 风格 2D 变换：平移 / 旋转 / 缩放 / 斜切，输出带 alpha 的图层供 H_Merge 合成。"
        "format 宽高决定画布尺寸（先居中贴图再变换，平移不会被裁在源图内）；"
        "center 默认画布中心。前端在 H_Merge 画板上拖动手柄即可修改 translate / scale。"
    )
    CATEGORY = "⚙️ HXD/🎬 Composite"
    FUNCTION = "transform"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "要变换的前景图层"}),
                "translate_x": ("FLOAT", {"default": 0.0, "min": -4096.0, "max": 4096.0, "step": 1.0}),
                "translate_y": ("FLOAT", {"default": 0.0, "min": -4096.0, "max": 4096.0, "step": 1.0}),
                "rotate": ("FLOAT", {"default": 0.0, "min": -360.0, "max": 360.0, "step": 0.1}),
                "scale": ("FLOAT", {"default": 1.0, "min": 0.001, "max": 10.0, "step": 0.01}),
                "scale_x": ("FLOAT", {"default": 1.0, "min": 0.001, "max": 10.0, "step": 0.01}),
                "scale_y": ("FLOAT", {"default": 1.0, "min": 0.001, "max": 10.0, "step": 0.01}),
                "skew_x": ("FLOAT", {"default": 0.0, "min": -89.0, "max": 89.0, "step": 0.1}),
                "skew_y": ("FLOAT", {"default": 0.0, "min": -89.0, "max": 89.0, "step": 0.1}),
                "skew_order": (["XY", "YX"], {"default": "XY"}),
                "center_x": ("FLOAT", {"default": -1.0, "min": -4096.0, "max": 8192.0, "step": 1.0}),
                "center_y": ("FLOAT", {"default": -1.0, "min": -4096.0, "max": 8192.0, "step": 1.0}),
                "filter": (list(FILTER_NAMES), {"default": "cubic"}),
                "invert": ("BOOLEAN", {"default": False}),
                "width": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                  "tooltip": "format 画布宽；0=跟随输入图宽"}),
                "height": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                   "tooltip": "format 画布高；0=跟随输入图高"}),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    OUTPUT_TOOLTIPS = ("变换后的 RGBA 图层（alpha=覆盖度），接 H_Merge 的 A 口。",)

    def transform(self, image, translate_x, translate_y, rotate, scale, scale_x, scale_y,
                  skew_x, skew_y, skew_order, center_x, center_y, filter, invert,
                  width=0, height=0, unique_id=None):
        img = image
        if not isinstance(img, torch.Tensor) or img.numel() == 0:
            empty = torch.zeros((1, 1, 1, 4), dtype=torch.float32)
            return panel_ui(empty, unique_id, (empty,), extra={"hxd_transform_meta": [{}]})
        if img.dim() == 3:
            img = img.unsqueeze(0)
        _, ih, iw, _ = img.shape
        fw = int(width) if width and int(width) > 0 else iw
        fh = int(height) if height and int(height) > 0 else ih
        cx = float(center_x) if center_x is not None and center_x >= 0 else fw / 2.0
        cy = float(center_y) if center_y is not None and center_y >= 0 else fh / 2.0
        sx = float(scale) * float(scale_x)
        sy = float(scale) * float(scale_y)
        matrix = build_matrix(float(translate_x), float(translate_y), float(rotate),
                              sx, sy, float(skew_x), float(skew_y), skew_order,
                              cx, cy, bool(invert))
        map_x, map_y = source_maps(matrix, fh, fw)
        rgba = to_rgba_numpy(img)
        canvas = paste_centered(rgba, fw, fh)
        out = np.empty((canvas.shape[0], fh, fw, 4), dtype=np.float32)
        for i in range(canvas.shape[0]):
            out[i] = remap_image(canvas[i], map_x, map_y, filter, black_outside=True)
        result = torch.from_numpy(np.ascontiguousarray(out)).to(img.device).clamp(0.0, 1.0)
        meta = {
            "fw": fw, "fh": fh, "sw": iw, "sh": ih,
            "tx": float(translate_x), "ty": float(translate_y),
            "sx": sx, "sy": sy, "rotate": float(rotate),
            "cx": cx, "cy": cy, "skew_x": float(skew_x), "skew_y": float(skew_y),
        }
        return panel_ui(img, unique_id, (result,), out_image=result,
                        extra={"hxd_transform_meta": [meta]})


NODE_CLASS_MAPPINGS = {"H_Transform": HTransform}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Transform": "H_Transform"}
