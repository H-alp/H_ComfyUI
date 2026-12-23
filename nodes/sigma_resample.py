# -*- coding: utf-8 -*-
"""Sigma 重采样：从已有 sigma 序列生成不同步数的候选调度，支持手工编辑点集。"""
import bisect
import json
import re

import torch


def _parse_sigmas(text):
    vals = [float(x) for x in re.findall(r"[-+]?(?:\d*\.*\d+)", text or "")]
    if len(vals) < 2:
        raise ValueError("至少需要 2 个 sigma 值")
    return vals


def _monotonic(vals):
    out = []
    prev = float("inf")
    for v in vals:
        v = min(max(v, 0.0), 1.0)
        v = min(v, prev)
        out.append(v)
        prev = v
    return out


def _linear_eval(x, y, xq):
    out = []
    for xv in xq:
        if xv <= x[0]:
            out.append(y[0])
            continue
        if xv >= x[-1]:
            out.append(y[-1])
            continue
        j = bisect.bisect_right(x, xv) - 1
        t = (xv - x[j]) / (x[j + 1] - x[j])
        out.append(y[j] + t * (y[j + 1] - y[j]))
    return out


def _pchip_derivatives(x, y):
    n = len(x)
    h = [x[i + 1] - x[i] for i in range(n - 1)]
    d = [(y[i + 1] - y[i]) / h[i] for i in range(n - 1)]
    m = [0.0] * n
    m[0] = d[0]
    if n > 2:
        m[0] = ((2 * h[0] + h[1]) * d[0] - h[0] * d[1]) / (h[0] + h[1])
        if m[0] * d[0] <= 0:
            m[0] = 0.0
        elif abs(d[0]) > 3 * abs(d[1]) and d[0] * d[1] > 0:
            m[0] = 3 * d[0]
    m[-1] = d[-1]
    if n > 2:
        m[-1] = ((2 * h[-1] + h[-2]) * d[-1] - h[-1] * d[-2]) / (h[-1] + h[-2])
        if m[-1] * d[-1] <= 0:
            m[-1] = 0.0
        elif abs(d[-1]) > 3 * abs(d[-2]) and d[-1] * d[-2] > 0:
            m[-1] = 3 * d[-1]
    for i in range(1, n - 1):
        if d[i - 1] * d[i] > 0:
            w1 = 2 * h[i] + h[i - 1]
            w2 = h[i] + 2 * h[i - 1]
            m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
        else:
            m[i] = 0.0
    return m


def _pchip_eval(x, y, m, xq):
    out = []
    n = len(x)
    for xv in xq:
        if xv <= x[0]:
            out.append(y[0])
            continue
        if xv >= x[-1]:
            out.append(y[-1])
            continue
        j = bisect.bisect_right(x, xv) - 1
        h = x[j + 1] - x[j]
        t = (xv - x[j]) / h
        h00 = 2 * t ** 3 - 3 * t ** 2 + 1
        h10 = t ** 3 - 2 * t ** 2 + t
        h01 = -2 * t ** 3 + 3 * t ** 2
        h11 = t ** 3 - t ** 2
        out.append(h00 * y[j] + h10 * h * m[j] + h01 * y[j + 1] + h11 * h * m[j + 1])
    return out


def _karras_eval(count, sigma_max, sigma_min, rho):
    r = max(0.1, float(rho))
    a = sigma_max ** (1.0 / r)
    b = sigma_min ** (1.0 / r)
    return [(a + (b - a) * i / (count - 1)) ** r for i in range(count)]


def _parse_manual_points(text):
    if not text or not str(text).strip():
        return []
    try:
        data = json.loads(text)
    except (TypeError, ValueError):
        return _parse_sigmas(text)
    if isinstance(data, list):
        out = []
        for item in data:
            if isinstance(item, (int, float)) and not isinstance(item, bool):
                out.append(float(item))
            elif isinstance(item, (list, tuple)) and len(item) >= 2 and isinstance(item[1], (int, float)):
                out.append(float(item[1]))
        return out
    return _parse_sigmas(text)


def resample_sigmas(text, target_steps, mode="pchip", rho=7.0, manual_points=""):
    src = _monotonic(_parse_sigmas(text))
    if src[0] <= src[-1]:
        raise ValueError("sigma 序列必须递减且首尾不同")
    if mode == "manual":
        pts = _monotonic(_parse_manual_points(manual_points))
        if len(pts) < 2:
            return src
        out = pts
    else:
        steps = int(target_steps) if target_steps is not None and str(target_steps).strip() != "" else 0
        if steps <= 0:
            steps = max(1, len(src) - 1)
        count = max(2, steps + 1)
        if mode == "karras":
            out = _karras_eval(count, src[0], src[-1], rho)
        else:
            n = len(src)
            x = [i / (n - 1) for i in range(n)]
            xq = [j / (count - 1) for j in range(count)]
            if mode == "pchip":
                out = _pchip_eval(x, src, _pchip_derivatives(x, src), xq)
            else:
                out = _linear_eval(x, src, xq)
    out[0] = src[0]
    out[-1] = src[-1]
    for i in range(1, len(out)):
        if out[i] > out[i - 1]:
            out[i] = out[i - 1]
    return out


class H_SigmaResample:
    DESCRIPTION = (
        "把已有 sigma 序列重采样成不同步数的候选调度，用于对比 8/9/10/12 步哪个出图更好。\n"
        "sigmas: 粘贴官方 sigma（逗号分隔，递减，如官方 8 步）。\n"
        "target_steps: 目标采样步数；默认与 sigmas 步数一致（粘贴序列时自动同步），输出 sigma 个数 = 步数 + 1；manual 模式忽略此项。\n"
        "模式 linear=折线加密（最保守）；pchip=保形三次平滑插值（不破坏单调）；"
        "karras=按幂律重新生成整条曲线（只取首尾，rho 控制形状）；"
        "manual=手工点集，在节点内折线图上点击加点（收尾段多点几次即可加密）、按住点拖动改值、右键删点。\n"
        "输出 sigmas 直接接 Sampler Custom Advanced 的 sigmas 口；sigmas_text 可复制留存。"
    )
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"
    RETURN_TYPES = ("SIGMAS", "STRING")
    RETURN_NAMES = ("sigmas", "sigmas_text")
    FUNCTION = "resample"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "sigmas": ("STRING", {
                    "default": "1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0",
                    "multiline": True,
                    "tooltip": "官方 sigma 序列，逗号分隔，从大到小递减",
                }),
                "target_steps": ("INT", {
                    "default": 8, "min": 1, "max": 100, "step": 1,
                    "tooltip": "目标采样步数；默认与 sigmas 数量一致（粘贴新序列时自动同步），输出 sigma 个数 = 步数 + 1",
                }),
            },
            "optional": {
                "mode": (["pchip", "linear", "karras", "manual"], {
                    "default": "pchip",
                    "tooltip": "pchip=平滑保形；linear=折线加密；karras=幂律重新生成；manual=节点内手工加点编辑",
                }),
                "karras_rho": ("FLOAT", {
                    "default": 7.0, "min": 0.1, "max": 20.0, "step": 0.1, "round": 0.01,
                    "tooltip": "仅 karras 模式有效；rho 越大步数越集中在低噪声端",
                }),
                "manual_points": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "手工模式点集（JSON 数组或逗号分隔）；由节点内折线图自动维护，也可直接粘贴",
                }),
            },
        }

    def resample(self, sigmas, target_steps, mode="pchip", karras_rho=7.0, manual_points=""):
        vals = resample_sigmas(sigmas, target_steps, mode, karras_rho, manual_points)
        text = ", ".join("%.6f" % v for v in vals)
        return (torch.FloatTensor(vals), text)


NODE_CLASS_MAPPINGS = {
    "H_SigmaResample": H_SigmaResample,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "H_SigmaResample": "Sigma 重采样（步数推演）",
}
