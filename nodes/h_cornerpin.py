# -*- coding: utf-8 -*-
"""H_CornerPin —— Nuke 风格四点透视变形（CornerPin2D）。

对标 Nuke 的 CornerPin2D：把源图四角映射到用户给定的目标四角，
实现平移 / 缩放 / 旋转 / 斜切都无法表达的透视效果。DLT 单应矩阵求解为公开
标准算法（本插件自写 numpy 实现），重采样层复用 nuke_resample（MIT 衍生，
nuke-nodes-comfyui，许可证见 licenses/nuke-nodes-comfyui-LICENSE.txt）。

相对 H_Transform 的设计取舍：
  1. 源四角【自动】取「源图居中贴入 format 后的四角」——用户无需手输；
  2. 目标四角由 8 个 FLOAT widget 给出，顺序固定 TL/TR/BR/BL，禁止交换；
     默认 -1 表示「跟随对应源角」，即 identity（与 H_Transform 默认零回归一致）；
  3. 输出恒定 RGBA（alpha=覆盖度），供 H_Merged 做 A over B；
  4. 前端在 H_Merge 画板上拖四个角点回写这 8 个 widget（纯前端预览 + 可选局部重跑）；
  5. CATEGORY 归 ⚙️ HXD/🎬 Composite；meta 经 panel_ui 回传四角供手柄定位。

坐标约定：原点左上，x 向右、y 向下，均为 format 画布像素坐标（与画板一致）。
"""
import logging

import numpy as np
import torch

from .helpers.nuke_resample import FILTER_NAMES, to_rgba_numpy, paste_centered, remap_image
from .helpers.cornerpin_geom import (
    centered_src_quad, cornerpin_default_targets, solve_homography,
    cornerpin_source_maps,
)
from .helpers.panel_source import panel_ui

logger = logging.getLogger(__name__)


class HCornerPin:
    DESCRIPTION = (
        "Nuke 风格四点透视变形（CornerPin2D）：源图四角自动取自居中贴入 format 后的位置，"
        "拖动画板上的 TL/TR/BR/BL 四个角点即可把源图透视贴到任意四边形。"
        "八个角点坐标默认 -1=跟随源角（零回归 identity）；顺序固定不可交换。"
        "输出带 alpha 的图层接 H_Merge 的 A 口合成。"
    )
    CATEGORY = "⚙️ HXD/🎬 Composite"
    FUNCTION = "cornerpin"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    OUTPUT_TOOLTIPS = ("透视变形后的 RGBA 图层（alpha=覆盖度），接 H_Merge 的 A 口。",)

    @classmethod
    def INPUT_TYPES(cls):
        def pt(name):
            return (name, "FLOAT", {
                "default": -1.0, "min": -1.0, "max": 8192.0, "step": 1.0,
                "tooltip": "目标角点 %s：format 画布像素坐标，-1=跟随对应源角（左上原点，y 向下）" % name,
            })
        required = {
            "image": ("IMAGE", {"tooltip": "要透视变形的前景图层"}),
        }
        for name in ("tl_x", "tl_y", "tr_x", "tr_y", "br_x", "br_y", "bl_x", "bl_y"):
            n, t, opts = pt(name)
            required[n] = (t, opts)
        required["filter"] = (list(FILTER_NAMES), {"default": "cubic"})
        required["invert"] = ("BOOLEAN", {"default": False})
        required["width"] = ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                     "tooltip": "format 画布宽；0=跟随输入图宽"})
        required["height"] = ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                      "tooltip": "format 画布高；0=跟随输入图高"})
        return {"required": required, "hidden": {"unique_id": "UNIQUE_ID"}}

    def cornerpin(self, image, tl_x, tl_y, tr_x, tr_y, br_x, br_y, bl_x, bl_y,
                  filter="cubic", invert=False, width=0, height=0, unique_id=None):
        img = image
        if not isinstance(img, torch.Tensor) or img.numel() == 0:
            empty = torch.zeros((1, 1, 1, 4), dtype=torch.float32)
            return panel_ui(empty, unique_id, (empty,), extra={"hxd_cornerpin_meta": [{}]})
        if img.dim() == 3:
            img = img.unsqueeze(0)
        _, ih, iw, _ = img.shape
        fw = int(width) if width and int(width) > 0 else iw
        fh = int(height) if height and int(height) > 0 else ih
        src_quad = centered_src_quad(iw, ih, fw, fh)
        dst_quad = cornerpin_default_targets(
            src_quad, (tl_x, tl_y, tr_x, tr_y, br_x, br_y, bl_x, bl_y))
        # invert：反转 pin 方向——用「目标->源」求解，采样矩阵相应反向。
        H = solve_homography(dst_quad, src_quad) if invert else solve_homography(src_quad, dst_quad)
        if H is None:
            logger.warning("[H_CornerPin] 四点退化（共线/重合），退回未变换")
            H = np.eye(3, dtype=np.float64)
        map_x, map_y = cornerpin_source_maps(H, fh, fw)
        rgba = to_rgba_numpy(img)
        canvas = paste_centered(rgba, fw, fh)
        out = np.empty((canvas.shape[0], fh, fw, 4), dtype=np.float32)
        for i in range(canvas.shape[0]):
            out[i] = remap_image(canvas[i], map_x, map_y, filter, black_outside=True)
        result = torch.from_numpy(np.ascontiguousarray(out)).to(img.device).clamp(0.0, 1.0)
        meta = {
            "fw": fw, "fh": fh, "sw": iw, "sh": ih,
            "src": src_quad.tolist(),
            "dst": dst_quad.tolist(),
            "invert": bool(invert),
        }
        return panel_ui(img, unique_id, (result,), out_image=result,
                        extra={"hxd_cornerpin_meta": [meta]})


NODE_CLASS_MAPPINGS = {"H_CornerPin": HCornerPin}
NODE_DISPLAY_NAME_MAPPINGS = {"H_CornerPin": "H_CornerPin"}
