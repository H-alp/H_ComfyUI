# -*- coding: utf-8 -*-
"""H_ImageBatchPad —— 自研「不拉伸」批量图像合成节点。

替代官方 BatchImagesNode 的 bilinear 强行 resize（横幅+竖幅会压扁变形）。
本节点用等比 contain（letterbox）：所有帧等比缩放到统一画布、居中、补黑边，内容不拉伸。
IMAGE batch 张量要求所有帧同 H×W，故「统一画布+padding」是既满足张量约束又不毁几何的解。
sizes_json 记录每帧原始尺寸/缩放比/padding 偏移/有效区，供下游排除 padding。

入口照官方 BatchImagesNode：V3 io.ComfyNode + io.Autogrow.TemplateNames，
连上 image_2 后自动露出 image_3。image_1..image_50；脏输入兜底不抛，None 跳过，全空回退黑图。

仅服务「上游只能输出同尺寸 IMAGE batch」的场景；若上游能输出图像组
（如 Load Image (path) 的 image_group），直连 H_ManualAlign/H_ImageAlign——
等比缩放+黑边会改变画板尺寸，打点坐标不再等于原图坐标。
"""
import json

import torch
import torch.nn.functional as F

from comfy_api.latest import io

CAT_IMAGE = "⚙️ HXD/🧪 Beta"

DESCRIPTION = (
    "把多张不同尺寸的图打成「一包」同尺寸 IMAGE batch，不复刻官方 Batch Images 的拉伸变形。"
    "官方节点会把所有图 bilinear 压到第一张的尺寸，横幅+竖幅会让竖幅圆变椭圆；"
    "本节点等比缩放到统一画布、居中补黑边，内容真实比例不变。\n\n"
    "入口自适应：接入 image_2 后自动出现 image_3（ComfyUI 官方 Autogrow 机制，同 Batch Images），"
    "不需要填张数。黑边只是张量约束下的占位，不是图像内容：sizes_json 输出每帧原始尺寸、"
    "缩放比、padding 偏移与有效区，供下游把黑边排除出对齐/融合。\n\n"
    "输出 IMAGE batch（帧序=输入序）+ sizes_json。\n\n"
    "注意：全景打点不要经过本节点。等比缩放后画板尺寸≠原图尺寸，打点坐标会偏；"
    "Load Image (path) 的 image_group 已是逐帧原尺寸的图像组，直连 H_ManualAlign / "
    "H_ImageAlign 即可，不需要 padding。"
)


def _normalize_frame(img):
    """单张 IMAGE -> 4D BHWC float；脏输入返回 None。"""
    if not isinstance(img, torch.Tensor):
        return None
    if img.dim() == 3:
        img = img.unsqueeze(0)
    if img.dim() != 4 or img.shape[0] == 0:
        return None
    return img.float()


def pad_images(frames, fit="contain", pad_color="black", max_side=8192):
    """把若干 4D BHWC 帧合成同尺寸 batch。

    contain：目标画布取所有帧的最大 H、最大 W；每帧等比缩放居中，四周补
    pad_color 边；返回 (batch, sizes)。sizes[i] = {orig_h, orig_w, scale,
    pad_top, pad_left, content_h, content_w, padded}。

    stretch：等比约束放弃，直接 resize 到目标画布（仅用于离线对照官方变形）。

    max_side：目标画布任一边超过该值时整体等比缩小，防显存爆。
    """
    valid = [f for f in (frames or []) if isinstance(f, torch.Tensor) and f.dim() == 4 and f.shape[0] > 0]
    if not valid:
        empty = torch.zeros((1, 8, 8, 3), dtype=torch.float32)
        return empty, []

    # 每个输入槽可能自带多帧（如已经是一个 batch）：逐帧拆开，保持顺序。
    flat = []
    for f in valid:
        for i in range(int(f.shape[0])):
            flat.append(f[i:i + 1])

    channels = max(int(x.shape[-1]) for x in flat)
    th = max(int(x.shape[1]) for x in flat)
    tw = max(int(x.shape[2]) for x in flat)

    # 超大画布整体等比缩小，保护显存。
    if max(th, tw) > max_side:
        k = float(max_side) / float(max(th, tw))
        th = max(1, int(th * k))
        tw = max(1, int(tw * k))

    pad_val = 0.0 if pad_color == "black" else 1.0
    out = torch.full((len(flat), th, tw, channels), pad_val,
                     dtype=flat[0].dtype, device=flat[0].device)
    sizes = []
    for i, frame in enumerate(flat):
        sh, sw = int(frame.shape[1]), int(frame.shape[2])
        sc = int(frame.shape[-1])
        src = frame
        if sc < channels:
            src = torch.cat([src, torch.ones((1, sh, sw, channels - sc),
                                             dtype=src.dtype, device=src.device)], dim=-1)
        if fit == "stretch":
            nh, nw = th, tw
            resized = F.interpolate(src.permute(0, 3, 1, 2), size=(nh, nw),
                                    mode="bicubic", antialias=True).permute(0, 2, 3, 1)
            out[i] = resized[0]
            sizes.append({"orig_h": sh, "orig_w": sw, "scale": float(th) / sh,
                          "pad_top": 0, "pad_left": 0,
                          "content_h": nh, "content_w": nw, "padded": True})
            continue
        scale = min(float(th) / sh, float(tw) / sw)
        nh = max(1, int(round(sh * scale)))
        nw = max(1, int(round(sw * scale)))
        resized = F.interpolate(src.permute(0, 3, 1, 2), size=(nh, nw),
                                mode="bicubic", antialias=True).permute(0, 2, 3, 1)
        py = (th - nh) // 2
        px = (tw - nw) // 2
        out[i, py:py + nh, px:px + nw, :] = resized[0]
        padded = not (nh == th and nw == tw)
        sizes.append({"orig_h": sh, "orig_w": sw, "scale": scale,
                      "pad_top": py, "pad_left": px,
                      "content_h": nh, "content_w": nw, "padded": padded})
    return out, sizes


class HImageBatchPad(io.ComfyNode):
    """V3 节点：官方 Autogrow 自适应 image 入口，等比 contain 合成 batch。"""

    @classmethod
    def define_schema(cls):
        # 官方 BatchImagesNode 用 TemplatePrefix(prefix="image") -> image0..image49；
        # 这里用 TemplateNames 保持项目既有的 image_1..image_50 命名习惯。
        template = io.Autogrow.TemplateNames(
            io.Image.Input("image", tooltip="单张图；连入 image_2 后前端自动露出 image_3"),
            names=["image_%d" % i for i in range(1, 51)],
            min=1,
        )
        return io.Schema(
            node_id="H_ImageBatchPad",
            display_name="H_ImageBatchPad",
            category=CAT_IMAGE,
            description=DESCRIPTION,
            inputs=[
                io.Autogrow.Input(
                    "images", template=template, display_name="images",
                    tooltip="图包：接入 image_1 后自动出现 image_2、image_3…（最多 50）",
                ),
            ],
            outputs=[
                io.Image.Output(
                    display_name="images",
                    tooltip="等比 padding 后的同尺寸 IMAGE batch，帧序=输入序，内容不变形。",
                ),
                io.String.Output(
                    display_name="sizes_json",
                    tooltip="每帧原始尺寸/缩放比/padding 偏移/有效区的 JSON，供 coverage 排除黑边。",
                ),
            ],
        )

    @classmethod
    def execute(cls, images: io.Autogrow.Type) -> io.NodeOutput:
        # 后端收到的 dict key 形如 "images.image_1" / "image_2"；
        # 按末尾数字排序，保证帧序严格等于界面上的 image_1, image_2, …
        def _order(kv):
            key = kv[0]
            tail = key.rsplit("_", 1)[-1] if "_" in key else key
            try:
                return int(tail)
            except (TypeError, ValueError):
                return 10 ** 6

        frames = [v for _, v in sorted((images or {}).items(), key=_order) if v is not None]
        batch, sizes = pad_images(frames, fit="contain", pad_color="black")
        meta = {
            "fit": "contain", "pad_color": "black",
            "canvas_h": int(batch.shape[1]), "canvas_w": int(batch.shape[2]),
            "frames": sizes,
        }
        return io.NodeOutput(batch, json.dumps(meta, ensure_ascii=False))


NODE_CLASS_MAPPINGS = {"H_ImageBatchPad": HImageBatchPad}
NODE_DISPLAY_NAME_MAPPINGS = {"H_ImageBatchPad": "H_ImageBatchPad"}
