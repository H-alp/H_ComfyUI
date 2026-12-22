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


def frames_from_input(images):
    """IMAGE 输入 -> [单帧 4D BHWC tensor, ...]，保留各帧原始尺寸。

    兼容三种来源：
      * list of tensor（Pixaroma OUTPUT_IS_LIST，每图可不同尺寸）：逐项拆帧；
      * 单个 4D batch tensor（H_ImageBatchPad / LoadImage batch）：按 batch 拆帧；
      * 3D tensor 单图：补 batch 维。
    None / 非 tensor / 空张量跳过，绝不抛异常。
    """
    if images is None:
        return []
    if isinstance(images, torch.Tensor):
        items = [images]
    elif isinstance(images, (list, tuple)):
        items = list(images)
    else:
        return []
    out = []
    for item in items:
        if not isinstance(item, torch.Tensor) or item.numel() == 0:
            continue
        if item.dim() == 3:
            item = item.unsqueeze(0)
        if item.dim() != 4:
            continue
        for i in range(int(item.shape[0])):
            out.append(item[i:i + 1])
    return out
