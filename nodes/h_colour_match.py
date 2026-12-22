# -*- coding: utf-8 -*-
"""H_ColourMatch —— 平面全景多图增益校色（星形：全部向参考图看齐）。

原理对标 Nuke CaraVR 的 C_ColourMatcher（global gain-based）：在两图重叠区
（alpha 均有效）做最小二乘估计每通道增益 g = Σ(ref·img)/Σ(img²)，可选
gain+bias 两参数解，乘到整图使接缝色差最小。所有非参考图直接对参考图求解，
不两两传递，避免链式累积误差（star 拓扑）。

公开标准算法自研，无第三方许可证负担。纯计算节点，零前端依赖。
输入 IMAGE batch（通常来自 H_ImageAlign 的对齐输出），逐帧校色。
"""
import logging

import numpy as np
import torch

from .helpers.nuke_resample import to_rgba_numpy
from .helpers.panorama_engine import estimate_gain, apply_gain

logger = logging.getLogger(__name__)

MODES = ["gain", "gain_bias"]


class HColourMatch:
    DESCRIPTION = (
        "平面全景增益校色：把 IMAGE batch 里的每张图在重叠区向参考图做最小二乘增益匹配，"
        "消除接缝色差。对标 Nuke CaraVR 的 C_ColourMatcher（global gain）。\n\n"
        "reference_index 指定哪张是基准（默认第 0 张），其余图各自直接对基准求解，"
        "不两两传递，避免累积误差。mode=gain 只乘性；gain_bias 解 y=g·x+b。"
        "只统计两图 alpha 都有效的重叠像素，robust 开启时剔除极端明暗。"
        "输入可直接接 H_ImageAlign 的对齐输出。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "match"
    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "coverage")
    OUTPUT_TOOLTIPS = (
        "校色后的 IMAGE batch（帧顺序与输入一致，参考图原样保留）。",
        "原样透传的覆盖度 MASK，接 H_PanoramaBlend.coverage 做真实重叠区加权。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE", {"tooltip": "IMAGE batch；逐帧校色，通常接 H_ImageAlign 输出"}),
                "reference_index": ("INT", {"default": 0, "min": 0, "max": 999, "step": 1,
                                            "tooltip": "参考图在 batch 中的帧索引（0=第一张）"}),
                "mode": (MODES, {"default": "gain", "tooltip": "gain=乘性；gain_bias=乘性+偏置最小二乘"}),
                "clamp": ("FLOAT", {"default": 2.0, "min": 1.0, "max": 8.0, "step": 0.1,
                                    "tooltip": "增益上下限（1/clamp ~ clamp），防止极端放大"}),
                "robust": ("BOOLEAN", {"default": True,
                                       "tooltip": "剔除最暗/最亮 5% 像素后再估计增益"}),
            },
            "optional": {
                "coverage": ("MASK", {"tooltip": "H_ImageAlign 的覆盖度；给了才只在真实重叠区估计增益"}),
            },
        }

    def match(self, images, reference_index=0, mode="gain", clamp=2.0, robust=True, coverage=None):
        if not isinstance(images, torch.Tensor) or images.numel() == 0:
            return (images, coverage)
        arr = to_rgba_numpy(images)  # [B,H,W,4]
        n = arr.shape[0]
        if coverage is not None and isinstance(coverage, torch.Tensor) and coverage.numel():
            cov = coverage.detach().cpu().numpy().astype(np.float32)
            if cov.ndim == 4 and cov.shape[-1] == 1:
                cov = cov[:, :, :, 0]
            if cov.shape == arr.shape[:3]:
                arr = np.array(arr, copy=True)
                arr[:, :, :, 3] = cov  # 用真实覆盖度替代补 1 的假 alpha
        if n < 2:
            return (images, coverage)
        ref_idx = int(reference_index) % n
        ref = arr[ref_idx]
        out = arr.copy()
        for i in range(n):
            if i == ref_idx:
                continue
            gain, bias = estimate_gain(ref, arr[i], mode=mode, clamp=clamp, robust=robust)
            out[i] = apply_gain(arr[i], gain, bias if mode == "gain_bias" else None)
        result = torch.from_numpy(np.ascontiguousarray(out[:, :, :, :3])).to(images.device).clamp(0.0, 1.0)
        return (result, coverage)


NODE_CLASS_MAPPINGS = {"H_ColourMatch": HColourMatch}
NODE_DISPLAY_NAME_MAPPINGS = {"H_ColourMatch": "H_ColourMatch"}
