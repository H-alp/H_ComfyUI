# -*- coding: utf-8 -*-
"""CornerPin 几何纯函数：四点单应矩阵求解与逆映射采样坐标。

移植概念来自 Nuke CornerPin2D（四点透视变形），DLT 算法为公开标准做法。
采样复用 nuke_resample.remap_image（MIT 衍生，nuke-nodes-comfyui）。本文件只提供
无 torch / 无 cv2 依赖的 numpy 纯函数，便于离线契约测试。

坐标约定（与前端画板 / H_Merge 画布一致）：
  * 原点左上，x 向右为正，y 向下为正（不使用 Nuke translate 的 y 翻转）。
  * 四点顺序固定且语义不可交换：0=TL, 1=TR, 2=BR, 3=BL（顺时针）。
  * 源四角 = 源图居中贴入 format 后的四角；目标四角由 widget 给出（同坐标系）。
  * 默认目标坐标 <0 表示「跟随对应源角」，由 cornerpin_default_targets 解析。
"""
import numpy as np

# 四角的语义下标：调用方与前端手柄必须共用这套顺序，禁止调换。
TL, TR, BR, BL = 0, 1, 2, 3


def centered_src_quad(sw, sh, fw, fh):
    """源图居中贴入 format 后的四角像素坐标 [TL,TR,BR,BL]（4x2 float64）。

    与 nuke_resample.paste_centered 的偏移逐字一致：ox=(fw-sw)//2, oy=(fh-sh)//2。
    """
    sw, sh, fw, fh = int(sw), int(sh), int(fw), int(fh)
    ox, oy = (fw - sw) // 2, (fh - sh) // 2
    return np.array([[ox, oy], [ox + sw, oy], [ox + sw, oy + sh], [ox, oy + sh]],
                    dtype=np.float64)


def cornerpin_default_targets(src_quad, targets):
    """把 <0 / None / 非有限的目标坐标替换为对应源角，得到实际目标四角。

    targets：长度 8 的序列 (tl_x,tl_y,tr_x,tr_y,br_x,br_y,bl_x,bl_y)。
    返回 4x2 float64；值 <0 的单个分量各自回退到该角源坐标。
    """
    out = np.array(src_quad, dtype=np.float64).copy()
    if targets is None:
        return out
    vals = []
    for v in targets:
        try:
            f = float(v)
        except (TypeError, ValueError):
            f = -1.0
        vals.append(f if np.isfinite(f) else -1.0)
    for i in range(4):
        for k in range(2):
            v = vals[i * 2 + k]
            if v >= 0:
                out[i, k] = v
    return out


def _normalize_points(pts):
    """Hartley 归一化：平移到质心并缩放使平均距原点 sqrt(2)，提升 DLT 数值稳定。"""
    centroid = pts.mean(axis=0)
    shifted = pts - centroid
    dist = np.sqrt((shifted ** 2).sum(axis=1)).mean()
    scale = np.sqrt(2.0) / dist if dist > 1e-12 else 1.0
    T = np.array([[scale, 0.0, -scale * centroid[0]],
                  [0.0, scale, -scale * centroid[1]],
                  [0.0, 0.0, 1.0]], dtype=np.float64)
    norm = (np.column_stack([pts, np.ones(len(pts))]) @ T.T)[:, :2]
    return norm, T


def solve_homography(src_quad, dst_quad):
    """DLT 求把 src 四角映射到 dst 四角的 3x3 单应矩阵（src -> dst，齐次）。

    四点输入必须同顺序（TL,TR,BR,BL）。带 Hartley 归一化；点退化（共线/重合）
    返回 None，调用方据此退回未变换矩阵，绝不抛异常。
    """
    src = np.asarray(src_quad, dtype=np.float64).reshape(4, 2)
    dst = np.asarray(dst_quad, dtype=np.float64).reshape(4, 2)
    if not (np.isfinite(src).all() and np.isfinite(dst).all()):
        return None
    s, Ts = _normalize_points(src)
    d, Td = _normalize_points(dst)
    # 每对点两行约束：[-x,-y,-1, 0,0,0, u*x,u*y,u]、[0,0,0,-x,-y,-1, v*x,v*y,v]
    rows = []
    for (x, y), (u, v) in zip(s, d):
        rows.append([-x, -y, -1.0, 0.0, 0.0, 0.0, u * x, u * y, u])
        rows.append([0.0, 0.0, 0.0, -x, -y, -1.0, v * x, v * y, v])
    A = np.asarray(rows, dtype=np.float64)
    try:
        _, _, vt = np.linalg.svd(A)
    except np.linalg.LinAlgError:
        return None
    h = vt[-1].reshape(3, 3)
    if abs(h[2, 2]) < 1e-12:
        return None
    h /= h[2, 2]
    # 反归一化：H = Td^-1 @ h @ Ts
    try:
        H = np.linalg.inv(Td) @ h @ Ts
    except np.linalg.LinAlgError:
        return None
    if not np.isfinite(H).all():
        return None
    return H


def apply_homography(H, pts):
    """齐次变换点集（4x2 -> 4x2），含透视除法。"""
    p = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
    ph = np.column_stack([p, np.ones(len(p))]) @ np.asarray(H, dtype=np.float64).T
    w = ph[:, 2:3]
    safe = np.where(np.abs(w) > 1e-12, w, 1.0)
    return (ph[:, :2] / safe)


def cornerpin_source_maps(H, height, width):
    """每个输出像素中心 -> 源坐标（H 的逆 + 透视除法），供 remap_image 采样。

    H 为 src->dst 正向矩阵；采样需要 dst->src，故先求逆。分母 |w| 过小处置零，
    由 remap_image 的 black_outside 在界外采到 0；不抛异常。
    """
    try:
        inv = np.linalg.inv(np.asarray(H, dtype=np.float64))
    except (np.linalg.LinAlgError, TypeError, ValueError):
        inv = np.eye(3, dtype=np.float64)
    ys, xs = np.meshgrid(np.arange(height, dtype=np.float64) + 0.5,
                         np.arange(width, dtype=np.float64) + 0.5, indexing="ij")
    w = inv[2, 0] * xs + inv[2, 1] * ys + inv[2, 2]
    safe = np.where(np.abs(w) > 1e-9, w, np.inf)
    src_x = (inv[0, 0] * xs + inv[0, 1] * ys + inv[0, 2]) / safe
    src_y = (inv[1, 0] * xs + inv[1, 1] * ys + inv[1, 2]) / safe
    return np.nan_to_num(src_x, nan=0.0, posinf=0.0, neginf=0.0).astype(np.float32), \
           np.nan_to_num(src_y, nan=0.0, posinf=0.0, neginf=0.0).astype(np.float32)


def is_convex_quad(quad, eps=1e-6):
    """四点按 TL,TR,BR,BL 顺序是否构成凸四边形（含极小容差）。

    前端拖角时的「不能乱调」约束：顺序固定 + 保持凸性，防止自交/翻面导致
    单应矩阵退化。四个连续叉积必须同号。
    """
    q = np.asarray(quad, dtype=np.float64).reshape(4, 2)
    if not np.isfinite(q).all():
        return False
    crosses = []
    for i in range(4):
        o, a, b = q[i], q[(i + 1) % 4], q[(i + 2) % 4]
        crosses.append((a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]))
    pos = sum(1 for c in crosses if c > eps)
    neg = sum(1 for c in crosses if c < -eps)
    return pos == 0 or neg == 0
