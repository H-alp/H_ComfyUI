# -*- coding: utf-8 -*-
"""公式求值纯函数 —— 从 ComfyUI-Easy-Use ``py/libs/math.py`` 的 ``evaluate_formula`` 逐行核对移植。

GPL-3.0 衍生声明：本文件的 ``evaluate_formula`` 逻辑（白名单函数表、list 逐元素广播、
短列表用最后一个值补齐）来自 ComfyUI-Easy-Use（GPL-3.0，作者：Easy-Use contributors），
许可证全文见 ``licenses/ComfyUI-Easy-Use-LICENSE.txt``。本文件只内置这一个纯函数，不依赖原插件。

安全增强（相对源版唯一差异）：eval 前用 AST 白名单校验，只允许算术/比较/函数调用/变量/常量，
禁止属性访问（``__class__``）与下标（``__globals__``）等逃逸写法；合法公式行为与源版一致。
"""
import ast
import math

# 与源版 safe_dict 完全一致的数学函数白名单
SAFE_DICT = {
    "abs": abs,
    "pow": pow,
    "round": round,
    "ceil": math.ceil,
    "floor": math.floor,
    "sqrt": math.sqrt,
    "exp": math.exp,
    "log": math.log,
    "log10": math.log10,
    "sin": math.sin,
    "cos": math.cos,
    "tan": math.tan,
    "asin": math.asin,
    "acos": math.acos,
    "atan": math.atan,
    "pi": math.pi,
    "e": math.e,
}

_VARS = ("a", "b", "c", "d")
_ALLOWED_AST = (
    ast.Expression, ast.BinOp, ast.UnaryOp, ast.Compare, ast.BoolOp, ast.IfExp,
    ast.Call, ast.Name, ast.Constant, ast.Load, ast.keyword,
    ast.Tuple, ast.List,
    ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.Pow,
    ast.UAdd, ast.USub, ast.Not,
    ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE,
    ast.Is, ast.IsNot, ast.In, ast.NotIn,
    ast.And, ast.Or,
)


def _validate_formula(formula):
    """AST 白名单校验：拒绝属性/下标/推导式/lambda 等 eval 逃逸写法。"""
    tree = ast.parse(str(formula), mode="eval")
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED_AST):
            raise ValueError("公式含不允许的语法: %s" % type(node).__name__)
        if isinstance(node, ast.Name) and node.id not in _VARS and node.id not in SAFE_DICT:
            raise ValueError("未知变量或函数: %s" % node.id)
        if isinstance(node, ast.Call):
            fn = node.func
            if not isinstance(fn, ast.Name) or fn.id not in SAFE_DICT or fn.id in ("pi", "e"):
                raise ValueError("不允许的函数调用")
    return tree


def evaluate_formula(formula: str, a=0, b=0, c=0, d=0):
    """计算字符串数学公式，支持变量 a/b/c/d、白名单函数与 list 逐元素广播。

    与源版一致：标量 -> float；任一输入为 list/tuple -> list[float]，
    长度取最长者，短列表越界时用其最后一个值补齐。公式错误抛 ValueError。
    """
    _validate_formula(formula)
    values = {"a": a, "b": b, "c": c, "d": d}
    list_inputs = {k: v for k, v in values.items() if isinstance(v, (list, tuple))}
    scalar_inputs = {k: v for k, v in values.items() if not isinstance(v, (list, tuple))}

    def _eval_single(vals):
        env = dict(SAFE_DICT)
        env.update({k: float(v) for k, v in vals.items()})
        try:
            return float(eval(formula, {"__builtins__": {}}, env))
        except Exception as exc:
            raise ValueError("公式计算错误: %s" % exc)

    if not list_inputs:
        return _eval_single(dict(values))

    max_len = max(len(v) for v in list_inputs.values())
    results = []
    for i in range(max_len):
        vals = {k: float(v) for k, v in scalar_inputs.items()}
        for k, v in list_inputs.items():
            vals[k] = float(v[i] if i < len(v) else v[-1])
        results.append(_eval_single(vals))
    return results
