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


class _LazyAnyInputs(dict):
    """动态可选输入容器：任意 any / any_2 / any_3 ... 键都视为 lazy ANY。

    只显式放入第一路 "any"，供前端生成初始单路插槽；后续路数由前端动态增删，
    后端通过 __contains__ / __getitem__ 接受并声明为 lazy 输入。
    与 AnySwitch 的 FlexibleOptionalInputType 同机制，额外带 lazy 标记。
    """

    def __init__(self):
        super().__init__()
        dict.__setitem__(self, "any", (ANY, {"lazy": True}))

    def __getitem__(self, key):
        if dict.__contains__(self, key):
            return dict.__getitem__(self, key)
        return (ANY, {"lazy": True})

    def __contains__(self, key):
        return True


class RouteBlocker:
    """多路开关 gate：Pass 透传并刷新各路快照；Block 冻结快照且不再拉取上游。"""

    DESCRIPTION = (
        "路由阻断：用一个开关同时控制多路任意类型线路的通行，不必删连线。\n\n"
        "入口/出口默认各 1 路，接入一路后会自动多出下一路空槽（N 入 N 出一一对应，"
        "第 i 路入只从第 i 路出，单节点最多 16 路）；每路可接不同性质的链路（图像 / 遮罩 / "
        "条件 / 字符串 / Latent / 模型等），插槽类型与颜色自动跟随上游实际连线。\n\n"
        "Pass（block 关）：各路原样透传，并刷新各自保存的快照。\n"
        "Block（block 开）：只要某路已有快照，就不再向该路上游请求求值——上游不会"
        "重新运算，该路直接输出保存的快照；只有第一次（还没有快照）才向上游取一次建立"
        "快照。想让上游重算，把 block 切回 Pass 跑一次即可。\n\n"
        "block_mode 决定 Block 时向外输出什么：\n"
        "“锁存上次结果”输出各路保存的快照（默认）；“仅输出空值”输出 None，下游自行处理；"
        "“中断后续分支”用 ComfyUI 原生阻断器静默中断这些线（等同 Ctrl+M 禁用节点）；"
        "“硬阻断（不拉上游）”输出 None，且连第一次都不向上游请求——上游一次都不会执行，"
        "适合「H_Qwen 共享引擎加载器」这类有副作用的节点（用 CLIP 时彻底不让 GGUF 加载）。\n\n"
        "注意：前三档只阻止上游“重算”，首次 Block 仍会拉一次建初值；硬阻断档连首次也不拉。"
        "所有档位都只阻止执行，不释放上游已占用的显存——要卸载已加载的引擎请用「H_Qwen 卸载共享引擎」。\n\n"
        "用法：先保持 Pass 跑一次让上游结果经本节点到下游（H_DisplayAny 可见），"
        "再把 block 切到 Block，此后上游不再执行、下游仍显示上次结果。"
    )

    _LATCH_MODE = "锁存上次结果"
    _HARD_MODE = "硬阻断（不拉上游）"
    MAX_ROUTES = 16

    # 实例级快照：ComfyUI 对每个 node_id 缓存一个实例（execution.py caches.objects），
    # 故实例属性可跨运行保持；每个阻断节点、每个路各自独立，互不串值。
    def __init__(self):
        self._latched = {}
        self._has_latched = False  # 兼容旧代码读取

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
            "optional": _LazyAnyInputs(),
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = (ANY,) * MAX_ROUTES
    RETURN_NAMES = tuple("any" if i == 0 else f"any_{i + 1}" for i in range(MAX_ROUTES))
    FUNCTION = "route"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    @staticmethod
    def _slot_name(index):
        """0 -> 'any'（兼容旧工作流），1+ -> 'any_2' / 'any_3' ..."""
        return "any" if index == 0 else f"any_{index + 1}"

    @classmethod
    def _slot_index(cls, name):
        if name == "any":
            return 0
        if isinstance(name, str) and name.startswith("any_") and name[4:].isdigit():
            return int(name[4:]) - 1
        return None

    @classmethod
    def _used_outputs(cls, prompt, unique_id):
        """扫描 prompt，找出下游实际引用了本节点的哪些输出路（0-based 索引集合）。"""
        used = set()
        if not isinstance(prompt, dict) or unique_id is None:
            return used
        uid = str(unique_id)
        for nid, node in prompt.items():
            if str(nid) == uid or not isinstance(node, dict):
                continue
            for value in (node.get("inputs") or {}).values():
                if isinstance(value, (list, tuple)) and len(value) >= 2 and str(value[0]) == uid:
                    try:
                        idx = int(value[1])
                        if 0 <= idx < cls.MAX_ROUTES:
                            used.add(idx)
                    except (TypeError, ValueError):
                        pass
        return used

    @classmethod
    def _active_indices(cls, kwargs):
        used = cls._used_outputs(kwargs.get("prompt"), kwargs.get("unique_id"))
        if used:
            return sorted(used)
        # prompt 缺失时兜底：按已到达的 any* 输入键推断路数，至少 1 路。
        indices = [i for k, v in kwargs.items()
                   if (i := cls._slot_index(k)) is not None and 0 <= i < cls.MAX_ROUTES and v is not None]
        return sorted(set(indices)) or [0]

    @classmethod
    def _has_data(cls, value):
        """any 是否算“有数据”：None / 上游 ExecutionBlocker 不算。"""
        if value is None:
            return False
        if ExecutionBlocker and isinstance(value, ExecutionBlocker):
            return False
        return True

    def check_lazy_status(self, **kwargs):
        """按需拉取被下游引用的各路输入：Block 且已有快照的路不请求，硬阻断档全不请求。

        只请求 prompt 中实际存在的 any* 键：前端尾部空输入槽不会产生 prompt 键，
        若该路输出已连下游，请求不存在的键会让核心 make_input_strong_link 抛 NodeInputError。
        """
        block = kwargs.get("block", False)
        block_mode = kwargs.get("block_mode", "仅输出空值")
        if block and block_mode == self._HARD_MODE:
            return []
        names = [self._slot_name(i) for i in self._active_indices(kwargs)]
        names = [name for name in names if name in kwargs]
        if not block:
            return names
        # Block：各路已有快照 → 不拉该路上游；尚无快照 → 拉一次建立初值。
        return [name for name in names if name not in self._latched]

    def route(self, **kwargs):
        block = kwargs.get("block", False)
        block_mode = kwargs.get("block_mode", "仅输出空值")
        indices = self._active_indices(kwargs)

        # 硬阻断：输出空值，且不触碰快照（切回 Pass 才恢复拉取 / 刷新）。
        if block and block_mode == self._HARD_MODE:
            return (None,) * len(self.RETURN_TYPES)

        # 只处理被下游引用的路；未被引用的路不拉取、不刷新快照，输出填 None。
        # 定长返回与静态 RETURN_TYPES 对齐，保证核心校验与执行期长度一致。
        outputs = [None] * len(self.RETURN_TYPES)
        for i in indices:
            name = self._slot_name(i)
            value = kwargs.get(name)
            if not block or name not in self._latched:
                if self._has_data(value):
                    self._latched[name] = value
                    self._has_latched = True
                elif not block:
                    # Pass 收到空值：清掉该路旧快照，避免 Block 吐出过期结果。
                    self._latched.pop(name, None)

            if not block:
                outputs[i] = value
            elif block_mode == "仅输出空值":
                outputs[i] = None
            elif block_mode == "中断后续分支" and isinstance(ExecutionBlocker, type):
                outputs[i] = ExecutionBlocker(None)
            elif name not in self._latched:
                # 锁存档 Block 且无有效快照：返回空串而非 None。
                # 某些文本编码器（如核心 moss_image.py）直接对 text 调 .startswith()，
                # None 会让整条链崩；空串对文本/字符串下游安全，对 ANY 出口同样是"无数据"。
                outputs[i] = ""
            else:
                outputs[i] = self._latched[name]
        return tuple(outputs)


NODE_CLASS_MAPPINGS = {
    "AnyExists": AnyExists,
    "RouteBlocker": RouteBlocker,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "AnyExists": "Any Exists",
    "RouteBlocker": "H_Route Blocker",
}
