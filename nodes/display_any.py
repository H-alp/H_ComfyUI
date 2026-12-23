# -*- coding: utf-8 -*-
"""展示任意 —— 移植自 Goohaitools-comfyui 的「展示任意 GH.py」节点。

Derivative work of Goohaitools-comfyui, licensed under the GNU General
Public License v3.0. This file is a derivative work: the type inference,
media preview (image/mask/audio/video) and display-target prompt handler are
preserved from the original `nodes/展示任意 GH.py`. The GPL-3.0 notice is
retained (see LICENSE of the original plugin).

HXD changes:
  - node id GoohaiDisplayAny -> DisplayAny (avoid duplicate registration with
    the source plugin, which stays loaded in custom_nodes)
  - display name -> "H_DisplayAny" (H_ prefix, no zh override, like H_Backdrop);
    registration id stays "DisplayAny" so saved workflows keep resolving;
    category -> ⚙️ HXD/🔀 Logic & Flow
  - hidden widget gh_input_type -> hxd_input_type; UI payload gh_display -> hxd_display
  - temp file prefix gh_display_ -> hxd_display_; log prefix -> [HXD DisplayAny]
  - prompt-handler registration guarded for offline import (no live server)
"""
import json
import logging
import os
import uuid
import wave
from collections.abc import Mapping

import numpy as np
import torch
from PIL import Image

import folder_paths
import nodes
from comfy_api.latest import Input, InputImpl, Types
from comfy.model_management import InterruptProcessingException
from comfy_execution.graph_utils import is_link
from server import PromptServer


class AnyType(str):
    def __ne__(self, value):
        return False

    def __eq__(self, value):
        return True


ANY = AnyType("*")
NODE_TYPE = "DisplayAny"


def select_display_targets(request):
    """只在整图队列时排除被动 DisplayAny，绝不删用户显式指定的执行目标。

    点节点运行 / Queue Selected Output Nodes 会带 partial_execution_targets，
    这里曾把被别的节点引用的 DisplayAny 从目标里删掉 → 目标为空 →
    validation 报 prompt_no_outputs。显式目标是用户意图，必须原样保留。
    """
    if request.get("partial_execution_targets") is not None:
        return request
    prompt = request.get("prompt", {})
    displays = {node_id for node_id, node in prompt.items() if node.get("class_type") == NODE_TYPE}
    if not displays:
        return request
    referenced = {
        value[0]
        for node in prompt.values()
        for value in node.get("inputs", {}).values()
        if is_link(value)
    }
    passive = displays & referenced
    if not passive:
        return request
    targets = [
        node_id for node_id, node in prompt.items()
        if getattr(nodes.NODE_CLASS_MAPPINGS.get(node.get("class_type")), "OUTPUT_NODE", False) is True
    ]
    request["partial_execution_targets"] = [node_id for node_id in targets if str(node_id) not in passive]
    return request


def describe(value, depth=0, seen=None):
    if isinstance(value, str):
        return value if depth == 0 else repr(value[:500])
    if value is None or isinstance(value, (bool, int, float)):
        return str(value)
    if torch.is_tensor(value):
        return f"Tensor(shape={list(value.shape)}, dtype={value.dtype}, device={value.device})"
    if isinstance(value, np.ndarray):
        return f"ndarray(shape={list(value.shape)}, dtype={value.dtype})"
    if isinstance(value, (Mapping, list, tuple, set)):
        seen = set() if seen is None else seen
        if id(value) in seen:
            return "<循环引用>"
        if depth >= 3:
            return f"{type(value).__name__}({len(value)} 项)"
        seen.add(id(value))
        lines = []
        entries = value.items() if isinstance(value, Mapping) else enumerate(value)
        for index, (key, item) in enumerate(entries):
            if index == 8:
                lines.append(f"… 其余 {len(value) - 8} 项")
                break
            lines.append(f"{key}: {describe(item, depth + 1, seen)}")
        seen.remove(id(value))
        return f"{type(value).__name__}({len(value)} 项)\n" + "\n".join(lines)
    cls = type(value)
    return f"{cls.__module__}.{cls.__qualname__}"


def input_type(value, declared):
    declared = str(declared or "ANY").upper()
    if declared not in ("ANY", "*"):
        return declared
    if isinstance(value, Input.Video):
        return "VIDEO"
    if isinstance(value, Mapping):
        if "waveform" in value and "sample_rate" in value:
            return "AUDIO"
        if "samples" in value:
            return "LATENT"
    if torch.is_tensor(value):
        if value.ndim == 4 and value.shape[-1] in (1, 3, 4):
            return "IMAGE"
        if value.ndim in (2, 3):
            return "MASK"
    for cls, name in ((bool, "BOOLEAN"), (int, "INT"), (float, "FLOAT"), (str, "STRING")):
        if isinstance(value, cls):
            return name
    return "ANY"


def temp_file(extension):
    directory = folder_paths.get_temp_directory()
    os.makedirs(directory, exist_ok=True)
    filename = f"hxd_display_{uuid.uuid4().hex}.{extension}"
    return os.path.join(directory, filename), {"filename": filename, "subfolder": "", "type": "temp"}


def reference_from_path(path):
    """把磁盘绝对路径转成 ComfyUI /view 可识别的 temp 引用。"""
    return {"filename": os.path.basename(path), "subfolder": "", "type": "temp"}


def preview_text(value):
    """把字符串（如图像反推结果）写一份 temp txt 副本，供上游断开后读回。"""
    path, reference = temp_file("txt")
    with open(path, "w", encoding="utf-8") as output:
        output.write(str(value))
    return reference, os.path.abspath(path)


def parse_cache_manifest(raw):
    """解析节点携带的缓存清单（隐藏 widget 中的 JSON 字符串）。"""
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("files"), list):
        return None
    files = [p for p in data["files"] if isinstance(p, str) and p]
    if not files:
        return None
    return {"type": str(data.get("type") or "ANY").upper(), "files": files,
            "sample_rate": data.get("sample_rate")}


def _load_cached_images(files, kind):
    tensors = []
    for path in files:
        with Image.open(path) as image:
            if kind == "MASK":
                arr = np.asarray(image.convert("L"), dtype=np.float32) / 255.0
            elif image.mode in ("RGBA", "LA"):
                arr = np.asarray(image.convert("RGBA"), dtype=np.float32) / 255.0
            elif image.mode == "L":
                arr = np.asarray(image, dtype=np.float32) / 255.0
                arr = arr[..., None]
            else:
                arr = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        tensors.append(torch.from_numpy(arr))
    return torch.stack(tensors)


def _load_cached_audio(path):
    with wave.open(path, "rb") as audio:
        channels = audio.getnchannels()
        width = audio.getsampwidth()
        sample_rate = audio.getframerate()
        raw = audio.readframes(audio.getnframes())
    if width == 2:
        samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32767.0
    elif width == 4:
        samples = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483647.0
    elif width == 1:
        samples = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"不支持的 WAV 位宽: {width}")
    frames = samples.reshape(-1, channels).T[None, ...]
    return {"waveform": torch.from_numpy(frames.copy()), "sample_rate": sample_rate}


def load_cached_manifest(manifest):
    """从缓存清单读回原始类型的数据，供上游断开时继续供给下游计算。"""
    kind = manifest["type"]
    files = manifest["files"]
    first = files[0]
    if kind in ("IMAGE", "MASK"):
        value = _load_cached_images(files, kind)
    elif kind == "STRING":
        with open(first, "r", encoding="utf-8") as text:
            value = text.read()
    elif kind == "AUDIO":
        value = _load_cached_audio(first)
    elif kind == "VIDEO":
        value = InputImpl.VideoFromFile(first)
    else:
        raise ValueError(f"该类型没有可用缓存: {kind}")
    return value, first


def preview_images(value, kind):
    if not torch.is_tensor(value):
        raise TypeError("图像/遮罩输入不是 Tensor")
    if kind == "MASK":
        images = value.unsqueeze(0) if value.ndim == 2 else value
        if images.ndim != 3:
            raise ValueError("遮罩应为 [B,H,W] 或 [H,W]")
    else:
        images = value.unsqueeze(0) if value.ndim == 3 else value
        if images.ndim != 4 or images.shape[-1] not in (1, 3, 4):
            raise ValueError("图像应为 [B,H,W,C]")
    results = []
    paths = []
    for image in images:
        i = 255. * image.cpu().numpy()
        pixels = np.clip(i, 0, 255).astype(np.uint8)
        if pixels.ndim == 3 and pixels.shape[-1] == 1:
            pixels = pixels[..., 0]
        path, reference = temp_file("png")
        Image.fromarray(pixels).save(path, compress_level=1)
        results.append(reference)
        paths.append(os.path.abspath(path))
    return results, paths


def preview_audio(value):
    waveform = value["waveform"]
    sample_rate = int(value["sample_rate"])
    if not torch.is_tensor(waveform) or sample_rate <= 0:
        raise ValueError("音频需要有效的 waveform 和 sample_rate")
    if waveform.ndim == 1:
        waveform = waveform[None, None, :]
    elif waveform.ndim == 2:
        waveform = waveform[None, ...]
    if waveform.ndim != 3:
        raise ValueError("音频波形应为 [B,C,T]")
    results = []
    for item in waveform:
        samples = item.detach().float().cpu().numpy().T
        samples = np.nan_to_num(samples, nan=0.0, posinf=1.0, neginf=-1.0)
        samples = (np.clip(samples, -1, 1) * 32767).astype("<i2")
        path, reference = temp_file("wav")
        with wave.open(path, "wb") as output:
            output.setnchannels(item.shape[0])
            output.setsampwidth(2)
            output.setframerate(sample_rate)
            output.writeframes(samples.tobytes())
        results.append(reference)
    return results


class DisplayAny:
    RETURN_TYPES = (ANY, "STRING")
    RETURN_NAMES = ("Any", "图片路径")
    FUNCTION = "display"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"
    OUTPUT_NODE = True
    DESCRIPTION = (
        "展示并原样透传任意输入。有下游连接时按需执行，无下游连接时主动展示。\n"
        "IMAGE/MASK/STRING/AUDIO/VIDEO 输入时会在 temp 目录写缓存副本（图像组逐帧 PNG、"
        "文本 txt、音频 wav、视频 mp4），缓存清单随节点保存与复制；上游断开时直接读回"
        "缓存供给下游计算，等于一个自带快照的 Load 节点。\n"
        "第二个输出给出缓存预览图绝对路径（batch 取第一张），可直接接到 Load Image (path) 再次读取；"
        "非图像输入为空串。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "hxd_input_type": ("STRING", {"default": "ANY", "hidden": True, "socketless": True}),
                # 追加在 required 末尾：旧工作流的 widgets_values 只有 hxd_input_type，
                # 新 widget 自动取默认值，不发生位置错位。
                "hxd_cache": ("STRING", {"default": "", "hidden": True, "socketless": True}),
            },
            "optional": {"Any": (ANY,)},
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID"},
        }

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    def display(self, Any=None, hxd_input_type="ANY", hxd_cache="", prompt=None, unique_id=None):
        if prompt and unique_id in prompt:
            source = prompt[unique_id].get("inputs", {}).get("Any")
            if is_link(source) and source[0] in prompt:
                source_class = nodes.NODE_CLASS_MAPPINGS.get(prompt[source[0]]["class_type"])
                output_types = getattr(source_class, "RETURN_TYPES", ())
                if source[1] < len(output_types) and str(output_types[source[1]]) not in ("*", "ANY", "COMFY_MATCHTYPE_V3"):
                    hxd_input_type = output_types[source[1]]
        manifest = parse_cache_manifest(hxd_cache)
        from_cache = False
        cache_note = ""
        # 兼容旧工作流：隐藏缓存 widget 曾被前端误建成可连线 STRING 输入，
        # 上游文本误连到 hxd_cache 时，把它当作真正的 Any 输入显示，而不是 None。
        linked_cache = bool(prompt and unique_id in prompt
                            and is_link(prompt[unique_id].get("inputs", {}).get("hxd_cache")))
        if Any is None and linked_cache and isinstance(hxd_cache, str) and hxd_cache.strip() and not manifest:
            Any = hxd_cache
            hxd_input_type = "STRING"
        if Any is None and manifest:
            try:
                Any, _ = load_cached_manifest(manifest)
                from_cache = True
                hxd_input_type = manifest["type"]
                cache_note = "\n（缓存快照：上游已断开，正在使用本节点缓存）"
            except Exception as error:
                cache_note = f"\n缓存读取失败（重新连接上游运行一次即可刷新）：{error}"
                logging.warning("[HXD DisplayAny] 缓存读取失败: %s", error)
        kind = input_type(Any, hxd_input_type)
        payload = {"type": kind, "text": describe(Any), "images": [], "audio": [], "video": [],
                   "paths": [], "cache": "", "from_cache": from_cache}
        try:
            if from_cache:
                # 按类型还原媒体引用：STRING 的缓存是 .txt，绝不能塞进 images，
                # 否则前端 hasMedia=true 会隐藏正文，且 <img src="*.txt"> 加载失败
                # 被移除，节点上看起来就像文本被清空（用户也无法直接点「复制」）。
                if kind in ("IMAGE", "MASK"):
                    payload["images"] = [reference_from_path(p) for p in manifest["files"]]
                    payload["paths"] = list(manifest["files"])
                elif kind == "AUDIO":
                    payload["audio"] = [reference_from_path(manifest["files"][0])]
                elif kind == "VIDEO":
                    payload["video"] = [reference_from_path(manifest["files"][0])]
            elif kind in ("IMAGE", "MASK"):
                references, image_paths = preview_images(Any, kind)
                payload["images"] = references
                payload["paths"] = image_paths
                manifest = {"type": kind, "files": [os.path.abspath(p) for p in image_paths]}
            elif kind == "AUDIO":
                payload["audio"] = preview_audio(Any)
                manifest = {"type": kind,
                            "files": [os.path.join(folder_paths.get_temp_directory(), r["subfolder"], r["filename"])
                                      for r in payload["audio"]],
                            "sample_rate": int(Any.get("sample_rate", 0))}
            elif kind == "VIDEO" and isinstance(Any, Input.Video):
                path, reference = temp_file("mp4")
                Any.save_to(path, format=Types.VideoContainer.MP4, codec=Types.VideoCodec.H264)
                payload["video"] = [reference]
                manifest = {"type": kind, "files": [os.path.abspath(path)]}
            elif kind == "VIDEO":
                payload["text"] += "\n该视频格式不支持直接预览，已保留原始数据透传。"
                manifest = None
            elif kind == "STRING" and isinstance(Any, str):
                reference, path = preview_text(Any)
                manifest = {"type": kind, "files": [path]}
            else:
                manifest = None
        except InterruptProcessingException:
            raise
        except Exception as error:
            # Preview is optional; a failed media conversion must not block data flow.
            logging.warning("[HXD DisplayAny] 预览失败: %s", error)
            payload["text"] += f"\n预览失败（仍原样透传）：{error}"
        if cache_note:
            payload["text"] += cache_note
        if manifest:
            payload["cache"] = json.dumps(manifest, ensure_ascii=False)
        # 第二个输出：预览图绝对路径（batch 取第一张）；非图像或无图时空串。
        first_path = payload["paths"][0] if payload["paths"] else ""
        return {"ui": {"hxd_display": [payload]}, "result": (Any, first_path)}


NODE_CLASS_MAPPINGS = {NODE_TYPE: DisplayAny}
NODE_DISPLAY_NAME_MAPPINGS = {NODE_TYPE: "H_DisplayAny"}

# 离线导入（smoke test / 未启动的 server）没有 add_on_prompt_handler，跳过注册即可。
try:
    PromptServer.instance.add_on_prompt_handler(select_display_targets)
except (AttributeError, TypeError):
    pass
