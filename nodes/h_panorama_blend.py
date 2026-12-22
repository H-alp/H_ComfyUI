# -*- coding: utf-8 -*-
"""H_PanoramaBlend —— 平面全景多图融合（距离变换羽化 / 多频段金字塔）。

对标 Nuke CaraVR 的 C_Blender：把已对齐、已校色的多张图在重叠区融合成一张。
两种模式：
  * feather    —— 距离变换羽化：权重 = alpha·(0.25+0.75·归一化距离)，重叠区
                  离各自边界越远权重越高，平滑过渡。快，平面场景够用。
  * multiband  —— 拉普拉斯金字塔多频段：低频宽过渡匹配色差、高频窄过渡保细节
                  抑制重影（C_Blender Multi-Band 同款思路）。较慢。

公开标准算法自研，无第三方许可证负担。纯计算节点，零前端依赖。
输入 IMAGE batch（通常来自 H_ColourMatch），输出单帧融合图。
"""
import logging

import numpy as np
import torch

from .helpers.nuke_resample import to_rgba_numpy
from .helpers.panorama_engine import feather_blend, multiband_blend

logger = logging.getLogger(__name__)

MODES = ["feather", "multiband"]


class HPanoramaBlend:
    DESCRIPTION = (
        "平面全景融合：把对齐+校色后的 IMAGE batch 在重叠区融合成一张图。\n\n"
        "feather=距离变换羽化（快，平面够用）；multiband=拉普拉斯金字塔多频段融合"
        "（低频保色、高频保细节抗重影，对标 Nuke C_Blender 的 Multi-Band）。"
        "重叠区按 alpha 与到边界的距离分配权重，非重叠区各取自身。"
        "输入可直接接 H_ColourMatch / H_ImageAlign 输出。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "blend"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    OUTPUT_TOOLTIPS = ("融合后的单帧 IMAGE（BHWC，B=1）。",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE", {"tooltip": "对齐后的 IMAGE batch；逐帧参与融合"}),
                "mode": (MODES, {"default": "feather", "tooltip": "feather=羽化；multiband=多频段"}),
                "levels": ("INT", {"default": 5, "min": 2, "max": 8, "step": 1,
                                   "tooltip": "multiband 金字塔层数；图像太小会自动减少"}),
            },
            "optional": {
                "coverage": ("MASK", {"tooltip": "H_ImageAlign/H_ColourMatch 的覆盖度；强烈建议接，"
                                                "否则 3 通道 IMAGE 补 alpha=1 会让权重失真"}),
            },
        }

    def blend(self, images, mode="feather", levels=5, coverage=None):
        if not isinstance(images, torch.Tensor) or images.numel() == 0:
            return (images,)
        arr = to_rgba_numpy(images)  # [B,H,W,4]
        if arr.shape[0] == 0:
            return (images,)
        cov = None
        if coverage is not None and isinstance(coverage, torch.Tensor) and coverage.numel():
            cov = coverage.detach().cpu().numpy().astype(np.float32)
            if cov.ndim == 4 and cov.shape[-1] == 1:
                cov = cov[:, :, :, 0]
            if cov.shape != arr.shape[:3]:
                cov = None
        if mode == "multiband":
            out = multiband_blend(arr, levels=int(levels), coverage=cov)
        else:
            out = feather_blend(arr, coverage=cov)
        result = torch.from_numpy(np.ascontiguousarray(out[None, :, :, :3])).to(images.device).clamp(0.0, 1.0)
        return (result,)


NODE_CLASS_MAPPINGS = {"H_PanoramaBlend": HPanoramaBlend}
NODE_DISPLAY_NAME_MAPPINGS = {"H_PanoramaBlend": "H_PanoramaBlend"}
