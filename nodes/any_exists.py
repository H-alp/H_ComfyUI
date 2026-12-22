# -*- coding: utf-8 -*-
"""万能是否存在 / 路由阻断 —— 移植自 Goohaitools-comfyui 的「万能是否存在（GH）.py」。

Derivative work of Goohaitools-comfyui, licensed under the GNU General
Public License v3.0. This file is a derivative work: the empty-value
detection, per-type placeholder construction, mask noise cleanup and the
route-blocking semantics are preserved from the original
`nodes/万能是否存在（GH）.py`. The GPL-3.0 notice is retained (see LICENSE of
the original plugin).

HXD changes:
  - node ids GoohaiAnyExists / GoohaiRouteBlocker -> AnyExists / RouteBlocker
    (avoid duplicate registration with the source plugin, which stays loaded)
  - display names -> English "Any Exists" / "Route Blocker"; category -> ⚙️ HXD/🔀 Logic & Flow
  - hidden widget gh_input_type -> hxd_input_type
  - widget labels 是否阻断/阻断模式 -> block/block_mode (English, translation friendly)
"""
import torch
try:
    from comfy_execution.graph import ExecutionBlocker
except Exception:
    ExecutionBlocker = ()


class AnyType(str):
    def __ne__(self, value):
        return False

    def __eq__(self, value):
        return True

    def __str__(self):
        return "*"


ANY = AnyType("*")
MASK_VISIBLE_THRESHOLD = 0.02


class AnyExists:
    """检测 Any 输入是否存在，并在空值时提供轻量类型占位值。"""

    DESCRIPTION = (
        "万能是否存在：判断任意输入是否“有内容”，原样透传该输入，并额外输出一个布尔值"
        "（Exists）。\n\n"
        "输入 Any 可接任意类型；前端会根据上游连线的实际输出类型自动标注插槽并写入隐藏"
        "参数，不用手动选类型。判定为空的情况：没连线（None）、全黑 MASK（含肉眼看不见的"
        "低值残差）、全零 LATENT、空字符串、空列表/字典；注意 0 和 False 算有效内容。\n\n"
        "输出：Any 原样透传；若为空则按类型给一个轻量占位（如 64×64 黑色图像/遮罩），避免"
        "下游因收到 None 报错；Exists 可直接接条件分支或开关。典型用法：接在可能为空的分支"
        "后面，按 Exists 决定后续走哪条路。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "optional": {"Any": (ANY,)},
            "hidden": {"hxd_input_type": ("STRING", {"default": "ANY"})},
        }

    RETURN_TYPES = (ANY, "BOOLEAN")
    RETURN_NAMES = ("Any", "Exists")
    FUNCTION = "check"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    @staticmethod
    def _is_black_tensor(value):
        try:
            return hasattr(value, "numel") and value.numel() > 0 and not bool(torch.any(value != 0).item())
        except Exception:
            return False

    @staticmethod
    def _clean_mask_tensor(value):
        """Remove near-black mask noise that is not visually distinguishable."""
        if not torch.is_tensor(value) or value.numel() == 0:
            return value
        return torch.where(value > MASK_VISIBLE_THRESHOLD, value, torch.zeros_like(value))

    @classmethod
    def _is_empty(cls, value, input_type):
        if value is None or (ExecutionBlocker and isinstance(value, ExecutionBlocker)):
            return True
        if input_type == "MASK":
            # 纯黑或仅含不可见低值残差的 MASK 视为空。
            return cls._is_black_tensor(value)
        if input_type == "LATENT" and isinstance(value, dict) and "samples" in value:
            return cls._is_black_tensor(value.get("samples"))
        if isinstance(value, str):
            return value == ""
        if isinstance(value, (list, tuple, dict, set)):
            return len(value) == 0
        return False  # 0 和 False 均为有效内容

    @staticmethod
    def _placeholder(input_type):
        t = str(input_type or "ANY").upper()
        if t == "IMAGE":
            return torch.zeros((1, 64, 64, 3), dtype=torch.float32)
        if t == "MASK":
            return torch.zeros((1, 64, 64), dtype=torch.float32)
        if t == "STRING":
            return ""
        if t in ("INT", "INTEGER"):
            return 0
        if t in ("FLOAT", "DOUBLE"):
            return 0.0
        if t == "BOOLEAN":
            return False
        if t == "LATENT":
            return {"samples": torch.zeros((1, 4, 1, 1), dtype=torch.float32)}
        if t in ("CONDITIONING", "CONDITION"):
            return []
        # MODEL / CLIP / VAE 及未知复杂类型不能凭空构造有效对象。
        return None

    @staticmethod
    def _runtime_type(value, declared_type):
        t = str(declared_type or "ANY").upper()
        if t not in ("ANY", "*") or value is None:
            return "ANY" if t == "*" else t
        if torch.is_tensor(value):
            if value.ndim >= 4 and value.shape[-1] in (1, 3, 4):
                return "IMAGE"
            if value.ndim in (2, 3):
                return "MASK"
        if isinstance(value, dict) and "samples" in value:
            return "LATENT"
        if isinstance(value, bool):
            return "BOOLEAN"
        if isinstance(value, int):
            return "INT"
        if isinstance(value, float):
            return "FLOAT"
        if isinstance(value, str):
            return "STRING"
        return "ANY"

    def check(self, Any=None, hxd_input_type="ANY", **kwargs):
        # 前端会把插槽显示名改成“图像/遮罩”等中文名称；ComfyUI
        # 会用该名称作为执行参数名，因此这里兼容动态名称。
        if Any is None and kwargs:
            for key, value in kwargs.items():
                if key != "hxd_input_type":
                    Any = value
                    if str(hxd_input_type).upper() == "ANY":
                        hxd_input_type = {
                            "图像": "IMAGE", "遮罩": "MASK", "音频": "AUDIO",
                            "视频": "VIDEO", "模型": "MODEL", "CLIP": "CLIP",
                            "VAE": "VAE", "字符串": "STRING", "条件": "CONDITIONING",
                            "Latent": "LATENT", "整数": "INT", "浮点": "FLOAT",
                            "布尔": "BOOLEAN", "Any": "ANY",
                        }.get(key, key)
                    break
        input_type = self._runtime_type(Any, hxd_input_type)
        if input_type == "MASK":
            # Qwen Image 2.1 RGBA outputs can reload as masks containing tiny
            # alpha residuals (for example 1/255 to 3/255). Remove values that
            # still look black in a mask preview before testing or forwarding.
            Any = self._clean_mask_tensor(Any)
        empty = self._is_empty(Any, input_type)
        if not empty:
            return (Any, True)
        # 空 MASK 保留清理后的原尺寸对象；None 则生成 64x64 黑遮罩。
        if input_type == "MASK" and Any is not None:
            return (Any, False)
        if Any is None and input_type == "ANY":
            return (None, False)
        return (self._placeholder(input_type), False)


class RouteBlocker:
    """开关 gate：Pass 透传并刷新快照；Block 冻结快照且不再拉取上游。"""

    DESCRIPTION = (
        "路由阻断：用一个开关控制任意类型线路的通行，不必删连线。\n\n"
        "Pass（block 关）：any 原样透传，并刷新本节点保存的快照。\n"
        "Block（block 开）：只要本节点已有快照，就不再向 any 上游请求求值——上游不会"
        "重新运算，节点直接输出保存的快照；只有第一次（还没有快照）才向上游取一次建立"
        "快照。想让上游重算，把 block 切回 Pass 跑一次即可。\n\n"
        "block_mode 决定 Block 时向外输出什么：\n"
        "“锁存上次结果”输出保存的快照（默认）；“仅输出空值”输出 None，下游自行处理；"
        "“中断后续分支”用 ComfyUI 原生阻断器静默中断这条线（等同 Ctrl+M 禁用节点）；"
        "“硬阻断（不拉上游）”输出 None，且连第一次都不向上游请求——上游一次都不会执行，"
        "适合「H_Qwen 共享引擎加载器」这类有副作用的节点（用 CLIP 时彻底不让 GGUF 加载）。\n\n"
        "注意：前三档只阻止上游“重算”，首次 Block 仍会拉一次建初值；硬阻断档连首次也不拉。"
        "所有档位都只阻止执行，不释放上游已占用的显存——要卸载已加载的引擎请用「H_Qwen 卸载共享引擎」。\n\n"
        "用法：先保持 Pass 跑一次让上游结果经本节点到下游（H_DisplayAny 可见），"
        "再把 block 切到 Block，此后上游不再执行、下游仍显示上次结果。"
    )

    _LATCH_MODE = "锁存上次结果"
    _HARD_MODE = "硬阻断（不拉上游）"

    # 实例级快照：ComfyUI 对每个 node_id 缓存一个实例（execution.py caches.objects），
    # 故实例属性可跨运行保持；每个阻断节点各自独立，互不串值。
    def __init__(self):
        self._latched = None
        self._has_latched = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "block": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "label_on": "Block",
                        "label_off": "Pass",
                    },
                ),
                "block_mode": (
                    ["仅输出空值", "中断后续分支", cls._LATCH_MODE, cls._HARD_MODE],
                    {"default": cls._LATCH_MODE},
                ),
            },
            "optional": {
                # lazy：建执行图时不把上游拉进来，只有 check_lazy_status 主动请求才求值。
                # 这是“锁存时上游不重复生成”的关键（graph.py 按 lazy 标记建依赖）。
                "any": (ANY, {"lazy": True}),
            }
        }

    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("any",)
    FUNCTION = "route"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    @classmethod
    def _has_data(cls, value):
        """any 是否算“有数据”：None / 上游 ExecutionBlocker 不算。"""
        if value is None:
            return False
        if ExecutionBlocker and isinstance(value, ExecutionBlocker):
            return False
        return True

    def check_lazy_status(self, any=None, block=False, block_mode="仅输出空值"):
        """按需拉取 any：Block 且已有快照时不请求，硬阻断档连首次都不请求。"""
        # 硬阻断：Block 时一次都不拉上游（包括尚无快照）——用于有副作用的加载器节点。
        if block and block_mode == self._HARD_MODE:
            return []
        # Pass：每次都拉，用于透传并刷新快照（任何 block_mode 都刷新）。
        if not block:
            return ["any"]
        # Block：已有快照 → 不拉 any，上游不重算；
        #       还没有快照 → 拉一次建立初值，否则 Block 无值可吐。
        if not self._has_latched:
            return ["any"]
        return []

    def route(self, any=None, block=False, block_mode="仅输出空值"):
        # 硬阻断：输出空值，且不触碰快照（切回 Pass 才恢复拉取 / 刷新）。
        if block and block_mode == self._HARD_MODE:
            return (None,)
        # 先把快照维护好：Pass 每次刷新；Block 首次（check_lazy_status 已拉一次）建初值。
        if not block or not self._has_latched:
            if self._has_data(any):
                self._latched = any
                self._has_latched = True
            elif not block:
                # Pass 收到空值：清掉旧快照，避免 Block 吐出过期结果。
                self._latched = None
                self._has_latched = False

        if not block:
            return (any,)
        # Block：无论哪一档 block_mode，都不再拉取上游，只决定向外输出什么。
        if block_mode == "仅输出空值":
            return (None,)
        if block_mode == "中断后续分支" and isinstance(ExecutionBlocker, type):
            return (ExecutionBlocker(None),)
        # 锁存档 Block 且无有效快照：返回空串而非 None。
        # 某些文本编码器（如核心 moss_image.py）直接对 text 调 .startswith()，
        # None 会让整条链崩；空串对文本/字符串下游安全，对 ANY 出口同样是"无数据"。
        if not self._has_latched:
            return ("",)
        return (self._latched,)


NODE_CLASS_MAPPINGS = {
    "AnyExists": AnyExists,
    "RouteBlocker": RouteBlocker,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "AnyExists": "Any Exists",
    "RouteBlocker": "H_Route Blocker",
}
