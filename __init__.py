"""H_ComfyUI —— 自用 ComfyUI 插件备份仓库，并把常用第三方节点收拢或改造到一起，避免安装大量插件。
"""
from .nodes import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS
from .nodes import routes as _routes  # noqa: F401  导入即注册 /hxd/api/* 路由
from . import qwen3vl_te_patch as _qwen3vl_te_patch  # noqa: F401  导入即给 ComfyUI-GGUF 打补丁（无新节点）
from . import hxd_profiler as _hxd_profiler  # noqa: F401  导入即挂节点耗时统计与徽章数据路由（无新节点）

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
