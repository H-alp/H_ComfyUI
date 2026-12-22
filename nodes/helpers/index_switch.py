# -*- coding: utf-8 -*-
"""Any Index Switch 的纯函数内核（无 ComfyUI / torch 依赖，离线可测）。

Derivative work of WAS Node Suite (MIT), Copyright (c) 2023 Jordan Thompson
(WASasquatch). Logic copied from `modules/logic/switch_index.py`; see
``licenses/ComfyUI-WAS-Node-Suite-LICENSE.txt`` for the full license.
"""
from __future__ import annotations

__all__ = ["MAX_SLOTS", "OUT_OF_RANGE", "SLOT_NAMES", "resolve", "wired"]

#: Inputs an index switch grows to, matching the batching nodes beside it.
MAX_SLOTS = 26

#: The slot names, in the order they are drawn.
SLOT_NAMES: tuple[str, ...] = tuple(
    "input_" + letter for letter in "abcdefghijklmnopqrstuvwxyz"
)

#: What an index past either end does. ``empty`` is not offered: a switch answers a
#: value of the type it was wired, and there is no empty image/model to hand back.
OUT_OF_RANGE: tuple[str, ...] = ("wrap", "clamp", "error")


def resolve(index, length: int, out_of_range: str, node: str = "Any Index Switch") -> int:
    """把请求的索引换算成已连接槽位的位置。

    参数：
        index: 从 0 开始的请求位置。负数从末尾倒数；小数会被截断（2.7 -> 2），与源版 ``int(index)`` 一致。
        length: 已连接的输入个数（至少一个）。
        out_of_range: :data:`OUT_OF_RANGE` 中的一种。
        node: 用于拒绝提示里的节点名。

    返回：
        0 到 ``length - 1`` 之间的位置。

    异常：
        ValueError：索引越界且 ``out_of_range`` 为 ``error``。"""
    wanted = int(index)
    position = wanted + length if wanted < 0 else wanted
    if 0 <= position < length:
        return position
    if out_of_range == "wrap":
        return position % length
    if out_of_range == "clamp":
        return 0 if position < 0 else length - 1
    raise ValueError(
        f"{node} was asked for input {wanted} and {length} input(s) are connected, numbered "
        f"0 to {length - 1}. Connect another input, or set out_of_range to wrap or clamp"
    )


def wired(slots: dict) -> list[str]:
    """按声明顺序返回 ``slots`` 中存在的槽位名。

    索引未选中的懒加载槽位会以 ``None`` 传入；若只统计有值的槽位，计数会塌缩、所有索引都解析到 0。判断槽位是否连接看的是"键存在"，不是"值非空"。"""
    return [name for name in SLOT_NAMES if name in slots]
