# -*- coding: utf-8 -*-
"""曲线调色节点 H_CurveGrade —— master / red / green / blue 四条独立曲线。

每条曲线把输入像素值映射到输出值，形如 DaVinci / Photoshop / Nuke ColorLookup 的曲线页：
master 先作用于所有通道，随后 red / green / blue 各自作用于对应通道。
曲线以分段三次贝塞尔表示：[x,y] 自动取曲率切线，[x,y,m] 使用编辑器拖出的显式斜率。
切线规则与 web/hxd_shared/curve_editor.mjs 的独立调色模式一致：端点单边差分、
中间点中心差分，不强制贴边水平。求值不额外钳制，保留曲线本身定义的输出范围。

纯 torch 向量计算，无第三方依赖。输入图另存固定名 temp 图供前端在曲线背景绘制直方图。
"""
import json
import math

import torch

from .helpers.color_engine import as_bhwc, apply_mix
from .helpers.panel_source import panel_ui

CAT_COLOR = "⚙️ HXD/🎨 Color"
CHANNELS = ("master", "red", "green", "blue")
DEFAULT_CURVE = "[[0,0],[1,1]]"
_EPS = 1e-6


def parse_curve_points(text, fallback):
    """解析 [[x,y]] / [[x,y,m]] / [[x,y,m,len]]，按 x 排序、同 x 取最后、x/y 夹到 [0,1]。

    独立调色模式下首尾点 x 可移动：白点左拉（x<1,y=1）使整段映射抬高、图像提亮，
    黑点右拉（x>0,y=0）压暗暗部；x 超出首尾区间时取端点 y（clip）。
    第 4 项 len 是编辑器控制柄显示长度，不参与求值。非法数据回退默认曲线。
    """
    fb = [list(p) for p in fallback]
    if not isinstance(text, str):
        return fb
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        return fb
    if not isinstance(data, list) or len(data) < 2:
        return fb
    merged = {}
    for item in data:
        if not isinstance(item, (list, tuple)) or len(item) < 2:
            continue
        try:
            x = float(item[0]); y = float(item[1])
            m = float(item[2]) if len(item) >= 3 else None
        except (ValueError, TypeError):
            continue
        if not (math.isfinite(x) and math.isfinite(y)):
            continue
        if m is not None and not math.isfinite(m):
            m = None
        if m is not None:
            m = min(40.0, max(-40.0, m))
        merged[round(min(1.0, max(0.0, x)), 6)] = [min(1.0, max(0.0, y)), m]
    xs = sorted(merged.keys())
    if len(xs) < 2:
        return fb
    return [[x, merged[x][0]] if merged[x][1] is None else [x, merged[x][0], merged[x][1]] for x in xs]


def curve_tangents(pts):
    """各锚点切线：显式 m 优先，否则端点单边差分、中间点中心差分。"""
    n = len(pts)
    out = []
    for i in range(n):
        if len(pts[i]) >= 3:
            out.append(float(pts[i][2]))
        elif i == 0:
            dx = pts[1][0] - pts[0][0]
            out.append((pts[1][1] - pts[0][1]) / dx if dx > _EPS else 0.0)
        elif i == n - 1:
            dx = pts[n - 1][0] - pts[n - 2][0]
            out.append((pts[n - 1][1] - pts[n - 2][1]) / dx if dx > _EPS else 0.0)
        else:
            dx = pts[i + 1][0] - pts[i - 1][0]
            out.append((pts[i + 1][1] - pts[i - 1][1]) / dx if dx > _EPS else 0.0)
    return out


def eval_curve_scalar(pts, x):
    """标量求值（分段三次贝塞尔）；与 eval_curve_tensor 同公式。"""
    x = min(1.0, max(0.0, float(x)))
    if x <= pts[0][0]:
        return pts[0][1]
    if x >= pts[-1][0]:
        return pts[-1][1]
    m = curve_tangents(pts)
    for i in range(len(pts) - 1):
        x0, y0 = pts[i][:2]; x1, y1 = pts[i + 1][:2]
        if x0 <= x <= x1:
            dx = max(x1 - x0, _EPS)
            t = (x - x0) / dx
            t2 = t * t; t3 = t2 * t
            return ((2 * t3 - 3 * t2 + 1) * y0
                    + (t3 - 2 * t2 + t) * dx * m[i]
                    + (-2 * t3 + 3 * t2) * y1
                    + (t3 - t2) * dx * m[i + 1])
    return pts[-1][1]


def eval_curve_tensor(pts, x):
    """向量化求值：x [B,H,W] → 同形状映射结果，与 eval_curve_scalar 同公式。"""
    out = torch.full_like(x, float(pts[-1][1]))
    m = curve_tangents(pts)
    for i in range(len(pts) - 1):
        x0, y0 = pts[i][:2]; x1, y1 = pts[i + 1][:2]
        dx = max(x1 - x0, _EPS)
        t = ((x - x0) / dx).clamp(0.0, 1.0)
        t2 = t * t; t3 = t2 * t
        val = ((2 * t3 - 3 * t2 + 1) * y0
               + (t3 - 2 * t2 + t) * dx * m[i]
               + (-2 * t3 + 3 * t2) * y1
               + (t3 - t2) * dx * m[i + 1])
        out = torch.where((x >= x0) & (x <= x1), val, out)
    return torch.where(x < pts[0][0], torch.full_like(x, float(pts[0][1])), out)


class HCurveGrade:
    TITLE = "H_CurveGrade"
    DESCRIPTION = (
        "H_Levels 的图形化增强：master / red / green / blue 四条独立曲线，"
        "每条把输入亮度(x)映射到输出亮度(y)，背景显示输入图的 RGB 直方图。"
        "黑/白端点向内拖=按直方图设定输入裁剪点，中间加点/拖黄杆=分段 gamma 形状；"
        "master 先作用于全部通道，单色曲线随后各自作用（Photoshop/DaVinci/Nuke 公共约定）；"
        "带 mix 与可选 mask。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "grade"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
            },
            "optional": {
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全曲线映射"}),
                "master_curve": ("STRING", {"default": DEFAULT_CURVE,
                                            "tooltip": "master 曲线 [[x,y,m],...]；由曲线面板写回"}),
                "red_curve": ("STRING", {"default": DEFAULT_CURVE,
                                         "tooltip": "red 通道曲线；由曲线面板写回"}),
                "green_curve": ("STRING", {"default": DEFAULT_CURVE,
                                           "tooltip": "green 通道曲线；由曲线面板写回"}),
                "blue_curve": ("STRING", {"default": DEFAULT_CURVE,
                                          "tooltip": "blue 通道曲线；由曲线面板写回"}),
                "mask": ("MASK", {"tooltip": "局部权重：白=生效，黑=保留原图"}),
            },
        }

    def grade(self, image, mix=1.0, master_curve=DEFAULT_CURVE, red_curve=DEFAULT_CURVE,
              green_curve=DEFAULT_CURVE, blue_curve=DEFAULT_CURVE, mask=None, unique_id=None):
        img = image
        out = img.clone()
        identity = json.loads(DEFAULT_CURVE)
        specs = (
            (master_curve, None),
            (red_curve, 0),
            (green_curve, 1),
            (blue_curve, 2),
        )
        for text, ch in specs:
            pts = parse_curve_points(text, identity)
            if ch is None:
                for c in range(3):
                    out[..., c] = eval_curve_tensor(pts, out[..., c])
            else:
                out[..., ch] = eval_curve_tensor(pts, out[..., ch])
        b, h, w = img.shape[0], img.shape[1], img.shape[2]
        m = as_bhwc(mask, b, h, w, img.device, img.dtype)
        result = (apply_mix(img, out, mix, m),)
        # 同时存输入图与输出图（固定名覆盖）：前端直方图源可切换"输入/输出"。
        return panel_ui(img, unique_id, result, out_image=result[0])


NODE_CLASS_MAPPINGS = {"H_CurveGrade": HCurveGrade}
NODE_DISPLAY_NAME_MAPPINGS = {"H_CurveGrade": "H_CurveGrade"}
