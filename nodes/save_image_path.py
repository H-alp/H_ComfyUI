# -*- coding: utf-8 -*-
"""Save Image (path)：把官方 Save Image (Advanced) 的输出目录改为任意指定路径。

衍生来源：ComfyUI 自带 comfy_extras/nodes_images.py::SaveImageAdvanced（GPL-3.0）。
本文件沿用官方的 V3 schema（PNG/EXR/AVIF、位深、色彩空间、动画、元数据）
及官方编码函数 _encode_image / _save_avif / inject_*_metadata，只改：
  1) filename_prefix（只能写 output 目录）→ path（任意绝对路径）；
  2) 官方先写 output 再返回 gallery 项 → 先写临时目录，再移动到 path。
GPL-3.0 衍生声明：原实现 Copyright (C) ComfyUI 贡献者，按 GPL-3.0 授权；
本衍生修改同样遵循 GPL-3.0。
"""
import io
import os
import re
import shutil
import tempfile
import uuid

import numpy as np
import torch
from PIL import Image as PILImage

import folder_paths
from comfy.cli_args import args
from comfy_api.latest import IO
from comfy_extras import nodes_images as _official
from server import PromptServer

CAT_IMAGE = "⚙️ HXD/🖼️ Image"

# 真正需要剥离的「扩展名」只认已知图片格式。
# 很多下载站的图片名里带数字后缀（如 pexels-arthouse-studio-8225847.0328.jpg，
# LoadImagePath 的 filename 输出为 pexels-arthouse-studio-8225847.0328），
_KNOWN_IMAGE_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".jpe", ".jfif", ".webp", ".bmp", ".dib",
    ".gif", ".tif", ".tiff", ".exr", ".hdr", ".avif", ".ppm", ".pgm",
    ".pbm", ".pam", ".ico", ".tga", ".dds", ".psd",
})


def _strip_image_ext(name):
    """只去掉已知图片扩展名；其他后缀（含 .0328 这类数字段）视为文件名一部分。"""
    text = str(name or "")
    stem, ext = os.path.splitext(text)
    return stem if ext.lower() in _KNOWN_IMAGE_EXTS else text


def _move_file(src, dst):
    """临时文件移动到目标路径，跨盘（Windows 不同卷）自动退化为复制+删除。"""
    try:
        os.replace(src, dst)
    except OSError:
        shutil.move(src, dst)


def _compose_alpha(images, alpha):
    """把可选 MASK 拼成 RGBA 第 4 通道；未接 alpha 时原样返回。

    MASK 语义为白=不透明、黑=透明（与 H_AlphaMerge / H_Premult 一致）。
    图像已带 alpha 时以传入的 MASK 覆盖第 4 通道；单通道先扩成 RGB。
    batch 不足按末帧补齐、多出截断；尺寸不一致时双线性缩放到图像尺寸。
    """
    if alpha is None or not isinstance(alpha, torch.Tensor) or alpha.numel() == 0:
        return images
    if images.ndim == 2:
        images = images.unsqueeze(-1)
    if images.ndim != 4:
        return images
    a = alpha
    if a.ndim >= 4:
        a = a[..., 3] if a.shape[-1] >= 4 else a[..., 0]
    if a.ndim == 2:
        a = a.unsqueeze(0)
    if a.ndim != 3:
        return images
    b, h, w, c = images.shape
    if a.shape[0] == 1 and b > 1:
        a = a.expand(b, -1, -1)
    elif a.shape[0] > b:
        a = a[:b]
    elif a.shape[0] != b:
        a = torch.cat((a, a[-1:].expand(b - a.shape[0], -1, -1)), dim=0)
    if a.shape[1:3] != (h, w):
        a = torch.nn.functional.interpolate(
            a.unsqueeze(1).to(dtype=torch.float32), size=(h, w),
            mode="bilinear", align_corners=False,
        ).squeeze(1)
    a = a.to(device=images.device, dtype=images.dtype).clamp(0.0, 1.0)
    if c == 4:
        return torch.cat((images[..., :3], a.unsqueeze(-1)), dim=-1)
    if c == 1:
        images = images.expand(-1, -1, 3)
    elif c != 3:
        return images
    return torch.cat((images, a.unsqueeze(-1)), dim=-1)


def _encode_jpeg(image, quality=90):
    """把 HxWxC tensor 编码成 JPEG 字节（PIL）。

    JPEG 不支持 alpha：RGBA 丢掉 alpha 通道，单通道写灰度 L，其余按 RGB 处理。
    刻意不接收 prompt/extra_pnginfo —— 本节点 JPG 分支不写入任何工作流或提示词元数据。
    """
    arr = 255.0 * image.detach().cpu().numpy()
    pixels = np.clip(arr, 0, 255).astype(np.uint8)
    if pixels.ndim == 3:
        if pixels.shape[-1] == 1:
            pixels = pixels[..., 0]
        elif pixels.shape[-1] == 4:
            pixels = pixels[..., :3]
    buffer = io.BytesIO()
    PILImage.fromarray(pixels).save(buffer, format="JPEG", quality=int(quality))
    return buffer.getvalue()


def _encode_webp(image, quality=90, lossless=False):
    """把 HxWxC tensor 编码成 WebP 字节（PIL）。

    对标 WAS Image Save 的 webp 分支：quality 1-100、lossless 开关（无损时忽略 quality）。
    WebP 支持 alpha：RGBA 保留 alpha 通道，单通道写灰度 L，其余按 RGB。
    刻意不接收 prompt/extra_pnginfo —— WebP 分支与本节点 JPG 分支一致，不写任何元数据。
    """
    arr = 255.0 * image.detach().cpu().numpy()
    pixels = np.clip(arr, 0, 255).astype(np.uint8)
    if pixels.ndim == 3:
        if pixels.shape[-1] == 1:
            pixels = pixels[..., 0]
    buffer = io.BytesIO()
    PILImage.fromarray(pixels).save(
        buffer, format="WEBP", quality=int(quality), lossless=bool(lossless), method=6
    )
    return buffer.getvalue()


def _preview_images(images, names=None):
    """把保存的图像另写成 temp PNG，生成 DisplayAny 同款图片引用供节点内预览。

    保存目标可能是任意绝对路径，官方 /view 只认 input/output/temp，
    所以预览走 temp 副本（与 DisplayAny 的 temp_file + hxd_display 协议一致）。
    names 传入真实保存文件名时，temp 副本沿用该文件名（放在独立子目录避免
    与实际文件冲突），这样任务队列的资产显示名就是用户定义的文件名，而不是
    ComfyUI 自动生成的 ComfyUItemp_* 临时名。
    转换失败不会影响保存本身——预览失败时返回空列表即可。
    """
    try:
        base = folder_paths.get_temp_directory()
        # 独立子目录：预览文件名与真实保存文件名一致也不会互相覆盖。
        directory = os.path.join(base, "hxd_save_preview")
        os.makedirs(directory, exist_ok=True)
        refs = []
        for index, image in enumerate(images):
            arr = 255.0 * image.detach().cpu().numpy()
            pixels = np.clip(arr, 0, 255).astype(np.uint8)
            if pixels.ndim == 3 and pixels.shape[-1] == 1:
                pixels = pixels[..., 0]
            elif pixels.ndim == 3 and pixels.shape[-1] == 4:
                # PNG 预览保留 alpha；不透明合成交给浏览器。
                pass
            real_name = None
            if names and index < len(names):
                real_name = os.path.basename(names[index]) if names[index] else None
            # 沿用真实文件名的主体作为 temp 预览名，扩展名统一为 .png
            # （预览字节是 PNG；/view 按后缀决定 MIME，必须是 .png）。
            # 这样任务队列显示的资产名仍是用户定义的文件名主体。
            if real_name and re.fullmatch(r"[A-Za-z0-9_.()\[\] -]+", real_name):
                stem = os.path.splitext(real_name)[0] or "hxd_save"
                filename = stem + ".png"
            else:
                filename = f"hxd_save_{uuid.uuid4().hex}.png"
            PILImage.fromarray(pixels).save(os.path.join(directory, filename), compress_level=1)
            refs.append({"filename": filename, "subfolder": "hxd_save_preview", "type": "temp"})
        return refs
    except Exception as error:
        print(f"[HXD SaveImagePath] 预览生成失败（不影响保存）: {error}")
        return []


def _safe_prefix(prefix, fallback="HXD"):
    """把前缀清洗成可作文件名的形式：去掉路径分隔符与 Windows 非法字符。

    用户把前缀框留空时回退到 fallback（目录模式 HXD / 文件名模式 image）。
    file_name 连线模式沿用此函数：单个文件名里不允许出现目录分隔符。
    """
    text = str(prefix or "").strip()
    text = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", text)
    return text or fallback


def _clean_segment(segment):
    """清洗 filename_prefix 的单个路径段（'/' 已在外层拆分，这里处理其余非法字符）。"""
    text = str(segment or "").strip()
    text = re.sub(r'[\\:*?"<>|\r\n\t]', "_", text)
    return text.strip(" .")  # Windows 文件名不能以空格/点结尾


def _split_prefix(prefix, fallback="HXD"):
    """把 filename_prefix 拆成 (子目录段列表, 文件名前缀)。

    '/' 是子目录分隔符：'A/B/Paint' → (['A', 'B'], 'Paint')；'A/' → (['A'], fallback)。
    不含 '/' 时整串仍是文件名前缀（旧行为，零回归）。空段与 . / .. 一律丢弃，
    避免 prefix 把文件写到 path 指定目录之外。
    """
    text = str(prefix or "").strip()
    if not text:
        return [], fallback
    if "/" not in text:
        return [], _safe_prefix(text) or fallback
    segments = []
    for part in text.split("/"):
        part = _clean_segment(part)
        if part and part not in (".", ".."):
            segments.append(part)
    if not segments:
        return [], fallback
    if text.endswith("/"):
        # 末尾有 '/'：全是子目录，文件名前缀回退默认值
        return segments, fallback
    return segments[:-1], segments[-1]


def _dir_targets(directory, file_format, total, prefix=None):
    """目录模式：prefix 中的 '/' 建子目录，最后一段作文件名前缀，00001 递增不覆盖。"""
    subdirs, file_prefix = _split_prefix(prefix)
    target_dir = os.path.join(directory, *subdirs) if subdirs else directory
    os.makedirs(target_dir, exist_ok=True)
    ext = "." + file_format
    stem = file_prefix + "_"
    used = set()
    try:
        for name in os.listdir(target_dir):
            low = name.lower()
            if low.startswith(stem.lower()) and low.endswith(ext):
                used.add(low)
    except OSError:
        pass
    out = []
    number = 1
    while len(out) < total:
        candidate = f"{stem}{number:05d}{ext}"
        low = candidate.lower()
        if low not in used:
            out.append(os.path.join(target_dir, candidate))
            used.add(low)
        number += 1
    return out


def _name_targets(directory, name, file_format, total):
    """接入文件名模式：先试纯文件名，已存在才 _00001 递增（无同名直接保存）。"""
    os.makedirs(directory, exist_ok=True)
    ext = "." + file_format
    raw = _strip_image_ext(str(name or "").strip())  # 只剥离已知图片扩展名，保留 .0328 等数字后缀
    stem = _safe_prefix(raw)
    base = os.path.join(directory, stem)
    used = set()
    out = []
    number = 0
    while len(out) < total:
        candidate = base + ext if number == 0 else f"{base}_{number:05d}{ext}"
        low = os.path.normcase(candidate)
        if low not in used and not os.path.exists(candidate):
            out.append(candidate)
            used.add(low)
        number += 1
    return out


def _target_paths(path, file_format, fmt_opts, count, prefix=None):
    """把 path 控件解析成一组最终文件绝对路径。

    path 可以是完整文件路径（原样使用，缺扩展名时按 format 补），
    也可以是目录（已存在的目录，或以 \\ / 结尾）：此时直接存进该目录，
    自动命名为 <prefix>_00001.ext、_00002.ext…；prefix 里的 / 会再建一层子目录；
    跳过已存在的文件。
    """
    if not isinstance(path, str) or not path.strip():
        raise ValueError("Save Image (path)：请先填写保存路径，或点节点上的浏览按钮选择。")
    raw = path.strip()
    target = os.path.abspath(os.path.expanduser(raw))
    animated = file_format == "avif" and fmt_opts.get("save_mode", {}).get("save_mode") == "animated"
    total = 1 if animated else max(1, count)

    # 目录模式：目标已存在且是目录，或路径以分隔符结尾（即使目录尚未创建）。
    if os.path.isdir(target) or raw.endswith(("/", "\\")):
        return _dir_targets(target, file_format, total, prefix)

    stem, ext = os.path.splitext(target)
    ext = ext.lower()
    if ext and ext != "." + file_format:
        raise ValueError(
            f"Save Image (path)：扩展名 {ext} 与下方 format 的 {file_format} 不一致，"
            "请改成一致或去掉扩展名。"
        )
    ext = ext or "." + file_format
    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)

    out = []
    for index in range(total):
        if "%batch_num%" in stem:
            base = stem.replace("%batch_num%", f"{index + 1:05d}")
        elif total > 1:
            base = f"{stem}_{index + 1:05d}"
        else:
            base = stem
        out.append(base + ext)
    return out


class SaveImagePath(IO.ComfyNode):
    """官方 Save Image (Advanced) 的路径版：保留全部格式选项，把文件保存到 path。"""

    @classmethod
    def define_schema(cls):
        # 直接复用官方高级节点的 schema，仅替换路径控件与节点元信息，
        schema = _official.SaveImageAdvanced.define_schema()
        # 官方 format 只有 png/exr/avif。这里追加 jpg / webp（本节点自写 PIL 编码）：
        # define_schema() 每次返回全新 schema/options 列表，append 不会污染官方节点。
        # JPG / WebP 刻意不写任何元数据（prompt/workflow/hxd_prompt 全不写）。
        for inp in schema.inputs:
            if inp.id == "format":
                inp.options.append(IO.DynamicCombo.Option("jpg", [
                    IO.Int.Input(
                        "quality",
                        default=90,
                        min=1,
                        max=100,
                        tooltip="JPEG 质量 1-100（越高越清晰、文件越大）。"
                                "JPG 不写入任何元数据：工作流、prompt、提示词均不写，适合导出无信息图片。",
                    ),
                ]))
                # WebP：对标 WAS Image Save 的 webp 分支，quality + lossless 无损开关。
                inp.options.append(IO.DynamicCombo.Option("webp", [
                    IO.Int.Input(
                        "quality",
                        default=90,
                        min=1,
                        max=100,
                        tooltip="WebP 质量 1-100（越高越清晰、文件越大）；开启无损时此项忽略。",
                    ),
                    IO.Boolean.Input(
                        "lossless",
                        default=False,
                        tooltip="WebP 无损模式：保留每个像素、文件更大；关闭时按上方 quality 有损压缩。",
                    ),
                ]))
                break
        schema.node_id = "SaveImagePath"
        schema.display_name = "H_Save_Image (path)"
        schema.category = CAT_IMAGE
        schema.description = (
            "基于官方 Save Image (Advanced) 改造：把图像保存到任意指定路径，"
            "不入 ComfyUI output 目录。path 有两种填法："
            "① 完整文件路径（如 D:\\Pictures\\out.png）＝存成该文件；"
            "② 只填文件夹（如 E:\\CMDX，或以 \\ 结尾）＝存进该文件夹，"
            "用 filename_prefix 作前缀自动命名（如填 Photo → Photo_00001.png；"
            "前缀里的 / 表示再建一层子目录，如填 Paint-Face Main Camera SD/Paint → "
            "在该子目录里存 Paint_00001.png，可多级 A/B/Paint；"
            "默认留空，留空则回退 HXD → HXD_00001.png、HXD_00002.png…），跳过已存在文件不覆盖。"
            "filename_prefix 只在「只填文件夹」时生效；"
            "完整文件路径模式下以 path 为准、前缀不生效。"
            "file_name 是可选的文件名连线入口（如接入 Load Image (path) 的 filename 输出）："
            "接入后以该文件名为准（path 决定存到哪个目录），同名才 _00001 递增、无同名直接保存；"
            "只剥离已知图片扩展名再按 format 补齐，数字后缀（如 .0328）视为文件名的一部分保留；"
            "不接则走上面的 path/前缀逻辑。"
            "也可点「浏览保存位置」打开与 Load Image (path) 共用的 HXD 图像浏览器："
            "点已有图片＝覆盖该文件，点「使用当前目录」＝把该纯目录写进 path（文件名交给前缀生成）。"
            "格式选项（PNG/EXR/AVIF、位深、色彩空间、动画）与官方高级节点完全一致，"
            "另追加 JPG（PIL 编码，quality 1-100，RGBA 自动去 alpha、单通道写灰度）和 "
            "WebP（PIL 编码，quality 1-100 + lossless 无损开关，对标 WAS，保留 alpha）；"
            "没写扩展名时按 format 补齐，完整文件路径模式下批量图按 _00001、_00002… 编号，"
            "%batch_num% 也会替换为编号。父目录不存在会自动创建。"
            "PNG/EXR/AVIF 照常写入工作流元数据；JPG/WebP 刻意不写任何元数据"
            "（prompt/workflow/hxd_prompt 全都不写），用于导出不带工作流与提示词信息的图片。"
            "prompt_text 是可选的提示词入口（可连线接入上游提示词节点，也可直接填）："
            "非空时作为 hxd_prompt 字段写入图像元数据（PNG tEXt / EXR attribute / AVIF metadata；"
            "JPG/WebP 不写），与官方 prompt/workflow 元数据并存；留空则不写该字段。"
            "alpha 是可选透明通道入口（MASK）：接入后拼成 RGBA 第 4 通道再编码，"
            "白=不透明、黑=透明；PNG 用 channels=auto 或 RGBA (4 channels)、WebP、EXR 均保留 alpha，"
            "JPG 自动去 alpha，AVIF 编码器不支持 alpha 会明确报错；不接则按原图通道保存。"
        )
        schema.search_aliases = ["save", "save image", "export image", "output image", "write image", "path"]
        for index, inp in enumerate(schema.inputs):
            if inp.id == "filename_prefix":
                schema.inputs[index] = IO.String.Input(
                    "path",
                    default="",
                    placeholder="文件完整路径 D:\\Pictures\\out.png，或只填文件夹 E:\\CMDX（自动命名）",
                    tooltip="可填完整文件路径（存成该文件），也可只填文件夹（用 filename_prefix 自动命名）；"
                            "点节点上的浏览按钮可与 Load Image (path) 共用图像浏览器",
                )
                break
        # 官方原有的 filename_prefix 上面已被换成 path，这里在末尾补回一个同名前缀控件，
        # 供「只填文件夹」模式命名。追加在末尾 → 旧工作流按名注入、用默认值，不错位。
        schema.inputs.append(IO.String.Input(
            "filename_prefix",
            default="",
            tooltip="只填文件夹时生效：填 Photo → Photo_00001.png；"
                    "含 / 时建子目录，如 A/Paint → A 子目录里的 Paint_00001.png（可多级、末尾 / 用默认前缀）；"
                    "留空用 HXD 作前缀；完整文件路径或接入 file_name 时此项不生效",
        ))
        # 文件名入口：纯连线插槽（force_input），可从 Load Image (path) 的 filename 输出接入。
        # 接入后以该文件名为准：同名才 _00001 递增，无同名直接保存；未接入走 path/前缀逻辑。
        schema.inputs.append(IO.String.Input(
            "file_name",
            optional=True,
            force_input=True,
            tooltip="可选：接入文件名（如 Load Image (path) 的 filename 输出）；"
                    "接入后覆盖 path 里的文件名和 filename_prefix，同名自动递增序列；"
                    "只去掉已知图片扩展名，.0328 之类数字后缀保留",
        ))
        # 提示词入口：可连线也可直接填。追加在末尾 → 旧工作流按名注入、用默认值，不错位。
        schema.inputs.append(IO.String.Input(
            "prompt_text",
            optional=True,
            tooltip="可选：生图用的提示词，可连线接入也可直接填；"
                    "非空时写入图像元数据 hxd_prompt（PNG tEXt / EXR / AVIF），"
                    "与官方 prompt/workflow 元数据并存；留空不写。"
                    "需关闭元数据注入时由 ComfyUI 的 --disable-metadata 统一控制",
        ))
        # 透明通道入口：追加在末尾 → 旧工作流按名注入、用默认值，不错位。
        schema.inputs.append(IO.Mask.Input(
            "alpha",
            optional=True,
            tooltip="可选透明通道（MASK）：白=不透明、黑=透明；接入后拼成 RGBA 第 4 通道，"
                    "PNG（channels=auto 或 RGBA）/ WebP / EXR 保留 alpha，JPG 自动去 alpha，"
                    "AVIF 不支持 alpha；不接则按原图通道保存",
        ))
        return schema

    @classmethod
    def execute(cls, images, path, format, filename_prefix="", file_name=None,
                prompt_text=None, alpha=None) -> IO.NodeOutput:
        if images is None or getattr(images, "shape", None) is None or images.shape[0] == 0:
            raise ValueError("Save Image (path)：没有可保存的图像。")
        file_format = format["format"]
        if alpha is not None and file_format == "avif":
            raise ValueError("Save Image (path)：AVIF 编码器不支持 alpha 通道，请改用 PNG / WebP / EXR，或断开 alpha。")
        images = _compose_alpha(images, alpha)
        # JPG 子参数只有 quality，没有 bit_depth / input_color_space，用 .get 兜底。
        bit_depth = format.get("bit_depth", "8-bit")
        colorspace = format.get("input_color_space", "sRGB")
        animated = file_format == "avif" and format.get("save_mode", {}).get("save_mode") == "animated"
        total = 1 if animated else int(images.shape[0])
        if isinstance(file_name, str) and file_name.strip():
            # 接入文件名：path 决定保存目录（填目录直接用，填文件路径取其所在目录）。
            raw = path.strip() if isinstance(path, str) else ""
            if not raw:
                raise ValueError("Save Image (path)：接入文件名时仍需填写保存目录（path）。")
            target = os.path.abspath(os.path.expanduser(raw))
            directory = target if os.path.isdir(target) or raw.endswith(("/", "\\")) else os.path.dirname(target)
            targets = _name_targets(directory, file_name, file_format, total)
        else:
            targets = _target_paths(path, file_format, format, int(images.shape[0]), filename_prefix)

        holder = getattr(cls, "hidden", None)  # V3 框架注入；离线/直接调用时为 None
        prompt = getattr(holder, "prompt", None) if holder is not None else None
        extra_pnginfo = getattr(holder, "extra_pnginfo", None) if holder is not None else None
        write_metadata = not args.disable_metadata
        # 提示词入口：写入 hxd_prompt 字段，与官方 prompt/workflow 元数据走同一条注入
        # 路径（PNG tEXt / EXR attribute / AVIF metadata）。复制 dict 避免污染框架
        # 共享的 extra_pnginfo；受 --disable-metadata 统一控制，空串不写。
        if write_metadata and isinstance(prompt_text, str) and prompt_text.strip():
            extra_pnginfo = dict(extra_pnginfo) if isinstance(extra_pnginfo, dict) else {}
            extra_pnginfo["hxd_prompt"] = prompt_text

        saved = []
        extra_ui = {}
        with tempfile.TemporaryDirectory(prefix="hxd_save_path_") as tmpdir:
            if file_format == "avif":
                metadata = None
                if write_metadata:
                    metadata = {}
                    if prompt is not None:
                        metadata["prompt"] = prompt
                    if extra_pnginfo:
                        metadata.update(extra_pnginfo)
                save_mode = format["save_mode"]
                animated = save_mode["save_mode"] == "animated"
                batches = [images] if animated else images.unsqueeze(1)
                for batch_number, batch in enumerate(batches):
                    tmp = os.path.join(tmpdir, f"{batch_number:05d}.avif")
                    _official._save_avif(
                        batch, tmp, bit_depth, colorspace, format["crf"],
                        fps=save_mode.get("fps", 1.0),
                        loop_count=save_mode.get("loop_count") if animated else None,
                        metadata=metadata,
                    )
                    _move_file(tmp, targets[batch_number])
                    saved.append({"path": targets[batch_number],
                                  "filename": os.path.basename(targets[batch_number]),
                                  "format": file_format})
                if animated and len(images) > 1:
                    extra_ui["animated"] = (True,)
            else:
                asset_manager = getattr(PromptServer.instance, "asset_manager", None)
                write_previews = file_format == "exr" and getattr(asset_manager, "enabled", False)
                for index, image in enumerate(images):
                    if file_format == "png":
                        channels = format.get("channels", "auto")
                        if image.ndim == 2:
                            image = image.unsqueeze(-1)
                        if channels == "grayscale (1 channel)" and image.shape[-1] in (3, 4):
                            image = 0.299 * image[..., :1] + 0.587 * image[..., 1:2] + 0.114 * image[..., 2:3]
                        elif channels in ("RGB (3 channels)", "RGBA (4 channels)"):
                            if image.shape[-1] == 1:
                                image = image.expand(-1, -1, 3)
                            if channels == "RGB (3 channels)":
                                image = image[..., :3]
                            elif image.shape[-1] == 3:
                                image = torch.cat((image, torch.ones_like(image[..., :1])), dim=-1)
                    elif file_format == "exr":
                        if image.ndim == 2:
                            image = image.unsqueeze(-1)
                        image = _official._to_scene_linear(image, colorspace)
                    if file_format == "jpg":
                        # JPG 走独立编码，完全绕开 inject_png_metadata / inject_exr_metadata：
                        # 即便 hidden 里带 prompt/workflow、prompt_text 非空也一律不写元数据。
                        encoded = _encode_jpeg(image, format.get("quality", 90))
                    elif file_format == "webp":
                        # WebP 走独立编码（对标 WAS：quality + lossless），与 JPG 一样不写任何元数据。
                        encoded = _encode_webp(image, format.get("quality", 90),
                                               format.get("lossless", False))
                    else:
                        encoded = _official._encode_image(
                            image, file_format, bit_depth, "linear" if file_format == "exr" else colorspace
                        )
                        if write_metadata:
                            if file_format == "png":
                                encoded = _official.inject_png_metadata(encoded, prompt, extra_pnginfo)
                            elif file_format == "exr":
                                encoded = _official.inject_exr_metadata(encoded, prompt, extra_pnginfo, colorspace)
                    tmp = os.path.join(tmpdir, f"{index:05d}.{file_format}")
                    with open(tmp, "wb") as f:
                        f.write(encoded)
                    _move_file(tmp, targets[index])
                    entry = {"path": targets[index],
                             "filename": os.path.basename(targets[index]),
                             "format": file_format}
                    if write_previews:
                        preview = _official._write_asset_preview(image)
                        if preview is not None:
                            entry["asset_preview"] = preview
                    saved.append(entry)

        ui = {"h_saved_images": saved}
        ui.update(extra_ui)
        # 与 DisplayAny 同协议的图片引用，供保存节点内嵌预览显示刚保存的图。
        preview = _preview_images(images, [entry["filename"] for entry in saved])
        if preview:
            ui["hxd_display"] = [{"type": "IMAGE", "images": preview, "text": ""}]
        return IO.NodeOutput(images, ui=ui)


NODE_CLASS_MAPPINGS = {"SaveImagePath": SaveImagePath}
NODE_DISPLAY_NAME_MAPPINGS = {"SaveImagePath": "H_Save_Image (path)"}
