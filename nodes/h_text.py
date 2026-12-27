# -*- coding: utf-8 -*-
"""H_Text —— Nuke Text 风格独立文字图层节点（纯自研，内置 2D 变换）。

文字按字体枚举 → Pillow 渲染为未预乘 RGBA → 复用 H_Transform 同款矩阵与重采样
施加平移/旋转/缩放/斜切。format_image 未接时输出透明底 RGBA 文字层，接了则按 Nuke
Merge over 直接合成到背景上（可多个 H_Text 串行叠加）。
内置变换的 widget 名与 H_Transform 完全一致，H_Merge 画板 9 把手无需新增交互即可
拖动 H_Text 的文字位置、缩放与旋转。
"""
import os

import numpy as np
import torch

from .h_merge import _blend
from .h_transform import build_matrix, source_maps
from .helpers.nuke_resample import FILTER_NAMES, paste_centered, remap_image, to_rgba_numpy
from .helpers.panel_source import panel_ui
from .helpers.text_render import (
    default_font, font_css_family, font_display_name, font_labels, list_fonts,
    refresh_fonts, render_text_rgba, resolve_font,
)

try:
    from aiohttp import web
    from server import PromptServer
except ImportError:  # 离线单测允许无 server 环境
    web = None
    PromptServer = None

ALIGNS = ["左对齐", "居中", "右对齐"]
VALIGNS = ["顶部", "居中", "底部"]


def _format_size(format_image, width, height, iw, ih, tx, ty):
    """输出 format 尺寸：手填 width/height 优先，其次 format_image，最后按文字+平移扩边。"""
    fw, fh = 0, 0
    if isinstance(format_image, torch.Tensor) and format_image.numel() > 0:
        t = format_image
        if t.dim() == 3:
            t = t.unsqueeze(0)
        if t.dim() == 4:
            fh, fw = int(t.shape[1]), int(t.shape[2])
    if width and int(width) > 0:
        fw = int(width)
    elif fw <= 0:
        fw = int(max(1, iw + 2 * abs(float(tx))))
    if height and int(height) > 0:
        fh = int(height)
    elif fh <= 0:
        fh = int(max(1, ih + 2 * abs(float(ty))))
    return min(8192, max(1, fw)), min(8192, max(1, fh))


def _match_batch(arr, count):
    """把 [B,H,W,4] 的 batch 对齐到目标帧数（1 广播，多余截断，不足循环）。"""
    b = arr.shape[0]
    if b == count:
        return arr
    if b == 1:
        return np.repeat(arr, count, axis=0)
    if b > count:
        return arr[:count]
    reps = (count + b - 1) // b
    return np.concatenate([arr] * reps, axis=0)[:count]


def _composite_format(result, format_image, fh, fw):
    """format_image 已接：文字 over 背景，输出 RGBA 合成图（公式与 H_Merge 完全一致）。"""
    bg = _match_batch(to_rgba_numpy(format_image), result.shape[0])
    if bg.shape[1:3] != (fh, fw):
        bg = paste_centered(bg, fw, fh)
    b = torch.from_numpy(np.ascontiguousarray(bg)).to(result.device)
    rgb, alpha = _blend(result[..., :3], b[..., :3],
                        result[..., 3:4], b[..., 3:4], "over")
    return torch.cat([rgb, alpha], dim=-1).clamp(0.0, 1.0)


class HText:
    DESCRIPTION = (
        "Nuke Text 风格文字图层：内置平移/旋转/缩放/斜切与文字阴影，支持两种用法——"
        "① format_image 不接：输出透明底 RGBA 文字层，接 H_Merge 的 A 口作为前景，可在画板拖动手柄精调位置；"
        "② format_image 接背景图：直接把文字 over 到背景上输出 RGBA 合成图，可把上一个 H_Text 的输出"
        "接到下一个的 format_image，像 Nuke 一样串行叠加多层文字。"
        "font 从项目 assets/fonts、用户 fonts 目录与系统字体只读枚举，font_path 可填任意绝对路径优先使用；"
        "系统字体仅引用不复制分发。改字号优先调 font_size（保持 scale=1），避免缩放已光栅化文字变糊。"
        "H_Merge 的输出画布恒以 B 为基础，A 只是贴在 B 上面；建议 format_image 接同一背景图"
        "（或手填 width/height 与 B 一致），让 translate 像素与画布逐点对齐，文字超出 B 的部分会被裁掉。"
        "阴影由 shadow_opacity 开启（0=关闭），可独立设置颜色、模糊半径与 xy 偏移，随文字一起变换。"
    )
    CATEGORY = "⚙️ HXD/🎬 Composite"
    FUNCTION = "render"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "text": ("STRING", {"default": "", "multiline": True,
                                    "tooltip": "文字内容，支持多行"}),
                "font": (font_labels(), {"default": default_font(),
                                         "tooltip": "可用字体（项目 / 用户 / 系统字体只读枚举）"}),
                "font_path": ("STRING", {"default": "",
                                         "tooltip": "自定义字体文件绝对路径，非空时优先于 font"}),
                "font_size": ("INT", {"default": 64, "min": 1, "max": 1024, "step": 1,
                                      "tooltip": "字号（像素）；调大小优先改这里，scale 保持 1"}),
                "color": ("STRING", {"default": "#FFFFFF",
                                     "tooltip": "文字颜色，支持 #RRGGBB / #RGB / r,g,b / white 等"}),
                "opacity": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "align": (ALIGNS, {"default": "左对齐"}),
                "valign": (VALIGNS, {"default": "居中"}),
                "box_width": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                      "tooltip": "文本框宽；0=按文字自适应，>0 按像素自动换行"}),
                "box_height": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                       "tooltip": "文本框高；0=按文字自适应，>0 在框内按 valign 对齐"}),
                "line_spacing": ("FLOAT", {"default": 1.2, "min": 0.5, "max": 3.0, "step": 0.05}),
                "tracking": ("INT", {"default": 0, "min": -100, "max": 200, "step": 1,
                                     "tooltip": "字距（像素），负值收紧"}),
                "stroke_width": ("INT", {"default": 0, "min": 0, "max": 32, "step": 1}),
                "stroke_color": ("STRING", {"default": "#000000"}),
                # ---- 内置 Transform：widget 名与 H_Transform 严格一致 ----
                "translate_x": ("FLOAT", {"default": 0.0, "min": -4096.0, "max": 4096.0, "step": 1.0}),
                "translate_y": ("FLOAT", {"default": 0.0, "min": -4096.0, "max": 4096.0, "step": 1.0}),
                "rotate": ("FLOAT", {"default": 0.0, "min": -360.0, "max": 360.0, "step": 0.1}),
                "scale": ("FLOAT", {"default": 1.0, "min": 0.001, "max": 10.0, "step": 0.01}),
                "scale_x": ("FLOAT", {"default": 1.0, "min": 0.001, "max": 10.0, "step": 0.01}),
                "scale_y": ("FLOAT", {"default": 1.0, "min": 0.001, "max": 10.0, "step": 0.01}),
                "skew_x": ("FLOAT", {"default": 0.0, "min": -89.0, "max": 89.0, "step": 0.1}),
                "skew_y": ("FLOAT", {"default": 0.0, "min": -89.0, "max": 89.0, "step": 0.1}),
                "skew_order": (["XY", "YX"], {"default": "XY"}),
                "center_x": ("FLOAT", {"default": -1.0, "min": -4096.0, "max": 8192.0, "step": 1.0}),
                "center_y": ("FLOAT", {"default": -1.0, "min": -4096.0, "max": 8192.0, "step": 1.0}),
                "filter": (list(FILTER_NAMES), {"default": "cubic"}),
                "width": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                  "tooltip": "format 画布宽；0=跟随 format_image 或文字 bbox"}),
                "height": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 1,
                                   "tooltip": "format 画布高；0=跟随 format_image 或文字 bbox"}),
                # ---- 文字阴影（默认关闭；追加在末尾，保持既有 widgets_values 顺序） ----
                "shadow_opacity": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                             "tooltip": "阴影不透明度；0=关闭阴影"}),
                "shadow_color": ("STRING", {"default": "#000000",
                                            "tooltip": "阴影颜色，支持 #RRGGBB / #RGB / r,g,b / 颜色名"}),
                "shadow_blur": ("INT", {"default": 0, "min": 0, "max": 64, "step": 1,
                                        "tooltip": "阴影高斯模糊半径（像素）；0=硬边阴影"}),
                "shadow_offset_x": ("INT", {"default": 0, "min": -256, "max": 256, "step": 1,
                                            "tooltip": "阴影水平偏移（像素，正值向右）"}),
                "shadow_offset_y": ("INT", {"default": 0, "min": -256, "max": 256, "step": 1,
                                            "tooltip": "阴影垂直偏移（像素，正值向下）"}),
            },
            "optional": {
                "format_image": ("IMAGE", {"tooltip": "可选背景图：自动继承其宽高作 format 画布，并把文字直接 over 合成到背景上（可串行叠加多个 H_Text）；不接则输出透明底文字层"}),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    OUTPUT_TOOLTIPS = ("format 尺寸 RGBA：接了 format_image 为文字直接合成图，未接为透明底文字层（接 H_Merge A 口）。",)

    def render(self, text="", font=None, font_path="", font_size=64, color="#FFFFFF",
               opacity=1.0, align="左对齐", valign="居中", box_width=0, box_height=0,
               line_spacing=1.2, tracking=0, stroke_width=0, stroke_color="#000000",
               translate_x=0.0, translate_y=0.0, rotate=0.0, scale=1.0,
               scale_x=1.0, scale_y=1.0, skew_x=0.0, skew_y=0.0, skew_order="XY",
               center_x=-1.0, center_y=-1.0, filter="cubic", width=0, height=0,
               shadow_opacity=0.0, shadow_color="#000000", shadow_blur=0,
               shadow_offset_x=0, shadow_offset_y=0,
               format_image=None, unique_id=None):
        font_file = resolve_font(font or default_font(), font_path)
        rgba = render_text_rgba(
            text, font_path=font_file, font_size=font_size, color=color,
            opacity=opacity, align=align, valign=valign, box_width=box_width,
            box_height=box_height, line_spacing=line_spacing, tracking=tracking,
            stroke_width=stroke_width, stroke_color=stroke_color,
            shadow_opacity=shadow_opacity, shadow_color=shadow_color,
            shadow_blur=shadow_blur, shadow_offset_x=shadow_offset_x,
            shadow_offset_y=shadow_offset_y,
        )
        img = torch.from_numpy(rgba.astype(np.float32) / 255.0).unsqueeze(0)
        ih, iw = rgba.shape[:2]
        fw, fh = _format_size(format_image, width, height, iw, ih, translate_x, translate_y)
        cx = float(center_x) if center_x is not None and center_x >= 0 else fw / 2.0
        cy = float(center_y) if center_y is not None and center_y >= 0 else fh / 2.0
        sx = float(scale) * float(scale_x)
        sy = float(scale) * float(scale_y)
        layer = to_rgba_numpy(img)
        ox, oy = (fw - iw) // 2, (fh - ih) // 2
        is_identity = (
            float(translate_x) == 0.0 and float(translate_y) == 0.0
            and float(rotate) == 0.0 and sx == 1.0 and sy == 1.0
            and float(skew_x) == 0.0 and float(skew_y) == 0.0
        )
        if is_identity:
            # 恒等变换下 cv2.remap 逐像素精确复制（已验证 max diff = 0），直接跳过矩阵求逆与采样提速
            out = paste_centered(layer, fw, fh)
        else:
            matrix = build_matrix(float(translate_x), float(translate_y), float(rotate),
                                  sx, sy, float(skew_x), float(skew_y), skew_order, cx, cy, False)
            map_x, map_y = source_maps(matrix, fh, fw)
            x0, y0 = min(0, ox), min(0, oy)
            x1, y1 = max(fw, ox + iw), max(fh, oy + ih)
            if x0 == 0 and y0 == 0 and x1 == fw and y1 == fh:
                src_arr, mx, my = paste_centered(layer, fw, fh), map_x, map_y
            else:
                # 文字层比 format 画布大时，先放到扩边源画布上再采样：变换（缩小/旋转/平移）
                # 完成后才由 format 画布裁切。若先居中贴入画布再变换，超出部分在缩放前就被切掉，
                # 缩小后本应完整落回画布的字形会永久缺边。
                src_arr = np.zeros((layer.shape[0], y1 - y0, x1 - x0, 4), dtype=np.float32)
                src_arr[:, oy - y0:oy - y0 + ih, ox - x0:ox - x0 + iw, :] = layer
                mx, my = map_x - x0, map_y - y0
            out = np.empty((src_arr.shape[0], fh, fw, 4), dtype=np.float32)
            for i in range(src_arr.shape[0]):
                out[i] = remap_image(src_arr[i], mx, my, filter, black_outside=True)
        result = torch.from_numpy(np.ascontiguousarray(out)).to(img.device).clamp(0.0, 1.0)
        if isinstance(format_image, torch.Tensor) and format_image.numel() > 0:
            result = _composite_format(result, format_image, fh, fw)
        meta = {
            "fw": fw, "fh": fh, "sw": iw, "sh": ih,
            "tx": float(translate_x), "ty": float(translate_y),
            "sx": sx, "sy": sy, "rotate": float(rotate),
            "cx": cx, "cy": cy, "skew_x": float(skew_x), "skew_y": float(skew_y),
        }
        return panel_ui(img, unique_id, (result,), out_image=result,
                        extra={"hxd_transform_meta": [meta]})


NODE_CLASS_MAPPINGS = {"H_Text": HText}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Text": "H_Text"}


def _register_font_routes():
    """只读字体枚举与预览代理：供精修窗口用 FontFace 真实预览系统字体。

    文件名必须命中 list_fonts() 白名单，杜绝任意路径读取；不复制、不改写字体文件。
    """
    server = getattr(PromptServer, "instance", None)
    if web is None or server is None:
        return

    def _font_entries():
        rows = [{"name": os.path.splitext(fn)[0], "file": fn, "source": src,
                 "label": font_display_name(fn), "family": font_css_family(fn)}
                for fn, _path, src in list_fonts()]
        # 同一字体的多个字重共享 name 表全名，追加文件标识避免下拉项看起来重复。
        counts = {}
        for r in rows:
            counts[r["label"]] = counts.get(r["label"], 0) + 1
        for r in rows:
            if counts[r["label"]] > 1:
                r["label"] = f'{r["label"]} · {r["name"]}'
        return rows

    @server.routes.get("/hxd/api/text/fonts")
    async def _hxd_text_fonts(request):
        return web.json_response({"fonts": _font_entries(), "default": default_font()})

    @server.routes.post("/hxd/api/text/fonts/refresh")
    async def _hxd_text_fonts_refresh(request):
        refresh_fonts()
        return web.json_response({"fonts": _font_entries(), "default": default_font()})

    @server.routes.get("/hxd/api/text/font_file")
    async def _hxd_text_font_file(request):
        fn = str(request.rel_url.query.get("file") or "")
        for name, path, _src in list_fonts():
            if name == fn:
                return web.FileResponse(path)
        return web.Response(status=404, text="Font not found")


_register_font_routes()
