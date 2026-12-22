# -*- coding: utf-8 -*-
"""任意索引切换（Any Index Switch）—— 移植自 WAS Node Suite 的 AnyIndexSwitch。

MIT License · Copyright (c) 2023 Jordan Thompson (WASasquatch)
本文件为 WAS Node Suite 的衍生作品，保留原 MIT 许可声明（源插件根目录 LICENSE，
副本见 licenses/ComfyUI-WAS-Node-Suite-LICENSE.txt）。

相对源实现的改动（相对 `nodes/logic/switch/any_index_switch.py`）：
  1. V3 io.ComfyNode -> V1 schema（本插件统一 V1 映射；V3 entrypoint 在已有
     V1 mapping 时会被 ComfyUI 忽略）。V1 的 `check_lazy_status` 同样被
     execution.py:527 的 getattr 探测并参与懒调度，故源版「只求值被选中分支」
     的核心语义原样保留。
  2. 注册名 WASAnyIndexSwitch -> AnyIndexSwitchHXD（源插件仍在加载，避免键冲突）；
     显示名加 (HXD)，菜单 WAS Suite/Logic/Switch -> ⚙️ HXD/🔀 Logic & Flow。
  3. 类型系统：V3 io.MatchType.Template（首个连线定类型）-> V1 AnyType("*")
     （__eq__/__ne__ 恒真，输出可接任意类型，等价于源版「输出跟随被选中输入」）。
  4. index 的 V3 MultiType(Int/NUMBER/Float) -> V1 INT widget（前端允许 FLOAT
     连入并在 `_normalize_index` 中截断；min/max/step 与源版一致）。
  5. 槽解析/索引换算纯函数内置于 helpers/index_switch.py，零外部依赖。
"""
from .any_exists import ANY
from .helpers.index_switch import (
    MAX_SLOTS, OUT_OF_RANGE, SLOT_NAMES, resolve, wired,
)

CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

SLOT_TIP = (
    "任意类型的候选值。首个连线决定类型；未连接的槽不参与计数，"
    "所以 index 0 指向第一个真正连了线的槽。"
)
INDEX_TIP = (
    "要输出第几个已连接的槽，从 0 开始；负数从末尾数（-1 = 最后一个）；"
    "小数截断（2.7 → 2）。"
)
RANGE_TIP = (
    "索引超出 0..count-1 时：wrap 循环取模 / clamp 钳到最近端 / error 中断报错。"
)


def _normalize_index(index):
    """V1 INT widget 与 FLOAT 连线统一收敛为 int（源版 int(index) 语义）。"""
    try:
        return int(index)
    except (TypeError, ValueError):
        return 0


class AnyIndexSwitch:
    """从若干任意类型输入中按数字索引透传一个，只求值被选中的那一路。"""

    DESCRIPTION = (
        "任意索引切换：按一个数字索引，从多个任意类型输入里挑一个原样输出。\n\n"
        "最多 26 个候选槽（input_a~input_z），类型自动跟随各自连线（IMAGE / MASK / "
        "MODEL / CONDITIONING / 字符串 / 数字等都可以）。**只有真正连了线的槽才计数**，"
        "所以 index 0 是第一个连线的槽，跳号不影响顺序。负数从末尾数（-1 = 最后一个），"
        "小数截断（2.7 → 2）。\n\n"
        "越界处理 out_of_range：wrap 循环取模 / clamp 钳到最近端 / error 中断报错。\n\n"
        "关键特性：只求值被索引选中的那一路输入，其余分支的上游不会执行——可配合数字"
        "计数器或循环索引逐次遍历，适合在多套提示词/模型/图片间切换且不想让所有分支"
        "都跑一遍的场景。\n\n"
        "三个输出：output（选中的值）、resolved_index（实际读取的槽序号）、"
        "count（已连接的槽数量）。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        required = {
            "index": ("INT", {
                "default": 0, "min": -99999999, "max": 99999999, "step": 1,
                "tooltip": INDEX_TIP,
            }),
            "out_of_range": (list(OUT_OF_RANGE), {
                "default": "wrap", "tooltip": RANGE_TIP,
            }),
        }
        optional = {
            name: (ANY, {"tooltip": SLOT_TIP}) for name in SLOT_NAMES
        }
        return {"required": required, "optional": optional}

    RETURN_TYPES = (ANY, "INT", "INT")
    RETURN_NAMES = ("output", "resolved_index", "count")
    FUNCTION = "execute"
    CATEGORY = CATEGORY

    @classmethod
    def VALIDATE_INPUTS(cls, index=0, out_of_range="wrap", **slots):
        return True

    @classmethod
    def check_lazy_status(cls, index=0, out_of_range="wrap", **slots):
        """只请求索引即将选中的那个槽（源版 check_lazy_status 的 V1 等价实现）。"""
        names = wired(slots)
        if not names:
            return []
        try:
            position = resolve(_normalize_index(index), len(names), out_of_range, "Any Index Switch")
        except ValueError:
            return []
        chosen = names[position]
        return [] if slots.get(chosen) is not None else [chosen]

    @classmethod
    def execute(cls, index=0, out_of_range="wrap", **slots):
        """返回被选中槽的值、实际槽序号、已连接槽数量。"""
        # 用「键是否存在」统计已连接槽：未选中的懒槽会以 None 到达，
        # 只数有值的槽会让 count 塌到 1、所有索引都解析成 0。
        names = wired(slots)
        if not names:
            raise ValueError(
                "Any Index Switch has nothing connected. Connect at least one input."
            )
        position = resolve(_normalize_index(index), len(names), out_of_range, "Any Index Switch")
        return (slots[names[position]], position, len(names))


NODE_CLASS_MAPPINGS = {"AnyIndexSwitchHXD": AnyIndexSwitch}
NODE_DISPLAY_NAME_MAPPINGS = {"AnyIndexSwitchHXD": "Any Index Switch (HXD)"}
