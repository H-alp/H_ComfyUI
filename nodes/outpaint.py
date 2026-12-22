"""扩图 / 扩图拼接 —— 从 Pixaroma Outpaint/OutpaintStitch 逻辑重写。

参数化输入（不再依赖前端 OutpaintState JSON）。复用 helpers/resize_engine.py 的 padding/max_mp 算法。
类型载体 H_OUTPAINT_INFO 在裁剪端生成、拼接端消费。
"""
import math
import numpy as np
import torch
from PIL import Image
from .crop import Crop as _CropShared
from .helpers.resize_engine import _apply_pad, _apply_max_mp, _round_half_up

H_OUTPAINT_INFO = "H_OUTPAINT_INFO"

CATEGORY = "⚙️ HXD/🎬 Composite"
_ANCHORS = ("left", "centre", "right", "top", "middle", "bottom")
_MAX_PAD = 8192
_MAX_DIM = 16384


def _parse_ratio(text):
    if not isinstance(text, str) or ":" not in text:
        return None
    a, _, b = text.partition(":")
    try:
        rw, rh = float(a), float(b)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(rw) or not math.isfinite(rh) or rw <= 0 or rh <= 0:
        return None
    return rw, rh


def _fit_pad(pad_a, pad_b, extent):
    room = max(0, _MAX_DIM - int(extent))
    total = int(pad_a) + int(pad_b)
    if total <= room:
        return int(pad_a), int(pad_b)
    if total <= 0:
        return 0, 0
    fa = int(pad_a) * room // total
    return fa, room - fa


def _pads_for_ratio(src_w, src_h, ratio_text, anchor):
    """只扩一个轴。anchor 命名"加边的那一侧"（与 resize_engine 约定相反，刻意保留）。"""
    r = _parse_ratio(ratio_text)
    if not r:
        return 0, 0, 0, 0
    rw, rh = r
    target = rw / rh
    cur = src_w / src_h if src_h else 1.0
    if abs(target - cur) < 1e-6:
        return 0, 0, 0, 0
    if target > cur:  # 扩宽
        add = _round_half_up(src_h * target) - src_w
        if add <= 0:
            return 0, 0, 0, 0
        if anchor in ("left", "top"):
            return 0, 0, add, 0
        if anchor in ("right", "bottom"):
            return 0, 0, 0, add
        half = add // 2
        return 0, 0, half, add - half
    add = _round_half_up(src_w / target) - src_h  # 扩高
    if add <= 0:
        return 0, 0, 0, 0
    if anchor in ("top", "left"):
        return add, 0, 0, 0
    if anchor in ("bottom", "right"):
        return 0, add, 0, 0
    half = add // 2
    return half, add - half, 0, 0


def _tensor_to_pils(image_t):
    out = []
    arr = image_t.detach().cpu().numpy()
    for i in range(arr.shape[0]):
        frame = np.clip(arr[i] * 255.0 + 0.5, 0, 255).astype(np.uint8)
        ch = frame.shape[2]
        if ch >= 3:
            frame = frame[:, :, :3]
        elif ch == 2:
            frame = np.repeat(frame[:, :, :1], 3, axis=2)
        else:
            frame = np.repeat(frame, 3, axis=2)
        out.append(Image.fromarray(frame, "RGB"))
    return out


class Outpaint:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {}),
                "mode": (["比例", "四边像素"], {"default": "比例"}),
                "color": ("STRING", {"default": "#808080"}),
            },
            "optional": {
                "ratio": ("STRING", {"default": "3:2"}),
                "anchor": (list(_ANCHORS), {"default": "centre"}),
                "pad_top": ("INT", {"default": 0, "min": 0, "max": _MAX_PAD, "step": 1}),
                "pad_bottom": ("INT", {"default": 0, "min": 0, "max": _MAX_PAD, "step": 1}),
                "pad_left": ("INT", {"default": 0, "min": 0, "max": _MAX_PAD, "step": 1}),
                "pad_right": ("INT", {"default": 0, "min": 0, "max": _MAX_PAD, "step": 1}),
                "max_mp": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 64.0, "step": 0.1}),
                "snap": ([0, 8, 16, 32, 64], {"default": 0}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "INT", "INT", H_OUTPAINT_INFO)
    RETURN_NAMES = ("image", "width", "height", "outpaint_info")
    FUNCTION = "outpaint"
    CATEGORY = CATEGORY

    def outpaint(self, image, mode, color, ratio="3:2", anchor="centre",
                 pad_top=0, pad_bottom=0, pad_left=0, pad_right=0, max_mp=0.0, snap=0,
                 unique_id=None):
        pils = _tensor_to_pils(image)
        if not pils:
            return (image, 0, 0, None)
        src_w, src_h = pils[0].size

        if mode == "比例":
            t, b, l, r = _pads_for_ratio(src_w, src_h, ratio, anchor)
        else:
            t, b, l, r = pad_top, pad_bottom, pad_left, pad_right
        t, b = _fit_pad(t, b, src_h)
        l, r = _fit_pad(l, r, src_w)

        limit = float(max_mp) if math.isfinite(float(max_mp)) else 0.0
        limit = max(0.0, min(64.0, limit))
        snap_i = int(snap) if int(snap) in (0, 8, 16, 32, 64) else 0
        col = color if (isinstance(color, str) and len(color) == 7 and color[0] == "#") else "#808080"

        pad_state = {"pad_top": t, "pad_bottom": b, "pad_left": l, "pad_right": r,
                     "pad_color": col, "snap": 0 if limit else snap_i, "resample": "auto"}
        mp_state = {"max_mp": limit, "allow_upscale": True, "snap": snap_i, "resample": "auto"}

        frames = []
        out_w = out_h = 0
        for pil in pils:
            blank = Image.new("L", pil.size, 0)
            rgb, msk, w, h = _apply_pad(pil, blank, pad_state, *pil.size)
            if limit:
                rgb, msk, w, h = _apply_max_mp(rgb, msk, mp_state, w, h)
            out_w, out_h = w, h
            frames.append(torch.from_numpy(np.array(rgb).astype(np.float32) / 255.0)[None,])
        out = torch.cat(frames, dim=0).to(image.device)

        info = {"original": image,
                "left": int(l), "top": int(t), "right": int(r), "bottom": int(b),
                "orig_w": int(src_w), "orig_h": int(src_h),
                "canvas_w": int(src_w + l + r), "canvas_h": int(src_h + t + b)}
        result = (out, int(out_w), int(out_h), info)
        # 按节点 id 存一份固定名源图，前端 executed 被动接收（不再 POST 重跑上游）。
        from .helpers.panel_source import panel_ui
        return panel_ui(image, unique_id, result, out_image=out)


class OutpaintStitch:
    """把原始图像贴回扩图结果，只保留新生成区域；支持羽化与色彩匹配。"""

    _MATCH_BLUR_FRAC = 0.21
    _MATCH_BLUR_MIN = 12
    _MATCH_BLUR_MAX = 800
    _MATCH_SEAM_BAND_FRAC = 0.2

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"image": ("IMAGE", {})},
            "optional": {
                "outpaint_info": (H_OUTPAINT_INFO, {}),
                "feather": ("INT", {"default": 64, "min": 0, "max": 1024, "step": 1}),
                "color_match": ("INT", {"default": 100, "min": 0, "max": 200, "step": 1, "display": "slider"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK", "IMAGE")
    RETURN_NAMES = ("image", "mask", "original")
    FUNCTION = "stitch"
    CATEGORY = CATEGORY

    @staticmethod
    def _resize_bhwc(t, w, h):
        x = t.permute(0, 3, 1, 2)
        x = torch.nn.functional.interpolate(x, size=(int(h), int(w)), mode="bilinear", align_corners=False)
        return x.permute(0, 2, 3, 1).contiguous()

    @staticmethod
    def _feather_sides(h, w, feather, left, top, right, bottom):
        a = torch.ones((int(h), int(w)), dtype=torch.float32)
        k = int(feather)
        if k <= 0 or not (left or top or right or bottom):
            return a
        hh, ww = int(h), int(w)
        ys = torch.arange(hh, dtype=torch.float32).view(hh, 1)
        xs = torch.arange(ww, dtype=torch.float32).view(1, ww)
        big = float(max(hh, ww) + k + 1)
        dl = xs if left else torch.full((1, ww), big)
        dr = ((ww - 1) - xs) if right else torch.full((1, ww), big)
        dt = ys if top else torch.full((hh, 1), big)
        db = ((hh - 1) - ys) if bottom else torch.full((hh, 1), big)
        dist = torch.minimum(torch.minimum(dl, dr), torch.minimum(dt, db))
        return (a * (dist / float(k)).clamp(0.0, 1.0)).clamp(0.0, 1.0)

    @staticmethod
    def _box_blur_axis(x, R, dim):
        n = int(x.shape[dim])
        if R < 1 or n < 2:
            return x
        R = min(int(R), n - 1)
        cs = torch.cumsum(x, dim=dim)
        zero = torch.zeros_like(x.narrow(dim, 0, 1))
        cs = torch.cat([zero, cs], dim=dim)
        idx = torch.arange(n, device=x.device)
        hi = torch.clamp(idx + R + 1, max=n)
        lo = torch.clamp(idx - R, min=0)
        cnt = (hi - lo).to(x.dtype).clamp(min=1.0)
        hv = torch.index_select(cs, dim, hi)
        lv = torch.index_select(cs, dim, lo)
        shape = [1] * x.dim()
        shape[dim] = n
        return (hv - lv) / cnt.view(shape)

    @classmethod
    def _box_blur(cls, x, R, passes=2):
        out = x
        for _ in range(int(passes)):
            out = cls._box_blur_axis(out, R, 1)
            out = cls._box_blur_axis(out, R, 2)
        return out

    @classmethod
    def _color_match(cls, canvas, orig_use, left, top, right, bottom, strength01):
        if not (left > 0 or top > 0 or right > 0 or bottom > 0):
            return canvas
        H, W = int(canvas.shape[1]), int(canvas.shape[2])
        oh, ow = int(orig_use.shape[1]), int(orig_use.shape[2])
        dev = canvas.device
        ys = (torch.arange(H, device=dev) - int(top)).clamp(0, oh - 1)
        xs = (torch.arange(W, device=dev) - int(left)).clamp(0, ow - 1)
        ref = orig_use.index_select(1, ys).index_select(2, xs)
        R = int(min(cls._MATCH_BLUR_MAX, max(cls._MATCH_BLUR_MIN,
                                             round(cls._MATCH_BLUR_FRAC * min(oh, ow)))))
        ox0, ox1 = int(left), int(left) + ow
        oy0, oy1 = int(top), int(top) + oh
        bw = max(2, int(round(R * cls._MATCH_SEAM_BAND_FRAC)))
        row_anchor = torch.arange(H, device=dev).clamp(oy0, oy1 - 1)
        col_anchor = torch.arange(W, device=dev).clamp(ox0, ox1 - 1)
        acc = torch.zeros_like(canvas)
        cnt = torch.zeros((canvas.shape[0], H, W, 1), device=dev, dtype=canvas.dtype)
        if right > 0:
            k = max(1, min(bw, int(right)))
            band = canvas[:, :, ox1:ox1 + k, :].mean(dim=2, keepdim=True).index_select(1, row_anchor)
            acc[:, :, ox1:W, :] += band
            cnt[:, :, ox1:W, :] += 1.0
        if left > 0:
            k = max(1, min(bw, int(left)))
            band = canvas[:, :, ox0 - k:ox0, :].mean(dim=2, keepdim=True).index_select(1, row_anchor)
            acc[:, :, 0:ox0, :] += band
            cnt[:, :, 0:ox0, :] += 1.0
        if top > 0:
            k = max(1, min(bw, int(top)))
            band = canvas[:, oy0 - k:oy0, :, :].mean(dim=1, keepdim=True).index_select(2, col_anchor)
            acc[:, 0:oy0, :, :] += band
            cnt[:, 0:oy0, :, :] += 1.0
        if bottom > 0:
            k = max(1, min(bw, int(bottom)))
            band = canvas[:, oy1:oy1 + k, :, :].mean(dim=1, keepdim=True).index_select(2, col_anchor)
            acc[:, oy1:H, :, :] += band
            cnt[:, oy1:H, :, :] += 1.0
        src = torch.where(cnt > 0, acc / cnt.clamp(min=1.0), canvas)
        delta = cls._box_blur(ref, R) - cls._box_blur(src, R)
        return canvas + delta * float(strength01)

    def stitch(self, image, outpaint_info=None, feather=64, color_match=100):
        if not isinstance(outpaint_info, dict) or not isinstance(outpaint_info.get("original"), torch.Tensor):
            dev = image.device if isinstance(image, torch.Tensor) else "cpu"
            h = int(image.shape[1]) if image.dim() == 4 else 1
            w = int(image.shape[2]) if image.dim() == 4 else 1
            return (image, torch.zeros((1, h, w), dtype=torch.float32, device=dev), image)
        original = outpaint_info["original"]
        if original.dim() != 4 or not isinstance(image, torch.Tensor) or image.dim() != 4:
            return (image, torch.zeros((1, int(image.shape[1]), int(image.shape[2])), device=image.device), image)

        oh, ow = int(original.shape[1]), int(original.shape[2])
        left = max(0, int(outpaint_info.get("left", 0)))
        top = max(0, int(outpaint_info.get("top", 0)))
        right = max(0, int(outpaint_info.get("right", 0)))
        bottom = max(0, int(outpaint_info.get("bottom", 0)))
        canvas_w, canvas_h = ow + left + right, oh + top + bottom

        canvas = image
        if int(canvas.shape[1]) != canvas_h or int(canvas.shape[2]) != canvas_w:
            canvas = self._resize_bhwc(canvas, canvas_w, canvas_h)
        orig_use = original
        if canvas.shape[3] != orig_use.shape[3]:
            c = min(int(canvas.shape[3]), int(orig_use.shape[3]))
            canvas, orig_use = canvas[..., :c], orig_use[..., :c]
        canvas = canvas.clone()

        b, ob = int(canvas.shape[0]), int(orig_use.shape[0])
        if ob != b:
            if ob == 1:
                orig_use = orig_use.repeat(b, 1, 1, 1)
            elif b == 1:
                canvas = canvas.repeat(ob, 1, 1, 1)
                b = ob
            else:
                n = min(b, ob)
                canvas, orig_use, b = canvas[:n], orig_use[:n], n
        orig_use = orig_use.to(canvas.device, canvas.dtype)

        cm = max(0, min(200, int(color_match)))
        if cm > 0:
            canvas = self._color_match(canvas, orig_use, left, top, right, bottom, cm / 100.0)

        alpha = self._feather_sides(oh, ow, feather, left > 0, top > 0, right > 0, bottom > 0)
        a = alpha[None, ..., None].to(canvas.device, canvas.dtype)
        region = canvas[:, top:top + oh, left:left + ow, :]
        canvas[:, top:top + oh, left:left + ow, :] = orig_use * a + region * (1.0 - a)

        mask = torch.ones((1, canvas_h, canvas_w), dtype=torch.float32)
        mask[:, top:top + oh, left:left + ow] = (1.0 - alpha)[None, ...]
        mask = mask.clamp(0.0, 1.0).to(canvas.device)
        if mask.shape[0] == 1 and b > 1:
            mask = mask.repeat(b, 1, 1)
        # original = 贴回前的原图（与 InpaintStitch.original 语义一致），
        # batch 对齐到结果帧数；此处 original 仍是 outpaint_info 里的完整原图，
        # orig_use 才是通道裁剪/对齐后的工作副本，两者不要混淆。
        original = outpaint_info["original"]
        if int(original.shape[0]) != b:
            if int(original.shape[0]) == 1:
                original = original.repeat(b, 1, 1, 1)
            else:
                original = original[:b]
        return (canvas.clamp(0.0, 1.0), mask, original.clamp(0.0, 1.0))


# 旧弹窗版 Outpaint 不再注册（前端界面作为资产保留）；OutpaintStitch 继续提供。
NODE_CLASS_MAPPINGS = {"OutpaintStitch": OutpaintStitch}
NODE_DISPLAY_NAME_MAPPINGS = {"OutpaintStitch": "Outpaint Stitch"}
