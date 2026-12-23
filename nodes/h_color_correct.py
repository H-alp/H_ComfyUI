# -*- coding: utf-8 -*-
"""分区调色节点 H_ColorCorrect —— 对标 Nuke ColorCorrect 的简化版。

四组（master/shadow/midtone/highlight），每组五参数：saturation/contrast/gamma/gain/offset
（gamma/gain 带 r/g/b 色轮，其余为标量）。

分区权重来自三条可编辑平滑曲线（shadow/midtone/highlight_curve），分段三次贝塞尔
（首尾水平、中间点为曲率切线或前端拖杆写回的显式切线），可非对称/陡降且平滑。
三曲线共享锚点与切线约束，插值对 y 线性 ⇒ 任意亮度处三者和恒为 1（后端另有归一化兜底）。

计算（每像素逐通道）：
    L = luma(rgb, rec709)
    ws,wm,wh = 各曲线(L) / 三者之和
    T_i(x)   = offset + gain·{[contrast·(x−0.5)+0.5]^(1/gamma)}  （saturation 按 luma 插值）
    out      = ws·T_s + wm·T_m + wh·T_h → T_master → mix luminance → mix × mask

自研公开算法，纯 torch，零第三方依赖。image 为输入口，mask 可选；主标量/分通道/曲线
STRING 隐藏（前端面板替代）。曲线与前端 hxd_shared/curve_editor.mjs 同公式。
"""
import json
import math

import torch

from .helpers.color_engine import as_bhwc, apply_mix, luma

CAT_COLOR = "⚙️ HXD/🎨 Color"

# 分区键：master 最后统一作用；其余三档按亮度加权。
TIERS = ("master", "shadow", "midtone", "highlight")
# 每组的五个参数（对齐 Nuke ColorCorrect 主界面）
PARAMS = ("saturation", "contrast", "gamma", "gain", "offset")
# 带 r/g/b 色轮的参数（仅 gamma/gain）
WHEEL_PARAMS = ("gamma", "gain")
CHANNELS = ("r", "g", "b")

# 主标量默认值（中性）
DEFAULT_PARAMS = {
    "saturation": 1.0, "contrast": 1.0, "gamma": 1.0, "gain": 1.0, "offset": 0.0,
}
PARAM_RANGE = {
    "saturation": (0.0, 3.0), "contrast": (0.0, 3.0), "gamma": (0.1, 4.0),
    "gain": (0.0, 4.0), "offset": (-1.0, 1.0),
}

# 三条平滑曲线默认值：对齐 Nuke Ranges 页形状（暗→shadow，中→midtone，亮→highlight）。
# 关键：三条共享同一组 x 锚点 [0,0.06,0.5,1]，且每个锚点处 s+m+h=1（逐点互补）。
# 因 Hermite 插值对 y 线性，共享锚点+逐点互补 ⇒ 任意 x 处三者和精确为 1。
# shadow 从黑点 x=0 直接陡降到 x=0.06 归零（无缓冲点，对标 Nuke）；midtone 平台 0.06~0.5；
# highlight 从 x=0.5 直接平滑升到白端 x=1（无 0.95 平台点）。拖动联动也依赖这组共享锚点。
DEFAULT_SHADOW_CURVE = "[[0,1],[0.06,0],[0.5,0],[1,0]]"
DEFAULT_MIDTONE_CURVE = "[[0,0],[0.06,1],[0.5,1],[1,0]]"
DEFAULT_HIGHLIGHT_CURVE = "[[0,0],[0.06,0],[0.5,0],[1,1]]"

_EPS = 1e-6


def parse_curve_points(text, fallback):
    """把 JSON 字符串解析成归一化控制点 [[x,y]] 或 [[x,y,m]]。

    m 为可选的显式贝塞尔切线斜率（前端拖黄杆写回），缺省时首尾水平、中间点取曲率切线。
    三条曲线同锚点显式 m 之和为 0 ⇒ 任意亮度处三者和恒为 1。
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


def _catmull_tangents(pts):
    """基础切线：碰到上下边缘(y=0/1)或首尾点一律水平，中间点取中心差分曲率切线。"""
    n = len(pts)
    if n < 2:
        return []
    m = []
    for i in range(n):
        y = pts[i][1]
        if i == 0 or i == n - 1 or y <= _EPS or y >= 1.0 - _EPS:
            m.append(0.0)
        else:
            dx = pts[i + 1][0] - pts[i - 1][0]
            m.append((pts[i + 1][1] - pts[i - 1][1]) / dx if dx > _EPS else 0.0)
    return m


def monotone_scales(pts):
    """Fritsch-Carlson 单调限制因子 α∈[0,1]（可选严格模式）：默认曲线不使用，避免压平中间点。"""
    n = len(pts)
    if n < 3:
        return [1.0] * n
    base = _catmull_tangents(pts)
    a = [1.0] * n
    for i in range(1, n - 1):
        d0 = (pts[i][1] - pts[i - 1][1]) / max(pts[i][0] - pts[i - 1][0], _EPS)
        d1 = (pts[i + 1][1] - pts[i][1]) / max(pts[i + 1][0] - pts[i][0], _EPS)
        if d0 * d1 <= 0:
            a[i] = 0.0
            continue
        mm = abs(base[i])
        if mm > _EPS:
            a[i] = min(1.0, 3.0 * min(abs(d0), abs(d1)) / mm)
    return a


def shared_tangent_scales(curves):
    """三条互补曲线共享的切线缩放因子：默认恒为 1，保留曲率切线且插值对 y 线性 ⇒ 三者和恒为 1。"""
    n = max((len(c) for c in curves), default=0)
    return [1.0] * n


def shared_tangents(curves):
    """三条互补曲线共享切线表（与前端 sharedTangents 同公式）。

    先按「边缘/端点水平，中间点曲率或显式 m」求基础切线，再逐锚点把三者和归零
    （差额按权重分给非边缘点，边缘点始终 0），保证边缘水平且任意 x 处三者和恒为 1。
    """
    out = [curve_tangents(c) for c in curves]
    n = max((len(a) for a in out), default=0)
    for i in range(n):
        sum_m = sum(a[i] for a in out if i < len(a))
        if abs(sum_m) < _EPS:
            continue
        free = [k for k, c in enumerate(curves)
                if 0 < i < len(c) - 1 and _EPS < c[i][1] < 1.0 - _EPS]
        if not free:
            continue
        ws = [abs(out[k][i]) + 0.25 for k in free]
        total = sum(ws)
        for k, w in zip(free, ws):
            out[k][i] -= sum_m * (w / total)
    return out


def curve_tangents(pts, scales=None, curve_idx=None):
    """各控制点切线：边缘/端点强制水平；中间点显式 m 优先，否则曲率切线。

    scales 为 2D 切线表且给出 curve_idx 时，直接取对应曲线的共享切线。
    """
    if curve_idx is not None and scales and isinstance(scales[0], (list, tuple)):
        row = scales[curve_idx]
        m = _catmull_tangents(pts)
        return [0.0 if (i == 0 or i == len(m) - 1 or pts[i][1] <= _EPS or pts[i][1] >= 1.0 - _EPS)
                else float(row[i] if i < len(row) else 0.0)
                for i in range(len(m))]
    m = _catmull_tangents(pts)
    out = []
    for i in range(len(m)):
        y = pts[i][1]
        if i == 0 or i == len(m) - 1 or y <= _EPS or y >= 1.0 - _EPS:
            out.append(0.0)
        elif len(pts[i]) >= 3:
            out.append(float(pts[i][2]))
        else:
            out.append(m[i] * (scales[i] if scales and i < len(scales) else 1.0))
    return out


def eval_curve_raw(pts, x, scales=None, curve_idx=None):
    """不钳制的平滑求值（分段三次贝塞尔），与前端 evalCurveRaw 同公式，用于校验三曲线互补。"""
    x = min(1.0, max(0.0, float(x)))
    if x <= pts[0][0]:
        return pts[0][1]
    if x >= pts[-1][0]:
        return pts[-1][1]
    m = curve_tangents(pts, scales, curve_idx)
    for i in range(len(pts) - 1):
        x0, y0 = pts[i][:2]; x1, y1 = pts[i + 1][:2]
        if x0 <= x <= x1:
            dx = max(x1 - x0, _EPS)
            t = (x - x0) / dx
            t2 = t * t; t3 = t2 * t
            h00 = 2 * t3 - 3 * t2 + 1
            h10 = t3 - 2 * t2 + t
            h01 = -2 * t3 + 3 * t2
            h11 = t3 - t2
            return h00 * y0 + h10 * dx * m[i] + h01 * y1 + h11 * dx * m[i + 1]
    return pts[-1][1]


def eval_curve_scalar(pts, x, scales=None, curve_idx=None):
    """标量平滑求值（分段三次贝塞尔），x/返回 ∈[0,1]。与前端一致。"""
    return min(1.0, max(0.0, eval_curve_raw(pts, x, scales, curve_idx)))


def eval_curve_tensor(pts, L, scales=None, curve_idx=None):
    """向量化平滑求值：L [B,H,W,1] → 同形状权重 [B,H,W,1]。与标量/前端同公式。"""
    out = torch.full_like(L, float(pts[-1][1]))
    m = curve_tangents(pts, scales, curve_idx)
    for i in range(len(pts) - 1):
        x0, y0 = pts[i][:2]; x1, y1 = pts[i + 1][:2]
        dx = max(x1 - x0, _EPS)
        t = ((L - x0) / dx).clamp(0.0, 1.0)
        t2 = t * t; t3 = t2 * t
        h00 = 2 * t3 - 3 * t2 + 1
        h10 = t3 - 2 * t2 + t
        h01 = -2 * t3 + 3 * t2
        h11 = t3 - t2
        val = h00 * y0 + h10 * dx * m[i] + h01 * y1 + h11 * dx * m[i + 1]
        val = val.clamp(0.0, 1.0)
        out = torch.where((L >= x0) & (L <= x1), val, out)
    return torch.where(L < pts[0][0], torch.full_like(L, float(pts[0][1])), out)


def _pick(ch, glob):
    """分通道值 >=0 用之，否则（-1 哨兵）跟随全局主标量。"""
    v = float(ch)
    return v if v >= 0 else float(glob)


def _tier_transform(x, params):
    """单档变换（对标 Nuke ColorCorrect 简化）：saturation→contrast→gamma→gain→offset。

    params: dict，含 saturation/contrast/gamma/gain/offset；gamma/gain 为长度 3 的逐通道列表，
    其余为标量。x 必须是 [B,H,W,3] RGB；默认全中性时输出 ≈ 原图。
    """
    sat = float(params["saturation"])
    con = float(params["contrast"])
    gam = params["gamma"]
    gan = params["gain"]
    off = float(params["offset"])
    g = torch.tensor([max(float(v), 1e-3) for v in gam], device=x.device, dtype=x.dtype).view(1, 1, 1, 3)
    a = torch.tensor([max(float(v), 0.0) for v in gan], device=x.device, dtype=x.dtype).view(1, 1, 1, 3)
    # 逐通道：contrast 围绕 0.5 → gamma(带符号幂，负值不 NaN) → gain → offset
    # 全程不钳制颜色：允许超白/负色留给下游节点（Nuke 浮点线性工作流）
    y = (x - 0.5) * con + 0.5
    y = torch.sign(y) * y.abs().pow(1.0 / g)
    y = y * a + off
    # saturation：按 luma 在灰度与彩色间插值（Nuke Saturation 语义）
    if abs(sat - 1.0) > 1e-6:
        yl = luma(y, "rec709")
        y = yl + (y - yl) * sat
    return y


class HColorCorrect:
    DESCRIPTION = (
        "分区调色（对标 Nuke ColorCorrect 简化版）。主界面四组 master/shadow/midtone/highlight，"
        "每组五个参数 saturation/contrast/gamma/gain/offset；gamma 与 gain 带 r/g/b 色轮分别调通道。"
        "按亮度分三档（shadow/midtone/highlight）各自变换后按权重混合，master 档最后统一作用。"
        "分区权重来自「Ranges 曲线」里的 shadow/midtone/highlight 三条平滑曲线（各自可编辑、非对称），"
        "归一化到和为 1。mix_luminance 控制是否尽量还原原亮度；带 mix 与可选 mask，"
        "最终 = lerp(原图, 结果, mix × mask)。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "color_correct"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        req = {
            "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]；兼容 RGBA [B,H,W,4]，仅调 RGB，alpha 原样透传"}),
            "mix_luminance": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                        "tooltip": "Nuke mix luminance：0=用校正后亮度，1=尽量还原原亮度（保留色度变化）"}),
            "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                              "tooltip": "全局强度：0=原图，1=完全作用"}),
        }
        opt = {}
        # 三档分区曲线 STRING（隐藏，曲线编辑器替代）
        opt["shadow_curve"] = ("STRING", {"default": DEFAULT_SHADOW_CURVE,
                                          "tooltip": "阴影权重平滑曲线 [[x,y],...]；由 Ranges 曲线编辑器写回"})
        opt["midtone_curve"] = ("STRING", {"default": DEFAULT_MIDTONE_CURVE,
                                           "tooltip": "中间调权重平滑曲线 [[x,y],...]；由 Ranges 曲线编辑器写回"})
        opt["highlight_curve"] = ("STRING", {"default": DEFAULT_HIGHLIGHT_CURVE,
                                             "tooltip": "高光权重平滑曲线 [[x,y],...]；由 Ranges 曲线编辑器写回"})
        # 4 组 × 5 参数主标量（可见，前端面板替代原生 widget 显示）
        for tier in TIERS:
            for p in PARAMS:
                lo, hi = PARAM_RANGE[p]
                opt[f"{tier}_{p}"] = (
                    "FLOAT",
                    {"default": DEFAULT_PARAMS[p], "min": lo, "max": hi, "step": 0.01,
                     "tooltip": f"{tier}.{p}：{DEFAULT_PARAMS[p]}=中性（前端面板显示）"},
                )
        # gamma/gain 各 3 分通道（隐藏，色轮写回；-1=跟随主标量）
        for tier in TIERS:
            for p in WHEEL_PARAMS:
                lo, hi = PARAM_RANGE[p]
                for ch in CHANNELS:
                    opt[f"{tier}_{p}_{ch}"] = (
                        "FLOAT",
                        {"default": -1.0, "min": -1.0, "max": hi, "step": 0.01,
                         "tooltip": f"{tier}.{p}.{ch}：-1=跟随 {tier}.{p} 主标量；由色轮写回"},
                    )
        opt["mask"] = ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"})
        return {"required": req, "optional": opt}

    def color_correct(self, image, mix_luminance=0.0, mix=1.0,
                      shadow_curve=DEFAULT_SHADOW_CURVE,
                      midtone_curve=DEFAULT_MIDTONE_CURVE,
                      highlight_curve=DEFAULT_HIGHLIGHT_CURVE,
                      shadow_saturation=1.0, shadow_contrast=1.0, shadow_gamma=1.0,
                      shadow_gain=1.0, shadow_offset=0.0,
                      midtone_saturation=1.0, midtone_contrast=1.0, midtone_gamma=1.0,
                      midtone_gain=1.0, midtone_offset=0.0,
                      highlight_saturation=1.0, highlight_contrast=1.0, highlight_gamma=1.0,
                      highlight_gain=1.0, highlight_offset=0.0,
                      master_saturation=1.0, master_contrast=1.0, master_gamma=1.0,
                      master_gain=1.0, master_offset=0.0,
                      mask=None, **kwargs):
        img = image
        b, h, w = img.shape[0], img.shape[1], img.shape[2]
        # RGBA / 多通道 IMAGE：仅对前 3 通道调色，alpha 等附加通道原样透传（Nuke ColorCorrect 语义）。
        # 否则长度 3 的逐通道 gamma/gain 会与 4 通道图像在通道维广播失败。
        extra = img[..., 3:] if img.shape[-1] > 3 else None
        rgb = img[..., :3] if extra is not None else img
        m = as_bhwc(mask, b, h, w, rgb.device, rgb.dtype)
        loc = dict(locals())

        def tier_params(tier):
            p = {}
            for name in PARAMS:
                glob = loc.get(f"{tier}_{name}", DEFAULT_PARAMS[name])
                if name in WHEEL_PARAMS:
                    p[name] = [_pick(kwargs.get(f"{tier}_{name}_{ch}", -1.0), glob) for ch in CHANNELS]
                else:
                    p[name] = float(glob)
            return p

        # 亮度 → 三档权重（三条共享锚点与曲率切线的贝塞尔曲线，归一化到和为 1）
        L = luma(rgb, "rec709")
        ps = parse_curve_points(shadow_curve, json.loads(DEFAULT_SHADOW_CURVE))
        pm = parse_curve_points(midtone_curve, json.loads(DEFAULT_MIDTONE_CURVE))
        ph = parse_curve_points(highlight_curve, json.loads(DEFAULT_HIGHLIGHT_CURVE))
        st = shared_tangents([ps, pm, ph])
        ws = eval_curve_tensor(ps, L, st, 0)
        wm = eval_curve_tensor(pm, L, st, 1)
        wh = eval_curve_tensor(ph, L, st, 2)
        s = (ws + wm + wh).clamp_min(_EPS)
        ws = ws / s; wm = wm / s; wh = wh / s

        # 每档独立变换后加权合成
        out = (ws * _tier_transform(rgb, tier_params("shadow"))
               + wm * _tier_transform(rgb, tier_params("midtone"))
               + wh * _tier_transform(rgb, tier_params("highlight")))
        # master 最后统一作用（不钳制颜色：超白/负色交由下游节点处理）
        out = _tier_transform(out, tier_params("master"))

        # mix luminance：0=校正后亮度；1=尽量还原原亮度（用校正后色度 × 原亮度）
        ml = float(mix_luminance)
        if ml > 1e-6:
            orig_l = luma(rgb, "rec709")
            adj_l = luma(out, "rec709")
            preserved = out * (orig_l / adj_l.clamp_min(1e-4))
            out = out + (preserved - out) * ml

        out = apply_mix(rgb, out, mix, m)
        if extra is not None:
            out = torch.cat([out, extra], dim=-1)
        return (out,)


NODE_CLASS_MAPPINGS = {"H_ColorCorrect": HColorCorrect}
NODE_DISPLAY_NAME_MAPPINGS = {"H_ColorCorrect": "H_ColorCorrect"}
