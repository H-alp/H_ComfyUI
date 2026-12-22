# -*- coding: utf-8 -*-
"""Nuke 风格重采样纯函数 —— MIT 衍生，移植自 nuke-nodes-comfyui/utils.py。

原作 Copyright (c) 2025 Sumit Chatterjee，许可证全文见
licenses/nuke-nodes-comfyui-LICENSE.txt。相对上游只做两处改动：
  1. 拆出重采样相关纯函数，去掉与本插件无关的依赖；
  2. 新增 alpha_bbox / paste_centered 供 H_Merge 手柄定位。
坐标约定与上游逐字一致：像素中心在 +0.5，remap 时 map-0.5 交给 cv2。
"""
import numpy as np

try:
    import cv2
except Exception:  # pragma: no cover - 环境缺依赖时给出明确报错
    cv2 = None

FILTER_NAMES = ["impulse", "cubic", "lanczos", "area"]


def _filter_flag(filter_name):
    if cv2 is None:
        raise RuntimeError("需要 opencv-python 才能重采样（transform）")
    table = {
        "impulse": cv2.INTER_NEAREST,
        "cubic": cv2.INTER_CUBIC,
        "lanczos": cv2.INTER_LANCZOS4,
        "area": cv2.INTER_AREA,
    }
    return table.get(filter_name, cv2.INTER_CUBIC)


def identity_maps(height, width):
    ys, xs = np.meshgrid(
        np.arange(height, dtype=np.float32) + 0.5,
        np.arange(width, dtype=np.float32) + 0.5,
        indexing="ij",
    )
    return xs, ys


def remap_image(img_hwc, map_x, map_y, filter_name="cubic", black_outside=True):
    flag = _filter_flag(filter_name)
    if flag == getattr(cv2, "INTER_AREA", -1):
        flag = cv2.INTER_CUBIC
    border = cv2.BORDER_CONSTANT if black_outside else cv2.BORDER_REPLICATE
    src = np.ascontiguousarray(img_hwc, dtype=np.float32)
    mx = np.ascontiguousarray(map_x, dtype=np.float32) - 0.5
    my = np.ascontiguousarray(map_y, dtype=np.float32) - 0.5
    out = cv2.remap(src, mx, my, flag, borderMode=border, borderValue=0)
    if out.ndim == 2:
        out = out[:, :, np.newaxis]
    return out


def to_rgba_numpy(img):
    """[B,H,W,3|4] tensor -> contiguous float32 [B,H,W,4]，无 alpha 时补 1。"""
    arr = img.detach().cpu().numpy().astype(np.float32, copy=False)
    if arr.shape[3] == 3:
        alpha = np.ones(arr.shape[:3] + (1,), dtype=np.float32)
        arr = np.concatenate([arr, alpha], axis=3)
    elif arr.shape[3] > 4:
        arr = arr[:, :, :, :4]
    elif arr.shape[3] == 1:
        arr = np.concatenate([arr.repeat(3, axis=3), np.ones(arr.shape[:3] + (1,), dtype=np.float32)], axis=3)
    return np.ascontiguousarray(arr)


def paste_centered(arr, fw, fh):
    """把 [B,H,W,4] 居中放进 [B,fh,fw,4] 空画布（空白 alpha=0，越界裁掉）。"""
    b, h, w, _ = arr.shape
    canvas = np.zeros((b, fh, fw, 4), dtype=np.float32)
    ox, oy = (fw - w) // 2, (fh - h) // 2
    x0, y0 = max(0, ox), max(0, oy)
    x1, y1 = min(fw, ox + w), min(fh, oy + h)
    sx0, sy0 = max(0, -ox), max(0, -oy)
    cw, ch = x1 - x0, y1 - y0
    if cw > 0 and ch > 0:
        canvas[:, y0:y1, x0:x1, :] = arr[:, sy0:sy0 + ch, sx0:sx0 + cw, :]
    return canvas


def alpha_bbox(rgba_first, threshold=0.02):
    """单帧 [H,W,4] 的 alpha 包围盒 [x0,y0,x1,y1]；无可见像素时返回整幅。"""
    h, w = rgba_first.shape[:2]
    if rgba_first.shape[2] < 4:
        return [0, 0, w, h]
    try:
        ys, xs = np.where(rgba_first[:, :, 3] > threshold)
        if xs.size:
            return [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]
    except Exception:
        pass
    return [0, 0, w, h]
