"""Qwen-Image-2.1-viggle-turbo 两节点接入 H_ComfyUI 的 V1 聚合入口。

上游源码完整原样归档于 `nodes/qwen_image_21_viggle_turbo/`（一字未改）；
本文件是唯一修改文件，仅覆写 CATEGORY 菜单分类与注册名映射，算法、输入、
输出与执行逻辑全部继承自上游。

MODIFIED FROM UPSTREAM: menu categories and node ID mapping only
  - `ViggleTurboSigmas` -> registered as `ViggleSigmas` (historical ID since 2026-11-25,
    kept so existing workflows keep working)
  - `CATEGORY` of both nodes -> `⚙️ HXD/...`
Display names and `INPUT_TYPES` / `RETURN_TYPES` / `FUNCTION` / `DESCRIPTION`
are unchanged from upstream.

Source: https://github.com/RiverSide71/Qwen-Image-2.1-viggle-turbo
License: Qwen Research License (non-commercial; derivative work of Qwen/Qwen-Image-2.1).
         Full text and attribution: `licenses/Qwen-Image-2.1-viggle-turbo-LICENSE.txt`
         and `licenses/Qwen-Image-2.1-viggle-turbo-NOTICE.txt` (also in the upstream folder).
"""
from .qwen_image_21_viggle_turbo import viggle_turbo as _upstream


def _wrap(base, menu):
    class _HXDNode(base):
        CATEGORY = menu

    _HXDNode.__name__ = base.__name__
    _HXDNode.__qualname__ = base.__qualname__
    return _HXDNode


_VIGGLE_SIGMAS = _wrap(_upstream.ViggleTurboSigmas, "⚙️ HXD/🔀 Logic & Flow")
_VIGGLE_LORA = _wrap(_upstream.ViggleTurboLora, "⚙️ HXD/🦙 Loaders")

NODE_CLASS_MAPPINGS = {
    "ViggleSigmas": _VIGGLE_SIGMAS,
    "ViggleTurboLora": _VIGGLE_LORA,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ViggleSigmas": "Qwen-Image-2.1 Viggle Turbo Sigmas",
    "ViggleTurboLora": "Qwen-Image-2.1 Viggle Turbo LoRA (unmerged)",
}
