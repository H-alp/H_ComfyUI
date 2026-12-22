# -*- coding: utf-8 -*-
"""Shared llama.cpp engine pool for Qwen VL/GGUF nodes.

Rules:
1. One engine per fingerprint (config), shared by downstream nodes — no double load.
2. Multiple fingerprints coexist (no single-slot thrash).
3. All mutations guarded by one RLock (HTTP unload thread could close an llm mid-inference).
4. A released/invalid engine fails loudly; never silently reload a different config
   from a downstream node (one stale node would kick others off the shared engine).
5. No reference counting: ComfyUI has no reliable destructor hook for node outputs,
   so refcounts leak or free too early. Lifecycle is explicit (unload node + /free hook).

Only the engine (llm + chat_handler) is shared; each node keeps its own prompt building,
image encoding and JSON parsing, using ``engine.llm`` for generation.
"""
from __future__ import annotations

import gc
import json
import os
import threading

AUTO_SERIES = "自动（按文件名推断）"
NODE_SERIES = (AUTO_SERIES, "Qwen3.5-VL", "Qwen3-VL", "Qwen2.5-VL")


def _infer_series(model_path):
    """从 GGUF 文件名推断系列；匹配不到返回 None（由调用方明确报错，不静默默认）。

    顺序关键：qwen3.5 / qwen2.5 必须在 qwen3 之前判断，否则 "Qwen3.5-..." 会先命中
    "qwen3" 被误判成 Qwen3-VL。实测命中：Qwen3.5-4B-... / Qwen3-VL-8B-...。
    """
    name = os.path.basename(model_path or "").lower()
    if not name:
        return None
    if "qwen3.5" in name or "qwen35" in name or "q35" in name:
        return "Qwen3.5-VL"
    if "qwen2.5" in name or "qwen25" in name or "q25" in name:
        return "Qwen2.5-VL"
    if "qwen3" in name or "qwen3vl" in name:
        return "Qwen3-VL"
    return None

_LOCK = threading.RLock()
# fingerprint (str) -> _EngineEntry
_POOL: dict[str, "_EngineEntry"] = {}


class QwenEngineHandle:
    """Serializable-ish handle passed between nodes via the H_QWEN_ENGINE link.

    Holds the live llm object plus the fingerprint that identifies it. A handle
    becomes invalid when its engine is released; downstream nodes must check
    ``valid`` / call ``ensure_valid()`` before use.
    """

    def __init__(self, entry: "_EngineEntry"):
        self._entry = entry

    @property
    def llm(self):
        return self._entry.llm

    @property
    def chat_handler(self):
        return self._entry.chat_handler

    @property
    def fingerprint(self) -> str:
        return self._entry.fingerprint

    @property
    def config(self) -> dict:
        return dict(self._entry.config)

    @property
    def valid(self) -> bool:
        with _LOCK:
            return self._entry.valid and _POOL.get(self.fingerprint) is self._entry

    def ensure_valid(self):
        if not self.valid:
            raise RuntimeError(
                "共享引擎已被卸载或替换，无法继续使用。请重新运行「H_Qwen 共享引擎加载器」节点，"
                "再把它的输出接到本节点。"
            )
        return self._entry.llm


class _EngineEntry:
    __slots__ = ("llm", "chat_handler", "fingerprint", "config", "valid")

    def __init__(self, llm, chat_handler, fingerprint: str, config: dict):
        self.llm = llm
        self.chat_handler = chat_handler
        self.fingerprint = fingerprint
        self.config = dict(config)
        self.valid = True

    def close(self):
        self.valid = False
        try:
            if self.llm is not None and getattr(self.llm, "close", None):
                self.llm.close()
        except Exception:
            pass
        self.llm = None
        self.chat_handler = None


def _normalize_config(config: dict) -> str:
    """Stable fingerprint: absolute model/mmproj paths + all inference-affecting params."""
    c = dict(config)
    for key in ("model_path", "mmproj_path"):
        if c.get(key):
            c[key] = os.path.abspath(c[key])
    # Drop keys that do not affect the loaded engine (generation-time params live
    # in downstream nodes, not in the engine).
    for key in ("seed", "max_tokens", "temperature"):
        c.pop(key, None)
    return json.dumps(c, sort_keys=True, ensure_ascii=False, default=str)


def _build_handler(series: str, mmproj_path: str | None, enable_thinking: bool):
    """Build the chat handler for the selected *explicit* series.

    Explicit series (rather than guessing from the filename) is what makes this
    path reliable for renamed / aggregated GGUF files. Mirrors the two handler
    families already used in this plugin: Qwen35ChatHandler (qwen_runtime.py) and
    Qwen3VLChatHandler / Qwen25VLChatHandler (h_box_reverse_prompt.py).
    """
    try:
        from llama_cpp import llama_chat_format as hf
    except Exception as exc:  # pragma: no cover - depends on environment
        raise RuntimeError("llama-cpp-python 不可用：%s" % exc)

    if not mmproj_path:
        # Text-only: Qwen35ChatHandler in 0.4.3 requires mmproj, fall back to the
        # text formatter already used by qwen_runtime.
        try:
            from .qwen_resources.qwen_runtime import _make_qwen35_text_handler
            handler = _make_qwen35_text_handler()
            if handler is not None:
                return handler
        except Exception:
            pass
        raise RuntimeError("纯文本引擎需要 qwen_runtime 的 Jinja2ChatFormatter，当前环境不可用。")

    def _try(cls_name: str, **kwargs):
        cls = getattr(hf, cls_name, None)
        if cls is None:
            return None
        # Different llama-cpp versions renamed thinking params; try the richest
        # form first and degrade gracefully.
        attempts = [
            dict(mmproj_path=mmproj_path, verbose=False, **kwargs),
            dict(mmproj_path=mmproj_path, verbose=False),
        ]
        for kw in attempts:
            try:
                return cls(**kw)
            except TypeError:
                continue
        return None

    if series == "Qwen3.5-VL":
        handler = _try("Qwen35ChatHandler", enable_thinking=enable_thinking)
    elif series == "Qwen3-VL":
        handler = _try("Qwen3VLChatHandler", force_reasoning=enable_thinking)
        if handler is None:
            handler = _try("Qwen3VLChatHandler", use_think_prompt=enable_thinking)
    elif series == "Qwen2.5-VL":
        handler = _try("Qwen25VLChatHandler")
    else:
        raise RuntimeError("未知模型系列：%s" % series)
    if handler is None:
        raise RuntimeError(
            "当前 llama-cpp-python 缺少 %s 所需的 chat handler，请升级依赖。" % series
        )
    return handler


def _resolve_mmproj(config: dict):
    if config.get("mmproj_path"):
        return config["mmproj_path"]
    try:
        from .h_box_reverse_prompt import _find_mmproj
        return _find_mmproj(config["model_path"])
    except Exception:
        return None


def acquire(config: dict) -> QwenEngineHandle:
    """Return a handle for this fingerprint, loading the engine only if absent."""
    fp = _normalize_config(config)
    with _LOCK:
        entry = _POOL.get(fp)
        if entry is not None and entry.valid:
            return QwenEngineHandle(entry)
        if entry is not None:  # marked invalid but still in pool: drop it first
            try:
                entry.close()
            except Exception:
                pass
            _POOL.pop(fp, None)

        try:
            from llama_cpp import Llama
        except Exception as exc:  # pragma: no cover
            raise RuntimeError("llama-cpp-python 不可用：%s" % exc)

        model_path = config.get("model_path")
        if not model_path or not os.path.exists(model_path):
            raise FileNotFoundError("找不到 GGUF 主模型：%s" % model_path)
        mmproj_path = _resolve_mmproj(config)
        if not mmproj_path or not os.path.exists(mmproj_path):
            raise FileNotFoundError(
                "找不到配套 mmproj GGUF（需与主模型同目录并按前缀配对）：%s" % config.get("model_path")
            )
        handler = _build_handler(config.get("series", "Qwen3.5-VL"), mmproj_path,
                                 bool(config.get("enable_thinking", False)))
        llm = Llama(
            model_path=model_path,
            chat_handler=handler,
            n_gpu_layers=int(config.get("n_gpu_layers", -1)),
            n_ctx=int(config.get("n_ctx", 8192)),
            verbose=False,
        )
        entry = _EngineEntry(llm, handler, fp, config)
        _POOL[fp] = entry
        return QwenEngineHandle(entry)


def release(fingerprint: str) -> bool:
    """Release one engine by fingerprint. Returns True if something was released."""
    with _LOCK:
        entry = _POOL.pop(fingerprint, None)
        if entry is None:
            return False
        entry.close()
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass
        try:
            import comfy.model_management as mm
            mm.soft_empty_cache()
        except Exception:
            pass
        return True


def release_handle(handle) -> bool:
    if handle is None or not hasattr(handle, "fingerprint"):
        return False
    return release(handle.fingerprint)


def release_all() -> int:
    """Release every engine in the pool. Returns the number released."""
    with _LOCK:
        fps = list(_POOL.keys())
    n = 0
    for fp in fps:
        if release(fp):
            n += 1
    return n


def pool_size() -> int:
    with _LOCK:
        return len(_POOL)


def generate(handle, *, pil=None, image_data_uri=None, prompt: str,
             max_new_tokens: int = 2048, temperature: float = 0.0,
             seed: int = 0, thinking: bool = False) -> str:
    """Run one chat-completion on a shared engine handle.

    Downstream nodes keep their own prompt building; they only delegate the
    actual llama.cpp call here. Accepts either a PIL image (encoded to a data
    URI) or a pre-built data URI string, so all three callers share one path.
    """
    llm = handle.ensure_valid()
    content = []
    if image_data_uri:
        content.append({"type": "image_url", "image_url": {"url": image_data_uri}})
    elif pil is not None:
        buf = __import__("io").BytesIO()
        pil.convert("RGB").save(buf, format="PNG")
        import base64
        uri = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
        content.append({"type": "image_url", "image_url": {"url": uri}})
    content.append({"type": "text", "text": prompt})
    messages = [{"role": "user", "content": content}]
    kwargs = dict(
        max_tokens=int(max_new_tokens),
        temperature=max(float(temperature), 1e-4) if temperature > 0 else 0.0,
        top_p=0.95,
        seed=int(seed),
        reasoning_budget=-1 if thinking else 0,
    )
    out = llm.create_chat_completion(messages=messages, **kwargs)
    try:
        return out["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        return ""


def _model_options():
    """(options, default) — 硬盘上扫描到的 VL GGUF，跳过 <none> 占位符。

    与反推节点 gguf_model 共用 _refresh_gguf_options()，所见即所得：列表里出现的
    就是能用的（_discover_gguf 已排除缺 mmproj 的文件）。扫描失败时降级为 [""]，
    不让节点加载失败。用模块引用而非 from-import，确保读到刷新后的 _GGUF_PATHS。
    """
    try:
        from . import h_box_reverse_prompt as hbr
        opts = [o for o in hbr._refresh_gguf_options() if o != hbr.GGUF_NONE]
        if not opts:
            opts = [""]
        return opts, opts[0]
    except Exception:
        return [""], ""


def _resolve_model_path(value, paths=None, options=None):
    """combo label → 绝对路径；兼容旧工作流手填绝对路径 / 留空。

    paths/options 可注入以便离线测试。留空或 <none> 时取扫描列表第一个真实模型
    ——列表在 UI 上可见、是明确选择，不再按 4B/Q6_K 字母序猜。
    """
    if paths is None or options is None:
        try:
            from . import h_box_reverse_prompt as hbr
            options = hbr._refresh_gguf_options()
            paths = hbr._GGUF_PATHS
        except Exception:
            paths, options = {}, []
    value = value or ""
    if value and value in paths:
        return paths[value]          # 新 combo：label → 绝对路径
    if value and os.path.isfile(value):
        return value                 # 旧工作流：手填的绝对路径
    for label in options:
        if label and label in paths:
            return paths[label]      # 留空：<none> 之后的第一个真实模型
    return ""


class HQwenEngineLoader:
    """Load one Qwen GGUF engine into the shared pool and expose it on a link."""

    CATEGORY = "⚙️ HXD/🦙 Loaders"
    FUNCTION = "load"
    RETURN_TYPES = ("H_QWEN_ENGINE",)
    RETURN_NAMES = ("qwen引擎",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "模型系列": (NODE_SERIES, {"default": AUTO_SERIES,
                                        "tooltip": "自动（默认）：按主模型文件名推断系列（Qwen3.5/Qwen3/Qwen2.5），"
                                                   "推断不出会明确报错让你手选。也可显式指定以覆盖推断。"
                                                   "系列决定用哪个 chat handler，选错会导致输出格式错乱。"}),
                "n_ctx": ("INT", {"default": 8192, "min": 2048, "max": 65536, "step": 1024,
                                  "tooltip": "llama.cpp 上下文窗口：一次推理容纳的 token 上限（视觉token+提示词+输出）。"
                                             "图放大/框多时可调大，显存随之增长。"}),
                "n_gpu_layers": ("INT", {"default": -1, "min": -1, "max": 9999, "step": 1,
                                         "tooltip": "-1=尽可能多上 GPU（最快）；0=纯 CPU；正数=指定层数上 GPU、其余留 CPU（显存不够时用）。"}),
            },
            "optional": {
                "主模型路径": (_model_options()[0],
                          {"tooltip": "硬盘上扫描到的 VL GGUF（已排除缺 mmproj 的），所见即所得，直接选，"
                                      "不再按文件名猜 Q4/Q6。列表来自反推节点同一套扫描。"}),
                "视觉投影路径": ("STRING", {"default": "",
                                       "tooltip": "mmproj GGUF 绝对路径。留空则自动按同目录前缀配对。"}),
                "启用思考": ("BOOLEAN", {"default": False}),
            },
        }

    def load(self, 模型系列, n_ctx, n_gpu_layers, 主模型路径="", 视觉投影路径="", 启用思考=False):
        model_path = _resolve_model_path(主模型路径)
        if not model_path:
            raise RuntimeError("未找到可用的 GGUF 主模型：请确认硬盘上有带配套 mmproj 的 VL GGUF，"
                               "并在「主模型路径」下拉选择。")

        # "自动"：按文件名推断系列；推断不出明确报错，不静默落到某个系列。
        # config 里存推断后的实际系列，指纹稳定（同一模型无论选自动还是显式，指纹一致）。
        series = _infer_series(model_path) if 模型系列 == AUTO_SERIES else 模型系列
        if not series:
            raise RuntimeError(
                "无法从文件名「%s」推断模型系列，请在「模型系列」手动选择 Qwen3.5-VL / Qwen3-VL / Qwen2.5-VL。"
                % os.path.basename(model_path))

        config = {
            "series": series,
            "model_path": model_path,
            "mmproj_path": 视觉投影路径 or None,
            "n_ctx": int(n_ctx),
            "n_gpu_layers": int(n_gpu_layers),
            "enable_thinking": bool(启用思考),
        }
        handle = acquire(config)
        print("[HXD QwenEngine] loaded/reused engine fingerprint=%s pool=%d" %
              (handle.fingerprint[:16], pool_size()), flush=True)
        return (handle,)


class HQwenEngineUnload:
    """Explicitly release engines from the shared pool.

    any->any pass-through so it can be inserted anywhere in a graph and stays on
    the execution path (ComfyUI only executes nodes that feed an output).
    """

    CATEGORY = "⚙️ HXD/🦙 Loaders"
    FUNCTION = "run"
    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("任意输出",)

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"任意输入": ("*",)},
                "optional": {
                    "共享引擎": ("H_QWEN_ENGINE", {"tooltip": "接了则只释放这一个引擎；不接则释放全部。"}),
                }}

    def run(self, 任意输入, 共享引擎=None):
        if 共享引擎 is not None:
            release_handle(共享引擎)
        else:
            release_all()
        return (任意输入,)


NODE_CLASS_MAPPINGS = {
    "HQwenEngineLoader": HQwenEngineLoader,
    "HQwenEngineUnload": HQwenEngineUnload,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "HQwenEngineLoader": "H_Qwen 共享引擎加载器",
    "HQwenEngineUnload": "H_Qwen 卸载共享引擎",
}
