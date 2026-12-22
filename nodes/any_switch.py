# -*- coding: utf-8 -*-
"""任意切换（Any Switch）—— 移植自 rgthree-comfy 的 py/any_switch.py。

MIT License · Copyright (c) 2023 Regis Gaughan, III (rgthree)
本文件为 rgthree-comfy 的衍生作品，保留原 MIT 许可声明（源插件根目录 LICENSE）。

HXD 改动（相对原作）：
  - 注册名 Any Switch (rgthree) -> AnySwitch（源插件仍在加载，同名会重复注册）
  - 显示名 -> 英文 "Any Switch"；菜单 -> ⚙️ HXD/🔀 Logic & Flow
  - 内联原作的 AnyType / FlexibleOptionalInputType / is_context_empty，零外部依赖
  - 新增 DESCRIPTION（选中节点后显示在右侧 Node Info 栏）
"""
from .any_exists import AnyType, ANY  # 复用同项目已移植的 AnyType（等价 any_type）

# 与原作保持一致：FlexibleOptionalInputType(any_type) 返回 (any_type,)
# ANY 的 __eq__/__ne__ 恒真，可与任意插槽类型匹配。


class FlexibleOptionalInputType(dict):
    """动态可选输入容器：任意 key 都视为存在，未声明的 key 返回 (ANY,)。"""

    def __init__(self, type_, data=None):
        super().__init__()
        self.type = type_
        self.data = data
        if data is not None:
            for key, value in data.items():
                self[key] = value

    def __getitem__(self, key):
        if self.data is not None and key in self.data:
            return self.data[key]
        return (self.type,)

    def __contains__(self, key):
        return True


def is_context_empty(ctx):
    """rgthree context_utils.is_context_empty：None 或全 None 视为空 context。"""
    return not ctx or all(value is None for value in ctx.values())


def is_none(value):
    """空值判定：None；或含 model/clip 且全空的 context。"""
    if value is not None:
        if isinstance(value, dict) and "model" in value and "clip" in value:
            return is_context_empty(value)
    return value is None


class AnySwitch:
    """动态 Any Switch：从任意多个输入中选第一个非空原样输出。"""

    DESCRIPTION = (
        "任意切换（Any Switch）：从任意多个输入中选出第一个「非空」的值，原样输出。\n\n"
        "输入数量是动态的——左侧插槽会始终保持若干个空位，连哪个就用哪个；所有输入/输出"
        "插槽的类型会自动跟随上游或下游的实际连线类型（IMAGE/MASK/MODEL/CONDITIONING 等），"
        "不用手动指定。\n\n"
        "判定顺序：按插槽从上到下，跳过未连接（None）和空的 context（含 model/clip 但全为 None），"
        "命中第一个有内容的直接输出；全部为空则输出 None。\n\n"
        "典型用法：多路条件/多来源分支汇总，只让当前有效的一路往下走；也可当任意类型的"
        "优先级选择器（越靠上的槽优先级越高）。"
    )

    NAME = "Any Switch"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": FlexibleOptionalInputType(ANY),
        }

    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("*",)
    FUNCTION = "switch"

    def switch(self, **kwargs):
        for key, value in kwargs.items():
            if key.startswith("any_") and not is_none(value):
                return (value,)
        return (None,)


NODE_CLASS_MAPPINGS = {"AnySwitch": AnySwitch}
NODE_DISPLAY_NAME_MAPPINGS = {"AnySwitch": "Any Switch"}
