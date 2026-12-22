# -*- coding: utf-8 -*-
"""partial_execution_targets 类型兼容（ComfyUI 1.59 前端 / 后端不一致）。

前端 ``graphTraversalUtil.ts`` 的 ``serializeNodeId()`` 会把数字字符串节点 ID
转成 ``number``；"Queue Selected Output Nodes"（运行所选节点）提交的
``partial_execution_targets`` 因此是数字数组。后端 ``execution.py:1212`` 用
``x in partial_execution_list`` 与 prompt 的字符串 key 比对，数字永远匹配不上，
导致 ``outputs`` 为空 → ``prompt_no_outputs``（"工作流未包含任何输出节点"）。

本模块提供纯函数，把目标 ID 统一规范化为字符串，由 on_prompt_handler 在
``server.py:1200`` 提取 ``partial_execution_targets`` 之前调用。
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
