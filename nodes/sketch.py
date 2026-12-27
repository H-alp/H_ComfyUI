"""草图节点 —— 复用 Pixaroma sketch 的渲染算法（helpers/sketch_engine.py）。

sketch_state 为隐藏 JSON（由前端画板写入）。无前端画板时 marks 为空，
节点退化为「原图透传 + 空提示 + 空 mask」，不会报错。
"""
import os
import numpy as np
import torch

from .helpers.panel_source import panel_ui
from .helpers.sketch_engine import build_prompt, parse_state, render_layers
from .helpers.sketch_mask import apply_rgb_to_image, build_final_mask, parse_paint

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FONT = os.path.join(_ROOT, "assets", "fonts", "Inter-Variable.ttf")
CATEGORY = "⚙️ HXD/🖼️ Image"


def _as_rgb(image):
    if image.dim() == 3:
        image = image.unsqueeze(0)
    c = image.shape[-1]
    if c == 3:
        return image
    if c > 3:
        return image[..., :3]
    return image[..., :1].repeat(1, 1, 1, 3)


class Sketch:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"image": ("IMAGE", {})},
            "hidden": {
                "SketchState": ("STRING", {"default": ""}),
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "STRING", "MASK")
    RETURN_NAMES = ("image", "prompt", "mask")
    FUNCTION = "run"
    CATEGORY = CATEGORY
    HAS_INTERMEDIATE_OUTPUT = True

    def run(self, image, SketchState="", unique_id=None):
        state = parse_state(SketchState)
        marks = state["marks"]
        img = _as_rgb(image)
        batch, height, width = int(img.shape[0]), int(img.shape[1]), int(img.shape[2])
        out = img
        if marks:
            out = img.clone()
            for x0, y0, rgba in render_layers(width, height, marks, _FONT):
                h, w = rgba.shape[0], rgba.shape[1]
                layer = torch.from_numpy(np.ascontiguousarray(rgba)).to(device=img.device, dtype=img.dtype) / 255.0
                alpha = layer[..., 3:4]
                region = out[:, y0:y0 + h, x0:x0 + w, :]
                out[:, y0:y0 + h, x0:x0 + w, :] = region * (1.0 - alpha) + layer[..., :3] * alpha
        # 像素笔迹（自由画笔）合成进 RGB 图像：透明底彩色笔迹按 alpha 覆盖到底图，
        # 模糊同时羽化 RGB 笔迹与蒙版。旧工作流无 paint.rgb 时 out 逐位不变。
        paint = state.get("paint")
        cfg = parse_paint(paint)
        if cfg is not None and cfg["has_rgb"]:
            base = out[0].detach().cpu().numpy().astype(np.float32)
            composed = apply_rgb_to_image(base, cfg, width, height)
            if composed.shape == base.shape:
                layer = torch.from_numpy(np.ascontiguousarray(composed)).to(device=out.device, dtype=out.dtype)
                out = layer.unsqueeze(0).repeat(batch, 1, 1, 1)
        # 蒙版 = 标注 mask ∪ 像素笔迹（source 恒 union）；旧工作流无 paint 时逐位一致。
        # 顶层 blur 只羽化矢量标注 MASK；彩色标注（render_layers）保持锐利。
        # .get 兜底：老版 parse_state 无 blur 键时零回归。
        mask_np = build_final_mask(width, height, marks, paint, state.get("blur", 0.0),
                                   fill_holes=state.get("fill_holes", False),
                                   roto_stroke=state.get("roto_stroke", True))
        mask = torch.from_numpy(np.ascontiguousarray(mask_np)).to(device=img.device).unsqueeze(0).repeat(batch, 1, 1)
        # 「提示词：关」只清空 prompt，遮罩/图像照常输出（画蒙版不需要提示词）
        prompt = build_prompt(marks, state["remove_marks"]) if state["prompt_on"] else ""
        result = (out, prompt, mask)
        # 按节点 id 存一份固定名源图（覆盖），内嵌画板与旧弹窗都从 executed 被动接收，
        # 不再由前端 POST /prompt 重跑上游链。新 key 给内嵌画板，旧 key 给旧弹窗兼容。
        return panel_ui(image, unique_id, result, out_image=out)


class HPainter(Sketch):
    """节点内嵌画板版；算法与 Sketch 完全一致，差异只在前端交互。

    独立子类而非映射到同一个类对象，避免 V1 schema 缓存/校验按类名去重时的边缘问题。
    hidden 输入 SketchState 由前端 graphToPrompt 钩子注入；源图与父类同款按节点 id
    固定名回传，前端 executed 被动接收，无需 POST 重跑上游。
    """
    pass


# 旧弹窗版 Sketch 不再注册（前端界面作为资产保留）；画板版 H_Painter 继续提供。
NODE_CLASS_MAPPINGS = {"H_Painter": HPainter}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Painter": "H_Painter"}
