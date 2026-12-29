# -*- coding: utf-8 -*-
"""partial_execution_targets 类型兼容。

前端 "运行所选节点" 提交的数字 ID 数组与后端 prompt 的字符串 key 不匹配，
会导致 ``outputs`` 为空 → ``prompt_no_outputs``。本模块把目标 ID 统一规范化
为字符串，由 on_prompt_handler 在提取 ``partial_execution_targets`` 前调用。
"""
from collections.abc import Iterable


def normalize_partial_execution_targets(request):
    """原地规范化 ``partial_execution_targets`` 为字符串列表并返回 request。

    - 键缺失 / 值为 None → 原样返回（整图队列路径）
    - 数字（含子图路径里的数字段）→ ``str()``
    - 已是字符串 / 其它类型 → 保留，避免改变用户显式指定的执行语义
    - 非可迭代（异常脏数据）→ 原样返回，不抛异常（handler 抛错会被 server 吞掉）
    """
    targets = request.get("partial_execution_targets")
    if targets is None:
        return request
    if isinstance(targets, (str, bytes)) or not isinstance(targets, Iterable):
        return request
    request["partial_execution_targets"] = [
        str(t) if isinstance(t, int) and not isinstance(t, bool) else t
        for t in targets
    ]
    return request
