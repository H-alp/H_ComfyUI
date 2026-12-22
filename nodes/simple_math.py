# -*- coding: utf-8 -*-
"""简易数学计算（Simple Math）—— 从 ComfyUI-Easy-Use 的 ``easy simpleMath`` 移植为 V1 节点。

GPL-3.0 衍生声明：节点逻辑（公式求值、三输出 int/float/boolean、错误回退 0/0.0/False）
来自 ComfyUI-Easy-Use（GPL-3.0，作者：Easy-Use contributors），许可证全文见
``licenses/ComfyUI-Easy-Use-LICENSE.txt``。注册名加 HXD 后缀避开原插件键冲突；
求值纯函数内置于 ``helpers/simple_math.py``，不依赖原插件。
"""
from .any_exists import ANY
from .helpers.simple_math import evaluate_formula

CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

_PLACEHOLDER = "输入数学公式，如: a + b, pow(a, 2), ceil(a / b), round(a / b, 2)"


class SimpleMathNode:
    """字符串公式计算器：a/b/c 三变量，输出整数/浮点/布尔三路。"""

    DESCRIPTION = (
        "简易数学计算：用字符串写公式，变量 a / b / c 可接任意类型输入（不接默认 0）。\n\n"
        "支持 + - * / // % **、比较 > < >= <= == !=、abs/pow/round/ceil/floor/sqrt/exp/"
        "log/log10、三角函数 sin/cos/tan/asin/acos/atan、常量 pi/e。\n"
        "例：a + b、pow(a, 2)、ceil(a / b)、round(a / b, 2)、(a > b) * b + (a <= b) * a。\n\n"
        "三路输出：整数（截断）、浮点（原值）、布尔（非 0 为真）；任一输入是列表则逐元素计算并输出列表。"
        "公式写错时输出 0 / 0.0 / False 并在控制台打印 [HXD SimpleMath] 警告。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "value": ("STRING", {
                    "default": "", "multiline": False,
                    "placeholder": _PLACEHOLDER,
                    "tooltip": _PLACEHOLDER,
                }),
            },
            "optional": {
                "a": (ANY, {"tooltip": "变量 a，可接任意数值或数值列表，不接默认 0"}),
                "b": (ANY, {"tooltip": "变量 b，可接任意数值或数值列表，不接默认 0"}),
                "c": (ANY, {"tooltip": "变量 c，可接任意数值或数值列表，不接默认 0"}),
            },
        }

    RETURN_TYPES = ("INT", "FLOAT", "BOOLEAN")
    RETURN_NAMES = ("int", "float", "boolean")
    FUNCTION = "execute"
    CATEGORY = CATEGORY
    # 单独放画布上运行时，execution.py:1211 只把 OUTPUT_NODE 计入 outputs；
    # 没有下游输出节点时否则报 prompt_no_outputs（"工作流未包含任何输出节点"）。
    OUTPUT_NODE = True

    @staticmethod
    def execute(value, a=0, b=0, c=0):
        error = None
        try:
            result = evaluate_formula(value, a, b, c)
            if isinstance(result, list):
                outputs = (
                    [int(r) for r in result],
                    result,
                    [r != 0 for r in result],
                )
            else:
                result_int = int(result)
                outputs = (result_int, result, result_int != 0)
        except Exception as exc:
            error = str(exc)
            print("[HXD SimpleMath] 计算错误: %s" % exc)
            outputs = (0, 0.0, False)
        # V1 ui 回传：get_output_from_returns 会把 ui 值再展开一层
        # {k: [y for x in uis for y in x[k]]}，所以负载必须包成 {"key": [payload]}，
        # 直接回传嵌套 dict 会被折成键名列表且不报错（见 DisplayAny / ImageCompare）。
        payload = {
            "formula": value,
            "int": outputs[0],
            "float": outputs[1],
            "boolean": outputs[2],
        }
        if error is not None:
            payload["error"] = error
        return {"ui": {"hxd_simple_math": [payload]}, "result": outputs}


NODE_CLASS_MAPPINGS = {"SimpleMathHXD": SimpleMathNode}
NODE_DISPLAY_NAME_MAPPINGS = {"SimpleMathHXD": "Simple Math (HXD)"}
