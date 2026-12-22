"""KandinskySR 四节点接入 H_ComfyUI 的 V1 聚合入口。

上游：`PedroMarinhoDev/ComfyUI-KandinskySR@1.0.0`（GPL-3.0，含 kandinskylab
MIT 部分；许可证与归属见 `licenses/ComfyUI-KandinskySR-*`）。原包是 V3
`comfy_entrypoint` 扩展（4 个 `io.ComfyNode`）；本插件已有 V1 mapping，
顶层再加 entrypoint 会被忽略，因此沿用 T8 桥接做法：用子类覆写
`define_schema()` 改菜单，node_id / 输入 / 执行逻辑原样继承。
"""
from .kandinsky_sr.image import nodes as _img_nodes
from .kandinsky_sr.video import nodes as _vid_nodes

_MENU = "⚙️ HXD/🔍 Upscale"


def _wrap(base):
    class _HXDNode(base):
        @classmethod
        def define_schema(cls):
            schema = super().define_schema()
            schema.category = _MENU
            return schema

    _HXDNode.__name__ = base.__name__
    _HXDNode.__qualname__ = base.__qualname__
    return _HXDNode


_IMG_LOADER = _wrap(_img_nodes.LoadKandinskyImageSRModel)
_IMG_UPSCALE = _wrap(_img_nodes.KandinskyImageSRUpscale)
_VID_LOADER = _wrap(_vid_nodes.LoadKandinskyVideoSRModels)
_VID_UPSCALE = _wrap(_vid_nodes.KandinskyVideoSRUpscale)

NODE_CLASS_MAPPINGS = {
    "KandinskyImageSRLoader": _IMG_LOADER,
    "KandinskyImageSRUpscale": _IMG_UPSCALE,
    "KandinskyVideoSRLoader": _VID_LOADER,
    "KandinskyVideoSRUpscale": _VID_UPSCALE,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "KandinskyImageSRLoader": "Load Kandinsky Image SR Model",
    "KandinskyImageSRUpscale": "Kandinsky Image SR Upscale",
    "KandinskyVideoSRLoader": "Load Kandinsky Video SR Models",
    "KandinskyVideoSRUpscale": "Kandinsky Video SR Upscale",
}
