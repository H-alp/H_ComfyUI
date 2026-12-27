# -*- coding: utf-8 -*-
"""INPUT_IS_LIST 汇聚输入归一工具。

ComfyUI 的 INPUT_IS_LIST=True 节点一次收到整包 list（上游 OUTPUT_IS_LIST
不会被展开成逐项调用），每个参数都变成 list。本模块把「不同尺寸图片列表」
与「同尺寸 batch 张量」两种形态统一还原成逐帧 4D 张量列表，供全景节点
直接消费 Pixaroma 的 Load Images from Folder 输出——不再需要 padding 黑布。

铁律：脏输入一律跳过、不抛异常（1.59）；返回 [] 由调用方兜底。
"""
import torch


def as_scalar(value, default=None):
    """INPUT_IS_LIST 下 widget/hidden 入参归一：list 取首项，空用 default。"""
    if isinstance(value, (list, tuple)):
        return value[0] if value else default
    return default if value is None else value


def _image_key_no(key):
    """Autogrow 槽名取末尾数字（image_1 / images.image_2 / image3），非法排最后。"""
    tail = str(key).rsplit("_", 1)[-1] if "_" in str(key) else str(key)
    digits = "".join(ch for ch in tail if ch.isdigit())
    return int(digits) if digits else 10 ** 6


def _collect_frames(items, out, depth=0):
    """递归展平：tensor / list（含嵌套）/ dict（Autogrow 槽包）。"""
    if depth > 4:
        return
    if isinstance(items, torch.Tensor):
        if items.numel() == 0:
            return
        if items.dim() == 3:
            items = items.unsqueeze(0)
        if items.dim() != 4:
            return
        for i in range(int(items.shape[0])):
            out.append(items[i:i + 1])
    elif isinstance(items, dict):
        for k in sorted(items.keys(), key=_image_key_no):
            _collect_frames(items[k], out, depth + 1)
    elif isinstance(items, (list, tuple)):
        for item in items:
            _collect_frames(item, out, depth + 1)


def frames_from_input(images):
    """IMAGE 输入 -> [单帧 4D BHWC tensor, ...]，保留各帧原始尺寸。

    兼容四种来源：
      * list of tensor（Pixaroma OUTPUT_IS_LIST，每图可不同尺寸）：逐项拆帧；
      * 单个 4D batch tensor（H_ImageBatchPad / LoadImage batch）：按 batch 拆帧；
      * 3D tensor 单图：补 batch 维；
      * Autogrow dict（V3，键 image_1..N 或带前缀）：按槽号排序后展平。
    嵌套 list（INPUT_IS_LIST 包一层）也会被展平。None / 非 tensor / 空张量跳过，
    绝不抛异常。
    """
    if images is None:
        return []
    out = []
    _collect_frames(images, out)
    return out
