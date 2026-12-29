"""图生图裁剪 / 图生图拼接 —— 从 Pixaroma Inpaint Crop/Stitch 逻辑重写。

mask 优先用面板画的（input/MaskTemp/<节点id>.png），未画或全黑时回退上游 MASK 输入——
与 resolve_inpaint_mask(disk_mask, upstream_mask) 语义一致，兼容裸文件名路径。
复用 helpers/inpaint_geom.py 的几何与混合算法；类型载体 H_CROP_INFO 与 crop.py 共用。
"""
import os

import torch

try:
    import folder_paths
except Exception:
    folder_paths = None

from .crop import Crop as _CropShared
from .helpers.inpaint_geom import apply_inpaint_crop, stitch_back, resolve_seam, H_CROP_INFO, mask_to_np, resize_mask_np

CATEGORY = "⚙️ HXD/🎬 Composite"

_SIZE_MODE = {"保持比例(长边)": "keep", "强制尺寸(方形)": "force", "自由(仅取整)": "free"}
_BLEND_MODE = {"蒙版": "mask", "整块裁剪": "whole_crop"}
_MASK_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}


class InpaintCrop:
    @staticmethod
    def _resolve_panel_mask(path, image):
        """读取画板提交的 mask；空路径/失效/全黑都返回 None（回退上游 MASK）。

        新格式 MaskTemp/<文件> → input/MaskTemp/<文件>（固定蒙版缓存目录）；
        旧格式裸文件名 → temp 根目录，保证已有工作流不失效。
        只允许固定的 MaskTemp 一层子目录或纯 basename，杜绝任意路径读取；
        尺寸与输入图不一致时线性缩放（画板本身基于上游图显示，正常应相等，这只是防御）。
        """
        if not isinstance(path, str) or folder_paths is None:
            return None
        raw = path.strip().replace("\\", "/")
        segments = raw.split("/")
        if ".." in segments:            # 有 .. 就整条拒绝，不静默改写
            return None
        parts = [p for p in segments if p and p != "."]
        if not parts or len(parts) > 2:
            return None
        name = parts[-1]
        if len(name) > 200 or os.path.splitext(name)[1].lower() not in _MASK_EXTS:
            return None
        try:
            if len(parts) == 2:
                if parts[0] != "MaskTemp":
                    return None
                base = os.path.abspath(folder_paths.get_input_directory())
                mask_dir = os.path.abspath(os.path.join(base, "MaskTemp"))
            else:
                base = os.path.abspath(folder_paths.get_temp_directory())
                mask_dir = base
            full = os.path.abspath(os.path.join(mask_dir, name))
            if os.path.dirname(full) != mask_dir or not os.path.isfile(full):
                return None
            from PIL import Image as PILImage
            import numpy as np
            with PILImage.open(full) as im:
                gray = im.convert("L")
                H, W = int(image.shape[1]), int(image.shape[2])
                if gray.size != (W, H):
                    resample = getattr(getattr(PILImage, "Resampling", PILImage), "BILINEAR", 2)
                    gray = gray.resize((W, H), resample)
                arr = np.asarray(gray, dtype=np.float32) / 255.0
            t = torch.from_numpy(arr)[None, ...].to(device=image.device, dtype=torch.float32)
            return None if float(t.max()) <= 1e-6 else t
        except Exception as e:
            print(f"[HXD InpaintCrop] panel mask ignored: {e}")
            return None

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {}),
                # size_mode/target/multiple 置于本组末尾，与 H_Image_Crop 一致
                # （都紧贴画板上方）；crop() 签名顺序不影响执行（按参数名传 kwargs）。
                # （见 web/hxd_inpaint_canvas.js::migrateLegacyWidgetsValues）。
                "context_px": ("INT", {"default": 24, "min": 0, "max": 1024, "step": 1}),
                "mask_grow": ("INT", {"default": 4, "min": 0, "max": 256, "step": 1}),
                "mask_blur": ("INT", {"default": 4, "min": 0, "max": 256, "step": 1}),
                "softness": ("INT", {"default": 16, "min": 0, "max": 150, "step": 1}),
                "blend_mode": (list(_BLEND_MODE.keys()), {"default": "蒙版"}),
                "invert_mask": ("BOOLEAN", {"default": False}),
                "size_mode": (list(_SIZE_MODE.keys()), {"default": "保持比例(长边)"}),
                "target": ("INT", {"default": 1024, "min": 64, "max": 8192, "step": 8}),
                "multiple": ([8, 16, 32, 64], {"default": 8}),
            },
            "optional": {
                # "Required input is missing: mask"）。连了则作为画板未画时的回退，
                # 旧工作流的连线照旧生效；两者都没有时几何层按整图处理。
                "mask": ("MASK", {}),
                # 面板画的 mask 相对路径：MaskTemp/<文件>（input/MaskTemp 下）；
                # 放在 optional 末尾，旧工作流缺省时自动补 ""，不扰动既有 widget 顺序。
                "hxd_mask_path": ("STRING", {"default": ""}),
                # 四边独立上下文（子参数）：-1 = 跟随全局 context_px（默认，即四边等扩）；
                # >=0 则该边用独立值（仍与 softness/blend 取 max 保证羽化空间）。
                # 放 optional 末尾：旧工作流缺省补 -1，既不改变既有 widget 顺序，
                # 也与"默认等比例外扩"的语义一致。前端画板"上下文"折叠面板写这四项。
                "ctx_top": ("INT", {"default": -1, "min": -1, "max": 1024, "step": 1,
                                    "tooltip": "上边上下文像素：-1 跟随全局上下文像素；>=0 独立设置"}),
                "ctx_bottom": ("INT", {"default": -1, "min": -1, "max": 1024, "step": 1,
                                       "tooltip": "下边上下文像素：-1 跟随全局上下文像素；>=0 独立设置"}),
                "ctx_left": ("INT", {"default": -1, "min": -1, "max": 1024, "step": 1,
                                     "tooltip": "左边上下文像素：-1 跟随全局上下文像素；>=0 独立设置"}),
                "ctx_right": ("INT", {"default": -1, "min": -1, "max": 1024, "step": 1,
                                      "tooltip": "右边上下文像素：-1 跟随全局上下文像素；>=0 独立设置"}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK", H_CROP_INFO, "INT", "INT", "MASK")
    RETURN_NAMES = ("image", "mask", "crop_info", "width", "height", "raw_mask")
    FUNCTION = "crop"
    CATEGORY = CATEGORY

    def crop(self, image, size_mode, target, multiple, context_px,
             mask_grow, mask_blur, softness, blend_mode, invert_mask,
             mask=None, hxd_mask_path="",
             ctx_top=-1, ctx_bottom=-1, ctx_left=-1, ctx_right=-1,
             unique_id=None):
        panel_mask = self._resolve_panel_mask(hxd_mask_path, image)
        eff_mask = panel_mask if panel_mask is not None else mask
        # 画板没画且没接上游 MASK 时 eff_mask 保持 None：几何层
        # mask_to_np(None) → 全零 → bbox=None → 整图裁剪，不需要额外兜底。
        params = {
            "size_mode": _SIZE_MODE.get(size_mode, "keep"),
            "target": int(target), "target_w": int(target), "target_h": int(target),
            "multiple": int(multiple), "context_px": int(context_px),
            "mask_grow": int(mask_grow), "mask_blur": int(mask_blur),
            "blend": max(0, min(150, int(softness))),
            "invert_mask": bool(invert_mask),
            # -1 = 跟随全局 context_px；>=0 = 该边独立值（几何层再与 blend 取 max）
            "ctx_top": int(ctx_top), "ctx_bottom": int(ctx_bottom),
            "ctx_left": int(ctx_left), "ctx_right": int(ctx_right),
        }
        # 全幅原始蒙版：按原图尺寸对齐并应用 invert_mask，不做二值化/膨胀/模糊。
        raw = mask_to_np(eff_mask, int(image.shape[1]), int(image.shape[2]))
        if bool(invert_mask) and eff_mask is not None:
            raw = 1.0 - raw

        sb = params["blend"]
        try:
            img_t, mask_t, crop_info, ow, oh = apply_inpaint_crop(image, eff_mask, params)
        except Exception as e:
            print(f"[InpaintCrop] 裁剪失败: {e}")
            blank = torch.ones((1, 64, 64, 3), dtype=torch.float32)
            m = torch.zeros((1, 64, 64), dtype=torch.float32)
            return (blank, m, None, 64, 64, m)
        # 精确原始蒙版：按裁切区 (x,y,w,h) 从全幅原始蒙版截取并缩放到裁切输出尺寸，
        # 与第 1 口 image 逐像素对齐；不含 mask_grow / mask_blur，供裁切域内的调色、
        # 导出与拼接直接使用；第 2 口 mask 仍为扩散模型保留柔边容错。
        # 缩放用双线性而非 NEAREST：roto 羽化是离散阶梯，NEAREST 放大
        # 会把每级拉成宽台阶，双线性只做重采样、不额外加羽化；同尺寸时恒等无采样。
        rx, ry, rw, rh = int(crop_info["x"]), int(crop_info["y"]), int(crop_info["w"]), int(crop_info["h"])
        raw_crop = resize_mask_np(raw[ry:ry + rh, rx:rx + rw], ow, oh, "bilinear")
        raw_t = torch.from_numpy(raw_crop[None, ...].copy()).to(device=image.device, dtype=torch.float32)

        crop_info["blend"] = sb
        crop_info["blend_mode"] = _BLEND_MODE.get(blend_mode, "mask")
        result = (img_t, mask_t, crop_info, ow, oh, raw_t)
        # 按节点 id 存一份固定名源图，前端 executed 被动接收（不再 POST 重跑上游）。
        from .helpers.panel_source import panel_ui
        return panel_ui(image, unique_id, result, out_image=img_t)


class InpaintStitch:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"image": ("IMAGE", {})},
            "optional": {
                "crop_info": (H_CROP_INFO, {}),
                "mask": ("MASK", {}),
                "softness": ("INT", {"default": -1, "min": -1, "max": 150, "step": 1}),
                "blend_mode": (["继承裁剪", "蒙版", "整块裁剪"], {"default": "继承裁剪"}),
                "color_match": (["off", "subtle", "strong"], {"default": "off"}),
                # Goohai 裁剪恢复的两项：尾部 optional，旧工作流缺省补 0，不改变既有输入顺序。
                "color_restore": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0,
                                            "step": 0.05,
                                            "tooltip": "颜色还原强度：与原图同位置像素比较，鲁棒修正整块裁剪图的明度/颜色；0为关闭"}),
                "mask_grow_pct": ("INT", {"default": 0, "min": 0, "max": 30, "step": 1,
                                          "tooltip": "遮罩扩张：按蒙版白区平均边长的百分比向四周扩张融合蒙版（至少1px）；0为关闭"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "IMAGE", "MASK")
    RETURN_NAMES = ("image", "original", "mask")
    FUNCTION = "stitch"
    CATEGORY = CATEGORY

    def stitch(self, image, crop_info=None, mask=None, softness=-1,
               blend_mode="继承裁剪", color_match="off",
               color_restore=0.0, mask_grow_pct=0):
        def _blank_mask():
            if isinstance(image, torch.Tensor) and image.dim() == 4:
                return torch.zeros((int(image.shape[0]), int(image.shape[1]),
                                    int(image.shape[2])), dtype=torch.float32,
                                   device=image.device)
            return torch.zeros((1, 64, 64), dtype=torch.float32)
        if (not isinstance(crop_info, dict)
                or not isinstance(crop_info.get("image"), torch.Tensor)
                or crop_info["image"].dim() != 4
                or any(k not in crop_info for k in ("x", "y", "w", "h"))):
            return (image, image, _blank_mask())
        bm = {"继承裁剪": "from crop", "蒙版": "mask", "整块裁剪": "whole crop"}.get(blend_mode, "from crop")
        blend, mode = resolve_seam(crop_info, softness, bm)
        cm = color_match if color_match in ("off", "subtle", "strong") else "off"
        try:
            result, original, out_mask = stitch_back(crop_info, image, mask, blend, mode, cm,
                                                     color_restore=color_restore,
                                                     mask_grow_pct=mask_grow_pct,
                                                     return_mask=True)
        except Exception as e:
            print(f"[InpaintStitch] 拼接失败: {e}")
            return (image, crop_info["image"], _blank_mask())
        return (result, original, out_mask)


NODE_CLASS_MAPPINGS = {"InpaintCrop": InpaintCrop, "InpaintStitch": InpaintStitch}
NODE_DISPLAY_NAME_MAPPINGS = {"InpaintCrop": "H_Inpaint_Crop", "InpaintStitch": "H_Inpaint_Stitch"}
