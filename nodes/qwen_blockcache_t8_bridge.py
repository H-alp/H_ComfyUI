"""BlockCache-T8 四节点接入 H_ComfyUI 的 V1 聚合入口。

上游：`T8mars/Comfyui-Qwen-Image-2.1-BlockCache-T8@7761f58`（Apache-2.0，
许可证与归属见 `nodes/qwen_blockcache_t8/LICENSE` / `NOTICE.md`）。

背景：上游是 V3 `comfy_entrypoint` 扩展（4 个 `io.ComfyNode`）。ComfyUI 加载
自定义节点时是 `if NODE_CLASS_MAPPINGS ... elif comfy_entrypoint`，本插件已有
V1 mapping，顶层再加 entrypoint 会被完全忽略。所以这里把 4 个 V3 节点包装成
V1 形态挂进 mapping：`io.ComfyNode` 自带 `INPUT_TYPES()`、`RETURN_TYPES`、
`FUNCTION=EXECUTE_NORMALIZED`，核心 V1 路径可直接调用。

菜单：上游 `define_schema()` 把 category 硬编码为 `T8/Qwen Image 2.1`；V3 类
的 `CATEGORY` 属性可写，但 `GET_NODE_INFO_V1()` 读的是 schema.category，所以
必须用子类覆写 `define_schema()` 来改菜单（node_id / 输入 / 执行逻辑均不变）。
"""
from .qwen_blockcache_t8 import nodes as _t8_nodes

_MENU = "⚙️ HXD/⚡ Speed/Qwen2.1（T8）"


def _wrap(base):
    """覆写 schema.category 为 HXD 菜单，其余（node_id/输入/execute）原样继承。"""
    class _HXDNode(base):
        @classmethod
        def define_schema(cls):
            schema = super().define_schema()
            schema.category = _MENU
            return schema

    _HXDNode.__name__ = base.__name__
    _HXDNode.__qualname__ = base.__qualname__
    return _HXDNode


_QWEN_BLOCK = _wrap(_t8_nodes.QwenImage21BlockCacheT8)
_QWEN_SPECTRUM = _wrap(_t8_nodes.QwenImage21SpectrumT8)
_QWEN_SAGE = _wrap(_t8_nodes.QwenImage21SageAttentionT8)
_QWEN_SOL = _wrap(_t8_nodes.QwenImage21SolAttentionT8)

NODE_CLASS_MAPPINGS = {
    "QwenImage21BlockCacheT8": _QWEN_BLOCK,
    "QwenImage21SpectrumT8": _QWEN_SPECTRUM,
    "QwenImage21SageAttentionT8": _QWEN_SAGE,
    "QwenImage21SolAttentionT8": _QWEN_SOL,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "QwenImage21BlockCacheT8": "Qwen Image 2.1 Block Cache (T8)",
    "QwenImage21SpectrumT8": "Qwen Image 2.1 Spectrum (T8)",
    "QwenImage21SageAttentionT8": "Qwen Image 2.1 Sage Attention (T8)",
    "QwenImage21SolAttentionT8": "Qwen Image 2.1 Sol Attention (T8)",
}
