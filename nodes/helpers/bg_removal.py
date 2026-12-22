"""Pixaroma 共用的 BiRefNet 背景移除基础设施。

使用者：
- nodes/node_remove_background.py（Remove Background Pixaroma 节点）
- server_routes.py（/pixaroma/remove_bg + /pixaroma/remove_bg_info，由 Image Composer 与 Paint Pixaroma 的 AI 移除背景面板调用）

ComfyUI 原生加载器在 birefnet.json 里写死了 1024，因此绕过它，自行用正确的 image_size 构建 BackgroundRemovalModel。
模型支持（准入判定与核心 comfy.bg_removal_model 对齐）：
    BiRefNet v1（Swin，标记 bb.layers.1.blocks.0.attn.relative_position_index）
    BiRefNet v2 + v2-lite（DINOv3，标记 decoder.pyramid_necks.0.weight；
        lite 由核心用 bb.layer.0.mlp.gate_proj.weight 内部判定）
    模型构建/缺键兜底全部交给核心工厂 load_background_removal_model(sd)。
文件名规则（image_size 透传给 encode_image）：
    含 "matt" -> 2048（抠图模型，软边缘）
    含独立词片 "hr" -> 2048（HR 模型，硬边缘 + 细节）
    其他 -> 1024（标准 / v2 / v2-lite）"""

import io
import logging
import os
import re
from collections import OrderedDict

import numpy as np
import torch
import folder_paths
from PIL import Image

# comfy.bg_removal_model was added to ComfyUI core in a recent build.
# Older installs (notably ComfyUI portable releases prior to mid-2026)
# don't have it. From Pixaroma 1.3.31 onward this module is imported
# by server_routes.py, node_composition.py and node_remove_background.py
# - all reached by __init__.py at plugin import - so a single missing
# core module would crash the ENTIRE plugin (no Pixaroma nodes at all)
# instead of just disabling BG removal. See GitHub issue #37 for the
# original report.
#
# Fix: detect availability up front and degrade gracefully.
# - Other Pixaroma nodes load and work normally.
# - Standalone Remove Background node shows a clear "update ComfyUI"
#   message instead of crashing.
# - Composer / Paint AI Remove BG: rembg models still work; BiRefNet
#   variants surface as unavailable via the biRefNetSupported flag in
#   get_birefnet_inventory.
try:
    import comfy.bg_removal_model
    import comfy.model_management
    import comfy.model_patcher
    import comfy.ops
    import comfy.utils

    # ComfyUI 0.48 rewrote comfy.bg_removal_model: the BG_REMOVAL_MODELS registry
    # and the config-dict constructor are gone. Replacements:
    #   load_background_removal_model(sd) -> builds + loads a model from state_dict
    #   encode_image(image, image_size=N) -> image_size is an argument, not config
    # Detect which API this core actually has instead of assuming either one,
    # so the node works on both old and new ComfyUI builds. If neither exists,
    # degrade gracefully (same sentinel/no-op path as a missing core module).
    _BG_NEW_FACTORY = hasattr(comfy.bg_removal_model, "load_background_removal_model")
    _BG_OLD_REGISTRY = hasattr(comfy.bg_removal_model, "BG_REMOVAL_MODELS")
    _BIREFNET_AVAILABLE = _BG_NEW_FACTORY or _BG_OLD_REGISTRY
    _BIREFNET_IMPORT_ERROR = None
    if not _BIREFNET_AVAILABLE:
        _BIREFNET_IMPORT_ERROR = (
            "comfy.bg_removal_model has neither load_background_removal_model "
            "nor BG_REMOVAL_MODELS (unsupported ComfyUI core)"
        )
        logging.warning("Pixaroma: BiRefNet background removal disabled - %s", _BIREFNET_IMPORT_ERROR)
except ImportError as _import_err:
    _BIREFNET_AVAILABLE = False
    _BG_NEW_FACTORY = False
    _BG_OLD_REGISTRY = False
    _BIREFNET_IMPORT_ERROR = str(_import_err)
    logging.warning(
        "Pixaroma: BiRefNet background removal disabled - your ComfyUI is "
        "missing a required core module (%s). Update ComfyUI (Manager or "
        "git pull) to enable BiRefNet. All other Pixaroma nodes continue "
        "to work normally.",
        _import_err,
    )


SENTINEL_NO_MODELS = "(no models - see Info tab)"
SENTINEL_NEED_COMFY_UPDATE = "(update ComfyUI to enable BiRefNet)"
_DEFAULT_MODEL_NAME = "birefnet.safetensors"
# 与 ComfyUI 核心 comfy.bg_removal_model.load_background_removal_model 的判定逐字对齐：
#   v1 (Swin)   -> "bb.layers.1.blocks.0.attn.relative_position_index"
#   v2 (DINOv3) -> "decoder.pyramid_necks.0.weight"，lite 由核心内部用
#                  "bb.layer.0.mlp.gate_proj.weight" 判定，我们无需关心。
# 两个标记任一命中即视为可交给核心工厂；工厂返回 None 时由 load_sd() 报错。
# 同时识别 v1 与 v2 标记，避免只认 v1 时把官方已支持的 v2 / v2-lite 误拒。
_BIREFNET_MARKERS = (
    "bb.layers.1.blocks.0.attn.relative_position_index",
    "decoder.pyramid_necks.0.weight",
)
_HR_RE = re.compile(r"(?<![a-z])hr(?![a-z])", re.IGNORECASE)


# Canonical catalog of BiRefNet variants this node supports. The route
# returns this list (annotated with `installed`) so the frontend can
# render the dropdown + download links without hardcoding the list in
# JS too.
BIREFNET_VARIANTS = [
    {
        "id": "birefnet",
        "label": "BiRefNet Standard",
        "filename": "birefnet.safetensors",
        "sizeMB": 424,
        "resolution": 1024,
        "downloadUrl": "https://huggingface.co/Comfy-Org/BiRefNet/tree/main/background_removal",
        "vram": "4-6 GB",
        "bestFor": "clean objects, products, logos - fast everyday cutouts",
    },
    {
        # Same model file as Standard, just pinned to 512 internal resolution.
        # Lets users on 4-6 GB cards pick a guaranteed-fits option directly
        # instead of waiting for the auto OOM-retry chain in run_birefnet_on_pil.
        # Edges are softer (no fine detail from 1024 patches) but the silhouette
        # is still very good - usable for most product / character cutouts.
        "id": "birefnet-lowvram",
        "label": "BiRefNet Low VRAM",
        "filename": "birefnet.safetensors",
        "sizeMB": 424,
        "resolution": 512,
        "downloadUrl": "https://huggingface.co/Comfy-Org/BiRefNet/tree/main/background_removal",
        "vram": "2-3 GB",
        "bestFor": "low-VRAM cards (4-6 GB) - softer edges, always fits, faster",
    },
    {
        "id": "birefnet-hr",
        "label": "BiRefNet HR",
        "filename": "birefnet-hr.safetensors",
        "sizeMB": 444,
        "resolution": 2048,
        "downloadUrl": "https://huggingface.co/ZhengPeng7/BiRefNet_HR",
        "vram": "8 GB+",
        "bestFor": "large images with fine outline detail",
    },
    {
        "id": "birefnet-matting",
        "label": "BiRefNet Matting (Soft Edges)",
        "filename": "birefnet-matting.safetensors",
        "sizeMB": 444,
        "resolution": 2048,
        "downloadUrl": "https://huggingface.co/ZhengPeng7/BiRefNet_HR-matting",
        "vram": "8 GB+",
        "bestFor": "hair, fur, lace, soft fabric (also try for glass/smoke)",
    },
    # BiRefNet v2 (DINOv3 backbone). ComfyUI 0.48 核心原生支持，准入标记
    # decoder.pyramid_necks.0.weight；lite 由核心内部 gate_proj 键判定。
    # 官方仓库：https://huggingface.co/Comfy-Org/BiRefNet-v2
    {
        "id": "birefnet-v2-dis5k",
        "label": "BiRefNet v2 (DIS5K)",
        "filename": "birefnet_v2_dis5k_bf16.safetensors",
        "sizeMB": 596,
        "resolution": 1024,
        "downloadUrl": "https://huggingface.co/Comfy-Org/BiRefNet-v2/tree/main/background_removal",
        "vram": "6 GB+",
        "bestFor": "general cutouts keeping fine detail (hair, wires, thin structures)",
    },
    {
        "id": "birefnet-v2-lite",
        "label": "BiRefNet v2 Lite (DIS5K)",
        "filename": "birefnet_v2_lite_dis5k_bf16.safetensors",
        "sizeMB": 68,
        "resolution": 1024,
        "downloadUrl": "https://huggingface.co/Comfy-Org/BiRefNet-v2/tree/main/background_removal",
        "vram": "2-4 GB",
        "bestFor": "same as v2 but ~2x faster, slightly less accurate, low VRAM",
    },
    {
        "id": "birefnet-v2-cod",
        "label": "BiRefNet v2 (COD)",
        "filename": "birefnet_v2_cod_bf16.safetensors",
        "sizeMB": 596,
        "resolution": 1024,
        "downloadUrl": "https://huggingface.co/Comfy-Org/BiRefNet-v2/tree/main/background_removal",
        "vram": "6 GB+",
        "bestFor": "camouflaged objects blending into their surroundings",
    },
    {
        "id": "birefnet-v2-hrsod",
        "label": "BiRefNet v2 (HRSOD)",
        "filename": "birefnet_v2_hrsod_bf16.safetensors",
        "sizeMB": 596,
        "resolution": 1024,
        "downloadUrl": "https://huggingface.co/Comfy-Org/BiRefNet-v2/tree/main/background_removal",
        "vram": "6 GB+",
        "bestFor": "cutting out the main subject of high-resolution photos",
    },
]

_BIREFNET_IDS = {v["id"] for v in BIREFNET_VARIANTS}


def _resolution_for_filename(name):
    """抠图 / HR 文件名返回 2048，其他返回 1024。"""
    stem = os.path.splitext(name)[0]
    lower = stem.lower()
    if "matt" in lower:
        return 2048
    if _HR_RE.search(stem):
        return 2048
    return 1024


# Class definition gated: subclasses comfy.bg_removal_model so it can
# only exist when that module imported successfully. On older ComfyUI
# this is None and every function that would build one (_load_bg_model,
# _get_cached_model, run_birefnet_on_pil) raises via _need_birefnet().
if _BG_NEW_FACTORY:
    class _PixaromaBgModel:
        """ComfyUI 0.48+ adapter.

        The core dropped BG_REMOVAL_MODELS and the config-dict constructor; it
        now builds from a state_dict via load_background_removal_model(sd),
        which auto-detects BiRefNet v1/v2 from weight keys. encode_image also
        moved image_size from config into an argument. This adapter keeps the
        caller flow identical to the legacy path:
            construct(config) -> load_sd(sd) -> encode_image(image)
        by doing the real work in load_sd() and remembering image_size for the
        new encode_image(image, image_size=N) signature.

        mean/std are no longer ours to set: the new core pins ImageNet stats
        ([0.485,0.456,0.406]/[0.229,0.224,0.225]), which is BiRefNet's correct
        preprocessing. The old config values ([0,0,0]/[1,1,1]) were only used
        by the old core's encode_image and are intentionally not applied here.
        """

        def __init__(self, config, force_cpu=False):
            self.image_size = config.get("image_size", 1024)
            self.force_cpu = force_cpu
            self._inner = None

        def load_sd(self, sd):
            inner = comfy.bg_removal_model.load_background_removal_model(sd)
            if inner is None:
                raise ValueError(
                    "Remove Background (HXD): the core could not identify this "
                    "checkpoint as a supported BiRefNet model (no matching "
                    "state_dict keys)."
                )
            if self.force_cpu:
                # OOM last resort: pin everything to CPU in fp32. The new core
                # picks its device in __init__, so override afterwards;
                # load_model_gpu() reads patcher.load_device, so switch both.
                cpu = torch.device("cpu")
                inner.load_device = cpu
                inner.dtype = torch.float32
                patcher = getattr(inner, "patcher", None)
                if patcher is not None:
                    patcher.load_device = cpu
                    patcher.offload_device = cpu
                try:
                    inner.model.float()
                except Exception:
                    pass
            self._inner = inner
            return [], []  # the factory already handled missing/unexpected keys

        def encode_image(self, image):
            return self._inner.encode_image(image, image_size=self.image_size)

elif _BG_OLD_REGISTRY:
    class _PixaromaBgModel(comfy.bg_removal_model.BackgroundRemovalModel):
        """Legacy core (<=0.47): mirror the parent implementation but take a
        config dict instead of a json path, so a custom image_size can be
        passed without writing a temp json. force_cpu pins fp32 on CPU for the
        last-resort OOM fallback."""

        def __init__(self, config, force_cpu=False):
            self.image_size = config.get("image_size", 1024)
            self.image_mean = config.get("image_mean", [0.0, 0.0, 0.0])
            self.image_std = config.get("image_std", [1.0, 1.0, 1.0])
            self.model_type = config.get("model_type", "birefnet")
            self.config = config.copy()

            model_class = comfy.bg_removal_model.BG_REMOVAL_MODELS.get(self.model_type)
            if model_class is None:
                raise ValueError(
                    f"Remove Background Pixaroma: unknown model_type {self.model_type!r}. "
                    "This node currently only supports 'birefnet'."
                )

            if force_cpu:
                cpu = torch.device("cpu")
                self.load_device = cpu
                offload_device = cpu
                # CPU runs everything in fp32 — fp16 on CPU is slower than fp32
                # in PyTorch and risks silent precision loss in BiRefNet's ops.
                self.dtype = torch.float32
            else:
                self.load_device = comfy.model_management.text_encoder_device()
                offload_device = comfy.model_management.text_encoder_offload_device()
                self.dtype = comfy.model_management.text_encoder_dtype(self.load_device)
            self.model = model_class(config, self.dtype, offload_device, comfy.ops.manual_cast)
            self.model.eval()

            self.patcher = comfy.model_patcher.CoreModelPatcher(
                self.model,
                load_device=self.load_device,
                offload_device=offload_device,
            )
else:
    _PixaromaBgModel = None


def _need_birefnet():
    """当 BiRefNet 支持不可用时抛出面向用户的清晰错误。在每个会触碰 comfy.bg_removal_model 或 _PixaromaBgModel 的函数开头调用。插件在旧版 ComfyUI 上仍可加载——用户只有实际使用背景移除时才会看到此错误。"""
    if not _BIREFNET_AVAILABLE:
        raise RuntimeError(
            "BiRefNet background removal requires a newer ComfyUI. Update "
            "ComfyUI via Manager or 'git pull' inside the ComfyUI folder, "
            "then restart. All other Pixaroma nodes continue to work. "
            f"(Missing core module: {_BIREFNET_IMPORT_ERROR})"
        )


def _load_bg_model(ckpt_path, image_size, force_cpu=False):
    """按请求的输入分辨率加载 BiRefNet safetensors。可选强制 CPU 设备（GPU OOM 时的最后兜底）。准入 v1/v2 双标记，拒绝非 BiRefNet 权重并给出明确提示；v1/v2/lite 的具体构建交给核心工厂。"""
    _need_birefnet()
    sd = comfy.utils.load_torch_file(ckpt_path)
    # 准入判定与核心工厂一致：v1 / v2 两类标记任一命中即放行，其余交给
    # _PixaromaBgModel.load_sd() 里的官方工厂（工厂再返回 None 才报错）。
    # v2 / v2-lite 用 DINOv3 骨架，没有 v1 的 Swin 标记和 patch_embed 键，
    # 旧版这里的 v1-only 检查会把官方已支持的 v2 变体全部误拒。
    if not any(marker in sd for marker in _BIREFNET_MARKERS):
        raise ValueError(
            f"背景移除：{os.path.basename(ckpt_path)} 不是受支持的 BiRefNet 模型"
            "（缺少 v1/v2 的主干标记）。本节点支持 BiRefNet v1（标准 / HR / "
            "matting / portrait）与 BiRefNet v2（含 lite）。可从这里下载：\n"
            "  v1: https://huggingface.co/Comfy-Org/BiRefNet/tree/main/background_removal\n"
            "  v2: https://huggingface.co/Comfy-Org/BiRefNet-v2/tree/main/background_removal"
        )

    config = {
        "model_type": "birefnet",
        "image_size": image_size,
        "image_mean": [0.0, 0.0, 0.0],
        "image_std": [1.0, 1.0, 1.0],
        "resize_to_original": True,
    }
    bg_model = _PixaromaBgModel(config, force_cpu=force_cpu)
    m, u = bg_model.load_sd(sd)
    if m:
        logging.warning(
            "Remove Background Pixaroma: %d missing keys when loading %s",
            len(m),
            os.path.basename(ckpt_path),
        )
    u = set(u)
    for k in list(sd.keys()):
        if k not in u:
            sd.pop(k)
    return bg_model


# LRU cache, cap 4. Shared between the node and the route - both hit the
# same cache so a second call (same model + resolution + device) is free.
# Cap bumped from 2 to 4 because the OOM-fallback chain can hold several
# variants at once: (1024 GPU, 768 GPU, 512 GPU, 1024 CPU).
_MODEL_CACHE = OrderedDict()
_CACHE_CAP = 4


def _get_cached_model(ckpt_path, image_size, force_cpu=False):
    """按 (路径, image_size, 设备) 三元组返回缓存的 BiRefNet 包装实例。"""
    key = (os.path.abspath(ckpt_path), image_size, force_cpu)
    if key in _MODEL_CACHE:
        _MODEL_CACHE.move_to_end(key)
        return _MODEL_CACHE[key]
    model = _load_bg_model(ckpt_path, image_size, force_cpu=force_cpu)
    _MODEL_CACHE[key] = model
    while len(_MODEL_CACHE) > _CACHE_CAP:
        _MODEL_CACHE.popitem(last=False)
    return model


def _evict_from_cache(ckpt_path, image_size, force_cpu=False):
    """移除指定缓存项。OOM 后使用，让失败模型的 Python 引用消失、显存在下次重试前可被回收。不移除的话，先缓存后 OOM 的模型仍会通过 _MODEL_CACHE 占着显存，下一次更低分辨率的尝试也会 OOM。"""
    key = (os.path.abspath(ckpt_path), image_size, force_cpu)
    if key in _MODEL_CACHE:
        del _MODEL_CACHE[key]


def _is_oom_error(exc):
    """按异常类型和消息字符串双重检测 CUDA / 设备 OOM。不同 torch 版本包装 OOM 的方式不同（torch.cuda.OutOfMemoryError 或普通 RuntimeError），消息措辞也随版本变化（'out of memory'、'Allocation on device'、'CUDA_ERROR_OUT_OF_MEMORY'）。"""
    oom_cls = getattr(torch.cuda, "OutOfMemoryError", None)
    if oom_cls is not None and isinstance(exc, oom_cls):
        return True
    msg = str(exc).lower()
    return (
        "out of memory" in msg
        or "allocation on device" in msg
        or "cuda_error_out_of_memory" in msg
    )


def search_roots():
    """ComfyUI 实际会查找背景移除模型的每个目录，按搜索顺序：默认模型目录，加上 extra_model_paths.yaml 在 `background_removal:` 下追加的所有目录。

    查找本身（get_filename_list / get_full_path）覆盖这些目录，但面向用户的消息若写死 "ComfyUI/models/background_removal/"，在共享模型安装（extra_model_paths 把该键指向外置盘）上就会把人引到没有模型的错误目录。列出真实目录可避免这个死胡同。"""
    try:
        return [str(p) for p in (folder_paths.get_folder_paths("background_removal") or [])]
    except Exception:
        return []


def _roots_block(indent="  "):
    """把搜索到的目录整理成可打印的文本块，用于错误消息。"""
    roots = search_roots()
    if not roots:
        return (
            indent + "(ComfyUI has no 'background_removal' folder configured - "
            "you may need a newer ComfyUI, or a background_removal: entry in "
            "extra_model_paths.yaml)"
        )
    return "\n".join(indent + r for r in roots)


def _install_message():
    return (
    "No background-removal models found.\n"
    "\n"
    "Drop a BiRefNet .safetensors into one of these folders and refresh the "
    "workflow (every folder below is searched, including any added by "
    "extra_model_paths.yaml):\n"
    + _roots_block() + "\n"
    "\n"
    "Recommended files:\n"
    "  birefnet.safetensors           standard, 1024, hard edges\n"
    "  birefnet-hr.safetensors        HR, 2048, hard edges, more detail\n"
    "  birefnet-matting.safetensors   HR, 2048, soft edges (hair / fur)\n"
    "\n"
    "Filenames containing 'matt' or 'hr' (case-insensitive) preprocess at 2048; "
    "everything else at 1024. 2048 is slower and uses more VRAM.\n"
    "\n"
    "Download:\n"
    "  Standard:   https://huggingface.co/Comfy-Org/BiRefNet/tree/main/background_removal\n"
    "  HR:         https://huggingface.co/ZhengPeng7/BiRefNet_HR\n"
    "  HR-matting: https://huggingface.co/ZhengPeng7/BiRefNet_HR-matting"
)


def _list_models():
    """返回下拉框应显示的模型文件名列表。目录为空时放入哨兵项，保证下拉框不空白。把 `birefnet.safetensors` 固定在第 0 位，使其成为默认值。"""
    # On old ComfyUI the BiRefNet machinery cannot run at all - even if
    # the user has the .safetensors on disk, loading would crash. Show
    # a clear sentinel in the dropdown so they get a useful error
    # message instead of a confusing crash trace.
    if not _BIREFNET_AVAILABLE:
        return [SENTINEL_NEED_COMFY_UPDATE]
    try:
        names = folder_paths.get_filename_list("background_removal")
    except Exception:
        names = []
    if not names:
        return [SENTINEL_NO_MODELS]
    names = sorted(names)
    if _DEFAULT_MODEL_NAME in names:
        names.remove(_DEFAULT_MODEL_NAME)
        names.insert(0, _DEFAULT_MODEL_NAME)
    return names


# ---------------------------------------------------------------------------
# New helpers for the /pixaroma/remove_bg route (Composer + Paint clients).
# ---------------------------------------------------------------------------


def is_birefnet_model_id(model_id):
    """`model_id` 是我们的 BiRefNet 变体 ID 之一时返回 True。"""
    return model_id in _BIREFNET_IDS


def get_birefnet_inventory():
    """返回带 `installed` 标注的标准变体列表。供 /pixaroma/remove_bg_info 使用，让前端下拉框为缺失变体显示下载链接。

    用 `folder_paths.get_full_path` 以尊重 ComfyUI 的 extra_model_paths 配置（很多用户把模型存在共享外置目录，而非默认的 ComfyUI/models/background_removal/）。"""
    # Display path: prefer the first configured folder (where new downloads
    # should land), fall back to None if none configured.
    try:
        model_dir = folder_paths.get_folder_paths("background_removal")[0]
    except Exception:
        model_dir = None

    out = []
    for v in BIREFNET_VARIANTS:
        entry = dict(v)
        # get_full_path searches ALL configured roots (default + extras).
        # Returns the full path if found, None otherwise.
        try:
            found = folder_paths.get_full_path("background_removal", v["filename"])
        except Exception:
            found = None
        entry["installed"] = bool(found and os.path.isfile(found))
        out.append(entry)
    return {
        "modelDir": model_dir,
        "variants": out,
        # Frontend can use this to hide BiRefNet entries when the user's
        # ComfyUI is too old, and surface a "Please update ComfyUI" hint
        # in the Composer / Paint AI Remove BG dropdown.
        "biRefNetSupported": _BIREFNET_AVAILABLE,
        "biRefNetUnavailableReason": _BIREFNET_IMPORT_ERROR if not _BIREFNET_AVAILABLE else None,
    }


def run_birefnet_on_pil(pil_image, model_id):
    """在 PIL 图像上运行某个 BiRefNet 变体，返回已抠出前景（背景透明）的 RGBA PIL 图像。

    GPU OOM 时自动以逐级降低的内部分辨率重试（原生 -> 768 -> 512），若所有 GPU 尝试都失败，最终改用 CPU。这意味着低显存系统（如 6GB 显卡跑 BiRefNet Standard）仍能得到抠图，只是边缘略软（小分辨率下降）或慢很多（CPU 兜底）。重试链不会通过 unload_models 释放显存——该模式的过往尝试不可靠；本方案用更少显存或干脆换设备来绕开它。

    变体未安装或模型 ID 不是已知 BiRefNet 变体时抛 ValueError；所有重试路径（各分辨率 GPU + CPU）都失败时抛 RuntimeError。"""
    _need_birefnet()
    if model_id not in _BIREFNET_IDS:
        raise ValueError(
            f"run_birefnet_on_pil: unknown BiRefNet model id {model_id!r}."
        )
    variant = next(v for v in BIREFNET_VARIANTS if v["id"] == model_id)
    # Use get_full_path so extra_model_paths.yaml is honoured (Easy Install
    # users often keep models in a shared external dir).
    try:
        ckpt_path = folder_paths.get_full_path("background_removal", variant["filename"])
    except Exception:
        ckpt_path = None
    if not ckpt_path or not os.path.isfile(ckpt_path):
        try:
            display_dir = folder_paths.get_folder_paths("background_removal")[0]
        except Exception:
            display_dir = "ComfyUI/models/background_removal"
        raise ValueError(
            f"Pixaroma BiRefNet: {variant['filename']} not found. "
            f"Download it from {variant['downloadUrl']} and drop the "
            f".safetensors into {display_dir}, then try again."
        )

    # Prefer the variant's explicit resolution (so birefnet-lowvram can pin
    # itself to 512 even though it shares birefnet.safetensors with Standard).
    # Fall back to filename-based detection for variants without it.
    native_size = variant.get("resolution") or _resolution_for_filename(variant["filename"])

    # GPU retry chain: native res first, then progressively smaller. Skip
    # any size that exceeds the native res (would just waste memory).
    gpu_sizes_to_try = []
    for s in (native_size, 1024, 768, 512):
        if s <= native_size and s not in gpu_sizes_to_try:
            gpu_sizes_to_try.append(s)

    # PIL -> torch (B, H, W, C) float32 in [0, 1], RGB only.
    rgb = pil_image.convert("RGB")
    arr = np.asarray(rgb, dtype=np.float32) / 255.0
    tensor = torch.from_numpy(arr).unsqueeze(0)  # (1, H, W, 3)

    mask = None
    last_gpu_err = None
    for size in gpu_sizes_to_try:
        try:
            print(f"[Pixaroma] BiRefNet: GPU attempt at {size}x{size}...")
            bg_model = _get_cached_model(ckpt_path, size, force_cpu=False)
            # torch.no_grad is REQUIRED here. When called from a workflow,
            # ComfyUI's executor wraps everything in no_grad already so it
            # works either way; when called from the server route (manual
            # Remove Background button) there's no wrapper, the mask comes
            # back with requires_grad=True, and the .numpy() conversion
            # below blows up with "Can't call numpy() on Tensor that requires
            # grad". Explicit no_grad here makes the helper caller-agnostic
            # and also saves memory by skipping the autograd graph.
            with torch.no_grad():
                mask = bg_model.encode_image(tensor)
            if size != native_size:
                print(
                    f"[Pixaroma] BiRefNet: GPU at {size}x{size} succeeded "
                    f"(downscaled from native {native_size} due to memory pressure)"
                )
            break
        except Exception as e:
            if _is_oom_error(e):
                last_gpu_err = e
                # Evict the failed entry so its VRAM can be reclaimed before
                # the next-smaller attempt loads its own model. Without this,
                # the dead 1024 model keeps holding GPU memory and the 768
                # attempt OOMs too.
                _evict_from_cache(ckpt_path, size, force_cpu=False)
                try:
                    torch.cuda.empty_cache()
                except Exception:
                    pass
                print(
                    f"[Pixaroma] BiRefNet: GPU at {size}x{size} OOM, "
                    f"retrying at smaller resolution..."
                )
                continue
            # Non-OOM error - re-raise so the user sees the real problem.
            raise

    # CPU last-resort fallback when every GPU resolution OOMed.
    if mask is None:
        print(
            f"[Pixaroma] BiRefNet: GPU OOM at every resolution. Falling back "
            f"to CPU at {native_size}x{native_size}. This will be slow "
            f"(expect 20-60 seconds for one image)..."
        )
        try:
            bg_model = _get_cached_model(ckpt_path, native_size, force_cpu=True)
            with torch.no_grad():
                mask = bg_model.encode_image(tensor)
            print("[Pixaroma] BiRefNet: CPU fallback succeeded")
        except Exception as cpu_err:
            _evict_from_cache(ckpt_path, native_size, force_cpu=True)
            raise RuntimeError(
                f"BiRefNet inference failed on GPU at every resolution "
                f"(last GPU error: {last_gpu_err}) AND on CPU ({cpu_err}). "
                f"Pick rembg U2Net or ISNet from the model dropdown - "
                f"they are smaller and work on any system."
            )

    # mask is (B, 1, H, W) on the model's device.
    if mask.ndim == 4 and mask.shape[1] == 1:
        mask = mask.squeeze(1)
    elif mask.ndim == 4 and mask.shape[-1] == 1:
        mask = mask.squeeze(-1)
    # mask is now (B, H, W) in [0, 1].
    mask_np = mask[0].clamp(0.0, 1.0).cpu().numpy()
    alpha = (mask_np * 255.0).astype(np.uint8)

    # Stitch RGBA from the original RGB and the new alpha.
    rgba = np.dstack([np.asarray(rgb, dtype=np.uint8), alpha])
    return Image.fromarray(rgba, mode="RGBA")
