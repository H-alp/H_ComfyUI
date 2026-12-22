"""Pixaroma 节点共用的缩放引擎。

是 Load Image Pixaroma 与 Image Resize Pixaroma 缩放算法的唯一真源。作用于 PIL 图像和普通状态字典，与框架无关。JS 镜像在 js/shared/resize_panel.mjs（previewResize）——两处必须同步改动。"""

import json
import math
from typing import Tuple

from PIL import Image

# Pillow names 16-bit greyscale inconsistently (I;16 / I;16B / I;16L / I;16N).
# .convert("RGB") CLAMPS samples above 255 instead of scaling, so loaders must
# scale by 257 (65535/257=255) FIRST.
# The call site MUST be `frame.convert("I").point(...)`, NOT `frame.point(...)`:
# Pillow routes a callable through point_transform only for I / I;16 / F; other
# modes hit a 256-entry LUT that rejects >8 bits (bare .point() raises on I;16B,
# which a big-endian 16-bit TIFF really loads as). Do NOT "fix" with
# .convert("I;16") - that is silently all-black on I;16B. Only .convert("I") is
# correct: no-op on I;16, byte-identical elsewhere.
_I16_MODES = ("I;16", "I;16B", "I;16L", "I;16N")


def normalize_bit_depth(img):
    """在任何 .convert() 之前，把 16/32 位图像缩放进 8 位范围。

    上面各条解释了原因；这里把该规则做成一个可调用函数，供一次性打开整张图、而非逐帧迭代的调用点使用。帧循环里的加载器仍保留内联的 `if frame.mode == "I": ... elif ...` 写法，因为它紧挨 exif_transpose；其它调用点使用本函数。

    对任何 8 位模式都原样返回图像，因此可安全用于任意输入，在本来就正确的路径上完全是空操作。"""
    if img.mode == "I":
        return img.point(lambda px: px * (1 / 255))
    if img.mode in _I16_MODES:
        return img.convert("I").point(lambda px: px * (1 / 257))
    return img

# Resize-related defaults shared by both nodes. Each node owns its own
# DEFAULT_STATE that spreads these in (Image Resize adds preview_open + cached
# dims; Load Image keeps its own copy with version/etc).
RESIZE_DEFAULTS = {
    "mode": "off",
    "max_mp": 1.0,
    "longest_side": 1024,
    "scale_factor": 1.0,
    "fit_w": 1024, "fit_h": 1024,
    "cover_w": 1024, "cover_h": 1024,
    "ratio_preset": "1:1",
    "ratio_w": 1, "ratio_h": 1,
    "ratio_action": "crop",
    "pad_color": "#000000",
    "pad_top": 0, "pad_bottom": 0, "pad_left": 0, "pad_right": 0,
    "crop_anchor": "center",
    "crop_scale": True,
    "snap": 0,
    "resample": "auto",
    "allow_upscale": True,
}


def parse_resize_state(state_json: str, defaults: dict) -> dict:
    """解析隐藏状态的 JSON 字符串，把已知键合并到 `defaults` 之上。任何错误都回退为 `defaults` 的副本（子图 / 部分提示词场景，见 CLAUDE.md Vue Compat #9）。"""
    if not state_json:
        return dict(defaults)
    try:
        parsed = json.loads(state_json)
        merged = dict(defaults)
        merged.update({k: v for k, v in parsed.items() if k in defaults})
        return merged
    except Exception:
        return dict(defaults)


# ── Helpers ─────────────────────────────────────────────────────────────────


def _hex_to_rgb(hex_str: str) -> Tuple[int, int, int]:
    """把 '#RRGGBB' 或 '#RGB' 解析为 (R, G, B) 整数元组。格式非法时回退为黑色。"""
    s = (hex_str or "").lstrip("#")
    try:
        if len(s) == 3:
            return tuple(int(c * 2, 16) for c in s)  # type: ignore[return-value]
        if len(s) == 6:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except Exception:
        pass
    return (0, 0, 0)


def _pick_resample(mode: str, factor: float):
    """把 state.resample 与算出的缩放系数映射为 PIL 重采样常量。Auto：缩小时用 Lanczos，放大或相等时用 Bilinear。"""
    table = {
        "nearest": Image.NEAREST,
        "bilinear": Image.BILINEAR,
        "bicubic": Image.BICUBIC,
        "lanczos": Image.LANCZOS,
    }
    if mode in table:
        return table[mode]
    return Image.LANCZOS if factor < 1.0 else Image.BILINEAR


def _clamp_dims(w: int, h: int) -> Tuple[int, int]:
    """缩放后的最终安全钳制。下限 8（避免极端吸附取整产生 0 像素图），上限 16384（防止 OOM 崩溃）。"""
    return (max(8, min(int(w), 16384)), max(8, min(int(h), 16384)))


def _round_half_up(x: float) -> int:
    """与 JS 对齐的取整（0.5 一律向上）。Python 内置 round() 用银行家舍入（round half to even），例如 round(62.5) 返回 62 而非 63；JS Math.round 把 0.5 朝 +∞ 取整。在 factor*dim 计算里用本函数，可让画布预览（JS）与工作流实际输出（Python）在恰好 .5 的边界上保持一致。"""
    return int(math.floor(x + 0.5))


def _apply_snap(w: int, h: int, snap: int) -> Tuple[int, int]:
    """把每个尺寸向下取整到 snap 的倍数（0 = 关闭）。用 FLOOR 而非四舍五入，确保吸附步长不会把尺寸推过有上限模式（max_mp、longest_side、fit_inside）的上限。若用四舍五入，snap=64 作用于 1024² 源图且 max 1MP 时，1000 会被进位到 1024，产出 1.05MP、违背"Max"承诺。"""
    if not snap or snap <= 0:
        return (w, h)
    return (max(8, (int(w) // snap) * snap), max(8, (int(h) // snap) * snap))


def _anchor_offsets(anchor, outer_w, inner_w, outer_h, inner_h):
    """按 9 位置锚点字符串（'top-left'、'top'、'center'、'bottom-right' 等）把内框放进外框时的左上角偏移。'left'/'right' 决定 X，'top'/'bottom' 决定 Y；缺失的轴居中。"""
    a = (anchor or "center").lower()
    if "left" in a:
        x = 0
    elif "right" in a:
        x = outer_w - inner_w
    else:
        x = (outer_w - inner_w) // 2
    if "top" in a:
        y = 0
    elif "bottom" in a:
        y = outer_h - inner_h
    else:
        y = (outer_h - inner_h) // 2
    return max(0, x), max(0, y)


# ── Per-mode resize functions ────────────────────────────────────────────────


def _resize_frame(
    pil_rgb: Image.Image,
    pil_mask: Image.Image,
    state: dict,
    orig_w: int,
    orig_h: int,
) -> Tuple[Image.Image, Image.Image, int, int]:
    """按 state['mode'] 对 (pil_rgb, pil_mask) 缩放。返回缩放后的 PIL 图像与最终 (W, H)。pil_mask 始终用 NEAREST 缩放以保留硬边缘；pil_rgb 用 state['resample'] 选择器。"""

    mode = state.get("mode", "off")

    # Each mode function is responsible for producing (pil_rgb, pil_mask, w, h)
    # already snapped + clamped. Off is the passthrough baseline.
    dispatch = {
        "off": _apply_off,
        "max_mp": _apply_max_mp,
        "longest_side": _apply_longest_side,
        "scale_factor": _apply_scale_factor,
        "fit_inside": _apply_fit_inside,
        "cover": _apply_cover,
        "match_ratio": _apply_match_ratio,
        "pad": _apply_pad,
    }
    fn = dispatch.get(mode, _apply_off)
    return fn(pil_rgb, pil_mask, state, orig_w, orig_h)


def _apply_off(pil_rgb, pil_mask, state, orig_w, orig_h):
    # Even Off honors snap, so the user can use Snap alone as a rounding mode.
    w, h = _apply_snap(orig_w, orig_h, state.get("snap", 0))
    w, h = _clamp_dims(w, h)
    if (w, h) == (orig_w, orig_h):
        return pil_rgb, pil_mask, w, h
    factor = w / orig_w
    resample = _pick_resample(state.get("resample", "auto"), factor)
    return (
        pil_rgb.resize((w, h), resample),
        pil_mask.resize((w, h), Image.NEAREST),
        w, h,
    )


def _apply_max_mp(pil_rgb, pil_mask, state, orig_w, orig_h):
    target = float(state.get("max_mp", 1.0))
    target = max(0.01, min(target, 64.0))  # sanity bounds
    # ComfyUI binary-MP convention: 1 MP = 1024*1024 = 1,048,576 pixels,
    # NOT 1,000,000 (SI MP). Matches native ImageScaleToTotalPixels so a
    # 1024² source at 1 MP passes through unchanged (factor=1.0), keeping
    # latent dimensions on 1024-friendly multiples for SDXL/Flux/etc.
    target_px = target * 1024.0 * 1024.0
    current_px = float(orig_w * orig_h)

    factor = math.sqrt(target_px / current_px) if current_px > 0 else 1.0
    if not state.get("allow_upscale", False):
        factor = min(factor, 1.0)
    factor = min(factor, 8.0)  # sanity ceiling

    new_w = _round_half_up(orig_w * factor)
    new_h = _round_half_up(orig_h * factor)
    new_w, new_h = _apply_snap(new_w, new_h, state.get("snap", 0))
    new_w, new_h = _clamp_dims(new_w, new_h)

    if (new_w, new_h) == (orig_w, orig_h):
        return pil_rgb, pil_mask, new_w, new_h
    resample = _pick_resample(state.get("resample", "auto"), factor)
    return (
        pil_rgb.resize((new_w, new_h), resample),
        pil_mask.resize((new_w, new_h), Image.NEAREST),
        new_w, new_h,
    )


def _apply_longest_side(pil_rgb, pil_mask, state, orig_w, orig_h):
    target = int(state.get("longest_side", 1024))
    target = max(8, min(target, 16384))
    long_dim = max(orig_w, orig_h)
    factor = target / long_dim if long_dim > 0 else 1.0
    if not state.get("allow_upscale", False):
        factor = min(factor, 1.0)
    factor = min(factor, 8.0)

    new_w = _round_half_up(orig_w * factor)
    new_h = _round_half_up(orig_h * factor)
    new_w, new_h = _apply_snap(new_w, new_h, state.get("snap", 0))
    new_w, new_h = _clamp_dims(new_w, new_h)

    if (new_w, new_h) == (orig_w, orig_h):
        return pil_rgb, pil_mask, new_w, new_h
    resample = _pick_resample(state.get("resample", "auto"), factor)
    return (
        pil_rgb.resize((new_w, new_h), resample),
        pil_mask.resize((new_w, new_h), Image.NEAREST),
        new_w, new_h,
    )


def _apply_scale_factor(pil_rgb, pil_mask, state, orig_w, orig_h):
    factor = float(state.get("scale_factor", 1.0))
    factor = max(0.01, factor)
    if not state.get("allow_upscale", False):
        factor = min(factor, 1.0)
    factor = min(factor, 8.0)

    new_w = _round_half_up(orig_w * factor)
    new_h = _round_half_up(orig_h * factor)
    new_w, new_h = _apply_snap(new_w, new_h, state.get("snap", 0))
    new_w, new_h = _clamp_dims(new_w, new_h)

    if (new_w, new_h) == (orig_w, orig_h):
        return pil_rgb, pil_mask, new_w, new_h
    resample = _pick_resample(state.get("resample", "auto"), factor)
    return (
        pil_rgb.resize((new_w, new_h), resample),
        pil_mask.resize((new_w, new_h), Image.NEAREST),
        new_w, new_h,
    )


def _apply_fit_inside(pil_rgb, pil_mask, state, orig_w, orig_h):
    tw = int(state.get("fit_w", 1024))
    th = int(state.get("fit_h", 1024))
    tw = max(8, min(tw, 16384))
    th = max(8, min(th, 16384))

    factor = min(tw / orig_w, th / orig_h)
    if not state.get("allow_upscale", False):
        factor = min(factor, 1.0)
    factor = min(factor, 8.0)

    new_w = _round_half_up(orig_w * factor)
    new_h = _round_half_up(orig_h * factor)
    new_w, new_h = _apply_snap(new_w, new_h, state.get("snap", 0))
    new_w, new_h = _clamp_dims(new_w, new_h)

    if (new_w, new_h) == (orig_w, orig_h):
        return pil_rgb, pil_mask, new_w, new_h
    resample = _pick_resample(state.get("resample", "auto"), factor)
    return (
        pil_rgb.resize((new_w, new_h), resample),
        pil_mask.resize((new_w, new_h), Image.NEAREST),
        new_w, new_h,
    )


def _apply_cover(pil_rgb, pil_mask, state, orig_w, orig_h):
    tw = int(state.get("cover_w", 1024))
    th = int(state.get("cover_h", 1024))
    tw = max(8, min(tw, 16384))
    th = max(8, min(th, 16384))
    anchor = state.get("crop_anchor", "center")

    # Normal crop (no scaling): cut a tw×th piece from the original at the
    # anchor, clamped to the image (can't cut more pixels than exist).
    if not state.get("crop_scale", True):
        cw = min(tw, orig_w)
        ch = min(th, orig_h)
        cw, ch = _apply_snap(cw, ch, state.get("snap", 0))
        cw = max(1, min(cw, orig_w))
        ch = max(1, min(ch, orig_h))
        x, y = _anchor_offsets(anchor, orig_w, cw, orig_h, ch)
        rgb_out = pil_rgb.crop((x, y, x + cw, y + ch))
        mask_out = pil_mask.crop((x, y, x + cw, y + ch))
        fw, fh = _clamp_dims(cw, ch)
        if (fw, fh) != (cw, ch):
            factor = fw / cw
            resample = _pick_resample(state.get("resample", "auto"), factor)
            rgb_out = rgb_out.resize((fw, fh), resample)
            mask_out = mask_out.resize((fw, fh), Image.NEAREST)
        return rgb_out, mask_out, fw, fh

    factor = max(tw / orig_w, th / orig_h)
    allow_upscale = state.get("allow_upscale", False)

    if not allow_upscale and factor > 1.0:
        # Degrade: image too small to fill target without upscaling. Fall
        # back to Fit-inside math so the user gets a clean output instead of
        # an error. MUST pass cover_w/cover_h as the target via a fit_w/fit_h
        # alias — _apply_fit_inside reads fit_w/fit_h, NOT cover_w/cover_h.
        # Without this aliasing the user's Crop-to-fill target dims were
        # silently replaced by their separate Fit-inside settings, causing
        # the JS preview readout to disagree with the Python output.
        fallback_state = {**state, "fit_w": tw, "fit_h": th}
        return _apply_fit_inside(pil_rgb, pil_mask, fallback_state, orig_w, orig_h)

    factor = min(factor, 8.0)

    # Step 1: resize the source up/down by `factor` so one dim matches the
    # target and the other overflows.
    scaled_w = _round_half_up(orig_w * factor)
    scaled_h = _round_half_up(orig_h * factor)
    resample = _pick_resample(state.get("resample", "auto"), factor)
    rgb_scaled = pil_rgb.resize((scaled_w, scaled_h), resample)
    mask_scaled = pil_mask.resize((scaled_w, scaled_h), Image.NEAREST)

    # Step 2: crop the scaled image to (tw, th) at the anchor.
    left, top = _anchor_offsets(anchor, scaled_w, tw, scaled_h, th)
    rgb_cropped = rgb_scaled.crop((left, top, left + tw, top + th))
    mask_cropped = mask_scaled.crop((left, top, left + tw, top + th))

    # Snap on final dims (post-crop). Snap may further resize.
    final_w, final_h = _apply_snap(tw, th, state.get("snap", 0))
    final_w, final_h = _clamp_dims(final_w, final_h)
    if (final_w, final_h) != (tw, th):
        rgb_cropped = rgb_cropped.resize((final_w, final_h), resample)
        mask_cropped = mask_cropped.resize((final_w, final_h), Image.NEAREST)

    return rgb_cropped, mask_cropped, final_w, final_h


def _apply_match_ratio(pil_rgb, pil_mask, state, orig_w, orig_h):
    rw = max(1, int(state.get("ratio_w", 1)))
    rh = max(1, int(state.get("ratio_h", 1)))
    action = state.get("ratio_action", "crop")

    target_aspect = rw / rh
    current_aspect = orig_w / orig_h

    if action == "crop":
        if current_aspect > target_aspect:
            # Wider than target — crop sides
            new_w = _round_half_up(orig_h * target_aspect)
            new_h = orig_h
        else:
            # Taller than target — crop top/bottom
            new_w = orig_w
            new_h = _round_half_up(orig_w / target_aspect)
        new_w = max(1, new_w)
        new_h = max(1, new_h)
        left = (orig_w - new_w) // 2
        top = (orig_h - new_h) // 2
        rgb_out = pil_rgb.crop((left, top, left + new_w, top + new_h))
        mask_out = pil_mask.crop((left, top, left + new_w, top + new_h))
    else:
        # action == "pad"
        if current_aspect > target_aspect:
            # Wider than target — pad top/bottom
            new_w = orig_w
            new_h = _round_half_up(orig_w / target_aspect)
        else:
            # Taller than target — pad sides
            new_w = _round_half_up(orig_h * target_aspect)
            new_h = orig_h
        new_w = max(1, new_w)
        new_h = max(1, new_h)
        pad_color = _hex_to_rgb(state.get("pad_color", "#000000"))
        rgb_out = Image.new("RGB", (new_w, new_h), pad_color)
        # Mask gets opaque (mask=1, since fill is non-image area; matches
        # native LoadImageMask convention that 1=masked/opaque-area).
        mask_out = Image.new("L", (new_w, new_h), 255)
        offset_x = (new_w - orig_w) // 2
        offset_y = (new_h - orig_h) // 2
        rgb_out.paste(pil_rgb, (offset_x, offset_y))
        # The original image area gets the original mask values pasted on top.
        mask_out.paste(pil_mask, (offset_x, offset_y))

    # Snap to final dims (may slightly drift ratio, documented in spec).
    final_w, final_h = _apply_snap(new_w, new_h, state.get("snap", 0))
    final_w, final_h = _clamp_dims(final_w, final_h)

    if (final_w, final_h) != (new_w, new_h):
        # Snap nudged dims — resize the crop/pad result.
        factor = final_w / new_w
        resample = _pick_resample(state.get("resample", "auto"), factor)
        rgb_out = rgb_out.resize((final_w, final_h), resample)
        mask_out = mask_out.resize((final_w, final_h), Image.NEAREST)

    return rgb_out, mask_out, final_w, final_h


def _apply_pad(pil_rgb, pil_mask, state, orig_w, orig_h):
    """为局部重绘 / 外补做像素填充。按请求像素数给四边加边，用 pad_color 填充新边框，并把填充边框标白（255 = 1.0，即重绘区域），原图区域保留自身蒙版值。最终尺寸会应用吸附 / 钳制。"""
    pt = max(0, int(state.get("pad_top", 0)))
    pb = max(0, int(state.get("pad_bottom", 0)))
    pl = max(0, int(state.get("pad_left", 0)))
    pr = max(0, int(state.get("pad_right", 0)))

    new_w = orig_w + pl + pr
    new_h = orig_h + pt + pb

    if pl == pr == pt == pb == 0:
        # Nothing to pad — honor snap like Off, otherwise passthrough.
        sw, sh = _apply_snap(orig_w, orig_h, state.get("snap", 0))
        sw, sh = _clamp_dims(sw, sh)
        if (sw, sh) == (orig_w, orig_h):
            return pil_rgb, pil_mask, sw, sh
        factor = sw / orig_w
        resample = _pick_resample(state.get("resample", "auto"), factor)
        return (
            pil_rgb.resize((sw, sh), resample),
            pil_mask.resize((sw, sh), Image.NEAREST),
            sw, sh,
        )

    pad_color = _hex_to_rgb(state.get("pad_color", "#000000"))
    rgb_out = Image.new("RGB", (new_w, new_h), pad_color)
    # Padded border = 255 (inpaint region); original area keeps its own mask.
    mask_out = Image.new("L", (new_w, new_h), 255)
    rgb_out.paste(pil_rgb, (pl, pt))
    mask_out.paste(pil_mask, (pl, pt))

    final_w, final_h = _apply_snap(new_w, new_h, state.get("snap", 0))
    final_w, final_h = _clamp_dims(final_w, final_h)
    if (final_w, final_h) != (new_w, new_h):
        factor = final_w / new_w
        resample = _pick_resample(state.get("resample", "auto"), factor)
        rgb_out = rgb_out.resize((final_w, final_h), resample)
        mask_out = mask_out.resize((final_w, final_h), Image.NEAREST)

    return rgb_out, mask_out, final_w, final_h
