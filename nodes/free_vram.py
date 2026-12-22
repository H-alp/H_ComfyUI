# -*- coding: utf-8 -*-
"""显存清理（工作流版）—— 把 RunTimer 底部两枚按钮的 /free 机制做成可接入工作流的节点。

与 ComfyUI 核心 ``POST /free`` 完全同源：本节点执行时给队列设 flag，由
``main.py`` 的队列循环在下一次 ``get_flags()`` 时消费（即本次工作流执行完毕后清理），
不自己实现 gc / unload / synchronize，避免和核心行为分叉。

两档语义（与 RunTimer 按钮一致，勿混淆）：
  * Free VRAM   -> set_flag("free_memory", True)  卸模型 + e.reset() + gc + soft_empty_cache
  * Unload      -> set_flag("unload_models", True) 只卸模型 + gc + soft_empty_cache（不 reset）

形态上照 EasyUse 的 cleanGpuUsed：ANY 输入原样透传、OUTPUT_NODE=True（放画布上即会被执行，
也能串进工作流尾部），两项勾选可同时开。两项是节点内的布尔勾选控件（不加 forceInput，
避免变成必须外接布尔节点的输入插槽）。
"""
from server import PromptServer

from .any_exists import ANY  # 复用项目已移植的 AnyType("*")，可与任意插槽匹配

CATEGORY = "⚙️ HXD/🔀 Logic & Flow"


class FreeVRAMNode:
    """工作流式显存清理：透传任意输入，按勾选给队列设 /free 的 flag。"""

    DESCRIPTION = (
        "显存清理（工作流版）：把 RunTimer 底部两枚按钮做成可接入工作流的节点。\n\n"
        "勾选 Free VRAM = 核心「Free model and node cache」：卸载模型 + 清空节点缓存 "
        "(e.reset) + gc + 释放显存缓存；勾选 Unload = 核心「Unload Models」：只卸载模型 + gc，"
        "保留节点缓存。两项可同时开。\n\n"
        "Any 输入原样透传（可接任意类型，也可不连），输出给下游；节点本身是输出节点，"
        "放在工作流任意位置都会执行，flag 在本次工作流跑完后由队列消费生效。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "anything": (ANY, {"tooltip": "任意输入，原样透传；用于把本节点串入工作流"}),
                # 节点内的布尔勾选控件（ComfyUI 1.59 的 useBooleanWidget 画
                # addWidget('toggle')，直接在节点上点击即可切换）。
                # 不要加 forceInput：那会把它们变成左侧输入插槽，必须再接一个
                # 布尔节点才能控制，反而麻烦。
                "free_vram": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "节点内勾选：卸模型 + 清节点缓存(e.reset) + gc，等同核心 Free model and node cache",
                }),
                "unload_models": ("BOOLEAN", {
                    "default": False,
                    "tooltip": "节点内勾选：只卸模型 + gc，保留节点缓存，等同核心 Unload Models",
                }),
            }
        }

    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("output",)
    FUNCTION = "clean"
    OUTPUT_NODE = True
    CATEGORY = CATEGORY

    @staticmethod
    def clean(anything, free_vram, unload_models):
        # 队列对象可能在离线/测试环境缺失；拿不到时静默跳过，仍透传输入。
        queue = getattr(PromptServer.instance, "prompt_queue", None)
        if queue is not None and hasattr(queue, "set_flag"):
            if unload_models:
                queue.set_flag("unload_models", True)
            if free_vram:
                queue.set_flag("free_memory", True)
        return (anything,)


NODE_CLASS_MAPPINGS = {"FreeVRAMHXD": FreeVRAMNode}
NODE_DISPLAY_NAME_MAPPINGS = {"FreeVRAMHXD": "Free VRAM (Workflow)"}
