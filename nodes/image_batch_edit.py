# -*- coding: utf-8 -*-
"""IMAGE batch 插入 / 删除帧 —— 自研节点。

配合「获取预览帧（每步 IMAGE）」使用：在逐帧序列里插入一张图（例如把最终结果图
插到末尾拼图对比）或删除某些帧（去掉不想要的步），输出仍是 IMAGE batch，可直接
接到「预览帧拼图（网格）」或 Save Image。
"""
import torch
import torch.nn.functional as F

CAT_IMAGE = "⚙️ HXD/🖼️ Image"

MODES = ["insert", "delete"]


def _normalize_batch(images):
    """转成 4D BHWC float；拒绝空 batch。"""
    if images is None:
        raise ValueError("图像输入为空")
    if isinstance(images, torch.Tensor) and images.dim() == 3:
        images = images.unsqueeze(0)
    if not isinstance(images, torch.Tensor) or images.dim() != 4:
        raise ValueError("IMAGE 必须是 4 维 BHWC tensor，实得 %s" % (getattr(images, "shape", type(images)),))
    if images.shape[0] == 0:
        raise ValueError("IMAGE batch 为空，没有可编辑的帧")
    return images.float()


def _to_batch(images):
    """把单张 3D 或 batch 4D 统一成 4D，不复制数据。"""
    if images.dim() == 3:
        return images.unsqueeze(0)
    return images


def _fit_to(src, target_hw, fit):
    """把 src 的 H/W 缩放到 target_hw；fit='resize' 拉伸，'contain' 保持比例居中补边。"""
    _, th, tw, _ = target_hw.shape
    sh, sw = src.shape[1], src.shape[2]
    if sh == th and sw == tw:
        return src
    if fit == "stretch":
        return F.interpolate(src.permute(0, 3, 1, 2), size=(th, tw), mode="bicubic", antialias=True).permute(0, 2, 3, 1)
    # contain: keep aspect ratio, letterbox with 0 (black) on a copy of target dtype/device
    out = torch.zeros((src.shape[0], th, tw, src.shape[3]), dtype=src.dtype, device=src.device)
    scale = min(th / sh, tw / sw)
    nh, nw = max(1, int(round(sh * scale))), max(1, int(round(sw * scale)))
    resized = F.interpolate(src.permute(0, 3, 1, 2), size=(nh, nw), mode="bicubic", antialias=True).permute(0, 2, 3, 1)
    out[:, (th - nh) // 2:(th - nh) // 2 + nh, (tw - nw) // 2:(tw - nw) // 2 + nw, :] = resized
    return out


def _resolve_indices(spec, n):
    """把索引表达式解析成去重的合法下标列表，保持出现顺序。

    支持：单个数字、逗号分隔、a-b 范围、末尾 -1；越界报错。
    """
    spec = (spec or "").strip()
    if not spec:
        raise ValueError("索引表达式为空")
    out = []
    seen = set()
    for token in spec.split(","):
        token = token.strip()
        if not token:
            continue
        if "-" in token[1:]:  # 允许 -1；"-" 出现在数字后面才是范围
            a, b = token.split("-", 1)
            a, b = int(a), int(b)
            a = a % n if a < 0 else a
            b = b % n if b < 0 else b
            if a > b:
                a, b = b, a
            seq = range(a, b + 1)
        else:
            i = int(token)
            i = i % n if i < 0 else i
            seq = [i]
        for i in seq:
            if i < 0 or i >= n:
                raise ValueError("索引 %d 超出范围 0..%d" % (i, n - 1))
            if i not in seen:
                seen.add(i)
                out.append(i)
    if not out:
        raise ValueError("没有解析出有效索引")
    return out


def insert_frames(batch, insert_image, position, fit="stretch"):
    """在 batch 的 position 位置插入 insert_image 的全部帧（0=最前，-1=末尾）。"""
    batch = _normalize_batch(batch)
    n = batch.shape[0]
    pos = int(position)
    if pos < 0:
        pos = n + pos + 1  # -1 -> 末尾(n), -2 -> n-1
    pos = max(0, min(n, pos))
    ins = _fit_to(_to_batch(_normalize_batch(insert_image)), batch, fit)
    ins = ins.to(dtype=batch.dtype, device=batch.device)
    return torch.cat([batch[:pos], ins, batch[pos:]], dim=0)


def delete_frames(batch, index_spec):
    """按 _resolve_indices 解析的索引删除帧。"""
    batch = _normalize_batch(batch)
    n = batch.shape[0]
    idx = _resolve_indices(index_spec, n)
    keep = [i for i in range(n) if i not in set(idx)]
    if not keep:
        raise ValueError("不能删除全部帧：至少要保留 1 张")
    return batch[keep]


class ImageBatchEditHXD:
    """在 IMAGE batch 中插入或删除帧。"""

    DESCRIPTION = (
        "IMAGE 序列编辑：在 IMAGE batch 里插入一张图（如把最终结果图插到末尾做拼图对比）"
        "或删除指定帧。\n\n"
        "mode=insert：position 指定插入位置（0=最前，-1=末尾），insert_image 可以是单张"
        "IMAGE 或小 batch；尺寸不一致时按 fit 拉伸或等比居中补边。\n"
        "mode=delete：index_spec 支持单个数字、逗号分隔、范围 a-b、-1（末尾），如 '0,3-5,-1'。\n"
        "输出 IMAGE batch，可接「预览帧拼图（网格）」或 Save Image。"
    )
    CATEGORY = CAT_IMAGE
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("images",)
    FUNCTION = "edit"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE", {"tooltip": "待编辑的 IMAGE batch（如 Get Preview Frames 输出）"}),
                "mode": (MODES, {"default": "insert", "tooltip": "insert=插入帧；delete=删除帧"}),
            },
            "optional": {
                "insert_image": ("IMAGE", {"tooltip": "mode=insert 时要插入的图，可单张或小 batch"}),
                "position": ("INT", {"default": -1, "min": -10000, "max": 10000, "step": 1,
                                     "tooltip": "插入位置：0=最前，-1=末尾，例 3=第 4 张前"}),
                "fit": (["stretch", "contain"], {"default": "stretch",
                                                  "tooltip": "尺寸不匹配时：stretch=拉伸填满，contain=等比居中补黑边"}),
                "index_spec": ("STRING", {"default": "-1", "multiline": False,
                                          "tooltip": "mode=delete 时要删的帧，如 '0,3-5,-1'"}),
            },
        }

    def edit(self, images, mode, insert_image=None, position=-1, fit="stretch", index_spec="-1"):
        if mode == "insert":
            if insert_image is None:
                raise ValueError("mode=insert 时必须接入 insert_image")
            return (insert_frames(images, insert_image, position, fit),)
        if mode == "delete":
            return (delete_frames(images, index_spec),)
        raise ValueError("未知 mode：%s" % mode)


NODE_CLASS_MAPPINGS = {
    "ImageBatchEditHXD": ImageBatchEditHXD,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "ImageBatchEditHXD": "图像序列插入/删除帧 (HXD)",
}
