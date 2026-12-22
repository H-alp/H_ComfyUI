# -*- coding: utf-8 -*-
"""H_layoutBBox —— 在画布上画框、编号、写描述、设类型/颜色/标注文字。

布局交互借鉴 ComfyUI-Pixaroma 的 LayoutBoxes（MIT），并参考官方
Create Bounding Boxes / MOSSImageLayoutPrompt 的 element 契约：
  - elements    官方 element 数组（ARRAY），直连 MOSSImageLayoutPrompt.element
  - boxes       本项目 JSON 字符串（0..1 画布比例 + <obj_N> 标签 + desc）
  - character_boxes  角色框序号串（"1, 3"），接官方 character_boxes 输入
  - preview     带编号/类型/标注文字的预览图
不产 MASK、不碰局部重绘裁剪链路。画板背景图由前端实时跟随上游
（LoadImage / LoadImagePath 直接读 widget -> /view），不需要后端先 Run 一次。

Derivative work of ComfyUI-Pixaroma (MIT). 保留其许可证声明：
licenses/ComfyUI-Pixaroma-LICENSE.txt。parse_state / render_preview 的算法
移植自其上游 nodes/_layout_boxes_helpers.py 并做本项目适配。
"""
import hashlib
import json
import os

import numpy as np
import torch

from .helpers.layout_bbox import (
    boxes_to_json, build_boxes, build_elements, character_indices,
    json_to_boxes, parse_state, render_preview,
)

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FONT = os.path.join(_ROOT, "assets", "fonts", "Inter-Variable.ttf")


def _boxes_signature(boxes):
    """incoming 框的稳定签名，前端据此判断内容是否变化，避免重复执行反复弹提示。"""
    try:
        core = [[round(float(b.get(k, 0.0)), 4) for k in ("x", "y", "w", "h")] + [b.get("type", "")]
                for b in boxes]
        return hashlib.sha1(json.dumps(core, ensure_ascii=False).encode("utf-8")).hexdigest()[:16]
    except Exception:
        return ""


def _frame_rgb(image):
    """IMAGE 第一帧转 HxWx3 uint8；RGBA 去 alpha，灰度重复三通道。"""
    if not isinstance(image, torch.Tensor) or image.numel() == 0:
        return None
    if image.dim() == 3:
        image = image.unsqueeze(0)
    frame = image[0]
    if frame.dim() == 2:
        frame = frame.unsqueeze(-1)
    c = frame.shape[-1]
    if c > 3:
        frame = frame[..., :3]
    elif c < 3:
        frame = frame[..., :1].repeat(1, 1, 3)
    return (frame.detach().float().clamp(0, 1) * 255.0).round().to(torch.uint8).cpu().numpy()


class HLayoutBBox:
    DESCRIPTION = (
        "在画布上画框、拖动、八向缩放，每个框自动编号、可设类型（物体/角色/文字）、"
        "写描述、标注文字和颜色。elements 是官方 element 数组，直连 MOSS/官方 "
        "MOSSImageLayoutPrompt.element；boxes 是 0..1 比例的 JSON 供提示词拼装；"
        "character_boxes 是角色框序号串。画板背景实时跟随上游 Load Image / Load Image (path)。"
    )
    CATEGORY = "⚙️ HXD/📝 Prompt"
    FUNCTION = "run"
    RETURN_TYPES = ("ARRAY", "STRING", "STRING", "IMAGE", "INT", "INT")
    RETURN_NAMES = ("elements", "boxes", "character_boxes", "preview", "width", "height")
    OUTPUT_TOOLTIPS = (
        "官方 element 数组：{type,bbox:[y0,x0,y1,x1] 0..1000,text?,desc,color_palette?}，直连 MOSSImageLayoutPrompt.element。",
        "每个框一条：id / <obj_N> 标签 / x,y,w,h 为 0..1 画布比例 / type / desc / color。",
        "角色框的 1-based 序号串（如 \"1, 3\"），接官方 MOSSImageLayoutPrompt.character_boxes。",
        "带编号、类型、标注文字的预览图；有 background 时画在压暗的背景上。",
        "画布宽：原样等于 width widget，与背景图尺寸无关；背景只作画框参考，最终生图尺寸由本值决定。",
        "画布高：原样等于 height widget，与背景图尺寸无关；背景只作画框参考，最终生图尺寸由本值决定。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "width": ("INT", {
                    "default": 1024, "min": 64, "max": 16384, "step": 8,
                    "tooltip": "画布宽（比例基准）。接 background 时实际以图片尺寸为准。",
                }),
                "height": ("INT", {
                    "default": 1024, "min": 64, "max": 16384, "step": 8,
                    "tooltip": "画布高（比例基准）。接 background 时实际以图片尺寸为准。",
                }),
            },
            "optional": {
                "background": ("IMAGE", {
                    "tooltip": "可选背景图，画板实时读取上游并在其之上画框；preview 也叠加其上。",
                }),
                "layout_json": ("STRING", {
                    "forceInput": True,
                    "tooltip": "可选：上游连线输入的布局 JSON（官方 element / 本节点 boxes / 包装结构都可）。运行一次后解析成框并自动写入画板（无需点「应用输入」）；同一份内容重跑不会重复追加，画板已手画的框不会被覆盖。两个输入同时接时以 layout_elements 优先。",
                }),
                "layout_elements": ("ARRAY", {
                    "tooltip": "可选：上游连线输入的官方 element 数组（bbox 0..1000）。与 layout_json 二选一或都接，优先用本项。",
                }),
            },
            "hidden": {
                "LayoutState": "STRING",
                "unique_id": "UNIQUE_ID",
            },
        }

    def run(self, width=1024, height=1024, background=None, layout_json=None,
            layout_elements=None, LayoutState=None, unique_id=None):
        # 输出真相仍是画板状态（前端手画 + 已应用的框），连线输入只暂存、不参与输出，
        # 因此「手动应用」策略下不接 JSON 或接了但未应用，原有行为零回归。
        # parse_state 对 None / 非法 JSON / 脏字段全部兜底且不抛异常（1.59 铁律）。
        boxes = parse_state(LayoutState)["boxes"]
        payload = build_boxes(boxes)

        bg = _frame_rgb(background)
        try:
            rgb = render_preview(boxes, int(width), int(height), bg, _FONT)
            preview = torch.from_numpy(rgb.astype(np.float32) / 255.0).unsqueeze(0)
        except Exception:
            # 预览失败不能拖垮主输出：给一张最小暗底图。
            preview = torch.zeros((1, 8, 8, 3), dtype=torch.float32)

        # 画布尺寸唯一真相 = width/height 入参（上游入口，本例 ImageScale 的 768×1536）。
        # 这是文生图：背景图只是画框时的视觉参考，与最终生图尺寸无关；即使它等比放大后
        # 宽高比相同，abs_centralized 存的是绝对中心化像素，还原必须除以画布绝对尺寸，
        # 绝不能用背景图像素，否则框缩到中间/宽高比错。没有背景图也照常按此尺寸工作。
        out_w, out_h = int(width), int(height)
        # width/height 输出供下游 H_MossImageLayoutPrompt / 反推节点还原绝对像素 bbox。
        result = (build_elements(boxes), boxes_to_json(payload), character_indices(boxes),
                  preview, out_w, out_h)
        # 连线输入解析成 incoming 框，随 executed 回传给前端暂存（ARRAY 优先于 STRING）。
        # 中心化坐标（MOSS 输出）的还原基准同样用画布尺寸，与输出口/下游/前端导入三处一致。
        incoming, warnings = [], []
        if layout_elements is not None:
            incoming, warnings = json_to_boxes(layout_elements, img_w=out_w, img_h=out_h)["boxes"], []
        elif layout_json is not None:
            parsed = json_to_boxes(layout_json, img_w=out_w, img_h=out_h)
            incoming, warnings = parsed["boxes"], parsed["warnings"]
        # 按节点 id 存一份固定名背景图，前端 executed 被动接收（不再 POST 重跑上游）。
        # 画布尺寸无条件随 executed 回传给画板：前端「导入 JSON」还原中心化坐标时用它，
        # 绝不能读接了连线后残留 1024 的 widget、也绝不能读背景原图尺寸。
        # ui payload 铁律：每个值必须是可迭代 list。
        from .helpers.panel_source import panel_ui
        extra = {"hxd_layout_canvas": [{"width": out_w, "height": out_h}]}
        if layout_elements is not None or layout_json is not None:
            extra["hxd_layout_incoming"] = [{"boxes": incoming, "warnings": warnings,
                                             "signature": _boxes_signature(incoming)}]
        return panel_ui(background, unique_id, result, extra=extra)


NODE_CLASS_MAPPINGS = {"H_layoutBBox": HLayoutBBox}
NODE_DISPLAY_NAME_MAPPINGS = {"H_layoutBBox": "H_layoutBBox 布局框"}
