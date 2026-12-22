"""Spectrum-MOSS 两节点接入 H_ComfyUI 的 V1 聚合入口。

上游：`Rkkss/ComfyUI-Spectrum-MOSS@0.8.1`（GPL-3.0-only，许可证见
`licenses/ComfyUI-Spectrum-MOSS-LICENSE.txt`）。原包是 V1 节点，直接复用
`INPUT_TYPES` / `FUNCTION`，只覆写 `CATEGORY` 把菜单归到 Speed。
"""
from .spectrum_moss import nodes as _sm_nodes

_MENU = "⚙️ HXD/⚡ Speed/Spectrum MOSS"


def _wrap(base):
    class _HXDNode(base):
        CATEGORY = _MENU

    _HXDNode.__name__ = base.__name__
    _HXDNode.__qualname__ = base.__qualname__
    return _HXDNode


NODE_CLASS_MAPPINGS = {
    "SpectrumMOSSImageManual": _wrap(_sm_nodes.SpectrumMOSSImageManual),
    "SpectrumMOSSImageAdaptive": _wrap(_sm_nodes.SpectrumMOSSImageAdaptive),
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "SpectrumMOSSImageManual": "Spectrum MOSS-Image (Manual)",
    "SpectrumMOSSImageAdaptive": "Spectrum MOSS-Image (Adaptive)",
}
