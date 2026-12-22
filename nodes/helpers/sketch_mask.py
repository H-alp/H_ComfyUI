"""SketchCanvas / H_Painter 像素笔迹层 —— 把前端画板笔迹合成进 image 与 MASK。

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
  - 模糊用 PIL 对 RGBA 逐通道做 premultiplied 羽化（避免透明区黑边）；
    补洞填充笔迹围成的封闭区域（不计大小），RGB 与 mask 同形同步填，防黑斑。
"""
import base64
import io

import numpy as np
from PIL import Image, ImageFilter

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


def _blur_channel(ch, px):
    """单通道 0..1 float 高斯模糊（PIL，零额外依赖）。失败原样返回。"""
    px = float(px)
    if px <= 0:
        return ch
    try:
        pim = Image.fromarray((np.clip(ch, 0, 1) * 255).astype(np.uint8), "L")
        pim = pim.filter(ImageFilter.GaussianBlur(radius=px))
        return np.asarray(pim, dtype=np.float32) / 255.0
    except Exception:
        return ch


def prepare_rgba(layer, blur):
    """对 RGBA 层做 premultiplied 高斯模糊：RGB 与 alpha 同步羽化，避免透明区黑边。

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
        premul[..., c] = _blur_channel(premul[..., c], blur)
    a2 = np.clip(_blur_channel(a[..., 0], blur), 0.0, 1.0)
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


def _apply_fill_holes(painted, cfg):
    """补洞：填掉笔迹围成的封闭区域，保留原羽化边缘；返回 0..1 float 同形状。

    RGB 合成与 mask 派生共用本函数，确保两者形状/边缘完全一致——否则补洞后
    mask 填了洞而 RGB 没填，用户看到「RGB 结果与输出遮罩不同」。
    """
    if not cfg.get("fill_holes"):
        return painted
    try:
        # painted 常是 RGBA 第 4 通道的 strides=4 非连续视图；scipy binary_fill_holes
        # 对非连续 bool 视图在这些 stride 上写回会踩到源数组，造成「单测填了、合成没填」
        # 的幽灵结果。强制连续副本彻底断开别名。
        src = np.ascontiguousarray(painted, dtype=np.float32)
        binary = src > 0.5
        filled = _fill_enclosed(binary)
        added = filled.astype(np.float32) - binary.astype(np.float32)  # 仅洞内新增像素
        if added.any():
            feather = cfg.get("blur", 0) if cfg.get("blur", 0) > 0 else 1.0
            added_soft = _blur_channel(np.clip(added, 0, 1), feather)
            return np.maximum(src, added_soft)
    except Exception:
        pass
    return painted


def apply_rgb_to_image(image_np, cfg, width, height):
    """把 RGBA 笔迹层合成到 (H,W,3) 0..1 图像，返回合成后数组（模糊已作用于 RGB）。

    image_np 为 0..1 float；cfg 来自 parse_paint。无 rgb/坏数据返回原数组（逐位一致）。
    补洞与 mask 派生共用 _apply_fill_holes，保 RGB 与 mask 同形。
    """
    if cfg is None or not cfg["has_rgb"]:
        return image_np
    layer = decode_rgba_layer(cfg["data"], width, height)
    if layer is None:
        return image_np
    layer = prepare_rgba(layer, cfg["blur"])
    if layer.shape[:2] != image_np.shape[:2]:
        return image_np
    orig_a = layer[..., 3]
    a_plane = np.clip(_apply_fill_holes(orig_a, cfg), 0.0, 1.0)
    a = a_plane[..., None]
    rgb = layer[..., :3]
    # 补洞填进来的像素原本 alpha≈0、RGB 未定义（透明黑），直接合成会得到黑斑。
    # 用不透明笔迹像素的加权平均色（主色）填充这些洞，保持笔画颜色一致。
    if cfg.get("fill_holes") and a_plane is not orig_a:
        solid = orig_a > 0.8
        if solid.any():
            main = np.mean(rgb[solid], axis=0)
            hole = (a_plane > 0.05) & (orig_a < 0.05)
            if hole.any():
                rgb = rgb.copy()
                rgb[hole] = main
    out = image_np * (1.0 - a) + rgb * a
    return np.clip(np.nan_to_num(out, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)


def build_final_mask(width, height, marks, paint=None, marks_blur=0.0):
    """最终 MASK（0..1 float，H×W），与 sketch.py 的 repeat(batch) 对接。

    - paint 缺失 / 坏数据 -> 旧 build_mask（逐位一致）
    - 有 rgb -> 取 RGBA 层 alpha（经模糊羽化）作笔迹 mask
    - 只有旧 mask 字段 -> 取灰度笔迹，另按 blur 单独模糊
    - 补洞只作用于蒙版；source 固定 union（标注 mask ∪ 笔迹 mask）
    - marks_blur>0 -> 矢量标注 MASK（build_mask 的填充区）边缘高斯羽化。
      只改遮罩，render_layers 的彩色标注保持锐利（与出图无关）。
    """
    height, width = int(height), int(width)
    base_mask = np.asarray(build_mask(width, height, marks), dtype=np.float32) / 255.0
    marks_blur = max(0.0, min(64.0, _num(marks_blur, 0.0)))
    if marks_blur > 0 and base_mask.any():
        base_mask = _blur_channel(base_mask, marks_blur)
    cfg = parse_paint(paint)
    if cfg is None:
        return base_mask

    if cfg["has_rgb"]:
        layer = decode_rgba_layer(cfg["data"], width, height)
        if layer is None:
            return base_mask
        layer = prepare_rgba(layer, cfg["blur"])  # 模糊已在 RGB 合成时同样施加
        painted = layer[..., 3]
    else:
        painted = decode_paint_mask(cfg["data"], width, height)
        if painted is None:
            return base_mask
        if cfg["blur"] > 0:
            painted = _blur_channel(painted, cfg["blur"])

    if painted.shape != base_mask.shape:
        return base_mask
    painted = np.clip(np.nan_to_num(painted, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    # 补洞与 RGB 合成共用同一函数：既保留羽化边缘（不再二值化硬切），又保证
    # RGB 与 mask 同形（补洞同时作用于两者，用户不再看到「RGB 与遮罩不同」）。
    painted = _apply_fill_holes(painted, cfg)
    return np.maximum(base_mask, painted)
