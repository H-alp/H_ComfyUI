"""H_Painter 像素笔迹层 —— 把前端画板笔迹合成进 image 与 MASK。

与 sketch_engine.py 的分工：
  sketch_engine : 结构化标注（框/圆/自由/箭头/文字）—— 渲染标注图 + prompt + marks mask（旧行为）
  sketch_mask   : 像素笔迹层（画笔/橡皮擦/硬度/涂抹大小）—— RGBA 彩色笔迹 + 模糊 + 补洞 + 合成

数据契约（前端 hxd_sketch_canvas.js 写入 SketchState.paint）：
  {
    "rgb": "data:image/png;base64,....",  # RGBA PNG：透明底 + 彩色笔迹（alpha 含硬度羽化）
    "mask": "data:image/png;base64,....",  # 旧字段兼容：黑底白笔迹灰度（新前端不再写，老工作流仍有）
    "blur": 0,                              # 模糊半径 px：同时作用于 RGB 笔迹与蒙版
    "fillHoles": false,                     # 是否补洞（只作用于蒙版）
    "source": "union"                       # 兼容字段：固定 union（标注 mask ∪ 笔迹 mask）
  }

铁律：
  - paint 缺失 / 坏数据一律吞掉退回旧路径，绝不抛异常（抛了被 1.59 验证层吞成 NaN → 全图重跑）。
  - 一切输入（base64、blur、fillHoles）不可信，尺寸/值域全部门禁。
  - 模糊全链路统一走 _blur_float（float32 高斯，RGB 与 mask 同一实现）：
    RGB 在 premultiplied 空间模糊后除 alpha 还原真实色（避免透明区黑边）；
    补洞填充笔迹围成的封闭区域（不计大小），RGB 与 mask 同形同步填，防黑斑。
"""
import base64
import io

import numpy as np
from PIL import Image

from .sketch_engine import build_mask

# 补洞用本文件内的 _fill_enclosed（填掉笔迹封闭区，不计大小）。
# 刻意不复用 inpaint_geom.fill_holes —— 后者只填 ≤0.5% 小瑕疵、保留大洞，
# 那是 inpaint 裁剪恢复防遮罩塌陷的策略，与画板「画个圈就填满」语义冲突。

# 输入上限：4K RGBA PNG 远小于此；防止恶意/误贴的超大 base64 拖垮执行。
MAX_B64_CHARS = 32 * 1024 * 1024
MAX_SIDE = 8192
SOURCES = ("union", "paint", "marks")


def _num(v, default=0.0):
    if isinstance(v, bool):
        return default
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    return f if np.isfinite(f) else default


def _decode_raw(data_url):
    """data URL / 裸 base64 -> uint8 RGBA 数组。失败返回 None，绝不抛异常。"""
    if not isinstance(data_url, str) or not data_url or len(data_url) > MAX_B64_CHARS:
        return None
    try:
        raw = data_url
        if raw.startswith("data:"):
            comma = raw.find(",")
            if comma < 0:
                return None
            raw = raw[comma + 1:]
        blob = base64.b64decode(raw, validate=False)
        with Image.open(io.BytesIO(blob)) as im:
            rgba = np.asarray(im.convert("RGBA"), dtype=np.uint8)
        return rgba
    except Exception:
        return None


def _rgba_at_size(data_url, width, height):
    """解码并缩放 RGBA 到 (H,W)；失败 None。"""
    rgba = _decode_raw(data_url)
    if rgba is None:
        return None
    try:
        if rgba.shape[1] != width or rgba.shape[0] != height:
            im = Image.fromarray(rgba, "RGBA").resize((width, height), Image.LANCZOS)
            rgba = np.asarray(im, dtype=np.uint8)
        return rgba.astype(np.float32) / 255.0
    except Exception:
        return None


def parse_paint(paint):
    """paint 子 dict -> 规范化配置；缺失/坏值返回 None（=走旧路径），绝不抛异常。"""
    if not isinstance(paint, dict):
        return None
    rgb = paint.get("rgb")
    mask = paint.get("mask")
    has_rgb = isinstance(rgb, str) and bool(rgb)
    data = rgb if has_rgb else (mask if isinstance(mask, str) and mask else None)
    if not data or len(data) > MAX_B64_CHARS:
        return None
    # source 固定 union（画了就输出遮罩）；旧 state 里存过 paint/marks 的也按 union 处理。
    return {
        "data": data,
        "has_rgb": has_rgb,
        "blur": max(0.0, min(64.0, _num(paint.get("blur"), 0.0))),
        "fill_holes": paint.get("fillHoles") is True,
    }


def decode_rgba_layer(data_url, width, height):
    """base64 PNG -> (H,W,4) float32 0..1 RGBA。尺寸不符按比例缩放。失败 None。"""
    width, height = int(width), int(height)
    if width <= 0 or height <= 0 or width > MAX_SIDE or height > MAX_SIDE:
        return None
    return _rgba_at_size(data_url, width, height)


def decode_paint_mask(data_url, width, height):
    """旧接口：base64 灰度 PNG -> (H,W) float32 0..1 笔迹灰度。失败 None。

    老前端写「黑底白笔迹」灰度图：取 RGB 灰度。新前端写彩色 RGBA（有 rgb 字段，
    不走这里）；若只有 mask 字段却是透明底彩色，则取 alpha*gray 兜底。
    """
    width, height = int(width), int(height)
    if width <= 0 or height <= 0 or width > MAX_SIDE or height > MAX_SIDE:
        return None
    rgba = _rgba_at_size(data_url, width, height)
    if rgba is None:
        return None
    try:
        rgb = rgba[..., :3]
        a = rgba[..., 3]
        gray = rgb.mean(axis=2)
        # alpha 恒 1（不透明灰度图）-> 取灰度；否则彩色透明层取 alpha*gray
        opaque = bool(np.all(a > 0.99))
        return gray if opaque else (a * gray).astype(np.float32)
    except Exception:
        return None


def _blur_float(ch, px):
    """单通道 float32 高斯模糊（scipy 优先，纯 numpy 可分离卷积兜底）。

    RGB 笔迹（premultiplied 后除 alpha 还原）与所有 MASK 羽化共用此内核，
    保证 mask 与 rgb 的模糊算法、边界与精度完全一致。
    """
    px = float(px)
    if px <= 0:
        return ch
    ch = np.asarray(ch, dtype=np.float32)
    try:
        from scipy import ndimage as _nd
        return np.asarray(_nd.gaussian_filter(ch, sigma=px, mode="reflect"), dtype=np.float32)
    except Exception:
        pass
    # 与 scipy.gaussian_filter 默认 truncate=4.0 同核宽，保证兜底与 scipy 数值一致
    radius = max(1, int(round(px * 4)))
    x = np.arange(-radius, radius + 1, dtype=np.float32)
    k = np.exp(-(x * x) / (2.0 * px * px))
    k /= k.sum()
    # pad 不能超过对应边长 - 1，小图 + 大 blur 时按边长钳制核半径，避免 padding 抛错
    rx = min(radius, max(0, ch.shape[1] - 1))
    ry = min(radius, max(0, ch.shape[0] - 1))
    kx = k[radius - rx:radius + rx + 1] if rx else np.ones(1, dtype=np.float32)
    ky = k[radius - ry:radius + ry + 1] if ry else np.ones(1, dtype=np.float32)
    kx /= kx.sum()
    ky /= ky.sum()
    # numpy symmetric 与 scipy mode="reflect" 边界语义一致（边界像素重复）
    p = np.pad(ch, ((0, 0), (rx, rx)), mode="symmetric")
    tmp = np.zeros_like(ch)
    for i, w in enumerate(kx):
        tmp += w * p[:, i:i + ch.shape[1]]
    p2 = np.pad(tmp, ((ry, ry), (0, 0)), mode="symmetric")
    out = np.zeros_like(ch)
    for i, w in enumerate(ky):
        out += w * p2[i:i + ch.shape[0], :]
    return out


def _blur_channel(ch, px):
    """单通道 0..1 float 高斯模糊：与 RGB 笔迹共用 _blur_float，全链路一致。失败原样返回。"""
    try:
        return _blur_float(np.clip(ch, 0.0, 1.0), px)
    except Exception:
        return ch


def prepare_rgba(layer, blur):
    """premultiplied 高斯模糊后先除 alpha 还原真实 RGB，再交给补洞：避免透明区黑边。

    先在 premultiplied 空间用 float32 模糊 RGB 与 alpha，再 unpremultiply（premul / a2），
    这样「除一下」不丢精度；补洞在之后执行，拿到的已是真实笔迹色而非透明黑。
    layer (H,W,4) float 0..1 -> 同形状 float 0..1。
    """
    if layer is None:
        return None
    out = np.array(layer, dtype=np.float32, copy=True)
    blur = max(0.0, min(64.0, _num(blur, 0.0)))
    if blur <= 0:
        return out
    a = np.clip(out[..., 3:4], 0.0, 1.0)
    premul = np.clip(out[..., :3], 0.0, 1.0) * a
    for c in range(3):
        premul[..., c] = _blur_float(premul[..., c], blur)
    a2 = np.clip(_blur_float(a[..., 0], blur), 0.0, 1.0)
    denom = np.maximum(a2, 1e-4)[..., None]
    out[..., :3] = np.clip(premul / denom, 0.0, 1.0)
    out[..., 3] = a2
    return out


def _fill_enclosed(m_bool):
    """填充笔迹围成的【封闭区域】——不计大小（画板补洞语义）。

    与 inpaint_geom.fill_holes 的区别：后者只填 ≤0.5% 面积的小瑕疵、刻意保留大洞
    （inpaint 裁剪恢复避免遮罩塌陷）；画板里用户主动画一个圈就是想填掉整块封闭区，
    因此这里必须填满所有封闭孔洞，不能套用 inpaint 的小洞策略。
    只填完全不与边界连通的孔洞——开口区域（没画完整的圈）保持不填。

    输入 bool(H,W)，输出 bool(H,W)。scipy 可用时用 binary_fill_holes；否则纯 numpy
    从边界洪泛标记外部，取反即封闭区（无 scipy 兜底，结果与 scipy 等价）。
    """
    H, W = m_bool.shape
    if not m_bool.any():
        return m_bool
    # 尝试 scipy 完整填充（binary_fill_holes 天然只填不与边界连通的内部孔）
    try:
        from scipy import ndimage as _nd
        return np.asarray(_nd.binary_fill_holes(m_bool), dtype=bool)
    except Exception:
        pass
    # 纯 numpy 兜底：4 邻接洪泛从四边出发标记「外部」，封闭区 = ~外部 & ~笔迹
    outside = np.zeros((H, W), dtype=bool)
    from collections import deque
    q = deque()
    for x in range(W):
        if not m_bool[0, x]: outside[0, x] = True; q.append((0, x))
        if H > 1 and not m_bool[H - 1, x]: outside[H - 1, x] = True; q.append((H - 1, x))
    for y in range(H):
        if not m_bool[y, 0]: outside[y, 0] = True; q.append((y, 0))
        if W > 1 and not m_bool[y, W - 1]: outside[y, W - 1] = True; q.append((y, W - 1))
    while q:
        y, x = q.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < H and 0 <= nx < W and not m_bool[ny, nx] and not outside[ny, nx]:
                outside[ny, nx] = True
                q.append((ny, nx))
    # outside 是从边界洪泛到的背景；其余（笔迹 + 完全封闭的洞）都要保留，
    # 与 scipy binary_fill_holes 的返回语义一致（含笔迹本体，added 才有正值）。
    return ~outside


def _hole_fill_map(painted, cfg, raw=None):
    """补洞：返回 (补洞后 alpha, 封闭区 bool 掩码【含笔迹本体】)。

    与旧实现「只填 added = filled & ~binary」的区别：整个封闭区（含边界笔迹与
    内部已有线条）都必须被统一覆盖，否则补洞后仍在轮廓处残留一圈深色/白边，
    羽化施加在【整个封闭区】上而非单独 added，
    洞内与笔迹交界不会出现「洞比笔迹亮」的暗环。

    raw 为未模糊的原始笔迹 alpha：闭合判定必须基于 raw 且用低阈值，否则模糊羽化
    会把细笔迹中心 alpha 压到 0.5 以下，binary 断裂/消失导致补洞失效、留下黑边。
    """
    # painted 常是 RGBA 第 4 通道的 strides=4 非连续视图；scipy binary_fill_holes
    # 对非连续 bool 视图在这些 stride 上写回会踩到源数组，造成「单测填了、合成没填」
    # 的幽灵结果。强制连续副本彻底断开别名。
    src = np.ascontiguousarray(painted, dtype=np.float32)
    empty = np.zeros(src.shape, dtype=bool)
    if not cfg.get("fill_holes"):
        return src, empty
    try:
        seed = np.ascontiguousarray(raw if raw is not None else src, dtype=np.float32)
        binary = seed > 0.02  # 原始笔迹只要存在就算闭合边界，不受羽化压低影响
        filled = _fill_enclosed(binary)
        if not filled.any():
            return src, empty
        feather = cfg.get("blur", 0) if cfg.get("blur", 0) > 0 else 1.0
        soft = _blur_float(filled.astype(np.float32), feather)
        peak = float(soft.max())
        if peak > 0:
            # 归一化保证洞心与笔迹主体实心 1，同时保留外边缘羽化过渡
            soft = np.clip(soft / peak, 0.0, 1.0)
        return np.maximum(src, soft), filled
    except Exception:
        pass
    return src, empty


def _apply_fill_holes(painted, cfg, raw=None):
    """兼容包装：只返回补洞后 alpha（RGB 合成与 mask 派生同形同步）。"""
    a_plane, _ = _hole_fill_map(painted, cfg, raw)
    return a_plane


def _dominant_color(rgb, solid):
    """从不透明笔迹像素取主色（16 级量化众数桶内均值），避免多色笔迹平均成灰。"""
    if not solid.any():
        return np.ones(3, dtype=np.float32)
    cols = rgb[solid]
    keys = np.round(np.clip(cols, 0.0, 1.0) * 15).astype(np.int32)
    packed = keys[..., 0] * 256 + keys[..., 1] * 16 + keys[..., 2]
    vals, counts = np.unique(packed, return_counts=True)
    top = vals[int(np.argmax(counts))]
    return cols[packed == top].mean(axis=0).astype(np.float32)


def apply_rgb_to_image(image_np, cfg, width, height):
    """把 RGBA 笔迹层合成到 (H,W,3) 0..1 图像，返回合成后数组（模糊已作用于 RGB）。

    image_np 为 0..1 float；cfg 来自 parse_paint。无 rgb/坏数据返回原数组（逐位一致）。
    补洞与 mask 派生共用 _apply_fill_holes，保 RGB 与 mask 同形。
    """
    if cfg is None or not cfg["has_rgb"]:
        return image_np
    raw_layer = decode_rgba_layer(cfg["data"], width, height)
    if raw_layer is None:
        return image_np
    raw_a = np.ascontiguousarray(raw_layer[..., 3], dtype=np.float32)
    layer = prepare_rgba(raw_layer, cfg["blur"])
    if layer.shape[:2] != image_np.shape[:2]:
        return image_np
    orig_a = layer[..., 3]
    a_plane, filled = _hole_fill_map(orig_a, cfg, raw=raw_a)
    a_plane = np.clip(a_plane, 0.0, 1.0)
    a = a_plane[..., None]
    rgb = layer[..., :3]
    # 补洞填进来的像素、低 alpha 羽化边缘，以及封闭区内部残留的笔迹线，原本 RGB
    # 未定义（透明黑）或经反除放大量化误差，直接合成会出现黑边/黑斑/内部线条。
    # 用未模糊笔迹的主色（众数桶，抗多色混合发灰）统一覆盖，保证补洞完全覆盖。
    if cfg.get("fill_holes") or cfg.get("blur", 0) > 0:
        solid = raw_a > 0.8
        if not solid.any():
            solid = raw_a > 0.02
        if solid.any():
            main = _dominant_color(raw_layer[..., :3], solid)
            weak = (a_plane > 0.02) & (orig_a < 0.8)
            cover = (weak | filled) if cfg.get("fill_holes") else weak
            if cover.any():
                rgb = rgb.copy()
                rgb[cover] = main
    out = image_np * (1.0 - a) + rgb * a
    return np.clip(np.nan_to_num(out, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)


def _global_fill_holes(mask):
    """全局补洞：把整张蒙版里完全封闭的孔洞填满（含描边闭环与自由画笔闭环）。"""
    try:
        binary = np.ascontiguousarray(mask > 0.02)
        if not binary.any():
            return mask
        filled = _fill_enclosed(binary)
        if not filled.any():
            return mask
        return np.maximum(mask, filled.astype(np.float32))
    except Exception:
        return mask


def build_final_mask(width, height, marks, paint=None, marks_blur=0.0, fill_holes=False,
                     roto_stroke=True):
    """最终 MASK（0..1 float，H×W），与 sketch.py 的 repeat(batch) 对接。

    - paint 缺失 / 坏数据 -> 旧 build_mask（逐位一致）
    - 有 rgb -> 取 RGBA 层 alpha（经模糊羽化）作笔迹 mask
    - 只有旧 mask 字段 -> 取灰度笔迹，另按 blur 单独模糊
    - 补洞只作用于蒙版；source 固定 union（标注 mask ∪ 笔迹 mask）
    - marks_blur>0 -> 矢量标注 MASK（build_mask 的填充区）边缘高斯羽化。
      只改遮罩，render_layers 的彩色标注保持锐利（与出图无关）。
    - fill_holes=True -> 顶层全局补洞：并集后再把完全封闭的孔洞填满
      （仅描边的框/圆/roto 闭环、自由画笔闭环都能被填上）。
    - roto_stroke=False -> roto 只写填充区域，不画描边环与轮廓外扩。
    """
    height, width = int(height), int(width)
    base_mask = np.asarray(build_mask(width, height, marks, roto_stroke=roto_stroke),
                           dtype=np.float32) / 255.0
    marks_blur = max(0.0, min(64.0, _num(marks_blur, 0.0)))
    if marks_blur > 0 and base_mask.any():
        base_mask = _blur_channel(base_mask, marks_blur)
    cfg = parse_paint(paint)
    if cfg is None:
        return _global_fill_holes(base_mask) if fill_holes else base_mask

    raw_painted = None
    if cfg["has_rgb"]:
        layer = decode_rgba_layer(cfg["data"], width, height)
        if layer is None:
            return _global_fill_holes(base_mask) if fill_holes else base_mask
        raw_painted = np.ascontiguousarray(layer[..., 3], dtype=np.float32)
        layer = prepare_rgba(layer, cfg["blur"])  # 模糊已在 RGB 合成时同样施加
        painted = layer[..., 3]
    else:
        painted = decode_paint_mask(cfg["data"], width, height)
        if painted is None:
            return _global_fill_holes(base_mask) if fill_holes else base_mask
        raw_painted = np.ascontiguousarray(painted, dtype=np.float32)
        if cfg["blur"] > 0:
            painted = _blur_channel(painted, cfg["blur"])

    if painted.shape != base_mask.shape:
        return _global_fill_holes(base_mask) if fill_holes else base_mask
    painted = np.clip(np.nan_to_num(painted, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    # 补洞与 RGB 合成共用同一函数：既保留羽化边缘（不再二值化硬切），又保证
    # RGB 与 mask 同形（补洞同时作用于两者，用户不再看到「RGB 与遮罩不同」）。
    # 传入未模糊的 raw_painted 作闭合判定，避免大羽化把细笔迹抹断造成补洞失效。
    painted, _ = _hole_fill_map(painted, cfg, raw=raw_painted)
    out = np.maximum(base_mask, painted)
    return _global_fill_holes(out) if fill_holes else out
