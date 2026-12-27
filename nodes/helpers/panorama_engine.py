# -*- coding: utf-8 -*-
"""平面全景缝合纯函数引擎：对齐 / 增益校色 / 多频段融合。

全部为公开标准算法自研实现（DLT 单应、SIFT+RANSAC、最小二乘增益、
拉普拉斯金字塔多频段融合），未使用任何商业插件代码，无第三方许可证负担。

只依赖 numpy；cv2 为可选（SIFT 自动对齐与距离变换羽化需要，缺失时对应
功能返回 None / 降级为均匀权重，绝不抛异常）。无 torch / 无 ComfyUI 依赖，
便于离线契约测试。

坐标约定与 cornerpin_geom 一致：原点左上，x 向右、y 向下；单应 H 为
src -> dst 的 3x3 齐次矩阵。
"""
import json
import math

import numpy as np

try:
    import cv2
except Exception:  # pragma: no cover
    cv2 = None

MAX_POINTS = 512
MAX_GAIN = 8.0
MIN_DENOM = 1e-6


# ---------------------------------------------------------------------------
# 打点数据解析（manual 模式）
# ---------------------------------------------------------------------------
def _finite(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def parse_points(raw):
    """打点 JSON -> {image_index(int): {"src":[[x,y]..], "dst":[[x,y]..]}}。

    src = 待对齐图上的点，dst = 参考图上的同名点。永不抛异常：None / 脏
    JSON / 非 dict / 点数不足的条目一律丢弃。None 兜底是 1.59 铁律。
    """
    data = raw
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = bytes(raw).decode("utf-8", "ignore")
        except Exception:
            return {}
    if isinstance(raw, str):
        try:
            data = json.loads(raw) if raw.strip() else {}
        except (ValueError, TypeError, RecursionError):
            return {}
    if not isinstance(data, dict):
        return {}
    out = {}
    for key, value in data.items():
        try:
            idx = int(key)
        except (TypeError, ValueError):
            continue
        if idx < 2 or idx > 1000 or not isinstance(value, dict):
            continue
        src, dst = value.get("src"), value.get("dst")
        if not (isinstance(src, list) and isinstance(dst, list)):
            continue
        pairs = []
        for p, q in zip(src[:MAX_POINTS], dst[:MAX_POINTS]):
            if not (isinstance(p, (list, tuple)) and isinstance(q, (list, tuple))):
                continue
            if len(p) < 2 or len(q) < 2:
                continue
            px, py, qx, qy = (_finite(p[0]), _finite(p[1]), _finite(q[0]), _finite(q[1]))
            if None in (px, py, qx, qy):
                continue
            pairs.append((px, py, qx, qy))
        if len(pairs) >= 4:
            out[idx] = {
                "src": np.array([[a, b] for a, b, _, _ in pairs], dtype=np.float64),
                "dst": np.array([[c, d] for _, _, c, d in pairs], dtype=np.float64),
            }
    return out


# ---------------------------------------------------------------------------
# 单应求解（manual：N 点 DLT；auto：SIFT + RANSAC）
# ---------------------------------------------------------------------------
def _normalize_points(pts):
    centroid = pts.mean(axis=0)
    shifted = pts - centroid
    dist = float(np.sqrt((shifted ** 2).sum(axis=1)).mean())
    scale = math.sqrt(2.0) / dist if dist > 1e-12 else 1.0
    T = np.array([[scale, 0.0, -scale * centroid[0]],
                  [0.0, scale, -scale * centroid[1]],
                  [0.0, 0.0, 1.0]], dtype=np.float64)
    norm = (np.column_stack([pts, np.ones(len(pts))]) @ T.T)[:, :2]
    return norm, T


def solve_homography_n(src_pts, dst_pts):
    """N(>=4) 点 DLT 求 src->dst 单应；带 Hartley 归一化，退化返回 None，不抛。

    cornerpin_geom.solve_homography 只吃固定 4 点；打点可能多于 4 对，此处的
    通用版对最小二乘解全部对应点，抗手抖噪声更好。
    """
    src = np.asarray(src_pts, dtype=np.float64).reshape(-1, 2)
    dst = np.asarray(dst_pts, dtype=np.float64).reshape(-1, 2)
    if src.shape[0] < 4 or src.shape != dst.shape:
        return None
    if not (np.isfinite(src).all() and np.isfinite(dst).all()):
        return None
    s, Ts = _normalize_points(src)
    d, Td = _normalize_points(dst)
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
    try:
        H = np.linalg.inv(Td) @ h @ Ts
    except np.linalg.LinAlgError:
        return None
    if not np.isfinite(H).all() or abs(H[2, 2]) < 1e-12:
        return None
    return H / H[2, 2]


def _camera_matrix(h, w, fov=65.0):
    """由视场角构造相机内参 K（主点在图像中心）。fov 为水平视角，单位度。"""
    f = (float(w) / 2.0) / np.tan(np.deg2rad(float(fov)) / 2.0)
    if not np.isfinite(f) or f <= 1e-6:
        f = float(w)
    return np.array([[f, 0.0, float(w) / 2.0],
                     [0.0, f, float(h) / 2.0],
                     [0.0, 0.0, 1.0]], dtype=np.float64)


def solve_rotation_homography(src_pts, dst_pts, size_src, size_dst, fov=65.0):
    """纯旋转(球面/柱面)模型单应：H = K_dst @ R @ inv(K_src)。

    相机原地旋转、无平移时，两图只差一个 3 自由度旋转 R；由 R 诱导的单应
    天然 h33=1、平移有界，不会出现平面单应在链式连乘中那种平移爆炸。
    src=待对齐图上的点、dst=参考图上的同名点，返回 src->dst 的 3x3。
    size=(h,w)。点数<3/非有限/退化返回 None，绝不抛。
    """
    s = np.asarray(src_pts, dtype=np.float64).reshape(-1, 2)
    d = np.asarray(dst_pts, dtype=np.float64).reshape(-1, 2)
    if s.shape[0] < 3 or s.shape != d.shape:
        return None
    if not (np.isfinite(s).all() and np.isfinite(d).all()):
        return None
    try:
        hs, ws = int(size_src[0]), int(size_src[1])
        hd, wd = int(size_dst[0]), int(size_dst[1])
        Ks = _camera_matrix(hs, ws, fov)
        Kd = _camera_matrix(hd, wd, fov)
        # 像素 -> 单位球面射线
        rs = np.column_stack([s, np.ones(len(s))]) @ np.linalg.inv(Ks).T
        rd = np.column_stack([d, np.ones(len(d))]) @ np.linalg.inv(Kd).T
        ns = np.linalg.norm(rs, axis=1, keepdims=True)
        nd = np.linalg.norm(rd, axis=1, keepdims=True)
        ns[ns < 1e-12] = 1e-12
        nd[nd < 1e-12] = 1e-12
        rs = rs / ns
        rd = rd / nd
        # Procrustes：最小二乘旋转 R，使 rs @ R.T ≈ rd
        M = rs.T @ rd
        U, _, Vt = np.linalg.svd(M)
        R = Vt.T @ U.T
        if np.linalg.det(R) < 0:
            Vt[-1, :] *= -1
            R = Vt.T @ U.T
        H = Kd @ R @ np.linalg.inv(Ks)
        if not np.isfinite(H).all() or abs(H[2, 2]) < 1e-12:
            return None
        return H / H[2, 2]
    except Exception:
        return None


def sift_correspondences(ref_gray, img_gray, ratio=0.75, nfeatures=3000, max_points=200):
    """SIFT + BFMatcher(kNN ratio) 生成候选对应点，不做 RANSAC。

    返回 (src[N,2], dst[N,2])：src=待对齐图(img)上的点，dst=参考图(ref)上的
    同名点，语义与 points_json / edges_json 一致。错配留给上层
    solve_homography_guided 用手打点做 RANSAC 剔除。无 cv2 / 特征不足返回
    (None, None)，绝不抛异常。
    """
    if cv2 is None:
        return None, None
    try:
        ref = np.asarray(ref_gray, dtype=np.uint8)
        img = np.asarray(img_gray, dtype=np.uint8)
        if ref.ndim != 2 or img.ndim != 2:
            return None, None
        sift = cv2.SIFT_create(nfeatures=int(nfeatures))
        kp1, des1 = sift.detectAndCompute(ref, None)
        kp2, des2 = sift.detectAndCompute(img, None)
        if des1 is None or des2 is None or len(kp1) < 4 or len(kp2) < 4:
            return None, None
        matches = cv2.BFMatcher().knnMatch(des2, des1, k=2)
        good = []
        for pair in matches:
            if len(pair) < 2:
                continue
            m, n = pair[0], pair[1]
            if m.distance < float(ratio) * n.distance:
                good.append(m)
        if len(good) < 4:
            return None, None
        src = np.array([kp2[m.queryIdx].pt for m in good], dtype=np.float64)
        dst = np.array([kp1[m.trainIdx].pt for m in good], dtype=np.float64)
        cap = max(8, int(max_points))
        if len(src) > cap:
            # 按匹配距离（前 good 已按距离排序）取最可靠的一批。
            src, dst = src[:cap], dst[:cap]
        return src, dst
    except Exception:
        return None, None


def auto_homography(ref_gray, img_gray, ratio=0.75, reproj=5.0, nfeatures=3000):
    """SIFT + BFMatcher(kNN ratio) + RANSAC 求 img->ref 单应。

    img_gray / ref_gray 为 HxW uint8/float32 灰度。无 cv2 或特征不足返回 None，
    绝不抛异常。
    """
    if cv2 is None:
        return None
    try:
        sift = cv2.SIFT_create(nfeatures=int(nfeatures))
        kp1, des1 = sift.detectAndCompute(np.asarray(ref_gray), None)
        kp2, des2 = sift.detectAndCompute(np.asarray(img_gray), None)
    except Exception:
        return None
    if des1 is None or des2 is None or len(kp1) < 4 or len(kp2) < 4:
        return None
    try:
        matches = cv2.BFMatcher().knnMatch(des2, des1, k=2)
    except Exception:
        return None
    good = []
    for pair in matches:
        if len(pair) < 2:
            continue
        m, n = pair[0], pair[1]
        if m.distance < float(ratio) * n.distance:
            good.append(m)
    if len(good) < 4:
        return None
    src = np.array([kp2[m.queryIdx].pt for m in good], dtype=np.float32)
    dst = np.array([kp1[m.trainIdx].pt for m in good], dtype=np.float32)
    try:
        H, mask = cv2.findHomography(src, dst, cv2.RANSAC, float(reproj))
    except Exception:
        return None
    if H is None or not np.isfinite(H).all() or abs(H[2, 2]) < 1e-12:
        return None
    if mask is not None and int(mask.sum()) < 4:
        return None
    return H / H[2, 2]


def warp_to_canvas(img_rgba, H, out_h, out_w, filter_name="cubic"):
    """把 RGBA [H,W,4] 用单应 H(src=img->dst=canvas) 重采样到 out 画布。

    采样矩阵由 cornerpin_source_maps(H,..) 给出（它对 H 求逆），无 cv2 时
    降级为最近邻手写采样。输出 alpha 即有效覆盖度。
    """
    from .cornerpin_geom import cornerpin_source_maps
    from .nuke_resample import remap_image

    src = np.ascontiguousarray(np.asarray(img_rgba), dtype=np.float32)
    if src.ndim == 2:
        src = src[:, :, None]
    if src.shape[-1] < 4:
        alpha = np.ones(src.shape[:2] + (1,), dtype=np.float32)
        src = np.concatenate([src, alpha], axis=2)
    if H is None or not np.isfinite(np.asarray(H)).all():
        H = np.eye(3, dtype=np.float64)
    mx, my = cornerpin_source_maps(H, int(out_h), int(out_w))
    return remap_image(src, mx, my, filter_name, black_outside=True)


def union_canvas(sizes, homos, max_side=8192, margin=2, return_info=False):
    """求所有 warp 后图像的并集画布，返回 (Hc, Wc, H_shifted)。

    sizes 为 [(h,w)..]，homos 为各自 img->ref 的 3x3（src->dst）。做法：把
    每张图的四角用其 H 投到 ref 坐标系，取所有角的 min/max 得并集 bbox，
    左上偏移 (-x0,-y0) 作为平移 T；返回 T@H_i 使各图直接落到新画布。
    退化/非法/超大（超过 max_side 或角点非有限）时回退：画布取首图尺寸、
    H 原样不动，绝不抛异常。margin 给 bbox 各方向留像素余量防边界裁切。

    return_info=True 时返回 (Hc, Wc, H_shifted, info)，info 含 bbox /
    fallback / reason，供上游把"为何没放大"写进诊断 JSON；默认三元组不变。
    """
    info = {"bbox": None, "fallback": False, "reason": None, "max_side": int(max_side)}

    def done(h, w, hs, reason=None):
        if reason is not None:
            info["fallback"] = True
            info["reason"] = reason
        if return_info:
            return int(h), int(w), hs, info
        return int(h), int(w), hs

    try:
        n = len(sizes)
        if n == 0 or len(homos) != n:
            return done(1, 1, [np.eye(3, dtype=np.float64)], "empty")
        xs, ys = [], []
        for (h, w), H in zip(sizes, homos):
            M = np.asarray(H, dtype=np.float64)
            if M.shape != (3, 3) or not np.isfinite(M).all():
                M = np.eye(3, dtype=np.float64)
            corners = np.array([[0.0, 0.0], [float(w), 0.0],
                                [float(w), float(h)], [0.0, float(h)]])
            pts = np.column_stack([corners, np.ones(4)]) @ M.T
            z = pts[:, 2:3]
            z = np.where(np.abs(z) < 1e-12, np.where(z < 0, -1e-12, 1e-12), z)
            pts = pts[:, :2] / z
            xs.append(pts[:, 0])
            ys.append(pts[:, 1])
        allx = np.concatenate(xs)
        ally = np.concatenate(ys)
        if not (np.isfinite(allx).all() and np.isfinite(ally).all()):
            return done(int(sizes[0][0]), int(sizes[0][1]),
                        [np.asarray(H, dtype=np.float64) for H in homos], "nonfinite")
        x0 = int(np.floor(allx.min())) - int(margin)
        y0 = int(np.floor(ally.min())) - int(margin)
        x1 = int(np.ceil(allx.max())) + int(margin)
        y1 = int(np.ceil(ally.max())) + int(margin)
        hc, wc = max(1, y1 - y0), max(1, x1 - x0)
        info["bbox"] = {"x0": x0, "y0": y0, "x1": x1, "y1": y1,
                        "width": int(x1 - x0), "height": int(y1 - y0)}
        if hc > max_side or wc > max_side:
            return done(int(sizes[0][0]), int(sizes[0][1]), [
                np.asarray(H, dtype=np.float64) for H in homos], "oversize")
        T = np.array([[1.0, 0.0, -float(x0)],
                      [0.0, 1.0, -float(y0)],
                      [0.0, 0.0, 1.0]], dtype=np.float64)
        shifted = []
        for H in homos:
            M = np.asarray(H, dtype=np.float64)
            if M.shape != (3, 3) or not np.isfinite(M).all():
                M = np.eye(3, dtype=np.float64)
            shifted.append(T @ M)
        return done(hc, wc, shifted)
    except Exception:
        try:
            h0, w0 = sizes[0]
        except Exception:
            h0, w0 = 1, 1
        return done(int(h0), int(w0),
                    [np.asarray(H, dtype=np.float64) for H in homos], "exception")


def anchor_canvas(sizes, homos, ref_index=0, max_side=8192, return_info=False):
    """参考帧锚定画布：参考帧原地不动，其余图对齐到参考帧坐标。

    sizes 为 [(h,w)..]，homos 为各自 img->ref 的 3x3（src->dst），ref_index 为
    参考帧下标（0-based）。与 union_canvas 的差别是不做整体平移：参考帧的
    homography 原样返回（通常为单位矩阵），画布原点固定为参考帧左上角 (0,0)，
    尺寸取「参考帧原尺寸」与「所有图 warp 后四角坐标正向最大值」的较大者，
    即只向右下扩展。落在参考帧坐标负半轴的部分会被裁剪，info["clipped"]
    记录裁剪量（left/top 像素），供诊断写明。

    退化/非法/超大（超过 max_side 或角点非有限）时回退：画布取参考帧尺寸、
    homography 原样不动，绝不抛异常。return_info=True 返回 (Hc, Wc, hs, info)。
    """
    info = {"bbox": None, "fallback": False, "reason": None, "max_side": int(max_side),
            "anchor_frame": int(ref_index) + 1, "clipped": {"left": 0, "top": 0}}
    hs = [np.asarray(H, dtype=np.float64) for H in homos]

    def done(h, w, hs_out, reason=None):
        if reason is not None:
            info["fallback"] = True
            info["reason"] = reason
        if return_info:
            return int(h), int(w), hs_out, info
        return int(h), int(w), hs_out

    try:
        n = len(sizes)
        if n == 0 or len(homos) != n:
            return done(1, 1, [np.eye(3, dtype=np.float64)], "empty")
        ri = max(0, min(int(ref_index), n - 1))
        hr, wr = int(sizes[ri][0]), int(sizes[ri][1])
        xs, ys = [], []
        for (h, w), H in zip(sizes, homos):
            M = np.asarray(H, dtype=np.float64)
            if M.shape != (3, 3) or not np.isfinite(M).all():
                M = np.eye(3, dtype=np.float64)
            corners = np.array([[0.0, 0.0], [float(w), 0.0],
                                [float(w), float(h)], [0.0, float(h)]])
            pts = np.column_stack([corners, np.ones(4)]) @ M.T
            z = pts[:, 2:3]
            z = np.where(np.abs(z) < 1e-12, np.where(z < 0, -1e-12, 1e-12), z)
            pts = pts[:, :2] / z
            xs.append(pts[:, 0])
            ys.append(pts[:, 1])
        allx = np.concatenate(xs)
        ally = np.concatenate(ys)
        if not (np.isfinite(allx).all() and np.isfinite(ally).all()):
            return done(hr, wr, hs, "nonfinite")
        # 以参考帧原点 (0,0) 为准：只向正方向扩展，参考帧自身尺寸兜底。
        x1 = max(int(wr), int(np.ceil(allx.max() - 1e-6)))
        y1 = max(int(hr), int(np.ceil(ally.max() - 1e-6)))
        wc, hc = max(1, x1), max(1, y1)
        info["clipped"] = {
            "left": max(0, int(np.ceil(-allx.min() - 1e-6))),
            "top": max(0, int(np.ceil(-ally.min() - 1e-6))),
        }
        info["bbox"] = {"x0": 0, "y0": 0, "x1": int(wc), "y1": int(hc),
                        "width": int(wc), "height": int(hc)}
        if hc > max_side or wc > max_side:
            return done(hr, wr, hs, "oversize")
        return done(hc, wc, hs)
    except Exception:
        try:
            hr, wr = int(sizes[0][0]), int(sizes[0][1])
        except Exception:
            hr, wr = 1, 1
        return done(hr, wr, hs, "exception")


# ---------------------------------------------------------------------------
# 光流自动取点 + TPS 薄板样条变形（非刚性对齐）
# ---------------------------------------------------------------------------
def _tps_kernel(r2):
    """薄板样条径向基 U(r)=r^2*log(r^2)，r2=r^2；r2=0 处置 0 不抛。"""
    return np.where(r2 > 1e-15, r2 * np.log(np.maximum(r2, 1e-15)), 0.0)


def optical_flow_points(ref_gray, img_gray, grid_step=16, min_grad=8.0,
                        max_flow=400.0, max_points=120, consistency=2.5,
                        img_size=None):
    """Farneback 光流自动取对应点，返回 (src[N,2], dst[N,2]) 或 None。

    语义与 points_json 一致：dst=参考图坐标，src=待对齐图上的同名点。做三道
    过滤保证质量：① 参考图梯度小于 min_grad 的平坦区丢弃；② 位移超过
    max_flow 的异常匹配丢弃；③ 前后向一致性误差超过 consistency 像素的
    遮挡/错误匹配丢弃。点数超过 max_points 时等间隔下采样。

    img_gray 被 resize 到 ref_gray 尺寸做光流；若给出 img_size=(h,w) 原始
    待对齐图尺寸，src 会缩放回原图坐标系，dst 保持参考图坐标系。无 cv2 /
    尺寸非法 / 有效点不足一律返回 None，绝不抛异常。
    """
    if cv2 is None:
        return None
    try:
        ref = np.asarray(ref_gray, dtype=np.uint8)
        img = np.asarray(img_gray, dtype=np.uint8)
        if ref.ndim != 2 or img.ndim != 2:
            return None
        h, w = ref.shape[:2]
        if h < 16 or w < 16:
            return None
        work = img if img.shape[:2] == (h, w) else cv2.resize(img, (w, h),
                                                              interpolation=cv2.INTER_AREA)
        # 参数实测标定（OpenCV 5.0）：winsize=15/levels=4/iters=5/poly_n=7/
        # poly_sigma=1.5 能抓到 ~20px 位移；旧的 21/3/3/5/1.2 会把位移过度平滑
        # 到接近 0，光流取点全失效。方向语义：flow_f[y,x] = ref点->work(待对齐图)
        # 的位移，故 src = dst + flow，与 points_json 约定一致。
        _of = dict(pyr_scale=0.5, levels=4, winsize=15, iterations=5,
                   poly_n=7, poly_sigma=1.5, flags=0)
        flow_f = cv2.calcOpticalFlowFarneback(ref, work, None, **_of)
        flow_b = cv2.calcOpticalFlowFarneback(work, ref, None, **_of)
        if flow_f is None or flow_b is None:
            return None
        gx = cv2.Sobel(ref, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(ref, cv2.CV_32F, 0, 1, ksize=3)
        grad = np.sqrt(gx * gx + gy * gy)
        step = max(4, int(grid_step))
        ys = np.arange(step // 2, h, step, dtype=np.int32)
        xs = np.arange(step // 2, w, step, dtype=np.int32)
        if ys.size == 0 or xs.size == 0:
            return None
        gy_g, gx_g = np.meshgrid(ys, xs, indexing="ij")
        dx = flow_f[gy_g, gx_g, 0]
        dy = flow_f[gy_g, gx_g, 1]
        valid = (grad[gy_g, gx_g] >= float(min_grad))
        valid &= (np.abs(dx) < float(max_flow)) & (np.abs(dy) < float(max_flow))
        valid &= np.isfinite(dx) & np.isfinite(dy)
        if consistency is not None and float(consistency) > 0:
            px = np.clip(gx_g + dx, 0, w - 1).astype(np.float32)
            py = np.clip(gy_g + dy, 0, h - 1).astype(np.float32)
            bx = cv2.remap(flow_b[:, :, 0], px, py, cv2.INTER_LINEAR)
            by = cv2.remap(flow_b[:, :, 1], px, py, cv2.INTER_LINEAR)
            err = np.sqrt((dx + bx) ** 2 + (dy + by) ** 2)
            valid &= err < float(consistency)
        if int(valid.sum()) < 4:
            return None
        dst = np.column_stack([gx_g[valid].astype(np.float64),
                               gy_g[valid].astype(np.float64)])
        src = dst + np.column_stack([dx[valid], dy[valid]])
        # 缩放 src 回原始待对齐图坐标系（dst 始终是参考图坐标）
        if img_size is not None:
            ih, iw = int(img_size[0]), int(img_size[1])
            if ih > 0 and iw > 0 and (ih != h or iw != w):
                src[:, 0] *= iw / float(w)
                src[:, 1] *= ih / float(h)
        cap = max(8, int(max_points))
        if src.shape[0] > cap:
            pick = np.linspace(0, src.shape[0] - 1, cap).astype(np.int32)
            pick = np.unique(pick)
            src, dst = src[pick], dst[pick]
        if src.shape[0] < 4 or not (np.isfinite(src).all() and np.isfinite(dst).all()):
            return None
        return src, dst
    except Exception:
        return None


def dense_optical_flow(ref_gray, img_gray, downsample=0.5, consistency=2.5,
                       min_grad=0.0, iterations=5, poly_sigma=1.5,
                       weights=None):
    """导出稠密 Farneback 光流 + 置信度，返回 dict 或 None（不抛异常）。

    与 optical_flow_points 共用同一组 Farneback 参数和方向语义：
      flow_f[y,x] = 参考图像素 -> 待对齐图同名点的位移 (dx,dy)
      flow_b[y,x] = 待对齐图像素 -> 参考图同名点的位移
    返回：
      flow_f / flow_b : float32 [H,W,2]，坐标画布=参考图尺寸
      confidence      : float32 [H,W]，0..1，前后向一致性误差越小越接近 1
      grad            : float32 [H,W]，参考图梯度幅值（可选用于平滑区降权）
    大图先按 downsample 缩放求流，再把位移按 1/downsample 放大回原尺寸，
    减少 4032x3024 全分辨率的显存/内存峰值。
    """
    if cv2 is None:
        return None
    try:
        ref = np.asarray(ref_gray, dtype=np.uint8)
        img = np.asarray(img_gray, dtype=np.uint8)
        if ref.ndim != 2 or img.ndim != 2:
            return None
        h, w = ref.shape[:2]
        if h < 16 or w < 16:
            return None
        work = img if img.shape[:2] == (h, w) else cv2.resize(
            img, (w, h), interpolation=cv2.INTER_AREA)

        ds = float(downsample)
        if not np.isfinite(ds) or ds <= 0 or ds > 1:
            ds = 0.5
        if ds < 1:
            sh = max(8, int(round(h * ds)))
            sw = max(8, int(round(w * ds)))
            rs = cv2.resize(ref, (sw, sh), interpolation=cv2.INTER_AREA)
            ws = cv2.resize(work, (sw, sh), interpolation=cv2.INTER_AREA)
            scale = 1.0 / ds
        else:
            rs, ws, scale = ref, work, 1.0

        # Nuke 风格旋钮映射：iterations≈Strength（匹配迭代/强度），
        # poly_sigma≈Smoothness（多项式平滑，越大越平滑）。缺省保持原行为。
        iters = int(iterations) if np.isfinite(iterations) else 5
        iters = int(np.clip(iters, 1, 20))
        psig = float(poly_sigma) if np.isfinite(poly_sigma) else 1.5
        psig = float(np.clip(psig, 0.1, 5.0))
        _of = dict(pyr_scale=0.5, levels=4, winsize=15, iterations=iters,
                   poly_n=7, poly_sigma=psig, flags=0)
        ff = cv2.calcOpticalFlowFarneback(rs, ws, None, **_of)
        fb = cv2.calcOpticalFlowFarneback(ws, rs, None, **_of)
        if ff is None or fb is None:
            return None

        sh, sw = ff.shape[:2]
        ys, xs = np.mgrid[0:sh, 0:sw].astype(np.float32)
        px = np.clip(xs + ff[:, :, 0], 0, sw - 1).astype(np.float32)
        py = np.clip(ys + ff[:, :, 1], 0, sh - 1).astype(np.float32)
        bx = cv2.remap(fb[:, :, 0], px, py, cv2.INTER_LINEAR)
        by = cv2.remap(fb[:, :, 1], px, py, cv2.INTER_LINEAR)
        err = np.sqrt((ff[:, :, 0] + bx) ** 2 + (ff[:, :, 1] + by) ** 2)
        cons = float(consistency)
        if np.isfinite(cons) and cons > 0:
            conf = np.clip(1.0 - err / cons, 0.0, 1.0)
        else:
            conf = np.ones((sh, sw), dtype=np.float32)

        gx = cv2.Sobel(rs, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(rs, cv2.CV_32F, 0, 1, ksize=3)
        grad = np.sqrt(gx * gx + gy * gy)
        mg = float(min_grad)
        if np.isfinite(mg) and mg > 0:
            conf = conf * (grad >= mg).astype(np.float32)

        if scale != 1.0:
            ff = cv2.resize(ff, (w, h), interpolation=cv2.INTER_LINEAR) * scale
            fb = cv2.resize(fb, (w, h), interpolation=cv2.INTER_LINEAR) * scale
            conf = cv2.resize(conf, (w, h), interpolation=cv2.INTER_LINEAR)
            grad = cv2.resize(grad, (w, h), interpolation=cv2.INTER_LINEAR) * scale

        ff = np.nan_to_num(ff.astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
        fb = np.nan_to_num(fb.astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
        conf = np.clip(np.nan_to_num(conf.astype(np.float32), nan=0.0), 0.0, 1.0)
        grad = np.nan_to_num(grad.astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
        return {"flow_f": ff, "flow_b": fb, "confidence": conf, "grad": grad,
                "downsample": ds, "canvas": (h, w),
                "iterations": iters, "poly_sigma": psig, "weights": weights}
    except Exception:
        return None


def tps_fit(src_pts, dst_pts, regularization=1e-3):
    """拟合反向 TPS 映射 g: 参考图坐标(dst) -> 待对齐图坐标(src)。

    返回参数 dict 或 None。坐标按参考图跨度归一化到 ~[0,1] 求解，避免像素
    级 r^2log(r^2) 量级过大导致病态；λ 加在核矩阵对角抑制奇异。点数<3、
    非有限、退化一律 None。fit 的映射精确穿过每个控制点（λ=0 时严格）。
    """
    src = np.asarray(src_pts, dtype=np.float64).reshape(-1, 2)
    dst = np.asarray(dst_pts, dtype=np.float64).reshape(-1, 2)
    n = min(len(src), len(dst))
    if n < 3 or src.shape[1:] != (2,) or dst.shape[1:] != (2,):
        return None
    src, dst = src[:n], dst[:n]
    if not (np.isfinite(src).all() and np.isfinite(dst).all()):
        return None
    origin = dst.min(axis=0)
    span = float(np.max(dst.max(axis=0) - origin))
    if not np.isfinite(span) or span < 1e-9:
        return None
    p = (dst - origin) / span            # 控制点（归一化参考坐标）
    q = (src - origin) / span            # 目标（归一化待对齐坐标，同尺度）
    diff = p[:, None, :] - p[None, :, :]
    r2 = (diff * diff).sum(axis=-1)
    K = _tps_kernel(r2)
    K = K + np.eye(n) * max(0.0, float(regularization))
    Pm = np.column_stack([np.ones(n), p])
    L = np.zeros((n + 3, n + 3), dtype=np.float64)
    L[:n, :n] = K
    L[:n, n:] = Pm
    L[n:, :n] = Pm.T
    rhs = np.zeros((n + 3, 2), dtype=np.float64)
    rhs[:n, :] = q
    try:
        W = np.linalg.solve(L, rhs)
    except np.linalg.LinAlgError:
        try:
            W = np.linalg.lstsq(L, rhs, rcond=None)[0]
        except Exception:
            return None
    except Exception:
        return None
    if not np.isfinite(W).all():
        return None
    return {"w": W, "p": p, "origin": origin, "span": span, "n": n}


def tps_map(params, out_h, out_w, max_elems=4_000_000):
    """由 tps_fit 参数生成反向采样图 (map_x, map_y)，float32 [H,W]。

    map 值是待对齐图像素坐标；交 remap_image(black_outside=True) 重采样，
    图外部分自动得到 coverage=0。按行分块计算，避免 N*H*W 一次性爆内存。
    """
    if params is None:
        return None
    try:
        W = params["w"]
        p = params["p"]
        origin = params["origin"]
        span = float(params["span"])
        n = int(params["n"])
        h, w = int(out_h), int(out_w)
        if h < 1 or w < 1 or n < 3:
            return None
        map_x = np.zeros((h, w), dtype=np.float32)
        map_y = np.zeros((h, w), dtype=np.float32)
        bh = max(1, min(h, max_elems // max(1, n * w)))
        a, b = W[:n, 0], W[:n, 1]
        a1, ax, ay = W[n, 0], W[n + 1, 0], W[n + 2, 0]
        b1, bx, by = W[n, 1], W[n + 1, 1], W[n + 2, 1]
        for y0 in range(0, h, bh):
            y1 = min(h, y0 + bh)
            ys, xs = np.mgrid[y0:y1, 0:w]
            gx = (xs.astype(np.float64) + 0.5 - origin[0]) / span
            gy = (ys.astype(np.float64) + 0.5 - origin[1]) / span
            U = np.empty((y1 - y0, w, n), dtype=np.float64)
            for i in range(n):
                dx = gx - p[i, 0]
                dy = gy - p[i, 1]
                U[:, :, i] = _tps_kernel(dx * dx + dy * dy)
            fx = U @ a + a1 + ax * gx + ay * gy
            fy = U @ b + b1 + bx * gx + by * gy
            map_x[y0:y1] = (fx * span + origin[0]).astype(np.float32)
            map_y[y0:y1] = (fy * span + origin[1]).astype(np.float32)
        if not (np.isfinite(map_x).all() and np.isfinite(map_y).all()):
            return None
        return map_x, map_y
    except Exception:
        return None


def solve_homography_guided(manual_src, manual_dst, auto_src, auto_dst,
                            reproj=5.0, max_auto=200):
    """手打点硬约束 + 自动点 RANSAC 容错的混合单应求解（Nuke 式相互约束）。

    手动点是用户确认的真对应，必须全部保留（硬约束）；自动点（SIFT/光流）
    数量大但有错误率。做法：
      1. 仅用手打点解 H_guide（至少 4 对）；它定义了"正确对应"的坐标系。
      2. 把自动点 src 用 H_guide 投影到 dst 侧，重投影误差 > reproj 的
         判为错配剔除（这就是 RANSAC 的阈值容错环节）。
      3. 用 [全部手打点 + 剔除后的自动点] 一起最小二乘重解，得最终 H。
    返回 (H, info)；info 含 auto_total / auto_kept / reject_rate / guide_error。
    无足够手打点或退化时回退：有自动点则用自动点普通 DLT，否则 None。永不抛。
    """
    info = {"auto_total": 0, "auto_kept": 0, "reject_rate": 0.0,
            "guide_error": None, "used": "none"}
    try:
        ms = np.asarray(manual_src, dtype=np.float64).reshape(-1, 2) if manual_src is not None else np.empty((0, 2))
        md = np.asarray(manual_dst, dtype=np.float64).reshape(-1, 2) if manual_dst is not None else np.empty((0, 2))
        a_s = np.asarray(auto_src, dtype=np.float64).reshape(-1, 2) if auto_src is not None else np.empty((0, 2))
        a_d = np.asarray(auto_dst, dtype=np.float64).reshape(-1, 2) if auto_dst is not None else np.empty((0, 2))
        have_m = len(ms) >= 4 and ms.shape == md.shape and np.isfinite(ms).all() and np.isfinite(md).all()
        have_a = len(a_s) >= 4 and a_s.shape == a_d.shape and np.isfinite(a_s).all() and np.isfinite(a_d).all()
        info["auto_total"] = int(len(a_s))
        if not have_m:
            if have_a:
                H = solve_homography_n(a_s, a_d)
                if H is not None:
                    info["used"] = "auto_only"
                    return H, info
            return None, info
        H_guide = solve_homography_n(ms, md)
        if H_guide is None:
            H = solve_homography_n(a_s, a_d) if have_a else None
            if H is not None:
                info["used"] = "auto_only"
            return H, info
        # 手打点自身的重投影误差（衡量手打质量，供诊断显示）
        pm = np.column_stack([ms, np.ones(len(ms))]) @ H_guide.T
        pm = pm[:, :2] / np.where(np.abs(pm[:, 2:3]) < 1e-12, 1e-12, pm[:, 2:3])
        guide_err = float(np.median(np.linalg.norm(pm - md, axis=1)))
        info["guide_error"] = round(guide_err, 2)
        keep = np.zeros(len(a_s), dtype=bool)
        if have_a:
            pa = np.column_stack([a_s, np.ones(len(a_s))]) @ H_guide.T
            den = np.where(np.abs(pa[:, 2:3]) < 1e-12, 1e-12, pa[:, 2:3])
            pa = pa[:, :2] / den
            err = np.linalg.norm(pa - a_d, axis=1)
            keep = err < float(reproj)
        info["auto_kept"] = int(keep.sum())
        info["reject_rate"] = float(round(1.0 - keep.sum() / max(1, len(a_s)), 3))
        src = np.vstack([ms, a_s[keep]]) if keep.any() else ms
        dst = np.vstack([md, a_d[keep]]) if keep.any() else md
        # max_auto 限制参与求解的自动点总量，防几百点拖慢/过拟合。
        if keep.any() and keep.sum() > int(max_auto):
            idx = np.linspace(len(ms), len(src) - 1, int(max_auto)).astype(np.int32)
            src = np.vstack([ms, src[idx]])
            dst = np.vstack([md, dst[idx]])
            info["auto_kept"] = int(max_auto)
        H = solve_homography_n(src, dst)
        if H is not None:
            info["used"] = "guided"
        return H, info
    except Exception:
        return None, info


def merge_correspondences(manual, flow, min_points=12, max_points=200):
    """手动点优先 + 光流补足：返回 (src, dst, source_tag)。

    manual / flow 均为 (src[N,2], dst[N,2]) 或 None。手动点达到 min_points
    时只用手动（尊重用户意图）；不足时并入光流点，总数截断到 max_points。
    """
    ms, md = manual if manual is not None else (None, None)
    fs, fd = flow if flow is not None else (None, None)
    have_m = ms is not None and md is not None and len(ms) >= 4
    have_f = fs is not None and fd is not None and len(fs) >= 4
    if have_m and len(ms) >= int(min_points):
        return np.asarray(ms), np.asarray(md), "manual"
    if have_m and have_f:
        need = max(0, int(min_points) - len(ms))
        src = np.concatenate([np.asarray(ms), np.asarray(fs)[:need]], axis=0)
        dst = np.concatenate([np.asarray(md), np.asarray(fd)[:need]], axis=0)
        tag = "manual+flow"
    elif have_m:
        src, dst, tag = np.asarray(ms), np.asarray(md), "manual"
    elif have_f:
        src, dst, tag = np.asarray(fs), np.asarray(fd), "flow"
    else:
        return None, None, "none"
    cap = max(8, int(max_points))
    if len(src) > cap:
        pick = np.linspace(0, len(src) - 1, cap).astype(np.int32)
        src, dst = src[pick], dst[pick]
    return src, dst, tag


# ---------------------------------------------------------------------------
# 增益校色
# ---------------------------------------------------------------------------
def estimate_gain(ref_rgba, img_rgba, mode="gain", clamp=2.0, robust=True):
    """估计 img->ref 的每通道增益（最小二乘 g = Σ(ref*img)/Σ(img²)，重叠区）。

    mode: "gain" 仅乘性；"gain_bias" 最小二乘解 y=g*x+b 两参数。
    只统计两图 alpha 都足够的像素。robust 用分位数剔除极端值。
    返回 (gain[3], bias[3])，永远是有限值，clamp 限制放大倍数。
    """
    clamp = min(max(float(clamp), 1.0), MAX_GAIN)
    ref = np.asarray(ref_rgba, dtype=np.float32)
    img = np.asarray(img_rgba, dtype=np.float32)
    h = min(ref.shape[0], img.shape[0])
    w = min(ref.shape[1], img.shape[1])
    a = ref[:h, :w, :3].reshape(-1, 3)
    b = img[:h, :w, :3].reshape(-1, 3)
    ar = ref[:h, :w, 3].reshape(-1)
    br = img[:h, :w, 3].reshape(-1)
    mask = (ar > 0.5) & (br > 0.5)
    if int(mask.sum()) < 16:
        return np.ones(3, dtype=np.float64), np.zeros(3, dtype=np.float64)
    a, b = a[mask], b[mask]
    if robust and a.shape[0] >= 64:
        # 剔除暗部/高光极值：保留 img 亮度 middle 90%。
        lum = b.mean(axis=1)
        lo, hi = np.percentile(lum, [5, 95])
        keep = (lum >= lo) & (lum <= hi)
        if int(keep.sum()) >= 16:
            a, b = a[keep], b[keep]
    gain = np.ones(3, dtype=np.float64)
    bias = np.zeros(3, dtype=np.float64)
    denom = (b * b).sum(axis=0)
    if mode == "gain_bias":
        n = float(b.shape[0])
        sb = b.sum(axis=0)
        sa = a.sum(axis=0)
        sab = (b * a).sum(axis=0)
        sbb = denom
        det = n * sbb - sb * sb
        ok = det > 1e-6
        g = np.ones(3, dtype=np.float64)
        bi = np.zeros(3, dtype=np.float64)
        g[ok] = np.clip((n * sab[ok] - sb[ok] * sa[ok]) / det[ok], 1.0 / clamp, clamp)
        bi[ok] = np.clip((sa[ok] - g[ok] * sb[ok]) / n, -0.5, 0.5)
        gain, bias = g, bi
    else:
        ok = denom > MIN_DENOM
        num = (b * a).sum(axis=0)
        gain[ok] = np.clip(num[ok] / denom[ok], 1.0 / clamp, clamp)
    if not (np.isfinite(gain).all() and np.isfinite(bias).all()):
        return np.ones(3, dtype=np.float64), np.zeros(3, dtype=np.float64)
    return gain, bias


def apply_gain(img_rgba, gain, bias=None):
    """把增益乘到 RGB（alpha 不动）；gain/bias 为长度 3 的向量。"""
    out = np.array(img_rgba, dtype=np.float32, copy=True)
    g = np.asarray(gain, dtype=np.float32).reshape(1, 1, 3)
    out[:, :, :3] = out[:, :, :3] * g
    if bias is not None:
        bi = np.asarray(bias, dtype=np.float32).reshape(1, 1, 3)
        out[:, :, :3] = out[:, :, :3] + bi
    out[:, :, :3] = np.clip(out[:, :, :3], 0.0, 1.0)
    return out


# ---------------------------------------------------------------------------
# 融合（距离变换羽化 + 多频段）
# ---------------------------------------------------------------------------
def distance_weights(images, coverage=None):
    """由 alpha 生成归一化融合权重 [N,H,W,1]；无 cv2 时降级为 alpha 自身。

    coverage 可选 [N,H,W] 显式覆盖度；给了就覆盖 arr 的 alpha（修 3 通道
    IMAGE 被补 alpha=1 导致权重错误的问题）。权重 = alpha * distance(alpha>th)。
    重叠区离各自边界越远权重越高，中间平滑过渡；非重叠区各自权重为 1。
    """
    arr = np.asarray(images, dtype=np.float32)
    if coverage is not None:
        cov = np.asarray(coverage, dtype=np.float32)
        if cov.ndim == 4 and cov.shape[-1] == 1:
            cov = cov[:, :, :, 0]
        if cov.shape == arr.shape[:3]:
            arr = np.array(arr, copy=True)
            arr[:, :, :, 3] = cov
    n, h, w, _ = arr.shape
    weights = np.zeros((n, h, w), dtype=np.float32)
    if cv2 is not None:
        for i in range(n):
            binary = (arr[i, :, :, 3] > 0.25).astype(np.uint8)
            try:
                d = cv2.distanceTransform(binary, cv2.DIST_L2, 3)
                d = d / (d.max() + 1e-6)
            except Exception:
                d = arr[i, :, :, 3].copy()
            weights[i] = arr[i, :, :, 3] * (0.25 + 0.75 * d)
    else:
        weights = arr[:, :, :, 3].copy()
    denom = weights.sum(axis=0, keepdims=True)
    denom = np.maximum(denom, MIN_DENOM)
    return (weights / denom)[:, :, :, None]


def feather_blend(images, coverage=None):
    """距离变换加权融合 N 张 [H,W,4] RGBA -> 单张 [H,W,4]。"""
    arr = np.asarray(images, dtype=np.float32)
    if coverage is not None:
        cov = np.asarray(coverage, dtype=np.float32)
        if cov.ndim == 4 and cov.shape[-1] == 1:
            cov = cov[:, :, :, 0]
        if cov.shape == arr.shape[:3]:
            arr = np.array(arr, copy=True)
            arr[:, :, :, 3] = cov
    if arr.shape[0] == 0:
        return np.zeros((1, 1, 4), dtype=np.float32)
    if arr.shape[0] == 1:
        return arr[0].copy()
    w = distance_weights(arr, coverage)
    out = (arr * w).sum(axis=0)
    cover = (arr[:, :, :, 3:4] > 0.02).any(axis=0).astype(np.float32)
    out[:, :, 3] = cover[:, :, 0]
    return out


def _gaussian_pyramid(img, levels):
    pyr = [img.astype(np.float32)]
    for _ in range(levels):
        if cv2 is None or min(pyr[-1].shape[:2]) < 16:
            break
        try:
            pyr.append(cv2.pyrDown(pyr[-1]))
        except Exception:
            break
    return pyr


def multiband_blend(images, levels=5, coverage=None):
    """拉普拉斯金字塔多频段融合：低频宽过渡保色、高频窄过渡保细节抗重影。

    coverage 可选 [N,H,W] 显式覆盖度。无 cv2 或层数不足时自动降级到
    feather_blend，绝不抛异常。
    """
    if cv2 is None:
        return feather_blend(images, coverage)
    arr = np.asarray(images, dtype=np.float32)
    if coverage is not None:
        cov = np.asarray(coverage, dtype=np.float32)
        if cov.ndim == 4 and cov.shape[-1] == 1:
            cov = cov[:, :, :, 0]
        if cov.shape == arr.shape[:3]:
            arr = np.array(arr, copy=True)
            arr[:, :, :, 3] = cov
    if arr.shape[0] <= 1:
        return feather_blend(arr)
    weights = distance_weights(arr, coverage)[:, :, :, 0]
    n, h, w, _ = arr.shape
    max_levels = min(int(levels), max(1, int(math.log2(max(min(h, w), 16))) - 3))
    pyramids = [_gaussian_pyramid(arr[i, :, :, :3], max_levels) for i in range(n)]
    wpyr = [_gaussian_pyramid(weights[i], max_levels) for i in range(n)]
    actual = min(len(p) for p in pyramids + wpyr)
    if actual < 2:
        return feather_blend(images)
    blended = []
    for lv in range(actual):
        sh, sw = pyramids[0][lv].shape[:2]
        wsum = np.zeros((sh, sw), dtype=np.float32)
        acc = np.zeros((sh, sw, 3), dtype=np.float32)
        for i in range(n):
            wi = wpyr[i][lv][:sh, :sw]
            acc += pyramids[i][lv][:sh, :sw] * wi[:, :, None]
            wsum += wi
        blended.append(acc / np.maximum(wsum[:, :, None], MIN_DENOM))
    out = blended[-1]
    for lv in range(actual - 2, -1, -1):
        th, tw = blended[lv].shape[:2]
        try:
            up = cv2.pyrUp(out, dstsize=(tw, th))
        except Exception:
            up = cv2.resize(out, (tw, th), interpolation=cv2.INTER_LINEAR)
        out = up + blended[lv]
    out = np.clip(out, 0.0, 1.0)
    cover = (arr[:, :, :, 3] > 0.02).any(axis=0).astype(np.float32)
    return np.concatenate([out, cover[:, :, None]], axis=2)


# ---------------------------------------------------------------------------
# View graph（图拓扑配对）：edge JSON 解析 + 沿边连乘求各图到参考帧的单应
# ---------------------------------------------------------------------------
def parse_edges(raw):
    """edge JSON -> (edges, reference)。

    格式：{"reference":1, "edges":[{"a":1,"b":2,"src":[...],"dst":[...]}, ...]}
    a/b 为 1-based 图序号；对每条边，src=图 b 上的点、dst=图 a 上的同名点，
    即 H_ba = solve(src, dst) 把图 b 搬到图 a 坐标系。reference 可取任意帧号。

    与 parse_points 同款容错：None / 脏 JSON / 点数不足 / 字段非法一律丢弃，
    绝不抛异常。返回 ([], 1) 兜底。
    """
    data = raw
    if isinstance(raw, (bytes, bytearray)):
        try:
            data = bytes(raw).decode("utf-8", "ignore")
        except Exception:
            return [], 1
    if isinstance(raw, str):
        try:
            data = json.loads(raw) if raw.strip() else {}
        except (ValueError, TypeError, RecursionError):
            return [], 1
    if not isinstance(data, dict):
        return [], 1
    try:
        ref = int(data.get("reference", 1))
    except (TypeError, ValueError):
        ref = 1
    if ref < 1 or ref > 1000:
        ref = 1
    raw_edges = data.get("edges")
    if not isinstance(raw_edges, list):
        return [], ref
    out = []
    for e in raw_edges[:1000]:
        if not isinstance(e, dict):
            continue
        try:
            a, b = int(e.get("a")), int(e.get("b"))
        except (TypeError, ValueError):
            continue
        if a < 1 or b < 1 or a > 1000 or b > 1000 or a == b:
            continue
        src, dst = e.get("src"), e.get("dst")
        if not (isinstance(src, list) and isinstance(dst, list)):
            continue
        pairs = []
        for p, q in zip(src[:MAX_POINTS], dst[:MAX_POINTS]):
            if not (isinstance(p, (list, tuple)) and isinstance(q, (list, tuple))):
                continue
            if len(p) < 2 or len(q) < 2:
                continue
            px, py, qx, qy = (_finite(p[0]), _finite(p[1]), _finite(q[0]), _finite(q[1]))
            if None in (px, py, qx, qy):
                continue
            pairs.append((px, py, qx, qy))
        if len(pairs) < 4:
            continue
        out.append((a, b,
                    np.array([[x, y] for x, y, _, _ in pairs], dtype=np.float64),
                    np.array([[u, v] for _, _, u, v in pairs], dtype=np.float64)))
    return out, ref


def refine_graph_global(edges, T, n, ref, solver=None, iters=60, damping=0.6):
    """全局一致化：用所有边联合优化各帧累计单应，抑制链式连乘的误差累积。

    BFS 只按生成树把边一条条乘起来，一条边的小误差会被后续跳数放大（平移
    爆炸、h33 漂移）。这里每条边同时约束两端 T：T_b=T_a@H_ba、T_a=T_b@H_ab，
    逐帧取所有邻边给出的候选的中位数（抗单条坏边），阻尼迭代到收敛。这是
    CaraVR C_CameraSolver 式的全局解算在当前 2D 单应架构里的对应简化版。
    无冗余边（边数<=n-1）时无从一致化，原样返回。绝不抛。

    solver(src,dst)->H 逐边求解器；None=普通 DLT，可传球面旋转版。
    """
    if solver is None:
        solver = solve_homography_n
    try:
        cons = {i: [] for i in range(1, int(n) + 1)}
        for a, b, src, dst in edges or []:
            a, b = int(a), int(b)
            if a < 1 or b < 1 or a > n or b > n or a == b:
                continue
            H_ba = solver(src, dst)                  # b -> a
            if H_ba is None or not np.isfinite(H_ba).all():
                continue
            try:
                H_ab = np.linalg.inv(H_ba)           # a -> b
            except np.linalg.LinAlgError:
                continue
            if not np.isfinite(H_ab).all():
                continue
            cons[b].append((a, H_ba))                # T_b = T_a @ H_ba
            cons[a].append((b, H_ab))                # T_a = T_b @ H_ab
        if not any(len(v) > 1 for v in cons.values()):
            return T
        ref = int(ref)
        for _ in range(int(iters)):
            moved = 0.0
            updates = {}
            for i in range(1, int(n) + 1):
                if i == ref or i not in T or not cons[i]:
                    continue
                cands = []
                for j, C in cons[i]:
                    if j not in T:
                        continue
                    c = T[j] @ C
                    if np.isfinite(c).all() and abs(c[2, 2]) > 1e-12:
                        cands.append(c / c[2, 2])
                if not cands:
                    continue
                m = np.median(np.stack(cands), axis=0)
                if not np.isfinite(m).all() or abs(m[2, 2]) < 1e-12:
                    continue
                m = m / m[2, 2]
                blended = (1.0 - damping) * T[i] + damping * m
                if not np.isfinite(blended).all() or abs(blended[2, 2]) < 1e-12:
                    continue
                blended = blended / blended[2, 2]
                moved = max(moved, float(np.abs(blended - T[i]).max()))
                updates[i] = blended
            for i, v in updates.items():
                T[i] = v
            if moved < 1e-4:
                break
    except Exception:
        pass
    return T


def solve_graph(edges, n, reference=1, global_refine=True,
                motion="planar", fov=65.0, sizes=None):
    """view graph -> ({图序号: H_i->ref}, info)。参考帧可任意，BFS 沿边连乘。

    每条边 (a,b,H_ba) 把 b 搬到 a。若 T_a 已知（a->ref），则 T_b = T_a @ H_ba；
    反向 T_a = T_b @ inv(H_ba)。从 reference 出发 BFS 生成树，逐边连乘得所有
    可达图的 T_i。换参考帧只是整体乘固定单应，图间相对几何不变。

    motion:
      * "planar"    —— 普通 8 自由度单应（默认），适合有平移/平面场景；
      * "spherical" —— 纯旋转球面单应 H=K_dst@R@inv(K_src)，相机原地旋转、
                       无平移时几何正确，平移有界不会链式爆炸。需要 fov 与 sizes。
    global_refine=True 时在 BFS 之后跑全局一致化，用所有边（含冗余回路）联合
    校正，抑制链式累积误差（CaraVR C_CameraSolver 式，仅平面模式生效）。

    info 含 reference / edges_used / unreachable（不连通图）/ loop_error（回路
    闭合误差，像素级）/ max_hops / motion。退化/非法/空一律 identity + 诊断，绝不抛。
    """
    n = int(n)
    info = {"reference": int(reference), "n": n, "edges_used": 0,
            "unreachable": [], "loop_error": 0.0, "max_hops": 0,
            "motion": "planar" if motion != "spherical" else "spherical"}
    homos = {i: np.eye(3, dtype=np.float64) for i in range(1, n + 1)}
    if n < 1:
        return homos, info
    ref = int(reference)
    if ref < 1 or ref > n:
        ref = 1
        info["reference"] = 1
    spherical = (motion == "spherical")
    if spherical:
        def size_of(idx):
            if sizes and 0 <= idx - 1 < len(sizes):
                return sizes[idx - 1]
            return (4032, 4032)
        def solve_edge(src, dst, a, b):
            return solve_rotation_homography(src, dst, size_of(b), size_of(a), fov)
    else:
        def solve_edge(src, dst, a, b):
            return solve_homography_n(src, dst)
    adj = {i: [] for i in range(1, n + 1)}
    used = []
    for a, b, src, dst in edges or []:
        if a < 1 or b < 1 or a > n or b > n or a == b:
            continue
        H_ba = solve_edge(src, dst, a, b)    # b -> a
        if H_ba is None or not np.isfinite(H_ba).all():
            continue
        try:
            H_ab = np.linalg.inv(H_ba)       # a -> b
        except np.linalg.LinAlgError:
            continue
        if not np.isfinite(H_ab).all():
            continue
        # adj[cur] 存 (nb, C)，C = nb->cur；传播 T_nb = T_cur @ C
        adj[a].append((b, H_ba))             # C = b->a
        adj[b].append((a, H_ab))             # C = a->b
        used.append((a, b, H_ba))
    info["edges_used"] = len(used)
    T = {ref: np.eye(3, dtype=np.float64)}
    hops = {ref: 0}
    try:
        from collections import deque
        queue = deque([ref])
        while queue:
            cur = queue.popleft()
            for nb, C in adj.get(cur, []):
                if nb in T:
                    continue
                cand = T[cur] @ C
                if not np.isfinite(cand).all():
                    continue
                T[nb] = cand
                hops[nb] = hops[cur] + 1
                queue.append(nb)
    except Exception:
        pass
    # 全局一致化：仅平面模式（球面模式本身旋转有界，无需）。用所有边联合
    # 校正 BFS 链式累积的平移漂移；冗余回路边越多越有效。
    if global_refine and not spherical and len(used) > max(0, n - 1):
        T = refine_graph_global(edges, T, n, ref, solver=solve_homography_n)
        info["global_refined"] = True
    else:
        info["global_refined"] = False
    for i in range(1, n + 1):
        if i in T and np.isfinite(T[i]).all():
            h = T[i]
            homos[i] = h / h[2, 2] if abs(h[2, 2]) > 1e-12 else h
        else:
            info["unreachable"].append(i)
    info["max_hops"] = max(hops.values()) if hops else 0
    # 回路闭合误差：无环时 0；有环时若多路径解不一致则>0，供用户判断是否需全局优化。
    loop_err = 0.0
    for a, b, H_ba in used:
        if a in T and b in T:
            try:
                err = float(np.abs(T[b] - (T[a] @ H_ba)).max())
                if np.isfinite(err):
                    loop_err = max(loop_err, err)
            except Exception:
                pass
    info["loop_error"] = loop_err
    return homos, info


def diagnose_edge_outliers(src_pts, dst_pts, reproj_tol=10.0, drop_ratio=4.0):
    """单条边的坏点诊断：返回真正拖累拟合的点（0-based index），可能 0/1 个。

    "按像素比对、删一个冒下一个"的判据有数学缺陷：DLT 最小二乘下去掉任一点
    都会让其余点共识变小，纯噪声边也会
    被挑出一个标红，形成"删除→换下一个"的无限循环。

    判据：
      1. 全点解 H_full，得全局误差中位数 full_med；若 full_med < reproj_tol
         说明整条边本就自洽（噪声级），直接返回 []，绝不标点。
      2. 逐点剔除后重解 H_i，得剩余点误差中位 drop_med。真坏点被剔除会让
         全局误差骤降，纯噪声只缓降；要求 drop_med < full_med / drop_ratio
         且 drop_med < reproj_tol。
      3. 满足者可能多个，全部返回（不只挑一个），避免"删一个冒一个"。
    H_ManualAlign 与 H_ImageAlign 共用，画板标红与诊断 JSON 逐点一致。
    src/dst 可 array-like，永不抛异常。
    """
    try:
        s = np.asarray(src_pts, dtype=np.float64)
        d = np.asarray(dst_pts, dtype=np.float64)
        if s.ndim != 2 or s.shape[1] != 2 or s.shape != d.shape or len(s) < 5:
            return []
        if not (np.isfinite(s).all() and np.isfinite(d).all()):
            return []

        def reproj_med(sa, da, Hm):
            ph = np.column_stack([sa, np.ones(len(sa))]) @ Hm.T
            den = ph[:, 2:3]
            den = np.where(np.abs(den) < 1e-12, 1e-12, den)
            pred = ph[:, :2] / den
            errs = np.linalg.norm(pred - da, axis=1)
            return float(np.median(errs)) if np.isfinite(errs).all() else float("inf")

        H_full = solve_homography_n(s, d)
        if H_full is None or not np.isfinite(H_full).all():
            return []
        full_med = reproj_med(s, d, H_full)
        # 整条边本就对齐到噪声级：没有坏点，别挑任何点出来。
        if not np.isfinite(full_med) or full_med < reproj_tol:
            return []
        out = []
        for i in range(len(s)):
            keep = [j for j in range(len(s)) if j != i]
            Hk = solve_homography_n(s[keep], d[keep])
            if Hk is None or not np.isfinite(Hk).all():
                continue
            drop_med = reproj_med(s[keep], d[keep], Hk)
            # 真坏点：剔除后误差骤降 drop_ratio 倍，且降到噪声级。
            if (np.isfinite(drop_med) and drop_med < full_med / drop_ratio
                    and drop_med < reproj_tol):
                p1 = np.array([s[i, 0], s[i, 1], 1.0]) @ H_full.T
                held = (float(np.hypot(p1[0] / p1[2] - d[i, 0], p1[1] / p1[2] - d[i, 1]))
                        if abs(p1[2]) > 1e-12 else 0.0)
                out.append({"index": int(i),
                            "src": [round(float(s[i, 0]), 1), round(float(s[i, 1]), 1)],
                            "dst": [round(float(d[i, 0]), 1), round(float(d[i, 1]), 1)],
                            "leave_one_out_error_px": round(held, 1),
                            "consensus_error_px": round(drop_med, 1),
                            "full_error_px": round(full_med, 1)})
        return out
    except Exception:
        return []


def diagnose_graph_edges(edges, homos, sizes, n, scale_tol=2.0, reproj_tol=10.0):
    """逐边 / 累计帧的健康诊断——告诉用户哪条边、哪张图可疑。

    阈值判据：
      1. 尺度各向异性 aniso=max(sv)/min(sv)-1 的"正常值"是 0.3–1.0 而非≈0：
         广角相机纯旋转 20–30° 的教科书全景 aniso 就有 0.45–0.94。
         scale_tol 取 2.0，只在远超物理可能时（>3 倍拉伸）才预警，
         且不再据此逐点标记。
      2. 抓坏点唯一可靠的是留一法重投影：逐点去掉后用其余点解 H，看被留点
         误差。点自洽的边，被留点误差仅几个 px；点位冲突的边，被留点误差
         达几十上百 px。reproj_tol 只标离群点，不标正常点。

      消失线穿图（四角 w 变号）是独立硬指标， panorama 中消失线距 < 图宽即
      极可疑（广角纯旋转 80° 也有 0.6×图宽），穿图必然病态。
      累计帧用最终 H_i->ref 同样检查，抓链式累积把消失线拉进画面的帧。

    sizes 为按图序号（1-based）索引的 [(h,w)..]，长度>=n。返回 dict，绝不抛。
    """
    result = {"edges": [], "suspect_points": [], "unhealthy_edges": [],
              "unhealthy_frames": [], "hint": ""}

    def corners(h, w):
        return np.array([[0.0, 0.0], [float(w), 0.0],
                         [float(w), float(h)], [0.0, float(h)]], dtype=np.float64)

    def size_of(idx):
        if 0 <= idx - 1 < len(sizes):
            return sizes[idx - 1]
        return sizes[0] if sizes else (4032, 4032)

    def geometry(H, h, w):
        """返回 (aniso, vanish_dist, inside)。aniso=max(sv)/min(sv)-1。"""
        M = np.asarray(H, dtype=np.float64)
        if M.shape != (3, 3) or not np.isfinite(M).all():
            return None, None, None
        denom = M[2, 2]
        if abs(denom) < 1e-12:
            return None, None, None
        Hn = M / denom
        try:
            sv = np.linalg.svd(Hn[:2, :2], compute_uv=False)
        except np.linalg.LinAlgError:
            return None, None, None
        aniso = float(sv[0] / sv[1] - 1.0) if sv[1] > 1e-12 else float("inf")
        gx, gy = Hn[2, 0], Hn[2, 1]
        nm = float(np.hypot(gx, gy))
        vdist = 1.0 / nm if nm > 1e-12 else float("inf")
        c = corners(h, w)
        z = c[:, 0] * M[2, 0] + c[:, 1] * M[2, 1] + M[2, 2]
        inside = bool(np.isfinite(z).all() and (z > 0).any() and (z < 0).any())
        return aniso, vdist, inside

    try:
        for a, b, src, dst in edges or []:
            H = solve_homography_n(src, dst)
            hb, wb = size_of(b)
            e = {"a": int(a), "b": int(b), "points": int(len(src)),
                 "scale_aniso": None, "vanish_dist_px": None,
                 "vanishing_inside": False}
            if H is None or not np.isfinite(H).all():
                e["solve_failed"] = True
                result["edges"].append(e)
                result["unhealthy_edges"].append({"a": int(a), "b": int(b),
                                                  "reason": "solve_failed"})
                continue
            aniso, vdist, inside = geometry(H, hb, wb)
            e["scale_aniso"] = round(aniso, 3) if aniso is not None and np.isfinite(aniso) else None
            e["vanish_dist_px"] = round(vdist, 1) if vdist is not None and np.isfinite(vdist) else None
            e["vanishing_inside"] = bool(inside)
            reason = None
            if inside:
                reason = "vanishing_line_inside"
            elif aniso is not None and aniso > scale_tol:
                # aniso 正常区 0.3–1.0（广角纯旋转），仅 >2.0 才真超物理。
                reason = "scale_distortion"

            # 坏点诊断（新判据）：整条边全局误差超阈值，且剔除该点后误差骤降
            # drop_ratio 倍到噪声级才标，避免误标纯噪声边。
            # 可能返回多个真坏点，全部列出。
            for sus in diagnose_edge_outliers(src, dst, reproj_tol):
                best_i = sus["index"]
                # index 保留 0-based 供程序定位；display_no 用 1-based，与画板列表
                # 序号从 1 开始，与界面显示一致。
                result["suspect_points"].append({
                    "edge": "%d-%d" % (a, b), "index": best_i,
                    "display_no": best_i + 1,
                    "src": sus["src"], "dst": sus["dst"],
                    "leave_one_out_error_px": sus["leave_one_out_error_px"],
                    "consensus_error_px": sus["consensus_error_px"],
                    "full_error_px": sus["full_error_px"],
                    "suggest": "剔除第 %d 对后全边误差从 %.0fpx 骤降到 %.0fpx——"
                               "此对是拖累拟合的真离群点，优先重打；若自查无误则"
                               "可能是视差/大平移导致平面单应不适用"
                               % (best_i + 1, sus["full_error_px"],
                                  sus["consensus_error_px"])})

            if reason:
                bad = {"a": int(a), "b": int(b), "reason": reason,
                       "scale_aniso": e["scale_aniso"],
                       "vanish_dist_px": e["vanish_dist_px"]}
                result["unhealthy_edges"].append(bad)
            result["edges"].append(e)

        for i in range(1, int(n) + 1):
            if i not in homos:
                continue
            hi, wi = size_of(i)
            aniso, vdist, inside = geometry(homos[i], hi, wi)
            # 消失线穿图 = 硬病态；vdist 小于图宽 = 极可疑（广角纯旋转 80° 也有 0.6×）；
            # aniso>2 才是真超物理拉伸。
            vbad = vdist is not None and np.isfinite(vdist) and vdist < min(hi, wi)
            # 平移爆炸：累计单应归一化后 |tx|/|ty| 远超图尺寸——这是纯旋转/平面
            # 单应都不该出现的，链式连乘把小误差放大所致，正是画布撑爆的直接来源。
            # 旧判据只看消失线/尺度，会漏掉这类帧（如 tx=-2.4 万而图宽仅 4032）。
            tx = ty = 0.0
            tbad = False
            try:
                Hn = np.asarray(homos[i], dtype=np.float64)
                if abs(Hn[2, 2]) > 1e-12:
                    Hn = Hn / Hn[2, 2]
                    tx, ty = float(Hn[0, 2]), float(Hn[1, 2])
                    diag = float(np.hypot(hi, wi))
                    tbad = np.isfinite(tx) and np.isfinite(ty) and max(abs(tx), abs(ty)) > 2.0 * diag
            except Exception:
                pass
            if inside or vbad or tbad or (aniso is not None and aniso > scale_tol):
                result["unhealthy_frames"].append({
                    "frame": int(i), "vanishing_inside": bool(inside),
                    "translation_explosion": bool(tbad),
                    "translation_px": [round(tx, 1), round(ty, 1)],
                    "scale_aniso": round(aniso, 3) if aniso is not None and np.isfinite(aniso) else None,
                    "vanishing_dist_px": round(vdist, 1) if vdist is not None and np.isfinite(vdist) else None})
    except Exception:
        pass

    # hint 优先级：坏点（可操作）> 穿图帧（说明是几何/视角问题）> 边病态。
    if result["suspect_points"]:
        by_edge = {}
        for s in result["suspect_points"]:
            by_edge.setdefault(s["edge"], []).append(s["index"])
        parts = ["%s 边第 %s 对" % (e, ",".join(str(i + 1) for i in idxs))
                 for e, idxs in by_edge.items()]
        result["hint"] = ("离群点：" + "；".join(parts) +
                          "。这些点去掉后其余点即可精确对齐，优先重打（但重打未必能出大图——"
                          "若消失线仍穿图，说明是场景视差/大平移，平面单应本身不适用）")
    elif result["unhealthy_frames"]:
        frames = ",".join(str(x["frame"]) for x in result["unhealthy_frames"])
        inside_f = [str(x["frame"]) for x in result["unhealthy_frames"]
                    if x.get("vanishing_inside")]
        trans_f = [str(x["frame"]) for x in result["unhealthy_frames"]
                   if x.get("translation_explosion")]
        causes = []
        if inside_f:
            causes.append("帧 %s 消失线穿入画内" % ",".join(inside_f))
        if trans_f:
            causes.append("帧 %s 平移爆炸(累计单应被连乘放大)" % ",".join(trans_f))
        tail = ("；元凶：" + "、".join(causes)) if causes else ""
        result["hint"] = ("帧 %s 的累计单应可疑（消失线逼近画面/尺度失真/平移爆炸）%s。"
                          "换参考帧无法消除；原地旋转请换 spherical 模式，"
                          "相机有平移则属视差/大平移，平面单应本身不适用" % (frames, tail))
    elif result["unhealthy_edges"]:
        es = ",".join("%d-%d" % (x["a"], x["b"]) for x in result["unhealthy_edges"])
        result["hint"] = "边 %s 尺度严重失真（>3 倍拉伸），建议核对这些边的同名点" % es
    else:
        result["hint"] = "所有边健康"
    return result
