"""裁剪 / 反裁剪节点 —— 从 Pixaroma Crop/Uncrop 逻辑重写，参数化输入（无前端画板）。

crop_info 载体为 dict：{"image": 原图, "x","y","w","h": 裁剪框, "orig_w","orig_h", "mask": 可选全幅 mask}
类型字符串与 inpaint 节点共用 H_CROP_INFO，两条链路（裁剪/反裁剪、图生图裁剪/拼接）可互换。
"""
import os

import numpy as np
import torch
import torch.nn.functional as F

try:
    import folder_paths
except Exception:
    folder_paths = None

from .helpers.inpaint_geom import (
    _blur_alpha, compute_region, dilate_mask_float, mask_grow_pixels,
    match_crop_color, resolve_blend_mode, resolve_paste_alpha,
    resize_image_tensor,
)

H_CROP_INFO = "H_CROP_INFO"

CATEGORY = "⚙️ HXD/🎬 Composite"

# 两者重复）。"原始尺寸(不缩放)" 为默认值，让旧工作流（无此 widget，补默认）输出零变化。
# 旧工作流里若已存了 "强制尺寸(方形)"，仍走 _CROP_SIZE_MODE 的 force 分支，
# 不因下拉删除而静默变成 raw；仅从可选列表移除，执行语义保留。
_CROP_SIZE_MODE_VISIBLE = {
    "原始尺寸(不缩放)": "raw",
    "保持比例(长边)": "keep",
    "自由(仅取整)": "free",
}
_CROP_SIZE_MODE_LEGACY = {"强制尺寸(方形)": "force"}
_CROP_SIZE_MODE = {**_CROP_SIZE_MODE_VISIBLE, **_CROP_SIZE_MODE_LEGACY}


class _CropMixin:
    @staticmethod
    def _crop_tensor(tensor, x, y, w, h):
        if not isinstance(tensor, torch.Tensor) or tensor.dim() != 4:
            return tensor
        H, W = int(tensor.shape[1]), int(tensor.shape[2])
        x0 = max(0, min(int(x), W - 1))
        y0 = max(0, min(int(y), H - 1))
        x1 = min(W, x0 + max(1, int(w)))
        y1 = min(H, y0 + max(1, int(h)))
        return tensor[:, y0:y1, x0:x1, :].contiguous()

    @staticmethod
    def _default_mask(h, w, device=None):
        return torch.zeros((1, max(1, int(h)), max(1, int(w))), dtype=torch.float32, device=device)

    @staticmethod
    def _crop_mask(mask, x, y, w, h, fallback_hw, device=None):
        if not isinstance(mask, torch.Tensor):
            return _CropMixin._default_mask(fallback_hw[0], fallback_hw[1], device)
        m = mask
        if m.dim() == 4:
            if m.shape[1] == 1:
                m = m[:, 0]
            elif m.shape[-1] == 1:
                m = m[..., 0]
        if m.dim() == 2:
            m = m[None, ...]
        if m.dim() != 3:
            return _CropMixin._default_mask(fallback_hw[0], fallback_hw[1], device)
        H, W = int(m.shape[1]), int(m.shape[2])
        x0 = max(0, min(int(x), W - 1))
        y0 = max(0, min(int(y), H - 1))
        x1 = min(W, x0 + max(1, int(w)))
        y1 = min(H, y0 + max(1, int(h)))
        return m[:, y0:y1, x0:x1].contiguous()

    @staticmethod
    def _resolve_region_mask(mask, x, y, cw, ch, full_hw, fallback_hw, device=None):
        """Resolve the paste mask source [1,ch,cw] float32, shared with InpaintStitch.

        A full-frame mask (H,W) is cropped at (x,y); a crop-box mask (InpaintCrop
        mask / raw_mask, or H_Painter.mask on the cropped image) is bilinearly
        resampled to (ch,cw) in float32 so feather gradients survive.
        """
        if not isinstance(mask, torch.Tensor):
            return _CropMixin._default_mask(ch, cw, device)
        m = mask.detach().to("cpu", torch.float32).clamp(0.0, 1.0)
        if m.dim() == 4:
            m = m[:, 0] if m.shape[1] == 1 else m[..., 0]
        if m.dim() == 3:
            m = m[0]
        if m.dim() != 2:
            return _CropMixin._default_mask(ch, cw, device)
        if m.shape == (int(full_hw[0]), int(full_hw[1])):
            return _CropMixin._crop_mask(m, x, y, cw, ch, (ch, cw), device)
        if m.shape != (ch, cw):
            m = F.interpolate(m[None, None], size=(ch, cw), mode="bilinear",
                              align_corners=False)[0, 0]
        return m[None, ...].contiguous()

    @staticmethod
    def _resize_bhwc(t, target_w, target_h):
        x = t.permute(0, 3, 1, 2)
        x = F.interpolate(x, size=(int(target_h), int(target_w)), mode="bilinear", align_corners=False)
        return x.permute(0, 2, 3, 1).contiguous()

    @staticmethod
    def _resize_mask(m, target_w, target_h):
        x = m[:, None, ...]
        x = F.interpolate(x, size=(int(target_h), int(target_w)), mode="bilinear", align_corners=False)
        return x[:, 0, ...].contiguous()

    @staticmethod
    def _feather_alpha(h, w, feather):
        k = int(feather)
        a = torch.ones((int(h), int(w)), dtype=torch.float32)
        if k <= 0:
            return a
        ys = torch.arange(int(h), dtype=torch.float32).view(int(h), 1)
        xs = torch.arange(int(w), dtype=torch.float32).view(1, int(w))
        dist = torch.minimum(torch.minimum(ys, (int(h) - 1) - ys),
                             torch.minimum(xs, (int(w) - 1) - xs))
        return (a * (dist / float(k)).clamp(0.0, 1.0)).clamp(0.0, 1.0)


class Crop(_CropMixin):
    """按绝对像素坐标裁剪图像，输出 crop_info 供反裁剪/图生图拼接贴回。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {}),
                "x": ("INT", {"default": 0, "min": 0, "max": 65536, "step": 1}),
                "y": ("INT", {"default": 0, "min": 0, "max": 65536, "step": 1}),
                "width": ("INT", {"default": 512, "min": 1, "max": 65536, "step": 1}),
                "height": ("INT", {"default": 512, "min": 1, "max": 65536, "step": 1}),
            },
            "optional": {
                "mask": ("MASK", {}),
                # 尺寸模式（与 InpaintCrop 同款）：默认"原始尺寸"=旧行为零回归，
                # 旧工作流没有这些 widget 时补默认值，裁剪输出尺寸不变。
                "size_mode": (list(_CROP_SIZE_MODE_VISIBLE.keys()), {
                    "default": "原始尺寸(不缩放)",
                    "tooltip": "裁剪框输出尺寸模式：原始=按框原样；保持比例=长边缩放到目标尺寸；自由=仅按倍数取整（方图请用画板 1:1 比例按钮）",
                }),
                "target": ("INT", {"default": 1024, "min": 64, "max": 8192, "step": 8,
                                   "tooltip": "目标长边尺寸，仅保持比例模式使用"}),
                "multiple": ([8, 16, 32, 64], {"default": 8,
                                               "tooltip": "输出尺寸取整倍数"}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK", H_CROP_INFO, "INT", "INT")
    RETURN_NAMES = ("image", "mask", "crop_info", "width", "height")
    FUNCTION = "crop"
    CATEGORY = CATEGORY

    @staticmethod
    def _resolve_output_size(crop_w, crop_h, size_mode, target, multiple):
        """裁剪框尺寸 -> 输出尺寸。复用 InpaintCrop 的 compute_region 输出尺寸规则，
        保证两节点同档模式逐位一致；"原始尺寸"档直接返回框尺寸（旧行为）。

        compute_region 的 bbox/context 语义此处不用（Crop 框已是最终裁切矩形），
        只借它的 size_mode/target/multiple 输出尺寸分支；无 mask bbox/羽化，
        故 context_px=mask_grow=blend=0、min_size=0、allow_upscale 放开。
        """
        mode = _CROP_SIZE_MODE.get(size_mode, "raw")
        if mode == "raw":
            return max(1, int(crop_w)), max(1, int(crop_h))
        params = {
            "size_mode": mode, "target": int(target),
            "target_w": int(target), "target_h": int(target),
            "multiple": int(multiple),
            "context_px": 0, "context_pct": 0,
            "mask_grow": 0, "blend": 0, "mask_blur": 0,
            "min_size": 0, "max_size": 8192, "allow_upscale": True,
        }
        # bbox 用框自身：rw_i/rh_i 即裁剪框尺寸；输出尺寸只由 mode/target/multiple 决定。
        region = compute_region((0, 0, int(crop_w), int(crop_h)),
                                int(crop_w), int(crop_h), params)
        return int(region["out_w"]), int(region["out_h"])

    def crop(self, image, x, y, width, height, mask=None,
             size_mode="原始尺寸(不缩放)", target=1024, multiple=8, unique_id=None):
        img = self._crop_tensor(image, x, y, width, height)
        out_h, out_w = int(img.shape[1]), int(img.shape[2])
        out_mask = self._crop_mask(mask, x, y, width, height, (out_h, out_w), img.device)

        H, W = (int(image.shape[1]), int(image.shape[2])) if isinstance(image, torch.Tensor) and image.dim() == 4 else (out_h, out_w)
        x0 = max(0, min(int(x), W - 1))
        y0 = max(0, min(int(y), H - 1))
        cw = min(W, x0 + max(1, int(width))) - x0
        ch = min(H, y0 + max(1, int(height))) - y0

        # 尺寸模式：把裁剪结果 resize 到目标输出尺寸（默认 raw 不缩放）。
        ow, oh = self._resolve_output_size(cw, ch, size_mode, target, multiple)
        if (ow, oh) != (out_w, out_h) and img.dim() == 4:
            img = resize_image_tensor(img, ow, oh, "bilinear").to(img.device, img.dtype)
            if isinstance(out_mask, torch.Tensor) and out_mask.dim() == 3:
                out_mask = self._resize_mask(out_mask, ow, oh)
            out_w, out_h = ow, oh

        info = {"image": image, "x": x0, "y": y0, "w": cw, "h": ch,
                "orig_w": W, "orig_h": H}
        if isinstance(mask, torch.Tensor):
            info["mask"] = mask
        result = (img, out_mask, info, out_w, out_h)
        # 按节点 id 存一份固定名源图，前端 executed 被动接收；失败退回普通 tuple。
        from .helpers.panel_source import panel_ui
        return panel_ui(image, unique_id, result, out_image=img)


class Uncrop(_CropMixin):
    """把处理后的裁剪图按 crop_info 贴回原图，支持羽化接缝。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {}),
            },
            "optional": {
                "mask": ("MASK", {}),
                "crop_info": (H_CROP_INFO, {}),
                "feather": ("INT", {"default": 0, "min": 0, "max": 1024, "step": 1}),
                # Goohai 裁剪恢复参数，加在尾部 optional：旧工作流缺省补 0，
                # pct=0 时完全沿用旧的矩形 feather 贴回逻辑。
                "color_restore": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0,
                                            "step": 0.05,
                                            "tooltip": "颜色还原强度：与原图同位置像素比较，鲁棒修正整块裁剪图的明度/颜色；0为关闭"}),
                "mask_grow_pct": ("INT", {"default": 0, "min": 0, "max": 30, "step": 1,
                                          "tooltip": "遮罩扩张：按蒙版白区平均边长的百分比向四周扩张融合蒙版（至少1px）；需接入 mask 或 crop_info 带蒙版；0为关闭"}),
                # 尾部 optional：默认"继承裁剪"=接蒙版就按蒙版合成、不接则矩形拼贴；
                # "整块裁剪"为旧的纯矩形拼贴逃生口。旧工作流补 0 值不错位。
                "blend_mode": (["继承裁剪", "蒙版", "整块裁剪"], {"default": "继承裁剪"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK", H_CROP_INFO, "IMAGE")
    RETURN_NAMES = ("image", "mask", "crop_info", "original")
    FUNCTION = "uncrop"
    CATEGORY = CATEGORY

    def uncrop(self, image, mask=None, crop_info=None, feather=0,
               color_restore=0.0, mask_grow_pct=0, blend_mode="继承裁剪"):
        if not isinstance(crop_info, dict) or not isinstance(crop_info.get("image"), torch.Tensor):
            return (image, mask if isinstance(mask, torch.Tensor) else self._default_mask(
                int(image.shape[1]) if image.dim() == 4 else 1,
                int(image.shape[2]) if image.dim() == 4 else 1, image.device), crop_info, image)

        base = crop_info["image"]
        if base.dim() != 4:
            return (image, mask, crop_info, image)
        H, W = int(base.shape[1]), int(base.shape[2])
        x = max(0, min(int(crop_info.get("x", 0)), W - 1))
        y = max(0, min(int(crop_info.get("y", 0)), H - 1))
        cw = max(1, min(int(crop_info.get("w", W)), W - x))
        ch = max(1, min(int(crop_info.get("h", H)), H - y))

        patch = image
        if int(patch.shape[1]) != ch or int(patch.shape[2]) != cw:
            patch = self._resize_bhwc(patch, cw, ch)
        if patch.shape[3] != base.shape[3]:
            if patch.shape[3] > base.shape[3]:
                patch = patch[..., :base.shape[3]]
            else:
                pad = base.shape[3] - patch.shape[3]
                patch = torch.cat([patch, patch[..., -1:].repeat(1, 1, 1, pad)], dim=-1)

        # 贴回 alpha —— 与 InpaintStitch 共用同一套解析：
        #   接了蒙版（wired 优先、其次 crop_info 自带）→ 按蒙版合成；
        #   没接蒙版 → 矩形拼贴（旧行为）。"整块裁剪"档强制矩形拼贴逃生口。
        mode = resolve_blend_mode(blend_mode, crop_info)
        base_alpha = None
        if mode != "whole_crop":
            for cand in (mask, crop_info.get("mask")):
                if not isinstance(cand, torch.Tensor):
                    continue
                cut = self._resolve_region_mask(cand, x, y, cw, ch, (H, W), (ch, cw), base.device)
                base_alpha = cut[0].detach().cpu().float().numpy()
                break
        if base_alpha is None:
            base_alpha = np.ones((ch, cw), dtype=np.float32)
        a2 = resolve_paste_alpha(base_alpha, mode, feather, mask_grow_pct,
                                 log_tag="HXD Uncrop")
        a_np = a2.detach().cpu().float()
        a = a2[None, ..., None].to(base.device, base.dtype)
        out = base.clone()
        B = int(out.shape[0])
        if patch.shape[0] != B:
            if patch.shape[0] == 1:
                patch = patch.repeat(B, 1, 1, 1)
            elif B == 1:
                out = out.repeat(patch.shape[0], 1, 1, 1)
                B = patch.shape[0]
            else:
                n = min(B, patch.shape[0])
                out, patch, B = out[:n], patch[:n], n
        patch = patch.to(out.device, out.dtype)
        # Goohai 颜色还原强度：贴回前按原图同位置像素做鲁棒整体校色。
        try:
            cr = max(0.0, min(1.0, float(color_restore)))
        except (TypeError, ValueError):
            cr = 0.0
        if cr > 0.0:
            patch = patch.clone()
            for b in range(B):
                ref_b = out[b, y:y + ch, x:x + cw, :3].detach().cpu().float().numpy()
                p_b = patch[b, :, :, :3].detach().cpu().float().numpy()
                matched = match_crop_color(p_b, ref_b, cr)
                patch[b, :, :, :3] = torch.from_numpy(
                    np.ascontiguousarray(matched)).to(patch.device, patch.dtype)
        region = out[:, y:y + ch, x:x + cw, :]
        out[:, y:y + ch, x:x + cw, :] = patch * a + region * (1.0 - a)

        # 全幅 mask：crop_info 携带原全幅 mask，裁剪区按输入 mask 更新
        bm = crop_info.get("mask")
        if isinstance(bm, torch.Tensor):
            if bm.dim() == 4:
                bm = bm[:, 0] if bm.shape[1] == 1 else bm[..., 0]
            if bm.dim() == 2:
                bm = bm[None, ...]
            if bm.dim() == 3 and int(bm.shape[-2]) == H and int(bm.shape[-1]) == W:
                bm = bm[:1].detach().to("cpu", torch.float32)
            else:
                bm = torch.zeros((1, H, W), dtype=torch.float32)
        else:
            bm = torch.zeros((1, H, W), dtype=torch.float32)
        out_mask = bm.clone()
        # 与 InpaintStitch 同口径：拼接区直接铺最终 paste alpha（已含 mask_grow /
        # 羽化 / 整块裁剪回退），保证接入 H_Painter 或 raw_mask 时逐像素保真。
        out_mask[:, y:y + ch, x:x + cw] = a_np.detach().to("cpu", torch.float32)[None, ...]
        out_mask = out_mask.clamp(0.0, 1.0).to(out.device)
        if out_mask.shape[0] == 1 and out.shape[0] > 1:
            out_mask = out_mask.repeat(out.shape[0], 1, 1)
        # original = 贴回前的完整原图（与 InpaintStitch.original 语义一致），
        # batch 对齐到结果帧数，保证 original 与 image 出口帧数相同。
        original = base
        if int(original.shape[0]) != int(out.shape[0]):
            if int(original.shape[0]) == 1:
                original = original.repeat(out.shape[0], 1, 1, 1)
            else:
                original = original[:out.shape[0]]
        return (out.clamp(0.0, 1.0), out_mask, crop_info, original.clamp(0.0, 1.0))


NODE_CLASS_MAPPINGS = {"Crop": Crop, "Uncrop": Uncrop}
NODE_DISPLAY_NAME_MAPPINGS = {"Crop": "H_Image_Crop", "Uncrop": "H_Image_Uncrop"}
