"""二维三次贝塞尔路径内核 —— H_Painter 精修中框/圆/箭头的曲线表示。

mark.curve 契约（归一化 0..1 坐标，与 pts 同空间）：
    {
      "points": [[x, y], ...],                    # 锚点
      "handles": [[[in_x, in_y], [out_x, out_y]] | None, ...],
      "closed": bool,
    }
第 i 段从 points[i] 到 points[(i+1) % n]：
    P1 = handles[i][1] if handles[i] else P0
    P2 = handles[j][0] if handles[j] else P3
无 curve 字段的旧 mark 完全走原渲染分支，保证旧工作流逐位零回归。
曲线只影响几何采样；mark.type 不变，build_prompt 的 "red box"/"red circle"/
"red arrow" 语义完全保留。
"""
import math

KAPPA = 0.5522847498307936
MAX_ANCHORS = 64
MAX_STEPS = 24
FEATHER_MAX = 0.5


def _num(v):
    if isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _pt(p):
    if not isinstance(p, (list, tuple)) or len(p) < 2:
        return None
    x, y = _num(p[0]), _num(p[1])
    if x is None or y is None:
        return None
    return (min(1.0, max(0.0, x)), min(1.0, max(0.0, y)))


def parse_curve(raw):
    """校验并规范化 mark.curve；非法/超限一律返回 None（退回原几何），绝不抛异常。"""
    if not isinstance(raw, dict):
        return None
    pts = raw.get("points")
    if not isinstance(pts, list) or not (2 <= len(pts) <= MAX_ANCHORS):
        return None
    points = [_pt(p) for p in pts]
    if any(p is None for p in points):
        return None
    raw_handles = raw.get("handles")
    if raw_handles is None:
        handles = [None] * len(points)
    elif isinstance(raw_handles, list) and len(raw_handles) == len(points):
        handles = []
        for h in raw_handles:
            if h is None:
                handles.append(None)
            elif isinstance(h, (list, tuple)) and len(h) >= 2:
                a, b = _pt(h[0]), _pt(h[1])
                handles.append(None if (a is None or b is None) else [a, b])
            else:
                return None
    else:
        return None
    out = {"points": points, "handles": handles, "closed": raw.get("closed") is True}
    # feather: 可选逐锚点羽化（占图长边比例 0..0.5）；长度/类型非法整组忽略。
    raw_feather = raw.get("feather")
    if isinstance(raw_feather, (list, tuple)) and len(raw_feather) == len(points):
        feather = []
        ok = True
        for v in raw_feather:
            if v is None:
                feather.append(0.0)
                continue
            f = _num(v)
            if f is None:
                ok = False
                break
            feather.append(max(0.0, min(FEATHER_MAX, f)))
        if ok and any(f > 0 for f in feather):
            out["feather"] = feather
    return out


def curve_feather(curve):
    """逐锚点羽化数组（长度与 points 一致，缺省补 0）。"""
    if not isinstance(curve, dict) or not isinstance(curve.get("points"), list):
        return []
    n = len(curve["points"])
    raw = curve.get("feather") if isinstance(curve.get("feather"), list) else []
    out = []
    for i in range(n):
        v = _num(raw[i]) if i < len(raw) else None
        out.append(0.0 if v is None else max(0.0, min(FEATHER_MAX, v)))
    return out


def has_feather(curve):
    return any(f > 0 for f in curve_feather(curve))


def derive_curve(mark_type, pts):
    """按 mark 类型与两点框推导默认 Bezier：box=4 角直线，ellipse=4 段三次贝塞尔，arrow=直线。"""
    if len(pts) < 2:
        return None
    (ax, ay), (bx, by) = pts[0], pts[1]
    if mark_type == "arrow":
        return {"points": [(ax, ay), (bx, by)], "handles": [None, None], "closed": False}
    x0, x1 = min(ax, bx), max(ax, bx)
    y0, y1 = min(ay, by), max(ay, by)
    if mark_type == "box":
        return {
            "points": [(x0, y0), (x1, y0), (x1, y1), (x0, y1)],
            "handles": [None, None, None, None],
            "closed": True,
        }
    if mark_type == "ellipse":
        cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
        rx, ry = (x1 - x0) / 2.0, (y1 - y0) / 2.0
        kx, ky = rx * KAPPA, ry * KAPPA
        return {
            "points": [(cx, y0), (x1, cy), (cx, y1), (x0, cy)],
            "handles": [
                [(cx - kx, y0), (cx + kx, y0)],
                [(x1, cy - ky), (x1, cy + ky)],
                [(cx + kx, y1), (cx - kx, y1)],
                [(x0, cy + ky), (x0, cy - ky)],
            ],
            "closed": True,
        }
    return None


def sample_bezier(curve, steps=12):
    """把曲线采样成折线（归一化坐标），供前端 Canvas 与后端超采样抗锯齿共用。"""
    curve = parse_curve(curve)
    if not curve:
        return []
    points = curve["points"]
    handles = curve["handles"]
    closed = curve["closed"]
    n = len(points)
    segments = n if closed else n - 1
    steps = max(2, min(MAX_STEPS, int(steps)))
    out = [points[0]]
    for i in range(segments):
        j = (i + 1) % n
        p0 = points[i]
        p3 = points[j]
        h1 = handles[i] if i < len(handles) else None
        h2 = handles[j] if j < len(handles) else None
        p1 = h1[1] if h1 else p0
        p2 = h2[0] if h2 else p3
        for k in range(1, steps + 1):
            t = k / steps
            u = 1.0 - t
            a, b, c, d = u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t
            out.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
                        a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]))
    return out


def sample_bezier_with_feather(curve, steps=12):
    """采样成 [(x, y, f)]（归一化坐标 + 线性插值羽化），与 sample_bezier 采样点一一对应。"""
    curve = parse_curve(curve)
    if not curve:
        return []
    points = curve["points"]
    handles = curve["handles"]
    closed = curve["closed"]
    n = len(points)
    feather = curve_feather(curve)
    segments = n if closed else n - 1
    steps = max(2, min(MAX_STEPS, int(steps)))
    out = [(points[0][0], points[0][1], feather[0])]
    for i in range(segments):
        j = (i + 1) % n
        p0 = points[i]
        p3 = points[j]
        h1 = handles[i] if i < len(handles) else None
        h2 = handles[j] if j < len(handles) else None
        p1 = h1[1] if h1 else p0
        p2 = h2[0] if h2 else p3
        f0, f1 = feather[i], feather[j]
        for k in range(1, steps + 1):
            t = k / steps
            u = 1.0 - t
            a, b, c, d = u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t
            out.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
                        a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
                        f0 + (f1 - f0) * t))
    return out


def curve_geometry(mark, W, H, steps=12):
    """返回 (pixel_polyline, closed)：有合法 curve 走采样，无/坏 curve 返回 None。"""
    curve = parse_curve(mark.get("curve"))
    if not curve:
        return None
    sampled = sample_bezier(curve, steps)
    if len(sampled) < 2:
        return None
    return [(x * W, y * H) for x, y in sampled], curve["closed"]
