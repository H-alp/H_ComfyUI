"""图像节点：背景移除 / 路径直读加载。

背景移除复用 helpers/bg_removal.py（BiRefNet + ComfyUI 核心 bg_removal_model）。
"""
import json
import os

import numpy as np
import torch
import folder_paths
import node_helpers
from PIL import Image, ImageOps, ImageSequence

from .helpers.bg_removal import (
    SENTINEL_NO_MODELS, SENTINEL_NEED_COMFY_UPDATE, _install_message, _roots_block,
    _get_cached_model, _list_models, _resolution_for_filename,
)
from .helpers.resize_engine import _I16_MODES, _resize_frame

CAT_IMAGE = "⚙️ HXD/🖼️ Image"
CAT_MASK = "⚙️ HXD/🎭 Mask"

_LOAD_DEFAULTS = {
    "mode": "off", "target_w": 1024, "target_h": 1024,
    "longest": 1024, "factor": 1.0, "max_mp": 0.0, "snap": 0, "resample": "lanczos",
}


def _parse_load_state(state_json):
    if not state_json:
        return dict(_LOAD_DEFAULTS)
    try:
        parsed = json.loads(state_json)
        merged = dict(_LOAD_DEFAULTS)
        merged.update({k: v for k, v in parsed.items() if k in _LOAD_DEFAULTS})
        return merged
    except Exception:
        return dict(_LOAD_DEFAULTS)


class BackgroundRemoval:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {}),
                "model": (_list_models(), {}),
            }
        }

    RETURN_TYPES = ("IMAGE", "MASK", "MASK")
    RETURN_NAMES = ("image", "mask", "inverted_mask")
    FUNCTION = "execute"
    CATEGORY = CAT_MASK

    def execute(self, image, model):
        if model == SENTINEL_NEED_COMFY_UPDATE:
            raise ValueError("背景移除：ComfyUI 缺少 comfy.bg_removal_model 核心模块，请更新 ComfyUI 后重启。")
        if model == SENTINEL_NO_MODELS:
            raise ValueError(_install_message())
        ckpt_path = folder_paths.get_full_path("background_removal", model)
        if not ckpt_path or not os.path.isfile(ckpt_path):
            raise ValueError(f"背景移除：找不到模型 {model!r}。搜索路径：\n" + _roots_block())
        image_size = _resolution_for_filename(model)
        bg_model = _get_cached_model(ckpt_path, image_size)
        mask = bg_model.encode_image(image)
        if mask.ndim == 4 and mask.shape[1] == 1:
            mask = mask.squeeze(1)
        elif mask.ndim == 4 and mask.shape[-1] == 1:
            mask = mask.squeeze(-1)
        mask = mask.to(device=image.device, dtype=image.dtype)
        image_rgba = torch.cat([image[..., :3], mask.unsqueeze(-1)], dim=-1)
        return (image_rgba, mask, 1.0 - mask)


def _decode_pil(img, basename, state_json=""):
    """把一张已打开的 PIL 图解码为 (IMAGE, MASK, width, height, basename)。

    与路径来源无关：只负责把已打开的 PIL 图解码为张量；
    state_json 为空时不做任何缩放，保持原尺寸。
    """
    output_images, output_masks = [], []
    orig_w = orig_h = final_w = final_h = None
    try:
        import comfy.model_management as _mm
        tensor_dtype = _mm.intermediate_dtype()
    except Exception:
        tensor_dtype = torch.float32

    state = _parse_load_state(state_json)

    for frame in ImageSequence.Iterator(img):
        frame = node_helpers.pillow(ImageOps.exif_transpose, frame)
        if frame.mode == "I":
            frame = frame.point(lambda px: px * (1 / 255))
        elif frame.mode in _I16_MODES:
            frame = frame.convert("I").point(lambda px: px * (1 / 257))
        rgb = frame.convert("RGB")
        if orig_w is None:
            orig_w, orig_h = rgb.size
        if rgb.size != (orig_w, orig_h):
            continue
        if "A" in frame.getbands():
            alpha = np.array(frame.getchannel("A")).astype(np.float32) / 255.0
            mask_pil = Image.fromarray(((1.0 - alpha) * 255).astype(np.uint8), mode="L")
        elif frame.mode == "P" and "transparency" in frame.info:
            alpha = np.array(frame.convert("RGBA").getchannel("A")).astype(np.float32) / 255.0
            mask_pil = Image.fromarray(((1.0 - alpha) * 255).astype(np.uint8), mode="L")
        else:
            mask_pil = Image.new("L", rgb.size, 0)

        rgb_r, mask_r, fw, fh = _resize_frame(rgb, mask_pil, state, orig_w, orig_h)
        final_w, final_h = fw, fh
        arr = np.array(rgb_r).astype(np.float32) / 255.0
        output_images.append(torch.from_numpy(arr)[None,].to(dtype=tensor_dtype))
        marr = np.array(mask_r).astype(np.float32) / 255.0
        output_masks.append(torch.from_numpy(marr).unsqueeze(0).to(dtype=tensor_dtype))
        if img.format == "MPO":
            break

    if len(output_images) == 0:
        zeros = torch.zeros((1, 64, 64, 3), dtype=tensor_dtype)
        zmask = torch.zeros((1, 64, 64), dtype=tensor_dtype)
        return zeros, zmask, 64, 64, basename

    out_img = torch.cat(output_images, dim=0) if len(output_images) > 1 else output_images[0]
    out_mask = torch.cat(output_masks, dim=0) if len(output_masks) > 1 else output_masks[0]
    if final_w is None:
        final_w, final_h = orig_w, orig_h
    return out_img, out_mask, int(final_w), int(final_h), basename


def _decode_abs_path(abs_path):
    """LoadImagePath 用：直接从绝对路径读取，零复制、不依赖 input 目录。

    允许读取本机任意可读图片文件——这是该节点的唯一目的。
    """
    if not abs_path or not os.path.isfile(abs_path):
        raise ValueError(f"图片文件不存在: {abs_path!r}")
    img = node_helpers.pillow(Image.open, abs_path)
    basename = os.path.splitext(os.path.basename(abs_path))[0]
    return _decode_pil(img, basename, "")


_IMAGE_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".jpe", ".jfif", ".webp", ".bmp", ".dib",
    ".gif", ".tif", ".tiff", ".exr", ".hdr", ".avif", ".ppm", ".pgm",
    ".pbm", ".pam", ".tga",
})


def resolve_group_paths(path, multi=True, limit=50, sort_by="name"):
    """图像组路径解析：文件夹 / 分号分隔多文件 / 单文件 -> 有序文件路径列表。

    multi=False 只取单文件（等同 LoadImagePath）；multi=True 时：
      * 目录：列出目录内已知图片格式（不递归），按文件名或 mtime 排序；
      * 多路径：用 ; 、| 或换行分隔，逐个保留，目录项再展开。
    limit 截断防一次读入过多；脏项静默跳过，绝不抛异常。
    """
    if not isinstance(path, str) or not path.strip():
        return []
    if not multi:
        return [path.strip()] if os.path.isfile(path.strip()) else []
    raw_parts = [p.strip() for p in path.replace("|", ";").replace("\n", ";").split(";") if p.strip()]
    out = []
    for part in raw_parts:
        if os.path.isdir(part):
            try:
                names = [n for n in os.listdir(part)
                         if os.path.splitext(n)[1].lower() in _IMAGE_EXTS]
            except OSError:
                continue
            if sort_by == "mtime":
                names.sort(key=lambda n: _safe_mtime(os.path.join(part, n)))
            else:
                names.sort()
            out.extend(os.path.join(part, n) for n in names)
        elif (os.path.isfile(part)
              and os.path.splitext(part)[1].lower() in _IMAGE_EXTS):
            out.append(part)
    return out[:max(1, int(limit))]


def _safe_mtime(p):
    try:
        return os.stat(p).st_mtime_ns
    except OSError:
        return 0


class LoadImagePath:
    """从本机任意位置直接读取图片的加载节点（零复制）。

    单图模式（默认，multi 关）：path 填图片的绝对路径；点「浏览」按钮打开 HXD
    图像浏览器选图，选中写回绝对路径——不复制、不依赖 input 目录。

    图像组模式（勾选 multi）：path 填文件夹路径（或 ; / | 分隔的多路径），
    一次读入整组图，每张独立保留原始尺寸、不 padding 不拉伸；image_group 出口
    输出整包（OUTPUT_IS_LIST），直接接 H_ImageAlign / H_ManualAlign 做全景。
    原 5 个出口仍按 index 索引取组里的单张，旧连线零改动。

    原图改动后重新 Run 即读到最新内容（IS_CHANGED 按时间戳+大小）。
    与 Save Image (path) 共用同一个图像浏览器。
    """

    DESCRIPTION = (
        "从本机任意路径读取图片（不复制到 input）。\n"
        "【单图】默认勾选 multi=关：path 填图片绝对路径，或点「浏览图片」按钮选图。"
        "输出 image 图像 / mask 透明遮罩 / filename 文件名 / width / height。\n"
        "【图像组】勾选 multi：path 填文件夹路径（或 ; 分隔多个图片路径），"
        "整组读入、每张保留原尺寸不拉伸。多出 image_group 出口=整包图像组"
        "（直接接 H_ImageAlign/H_ManualAlign 做全景，不会被展开成逐帧）；"
        "原 image 等 5 口按 index 取组里第几张（0=第一张）。\n"
        "multi/index/limit/sort_by 收在「高级输入」里：节点底部 Advanced 按钮"
        "或右键菜单 Show Advanced 点开才显示；浏览面板的「多选/使用当前目录」"
        "仍会自动打开 multi。\n"
        "在 path 贴入文件或文件夹路径后点「浏览图片」会直接定位到该目录。"
        "原图改动后重新 Run 即读到最新内容。与 Save Image (path) 共用浏览器。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "path": ("STRING", {"default": "", "multiline": False,
                                    "placeholder": "图片绝对路径；勾上 multi 后可填文件夹路径"}),
            },
            "optional": {
                # advanced=True 是 ComfyUI 官方「高级输入」标记：Vue 节点底部
                # 出现 Advanced 按钮、右侧面板收进「高级输入」折叠；经典画布
                # 由 web/hxd_image_browser.js 再写 widget.advanced 打开右键菜单。
                # 默认视图只留 path + 浏览按钮，普通用户不用看见这 4 项。
                "multi": ("BOOLEAN", {"default": False, "advanced": True,
                                      "tooltip": "图像组开关：勾选=path 按文件夹/多路径整组读入（image_group 出口出整包）；不勾=单图"}),
                "index": ("INT", {"default": 0, "min": 0, "max": 200, "step": 1, "advanced": True,
                                  "tooltip": "单图口(image/mask/filename/width/height)取图像组里第几张，0=第一张；单图模式忽略"}),
                "limit": ("INT", {"default": 50, "min": 1, "max": 200, "step": 1, "advanced": True,
                                  "tooltip": "图像组最多加载多少张（上限 200）"}),
                "sort_by": (["name", "mtime"], {"default": "name", "advanced": True,
                                                "tooltip": "文件夹模式排序：文件名 / 修改时间"}),
            }
        }

    # 前 5 口保持原位（旧工作流连线零改动），末尾追加 image_group 整包出口。
    # OUTPUT_IS_LIST 逐口生效：只有 image_group 是 list，前 5 口出单张（按 index）。
    # 实测 execution.merge_result_data([...], obj)：list 口 extend 成整包、普通口 append 单值。
    RETURN_TYPES = ("IMAGE", "MASK", "STRING", "INT", "INT", "IMAGE")
    RETURN_NAMES = ("image", "mask", "filename", "width", "height", "image_group")
    OUTPUT_IS_LIST = (False, False, False, False, False, True)
    OUTPUT_TOOLTIPS = (
        "单图：multi 关=path 那张；multi 开=图像组里第 index 张。",
        "对应单图的透明通道遮罩（无 alpha 为全 0）。",
        "对应单图的文件名（不含扩展名）。",
        "对应单图的原始宽度（像素）。",
        "对应单图的原始高度（像素）。",
        "图像组整包：每张独立一项、保留原尺寸不拉伸；直接接 H_ImageAlign/H_ManualAlign。",
    )
    FUNCTION = "load_image"
    CATEGORY = CAT_IMAGE

    @classmethod
    def IS_CHANGED(cls, path, multi=False, index=0, limit=50, sort_by="name"):
        # IS_CHANGED / VALIDATE_INPUTS 必须接住全部输入（连线输入恒 None，
        # execution.py:97 mark_missing → None）；抛异常会被写成 NaN 令全图重跑。
        try:
            if bool(multi):
                parts = []
                for p in resolve_group_paths(path, True, int(limit), sort_by):
                    st = os.stat(p)
                    parts.append("%s:%d:%d" % (p, st.st_mtime_ns, st.st_size))
                return "|".join(parts) or "empty"
            st = os.stat(path)
            return f"{st.st_mtime_ns}:{st.st_size}"
        except (OSError, TypeError, ValueError):
            return "missing"

    @classmethod
    def VALIDATE_INPUTS(cls, path, multi=False, index=0, limit=50, sort_by="name"):
        # 连线输入在验证阶段为 None，必须放行；真实路径到执行阶段才校验。
        if path is None:
            return True
        if not isinstance(path, str) or not path.strip():
            return "请先选择或填写图片路径"
        # 图像组模式（或 multi 本身是未解析的连线输入 None）：path 可能是文件夹/多路径，
        # 交给 resolve_group_paths 在执行阶段解析，验证阶段保守放行（铁律：连线输入恒 None 不抛不误杀）。
        if multi is None or bool(multi):
            return True
        # 单图模式：保留旧语义，不存在的具体文件明确报错（旧工作流/测试依赖此提示）。
        if not os.path.isfile(path):
            return f"文件不存在: {path}"
        return True

    def load_image(self, path, multi=False, index=0, limit=50, sort_by="name"):
        group = resolve_group_paths(path, bool(multi), int(limit), sort_by)
        if not group and not bool(multi) and isinstance(path, str) and os.path.isfile(path):
            group = [path]  # 兼容扩展名不在白名单、但 PIL 可读的旧文件
        if not group and not bool(multi):
            # 单图模式保持旧语义：脏路径直接抛，交给 VALIDATE_INPUTS / 用户提示。
            raise ValueError(f"图片文件不存在: {path!r}")
        decoded = []
        for p in group:
            try:
                decoded.append(_decode_abs_path(p))
            except Exception as e:
                print("[HXD LoadImagePath] skipped %s: %s" % (p, e))
        if not decoded:
            # 图像组模式 1.59 铁律：脏输入兜底不抛异常，给最小黑图占位。
            z = torch.zeros((1, 8, 8, 3), dtype=torch.float32)
            zm = torch.zeros((1, 8, 8), dtype=torch.float32)
            imgs, masks, names, widths, heights = [z], [zm], [""], [8], [8]
        else:
            imgs = [d[0] for d in decoded]
            masks = [d[1] for d in decoded]
            widths = [int(d[2]) for d in decoded]
            heights = [int(d[3]) for d in decoded]
            names = [d[4] for d in decoded]
        # 单图 5 口按 index 取（clamp 防越界）；image_group 口回整包 list。
        try:
            idx = max(0, min(int(index), len(imgs) - 1))
        except (TypeError, ValueError):
            idx = 0
        return (imgs[idx], masks[idx], names[idx], widths[idx], heights[idx], imgs)


NODE_CLASS_MAPPINGS = {
    "BackgroundRemoval": BackgroundRemoval,
    "LoadImagePath": LoadImagePath,   # 显示名 Load Image (path)
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "BackgroundRemoval": "Remove Background",
    "LoadImagePath": "H_Load_Image (path)",
}
