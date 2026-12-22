# -*- coding: utf-8 -*-
"""字符串选择（String Selector）—— 从 ComfyUI-Impact-Pack 的 ``ImpactStringSelector`` 移植为 V1 节点。

GPL-3.0 衍生声明：节点逻辑（按行/按 ``#`` 分段、取模循环选择）来自
ComfyUI-Impact-Pack（GPL-3.0），许可证全文见 ``licenses/ComfyUI-Impact-Pack-LICENSE.txt``。
注册名加 HXD 后缀避开原插件键冲突；选择纯函数内置于 ``helpers/string_selector.py``，不依赖原插件。
"""
from .helpers.string_selector import select_string

CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

_PLACEHOLDER = "每行一段；按 # 开头可把连续多行合成一段（开启 multiline 时生效）"


class StringSelectorNode:
    """多行文本按索引选一段，select 取模循环。"""

    DESCRIPTION = (
        "字符串选择：按索引 select 从多行文本里选一段，索引超过段数会取模循环（0=第一段）。\n\n"
        "multiline 关闭：按每行一段，选第 select 行。\n"
        "multiline 开启：以 # 开头的行是新段起点，其下连续行合成一段，选中后去掉段首 #。\n"
        "  例：\n  #场景一\\n一只猫\\n  #场景二\\n一只狗\\n→ select=0 得「场景一\\n一只猫」。\n\n"
        "单独放画布上运行时会在节点内显示选中结果（选中内容也可从 output 口接下游提示词）。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "strings": ("STRING", {
                    "default": "", "multiline": True,
                    "placeholder": _PLACEHOLDER,
                    "tooltip": _PLACEHOLDER,
                }),
                "multiline": ("BOOLEAN", {
                    "default": False,
                    "label_on": "enabled", "label_off": "disabled",
                    "tooltip": "开启后以 # 开头的行分段，连续多行合成一段；关闭则每行一段",
                }),
                "select": ("INT", {
                    "default": 0, "min": 0, "step": 1,
                    "tooltip": "第几段（0 起），超过段数自动取模循环",
                }),
            },
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("string",)
    FUNCTION = "execute"
    CATEGORY = CATEGORY
    # 单独放画布上运行时，execution.py:1211 只把 OUTPUT_NODE 计入 outputs；
    # 没有下游输出节点时否则报 prompt_no_outputs（"工作流未包含任何输出节点"）。
    OUTPUT_NODE = True

    @staticmethod
    def execute(strings, multiline=False, select=0):
        selected = select_string(strings, multiline, select)
        # V1 ui 回传：get_output_from_returns 会把 ui 值再展开一层
        # {k: [y for x in uis for y in x[k]]}，负载必须包成 {"key": [payload]}。
        payload = {
            "selected": selected,
            "select": select,
            "multiline": bool(multiline),
        }
        return {"ui": {"hxd_string_selector": [payload]}, "result": (selected,)}


NODE_CLASS_MAPPINGS = {"StringSelectorHXD": StringSelectorNode}
NODE_DISPLAY_NAME_MAPPINGS = {"StringSelectorHXD": "String Selector (HXD)"}
