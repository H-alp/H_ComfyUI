"""Qwen image prompt runtime (HXD port of Goohaitools-comfyui).

Self-contained: only numpy/torch/PIL + llama-cpp-python (already installed).
Namespace-only changes to the original resources/qwen_image_runtime.py.
"""

from __future__ import annotations

import gc
import inspect
import importlib.util
import io
import json
import os
import re
import sys
import threading
import time
from pathlib import Path

import numpy as np
import torch
from PIL import Image

# Windows llama.cpp DLL 搜索路径兜底（摘自 comfyUI-llama-TE，防回退 CPU）。
# pip 版 llama_cpp / torch 把运行 DLL 放在各自包的 lib/ 下，Windows 默认不搜这些
# 目录；CUDA 后端加载失败会让 llama.cpp 静默退回纯 CPU（极慢）。重装 ComfyUI 后
# 环境变量异常就会踩到。必须在下面所有 `import llama_cpp` 之前执行。
_dll_directory_handles: list = []


def _find_package_lib_dir(package_name: str):
    try:
        spec = importlib.util.find_spec(package_name)
    except Exception:
        return None
    if spec is None:
        return None
    locations = spec.submodule_search_locations
    if locations:
        try:
            package_dir = Path(next(iter(locations))).resolve()
        except (StopIteration, OSError):
            return None
    elif spec.origin:
        try:
            package_dir = Path(spec.origin).resolve().parent
        except OSError:
            return None
    else:
        return None
    lib_dir = package_dir / "lib"
    return lib_dir if lib_dir.is_dir() else None


def _prepare_llama_windows_dll_paths() -> None:
    if os.name != "nt":
        return
    try:
        candidates = []
        for package_name in ("torch", "llama_cpp"):
            lib_dir = _find_package_lib_dir(package_name)
            if lib_dir is not None and lib_dir not in candidates:
                candidates.append(lib_dir)

        current_path = os.environ.get("PATH", "")
        known_paths = {
            os.path.normcase(os.path.abspath(part))
            for part in current_path.split(os.pathsep)
            if part
        }
        errors = []
        added = []
        for lib_dir in candidates:
            lib_path = str(lib_dir)
            if hasattr(os, "add_dll_directory"):
                try:
                    _dll_directory_handles.append(os.add_dll_directory(lib_path))
                except OSError as exc:
                    errors.append(f"{lib_path}: {exc}")
            normalized = os.path.normcase(os.path.abspath(lib_path))
            if normalized not in known_paths:
                current_path = lib_path + os.pathsep + current_path
                known_paths.add(normalized)
            added.append(lib_path)
        if added:
            os.environ["PATH"] = current_path
            print("[H_ComfyUI] llama.cpp DLL 搜索路径已准备: " + "; ".join(added), flush=True)
        for error in errors:
            print(f"[H_ComfyUI] 警告：添加 DLL 目录失败: {error}", flush=True)
    except Exception as exc:
        # 全程兜底，绝不因路径准备失败阻断 ComfyUI 启动。
        print(f"[H_ComfyUI] 跳过 llama.cpp DLL 路径准备: {exc}", flush=True)


_prepare_llama_windows_dll_paths()

try:
    import comfy.model_management as model_management
except Exception:
    model_management = None

try:
    from llama_cpp.llama import StoppingCriteria, StoppingCriteriaList
except Exception:
    StoppingCriteria = None
    StoppingCriteriaList = None

try:
    import llama_cpp
    from llama_cpp import Llama
    from llama_cpp.llama_chat_format import Qwen35ChatHandler, Jinja2ChatFormatter
except Exception as exc:
    llama_cpp = None
    Llama = None
    Qwen35ChatHandler = None
    Jinja2ChatFormatter = None
    _LLAMA_IMPORT_ERROR = exc
else:
    _LLAMA_IMPORT_ERROR = None


_QwenFormatterBase = Jinja2ChatFormatter if Jinja2ChatFormatter is not None else object


class _Qwen35TextFormatter(_QwenFormatterBase):
    """纯文本 Qwen3.5 提示词格式化器：复用官方 CHAT_FORMAT，强制关闭思考链。

    llama-cpp-python 0.4.3 起 Qwen35ChatHandler 继承多模态 MTMDChatHandler，
    构造函数硬性要求 mmproj_path；但纯文本提示词增强根本不需要视觉投影。
    这里用 Jinja2ChatFormatter 承载同一份 Qwen3.5 原生模板，并在渲染时注入
    enable_thinking=False / add_vision_id=False，等价于带图分支的关思考配置，
    同时避开 mmproj 依赖。模板里 <|im_start|>/<|im_end|> 是硬编码的，因此
    bos/eos 只用于停止符与 generation prompt 判定，不影响正文。
    """

    def __call__(self, **kwargs):
        kwargs["enable_thinking"] = False
        kwargs["add_vision_id"] = False
        return super().__call__(**kwargs)


def _make_qwen35_text_handler():
    """构造纯文本 chat handler（无 mmproj）。返回 None 表示库不支持。"""
    if Jinja2ChatFormatter is None or Qwen35ChatHandler is None:
        return None
    formatter = _Qwen35TextFormatter(
        template=Qwen35ChatHandler.CHAT_FORMAT,
        eos_token="<|im_end|>",
        bos_token="<|im_start|>",
    )
    return formatter.to_chat_handler()


def _install_llama_log_filters() -> None:
    """Hide only the repeated Qwen-VL image-token advisory messages."""
    try:
        from llama_cpp._logger import add_log_filters
    except Exception:
        return
    add_log_filters([
        "Qwen-VL models require at minimum 1024 image tokens to function correctly on grounding tasks",
        "if you encounter problems with accuracy, try adding --image-min-tokens 1024",
        "more info: https://github.com/ggml-org/llama.cpp/issues/16842",
    ])


_install_llama_log_filters()


TRANSPARENT_PREFIX = "This is an RGBA image with transparency. "
TRANSPARENT_SUFFIX = " The image has alpha channel and the background is transparent."
# 提示词优化的正常输出约 150 token；2048 会让退化循环空跑 8 分钟才被截断。
# 1024 仍留 6 倍余量，退化时最多浪费一半时间，且配合重复早停通常更早结束。
DEFAULT_MAX_OUTPUT_TOKENS = 1024
_REPEAT_STOP_MIN_PERIOD = 6
_REPEAT_STOP_MAX_PERIOD = 64
_REPEAT_STOP_MIN_CYCLES = 3
_MMPROJ_VRAM_HEADROOM = 1.25
UNLOAD_AUTO = "自动"
UNLOAD_KEEP = "保持加载"
UNLOAD_AFTER = "运行后自动卸载"
UNLOAD_BEFORE_AFTER = "运行前后自动卸载"


def _load_resource_module(name: str, filename: str):
    root = Path(__file__).resolve().parent
    path = root / filename
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load embedded prompt resource: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_T2I_PROMPT = _load_resource_module("hxd_qwen_prompt_t2i", "qwen_image_system_prompt_t2i.py").get_prompt()
_I2I_PROMPT = _load_resource_module("hxd_qwen_prompt_i2i", "qwen_image_system_prompt_i2i.py").get_prompt()
_REVERSE_PROMPT = _load_resource_module(
    "hxd_qwen_prompt_reverse",
    "qwen_image_system_prompt_reverse.py",
).get_prompt()

T2I_SYSTEM_PROMPT = _T2I_PROMPT
I2I_SYSTEM_PROMPT = _I2I_PROMPT
_REVERSE_BASE_PROMPT = _T2I_PROMPT.replace("one long English paragraph", "one long paragraph")
_REVERSE_BASE_PROMPT = re.sub(
    r"## Language\s+.*?(?=\n## Output format)",
    "## Language\n\nThe descriptive prose language is controlled by the runtime language lock.\n",
    _REVERSE_BASE_PROMPT,
    count=1,
    flags=re.DOTALL | re.IGNORECASE,
)
REVERSE_SYSTEM_PROMPT = _REVERSE_BASE_PROMPT + "\n\n" + _REVERSE_PROMPT


def _language_override_text(language: str, user_prompt: str) -> str:
    if language == "中文":
        return "Chinese"
    if language == "English":
        return "English"
    return "Chinese" if (re.search(r"[\u3400-\u9fff]", user_prompt or "") or not str(user_prompt or "").strip()) else "English"


def _selected_output_language(language: str, user_prompt: str) -> str:
    return _language_override_text(language, user_prompt)


def _final_language_directive(selected: str) -> str:
    if selected == "Chinese":
        return (
            "\n\nFINAL OUTPUT LANGUAGE — 中文：`rewritten_prompt`中的描述性正文必须全部使用中文，"
            "不要沿用系统提示词、skill、示例或用户输入中的英文描述。"
            "保持完整的细节和描述长度，不要为了使用中文而缩写或概括。"
            "仅专有名词、标准单位和必须出现在画面中的原文可以保留原样；"
            "图像引用标签及JSON字段名保持不变。只输出要求的JSON，不要解释。"
        )
    return (
        "\n\nFINAL OUTPUT LANGUAGE — English: Write all descriptive prose in "
        "`rewritten_prompt` entirely in English, even when the system prompt, skill, "
        "examples, user request, or image text uses Chinese. Preserve the full detail "
        "and descriptive length; do not summarize or shorten the prompt to meet this "
        "language requirement. Only exact text required to appear in the image may "
        "keep its original script. Keep image reference tags and JSON keys unchanged. "
        "Return only the required JSON, without explanation."
    )


def _wrap_user_prompt_for_language(
    user_prompt: str,
    language: str,
    original_user_prompt: str,
    transparent_background: bool = False,
    image_count: int = 0,
    reverse_mode: bool = False,
) -> str:
    selected = "Chinese" if (reverse_mode and language == "自动") else _selected_output_language(language, original_user_prompt)
    image_text_rule = (
        "Keep exact text that must visibly appear in the image in the requested "
        "original language and characters; this exception applies only to that "
        "quoted image text, never to the descriptive prose."
    )
    transparency_directive = ""
    transparency_final_directive = ""
    if transparent_background:
        transparency_directive = (
            " TRANSPARENT BACKGROUND OVERRIDE: ignore any requested or observed "
            "background color, background material, backdrop, wall, floor, room, "
            "landscape, or other opaque background. The final description must use "
            "only a fully transparent background and must not retain those background "
            "details. Remove sky, clouds, cloud layers, scenery, and all other "
            "environmental background details, including details inferred from the "
            "reference image."
        )
        transparency_final_directive = (
            "\n\nFINAL TRANSPARENT-BACKGROUND CONSTRAINT (must be obeyed after reviewing "
            "the image): The final rewritten_prompt must describe a fully transparent "
            "background only. Do not include any contradictory background or scene "
            "description, including sky, clouds, cloud layers, horizon, landscape, "
            "walls, floors, rooms, tables, backdrops, gradients, or background colors. "
            "最终输出透明背景，不要出现任何与透明背景矛盾的背景描述。"
        )
    image_reference_directive = ""
    if image_count and not reverse_mode:
        image_reference_directive = (
            "\n\nIMAGE REFERENCE NUMBERING (highest priority): The user message contains "
            f"exactly {image_count} input image(s), in the order they are supplied. "
            f"Use only the image reference labels <image1> through <image{image_count}>. "
            "Each label must refer to that position in the supplied image list. "
            "Never create a label for an image that was not supplied, never number "
            "images by the number of people or objects in them, and never skip or "
            "invent an image number."
        )
    reverse_directive = ""
    if reverse_mode:
        reverse_directive = (
            "\n\nREVERSE PROMPT OUTPUT (highest priority): This is image understanding for a "
            "standalone text-to-image prompt, not image editing. Never mention "
            "<image1>, reference-image labels, image slots, input images, or any "
            "change/replace/edit instruction. Describe only the finished visible scene. "
            "Ignore watermark text: do not include translucent corner overlays, repeated "
            "tiled watermark text, platform marks, usernames, URLs, QR-code labels, "
            "timestamps, or creator signatures that are visibly overlaid on the image. "
            "Keep genuine scene text such as signs, posters, packaging, screens, labels, "
            "license plates, and clothing text when it belongs to the depicted subject."
        )
    return (
        "OUTPUT LANGUAGE DIRECTIVE (highest priority for this user turn): "
        f"Write the descriptive prose in rewritten_prompt entirely in {selected}. "
        "The language used by the user request below is irrelevant and must not "
        "be copied or used to choose the prose language."
        + transparency_directive
        + " "
        f"{image_text_rule}\n\n"
        "USER REQUEST (follow its meaning, not its language):\n"
        f"{user_prompt}"
        + image_reference_directive
        + reverse_directive
        + transparency_final_directive
        + _final_language_directive(selected)
    )


def _processing_interrupted() -> bool:
    checker = getattr(model_management, "processing_interrupted", None) if model_management is not None else None
    if not callable(checker):
        return False
    try:
        return bool(checker())
    except Exception:
        return False


def _raise_if_processing_interrupted() -> None:
    if not _processing_interrupted():
        return
    raiser = getattr(model_management, "throw_exception_if_processing_interrupted", None) if model_management is not None else None
    if callable(raiser):
        raiser()


def _chat_completion_with_interrupt(llm, completion_kwargs: dict[str, object]):
    def _raise_if_interrupted():
        _raise_if_processing_interrupted()

    _raise_if_interrupted()

    try:
        parameters = inspect.signature(llm.create_chat_completion).parameters
    except (TypeError, ValueError):
        parameters = {}
    supports_stopping = "stopping_criteria" in parameters
    supports_stream = "stream" in parameters
    if supports_stopping and model_management is not None and StoppingCriteria is not None and StoppingCriteriaList is not None:
        class _ComfyInterruptStoppingCriteria(StoppingCriteria):
            def __call__(self, input_ids, logits):
                return _processing_interrupted()

        stopping_kwargs = dict(completion_kwargs)
        stopping_kwargs["stopping_criteria"] = StoppingCriteriaList([
            _ComfyInterruptStoppingCriteria(),
        ])
        try:
            return llm.create_chat_completion(**stopping_kwargs)
        except Exception:
            _raise_if_interrupted()
            pass

    if not supports_stream:
        return llm.create_chat_completion(**completion_kwargs)

    stream_kwargs = dict(completion_kwargs)
    stream_kwargs["stream"] = True
    try:
        chunks = llm.create_chat_completion(**stream_kwargs)
    except Exception:
        _raise_if_interrupted()
        return llm.create_chat_completion(**completion_kwargs)
    if isinstance(chunks, dict):
        return chunks
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    stream_repeat_guard = True
    stream_content_chunks = 0
    try:
        for chunk in chunks:
            _raise_if_interrupted()
            if not isinstance(chunk, dict) and hasattr(chunk, "model_dump"):
                chunk = chunk.model_dump()
            choice = chunk.get("choices", [{}])[0] if isinstance(chunk, dict) else {}
            delta = choice.get("delta", {}) if isinstance(choice, dict) else {}
            if isinstance(delta, dict):
                content = delta.get("content")
                if content:
                    content_parts.append(str(content))
                    stream_content_chunks += 1
                    # 流式复读早停：每 8 个内容块检测一次尾部标签复读，命中即 break。
                    # break 会让 llama.cpp 的 stream 生成器 close，底层生成随之终止。
                    if (
                        stream_repeat_guard
                        and stream_content_chunks % 8 == 0
                        and _stream_text_is_repeating("".join(content_parts))
                    ):
                        stream_repeat_guard = False
                        break
                reasoning = delta.get("reasoning_content")
                if reasoning:
                    reasoning_parts.append(str(reasoning))
    except (TypeError, ValueError, AttributeError, NotImplementedError):
        _raise_if_interrupted()
        return llm.create_chat_completion(**completion_kwargs)
    _raise_if_interrupted()
    message: dict[str, object] = {"role": "assistant", "content": "".join(content_parts)}
    if reasoning_parts:
        message["reasoning_content"] = "".join(reasoning_parts)
    return {"choices": [{"message": message}], "usage": {}}


def _rewrite_language_rules(
    prompt: str,
    language: str,
    user_prompt: str,
    transparent_background: bool = False,
    reverse_mode: bool = False,
) -> str:
    selected = "Chinese" if (reverse_mode and language == "自动") else _language_override_text(language, user_prompt)
    i2i_a = r"\*\*\(A\) Language of the rewritten prompt's DESCRIPTIVE prose.*?(?=\n\s*\*\*\(B\) Language of the TEXT THAT WILL BE RENDERED INTO THE OUTPUT IMAGE)"
    if re.search(i2i_a, prompt, flags=re.DOTALL):
        prompt = re.sub(
            i2i_a,
            "**(A) Language of the rewritten prompt's DESCRIPTIVE prose — "
            f"write every descriptive word in {selected}. This rule is controlled by "
            "the node output-language selector.**\n\n",
            prompt,
            count=1,
            flags=re.DOTALL,
        )
    else:
        t2i_language = r"## Language\s+.*?(?=\n## Output format)"
        if re.search(t2i_language, prompt, flags=re.DOTALL | re.IGNORECASE):
            prompt = re.sub(
                t2i_language,
                "## Language\n\n"
                f"The descriptive prose must be written in {selected}. "
                "Only text explicitly required to appear inside the image keeps "
                "its requested or source-image language.\n",
                prompt,
                count=1,
                flags=re.DOTALL | re.IGNORECASE,
            )
        prompt = prompt.replace("one long English paragraph", "one long paragraph")
    language_lock = (
        "The descriptive prose must be entirely in English. Do not write Chinese, "
        "except inside double quotes when Chinese is the exact text that must appear "
        "in the image."
        if selected == "English"
        else "The descriptive prose must be entirely in Chinese. Do not write English, "
        "except for proper nouns, standardized units, or exact text that must appear "
        "in the image."
        if selected == "Chinese"
        else ""
    )
    transparency_lock = ""
    if transparent_background:
        transparency_lock = (
            "\n\nSYSTEM OVERRIDE — TRANSPARENT BACKGROUND: The output describes a native "
            "RGBA image on a fully transparent canvas. Describe the requested subject "
            "as isolated from any scene. Do not describe, preserve, or invent any opaque "
            "or colored background, including black, white, gray, colored backdrops, "
            "walls, floors, tables, rooms, landscapes, gradients, borders, or a solid "
            "background. If the user requests or the reference image contains a "
            "contradictory background, replace that background instruction with a fully "
            "transparent background. Do not add a background-colored fill behind the "
            "subject. The only background state is transparency. The runtime will wrap "
            "the final descriptive prose with the exact required RGBA sentences; do not "
            "add those wrapper sentences yourself. Any sky, cloud, cloud layer, horizon, "
            "landscape, wall, floor, room, table, backdrop, gradient, or background-color "
            "description is contradictory and must be removed, even if it was inferred "
            "from the reference image."
        )
    reverse_lock = ""
    if reverse_mode:
        if selected == "Chinese":
            language_rule = (
                "硬性要求：`rewritten_prompt`字段中的描述性文字必须全部使用中文，"
                "仅画面中真实存在的文字可以保留原文。"
            )
        else:
            language_rule = (
                "STRICT REQUIREMENT: The descriptive prose in `rewritten_prompt` must be "
                "entirely English; only genuine text physically present in the scene may "
                "use another script."
            )
        reverse_lock = (
            "\n\nSYSTEM OVERRIDE — REVERSE PROMPT LANGUAGE AND WATERMARKS: The final "
            f"`rewritten_prompt` descriptive prose must be entirely in {selected}. "
            "Automatic mode means Chinese, regardless of the language of any earlier "
            "prompt text. Explicit Chinese or English selection is strict. Preserve a "
            "different script only for genuine text physically belonging to the depicted "
            "scene. Never include translucent overlays, tiled watermark text, platform "
            "logos, usernames, URLs, QR labels, timestamps, or creator signatures; "
            "these are watermarks and must be omitted. Keep signs, posters, packaging, "
            "screens, labels, license plates, and clothing text when they are actual "
            "scene content. "
            + language_rule
        )
    return prompt + (
        "\n\nSYSTEM OVERRIDE — OUTPUT LANGUAGE: The `rewritten_prompt` value must be "
        f"written in {selected}. Ignore every earlier instruction that chooses a "
        "different language for the descriptive prose. This does not translate exact "
        "text that must appear inside the image: preserve user-requested or source-image "
        "text in its required original language and characters. "
        + language_lock
        + transparency_lock
        + reverse_lock
        + " Output JSON only."
    )


def _protect_colored_background_terms(text: str, protected: list[str]) -> str:
    value = text
    zh_term = re.compile(
        rf"(?:纯净的|均匀的|均匀纯净的|浅色的|深色的|纯色的|纯|浅|深)?"
        rf"(?:{_BACKGROUND_COLORS_ZH})色?"
        rf"[\u4e00-\u9fffA-Za-z-]{{0,6}}"
        rf"(?:背景|背景色|背景颜色|背景板|背景布|背景区域)"
    )
    en_term = re.compile(
        rf"(?:{_BACKGROUND_COLORS_EN})(?:\s+[\w-]+){{0,4}}\s+"
        rf"(?:background|backdrop)\b",
        re.IGNORECASE,
    )

    def stash(match: re.Match[str]) -> str:
        token = f"__GOOHAI_SOURCE_BACKGROUND_{len(protected)}__"
        protected.append(match.group(0))
        return token

    value = zh_term.sub(stash, value)
    value = en_term.sub(stash, value)
    return value


def _restore_protected_background_terms(text: str, protected: list[str]) -> str:
    value = text
    for index, original in enumerate(protected):
        value = value.replace(f"__GOOHAI_SOURCE_BACKGROUND_{index}__", original)
    return value


def _rewrite_background_edit_targets(text: str, protected: list[str]) -> str:
    value = str(text or "")
    zh_action = re.compile(
        r"(?P<head>(?:请\s*)?(?:把|将)\s*[^，。；\n]*?"
        r"(?:背景|背景色|背景颜色|背景板|背景布|背景区域)"
        r"[^，。；\n]*?(?:改为|改成|换成|替换为|替换成|变为|变成|设置为|设为)\s*)"
        r"(?P<target>[^，。；\n]+)"
    )

    def rewrite_zh(match: re.Match[str]) -> str:
        head = _protect_colored_background_terms(match.group("head"), protected)
        return head + "透明背景"

    value = zh_action.sub(rewrite_zh, value)

    en_action = re.compile(
        r"(?P<head>\b(?:change|replace|turn|make|set|switch)\b"
        r"[^,.!?;\n]*?\b(?:background|backdrop)(?:\s+color)?\b"
        r"[^,.!?;\n]*?\b(?:to|into|with)\b\s*)"
        r"(?P<target>[^,.!?;\n]+)",
        re.IGNORECASE,
    )

    def rewrite_en(match: re.Match[str]) -> str:
        head = _protect_colored_background_terms(match.group("head"), protected)
        return head + "a transparent background"

    return en_action.sub(rewrite_en, value)


def _rewrite_direct_background_descriptions(text: str) -> str:
    value = text

    zh_clause = re.compile(
        rf"背景(?:颜色)?\s*(?:是|为|呈|：|:)\s*"
        rf"[^，。；\n]*?(?:{_BACKGROUND_COLORS_ZH})色?"
        rf"[^，。；\n]*?(?=[，。；\n]|$)"
    )
    value = zh_clause.sub("背景为透明", value)

    zh_phrase = re.compile(
        rf"(?:纯净的|均匀的|均匀纯净的|浅色的|深色的|纯色的|纯|浅|深)?"
        rf"(?:{_BACKGROUND_COLORS_ZH})色?"
        rf"[\u4e00-\u9fffA-Za-z-]{{0,6}}"
        rf"(?:背景|背景色|背景颜色|背景板|背景布|背景区域)"
    )
    value = zh_phrase.sub("透明背景", value)

    en_clause = re.compile(
        rf"\b(?:the\s+)?background(?:\s+color)?\s+"
        rf"(?:is|was|becomes|became|changed\s+to|changed\s+into|"
        rf"replaced\s+with|set\s+to)\s+"
        rf"[^,.!?;\n]*?(?:{_BACKGROUND_COLORS_EN})"
        rf"[^,.!?;\n]*?(?=[,.!?;\n]|$)",
        re.IGNORECASE,
    )
    value = en_clause.sub("The background is transparent", value)

    en_phrase = re.compile(
        rf"\b(?:on|against|over|with)\s+(?:a|an|the)\s+"
        rf"(?:[\w-]+\s+){{0,4}}?(?:{_BACKGROUND_COLORS_EN})"
        rf"\s+(?:colored\s+)?(?:background|backdrop)\b",
        re.IGNORECASE,
    )
    value = en_phrase.sub("on a transparent background", value)
    en_simple = re.compile(
        rf"\b(?:{_BACKGROUND_COLORS_EN})(?:\s+[\w-]+){{0,4}}\s+"
        rf"(?:background|backdrop)\b",
        re.IGNORECASE,
    )
    value = en_simple.sub("transparent background", value)
    return value


def rewrite_user_prompt_for_transparency(user_prompt: object, enabled: bool) -> str:
    value = str(user_prompt or "").strip()
    if not enabled or not value:
        return value
    protected: list[str] = []
    value = _rewrite_background_edit_targets(value, protected)
    value = _rewrite_direct_background_descriptions(value)
    return _restore_protected_background_terms(value, protected).strip()


def _tensor_images(value: object) -> list[torch.Tensor]:
    if value is None or not torch.is_tensor(value):
        return []
    if value.numel() == 0 or value.ndim != 4:
        return []
    _, height, width, channels = value.shape
    if height <= 0 or width <= 0 or channels < 3:
        return []
    return [value[index] for index in range(value.shape[0])]


def collect_images(inputs: dict[str, object]) -> list[torch.Tensor]:
    indexed: list[tuple[int, object]] = []
    for name, value in inputs.items():
        match = re.search(r"(\d+)$", str(name))
        normalized_name = str(name).casefold().replace("_", "")
        if match and (normalized_name.startswith("image") or normalized_name.startswith("图像")):
            indexed.append((int(match.group(1)), value))
    images: list[torch.Tensor] = []
    for _, value in sorted(indexed):
        images.extend(_tensor_images(value))
    if len(images) > 10:
        raise ValueError("Qwen image 2.1 提示词优化：图像总数超过 10 张。")
    return images


def _image_data_url(image: torch.Tensor, max_size: int) -> str:
    array = image.detach().cpu().float().clamp(0, 1).numpy()
    array = (array[..., :3] * 255.0 + 0.5).astype(np.uint8)
    pil = Image.fromarray(array, mode="RGB")
    scale = min(1.0, max_size / max(pil.width, pil.height))
    if scale < 1.0:
        pil = pil.resize((max(1, round(pil.width * scale)), max(1, round(pil.height * scale))), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    pil.save(buffer, format="JPEG", quality=95, optimize=False)
    import base64
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def _strip_thinking(text: str) -> str:
    """剥掉推理模型的 thinking 段，只保留最终答案（跨模型通用）。

    覆盖四种输出形态：
      1. ``<think>reasoning</think>answer``   —— 成对标签
      2. ``reasoning</think>answer``          —— 开标签被 chat handler 吞掉
      3. ``<think>reasoning``（无闭标签）      —— 被 max_length 截断，答案未生成 → 返回空
      4. ``answer``（无 thinking）            —— 原样返回

    判据：答案只可能出现在**最后一个** ``</think>`` 之后；没有闭标签但有开标签
    说明思考尚未结束。宁可返回空，也不把思考当提示词。若用
    ``re.sub(r"<think>.*?(?:</think>|$)", ...)`` 必须有开标签才能匹配，形态 2 会漏出思考。
    """
    text = str(text or "")
    if "</think>" in text:
        return text.rsplit("</think>", 1)[-1].strip()
    if "<think>" in text:
        return ""
    return text.strip()


def _tail_is_periodic(
    seq,
    min_period: int = _REPEAT_STOP_MIN_PERIOD,
    max_period: int = _REPEAT_STOP_MAX_PERIOD,
    min_cycles: int = _REPEAT_STOP_MIN_CYCLES,
) -> bool:
    """尾部是否由同一个块重复 min_cycles 次以上（退化循环的特征）。

    seq 可为 token id 列表或字符串，切片比较对两者一致。纯函数，供停止条件与单测共用。
    min_period 挡掉 "yes yes" 这类短巧合，避免误杀正常输出。
    """
    try:
        n = len(seq)
    except TypeError:
        return False
    for period in range(min_period, max_period + 1):
        need = period * min_cycles
        if need > n:
            break
        tail = seq[n - need:]
        block = tail[:period]
        if all(tail[i * period:(i + 1) * period] == block for i in range(1, min_cycles)):
            return True
    return False


def _partial_block_match(seg: list[str], block: list[str]) -> bool:
    """seg 是否为 block 的截断前缀：逐项相等，最后一项允许是 block 对应项的前缀。"""
    if not seg or len(seg) > len(block):
        return False
    for k, item in enumerate(seg):
        if k == len(seg) - 1:
            if not block[k].startswith(item):
                return False
        elif item != block[k]:
            return False
    return True


def _collapse_label_loops(text: str, min_period: int = 3) -> str:
    """折叠逗号分隔标签里的连续重复段（保留一段），消除退化输出的水字。

    只处理 >=3 个标签组成的块；重复块允许最后一次被 max_tokens 截断成前缀片段，
    因为这正是本次报错的形态（完整复读若干次 + 末尾半截）。块后若还有非重复内容
    则不折叠，避免误伤正常提示词里偶然出现的两处相同短语。
    """
    parts = [p.strip() for p in re.split(r",\s*", text) if p.strip()]
    if len(parts) < min_period * 2:
        return text
    changed = True
    while changed:
        changed = False
        n = len(parts)
        for period in range(n // 2, min_period - 1, -1):
            for i in range(0, n - period):
                block = parts[i:i + period]
                j = i + period
                matched = 0
                while j < n:
                    seg = parts[j:j + period]
                    if seg == block:
                        matched += 1
                        j += period
                    elif len(seg) < period and _partial_block_match(seg, block):
                        # 尾部被截断的重复片段（最后标签可能只剩前缀，如 sun/sunlight），同样算重复并丢弃
                        matched += 1
                        j = n
                    else:
                        break
                if j == n and matched >= 1:
                    parts = parts[:i + period]
                    changed = True
                    break
            if changed:
                break
    return ", ".join(parts)


def _stream_text_is_repeating(text: str) -> bool:
    """流式输出是否已进入标签复读：JSON 值里同一段标签块重复 >=2 次。

    只看 rewritten_prompt 值的文本，逗号切分后按周期检测；与停止条件不同，
    这是字符串级，专门给 create_chat_completion 的 stream 迭代用（该 API 不支持 stopping_criteria）。
    """
    value_match = re.search(r'"rewritten_prompt"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)', text or "")
    body = value_match.group(1) if value_match else (text or "")
    parts = [p.strip() for p in re.split(r",\s*", body) if p.strip()]
    n = len(parts)
    if n < 6:
        return False
    # 尾部出现同一块连续重复 >=2 次即判复读（不要求延伸到最后，因流式可能只剩半截）。
    # 块长 >=3 标签，防 "1girl, 1 woman" 这类正常短语误判。
    for period in range(3, n // 2 + 1):
        need = period * 2
        block = parts[n - need:n - period]
        if len(block) != period:
            continue
        if parts[n - period:] == block:
            return True
        if _partial_block_match(parts[n - period:], block):
            return True
    return False


def _rescue_truncated_json(clean: str) -> dict[str, object] | None:
    """模型吃满 token 上限导致 JSON 字符串未闭合时的兜底抢救。

    只接受以 {"rewritten_prompt":" 开头的半截对象，提取未闭合字符串并折叠重复标签；
    拿不到非空 rewritten_prompt 就返回 None（交由调用方照常报错）。
    """
    match = re.search(r'\{\s*"rewritten_prompt"\s*:\s*"', clean)
    if not match:
        return None
    value = clean[match.end():]
    out: list[str] = []
    i = 0
    while i < len(value):
        ch = value[i]
        if ch == "\\" and i + 1 < len(value):
            out.append(value[i:i + 2])
            i += 2
            continue
        if ch == '"':
            break
        out.append(ch)
        i += 1
    raw_value = "".join(out)
    try:
        decoded = json.loads('"' + raw_value + '"')
    except Exception:
        decoded = raw_value
    decoded = _collapse_label_loops(str(decoded)).strip()
    if not decoded:
        return None
    result: dict[str, object] = {"rewritten_prompt": decoded}
    ratio_match = re.search(r'"wh_ratio"\s*:\s*"([^"]*)"', clean)
    if ratio_match:
        result["wh_ratio"] = ratio_match.group(1).strip()
    return result


def _parse_json(text: str) -> dict[str, object]:
    clean = _strip_thinking(text).strip()
    clean = re.sub(r"^```(?:json)?\s*|\s*```$", "", clean, flags=re.IGNORECASE | re.DOTALL).strip()
    try:
        result = json.loads(clean)
    except Exception as exc:
        match = re.search(r"\{.*\}", clean, flags=re.DOTALL)
        if match:
            try:
                result = json.loads(match.group(0))
            except Exception:
                rescued = _rescue_truncated_json(clean)
                if rescued is None:
                    raise ValueError(f"模型没有返回有效 JSON：{clean[:500]}") from exc
                result = rescued
        else:
            rescued = _rescue_truncated_json(clean)
            if rescued is None:
                raise ValueError(f"模型没有返回有效 JSON：{clean[:500]}") from exc
            result = rescued
    if not isinstance(result, dict):
        raise ValueError("模型 JSON 返回值不是对象。")
    return result


def _normalize_result(result: dict[str, object], editing_mode: bool) -> dict[str, object]:
    normalized: dict[str, object] = {
        "rewritten_prompt": str(result.get("rewritten_prompt", "")).strip(),
        "wh_ratio": str(result.get("wh_ratio", "") or "").strip(),
    }
    if editing_mode:
        normalized["ratio_follow"] = str(result.get("ratio_follow", "") or "").strip()
    if not normalized["rewritten_prompt"]:
        raise ValueError("模型返回的 rewritten_prompt 为空。")
    return normalized


_BACKGROUND_COLORS_ZH = (
    "黑|白|灰|红|橙|黄|绿|青|蓝|紫|粉|棕|褐|米|金|银|彩色|多彩|有色"
)
_BACKGROUND_COLORS_EN = (
    "black|white|gray|grey|red|orange|yellow|green|cyan|blue|purple|violet|"
    "pink|brown|beige|gold|silver|colored|colourful|colorful|multicolored|"
    "multi-colored"
)


def _force_transparent_background_text(text: str) -> str:
    value = str(text or "").strip()
    if not value:
        return value

    protected: list[str] = []
    value = _rewrite_background_edit_targets(value, protected)
    value = _rewrite_direct_background_descriptions(value)
    value = _restore_protected_background_terms(value, protected)
    value = _remove_transparent_background_residue(value)
    value = re.sub(r"背景为透明背景", "背景为透明", value)
    value = re.sub(
        r"transparent background with (?:a |an |the )?(?:"
        + _BACKGROUND_COLORS_EN
        + r")\b",
        "transparent background",
        value,
        flags=re.IGNORECASE,
    )
    return value.strip()


_TRANSPARENT_RESIDUE_ZH = (
    "天空|云层|云朵|云彩|积云|白云|乌云|地平线|风景|景色|"
    "墙面|墙壁|地面|地板|桌面|房间|室内|户外|背景板|背景布|"
    "渐变背景|背景渐变"
)
_TRANSPARENT_RESIDUE_EN = (
    "sky|clouds?|cloud layer|cloudscape|horizon|landscape|scenery|"
    "wall|floor|tabletop|table|room|interior|outdoor|backdrop|"
    "background gradient|gradient background"
)


def _remove_transparent_background_residue(text: str) -> str:
    value = str(text or "")
    zh_clause = re.compile(
        rf"(?:^|(?<=[，。；、]))[^，。；\n]*?(?:{_TRANSPARENT_RESIDUE_ZH})"
        rf"[^，。；\n]*(?=[，。；\n]|$)"
    )
    en_clause = re.compile(
        rf"(?:^|(?<=[,.!?;]))[^,.!?;\n]*?(?:\b(?:{_TRANSPARENT_RESIDUE_EN})\b)"
        rf"[^,.!?;\n]*(?=[,.!?;\n]|$)",
        re.IGNORECASE,
    )
    value = zh_clause.sub("", value)
    value = en_clause.sub("", value)
    value = re.sub(r"[ \t]*([，。；、,.!?;])[ \t]*", r"\1", value)
    value = re.sub(r"([，。；、,.!?;])(?:[，。；、,.!?;])+", r"\1", value)
    value = re.sub(r"([,.!?;])(?=\S)", r"\1 ", value)
    value = re.sub(r"[ \t]{2,}", " ", value)
    return value.strip(" ，。；、,.!?;")


def _schema(image_mode: bool) -> dict[str, object]:
    properties: dict[str, object] = {
        "rewritten_prompt": {"type": "string"},
        "wh_ratio": {"type": "string"},
    }
    required = ["rewritten_prompt", "wh_ratio"]
    if image_mode:
        properties["ratio_follow"] = {"type": "string"}
        required.append("ratio_follow")
    return {"type": "object", "properties": properties, "required": required, "additionalProperties": False}


class QwenImageRuntime:
    _lock = threading.RLock()
    _llm = None
    _chat_handler = None
    _signature: tuple[str, str, int] | None = None
    _handler_signature: tuple[str, bool] | None = None

    @classmethod
    def _release_python_cache(cls) -> None:
        gc.collect()
        if model_management is not None:
            try:
                model_management.soft_empty_cache()
            except Exception:
                pass

    @staticmethod
    def _release_cuda_cache() -> None:
        """Release allocator cache before loading the GGUF vision model."""
        try:
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
                ipc_collect = getattr(torch.cuda, "ipc_collect", None)
                if callable(ipc_collect):
                    ipc_collect()
        except Exception:
            pass

    @classmethod
    def _close_locked(cls) -> None:
        llm = cls._llm
        handler = cls._chat_handler
        cls._llm = None
        cls._chat_handler = None
        cls._signature = None
        cls._handler_signature = None

        if llm is not None:
            try:
                llm.close()
            except Exception:
                pass
        elif handler is not None:
            try:
                close = getattr(handler, "close", None)
                if callable(close):
                    close()
            except Exception:
                pass
        cls._release_python_cache()

    @staticmethod
    def _unload_other_comfy_models() -> None:
        if model_management is None:
            return
        loaded_models = getattr(model_management, "current_loaded_models", None)
        if loaded_models is not None and not loaded_models:
            return
        try:
            devices = model_management.get_all_torch_devices()
        except Exception:
            devices = [model_management.get_torch_device()]
        for device in devices:
            try:
                model_management.free_memory(1e30, device)
            except Exception:
                continue

    @staticmethod
    def _memory_snapshot() -> tuple[int, int]:
        if model_management is None:
            return (0, 0)
        try:
            device = model_management.get_torch_device()
            free = int(model_management.get_free_memory(device))
            total = int(model_management.get_total_memory(device))
            return free, total
        except Exception:
            return (0, 0)

    @staticmethod
    def _estimated_model_memory(model_path: str, mmproj_path: str | None) -> int:
        total = 0
        for path in (model_path, mmproj_path):
            if path:
                try:
                    total += os.path.getsize(path)
                except OSError:
                    continue
        return int(total * 1.25)

    @staticmethod
    def _mtmd_use_gpu(model_path: str, mmproj_path: str | None) -> bool:
        """Use GPU vision encoding only when the complete model set fits safely."""
        if llama_cpp is None or not mmproj_path:
            return False
        try:
            if not torch.cuda.is_available():
                return False
            free, _total = torch.cuda.mem_get_info()
        except Exception:
            return False
        required = 0
        for path in (model_path, mmproj_path):
            if path:
                try:
                    required += os.path.getsize(path)
                except OSError:
                    continue
        if required <= 0:
            return False
        return int(free) > int(required * _MMPROJ_VRAM_HEADROOM)

    @classmethod
    def _prepare_unload_mode(
        cls,
        unload_mode: str,
        model_path: str,
        mmproj_path: str | None,
    ) -> None:
        cls._release_cuda_cache()
        requested_signature = (
            os.path.abspath(model_path),
            os.path.abspath(mmproj_path) if mmproj_path else "",
        )
        current_signature = cls._signature[:2] if cls._signature is not None else None
        if cls._llm is not None and current_signature == requested_signature:
            return
        free, _ = cls._memory_snapshot()
        required = cls._estimated_model_memory(model_path, mmproj_path)
        # Even with “保持加载”, clear other ComfyUI models when the requested
        # Qwen model cannot fit. Otherwise llama.cpp may leave layers on CPU.
        should_release_models = unload_mode == UNLOAD_BEFORE_AFTER
        should_release_models = should_release_models or (
            required > 0 and free > 0 and free < required
        )
        if should_release_models:
            cls._unload_other_comfy_models()
            cls._release_cuda_cache()

    @classmethod
    def _ensure(
        cls,
        model_path: str,
        mmproj_path: str | None,
        image_mode: bool,
        context_size: int,
    ):
        if Llama is None:
            raise RuntimeError(f"llama-cpp-python 不可用：{_LLAMA_IMPORT_ERROR}")
        signature = (
            os.path.abspath(model_path),
            os.path.abspath(mmproj_path) if mmproj_path else "",
            int(context_size),
        )
        handler_signature = (
            os.path.abspath(mmproj_path) if mmproj_path else "",
            bool(image_mode),
        )
        with cls._lock:
            if (
                cls._llm is not None
                and cls._signature == signature
                and cls._handler_signature == handler_signature
            ):
                return cls._llm
            cls._close_locked()
            mtmd_use_gpu = cls._mtmd_use_gpu(model_path, mmproj_path)
            if mmproj_path:
                if Qwen35ChatHandler is None:
                    raise RuntimeError("当前 llama-cpp-python 没有 Qwen35ChatHandler。")
                handler = Qwen35ChatHandler(
                    mmproj_path=mmproj_path,
                    use_gpu=mtmd_use_gpu,
                    add_vision_id=image_mode,
                    enable_thinking=False,
                    verbose=False,
                )
            else:
                # 纯文本模式无 mmproj：0.4.3 的 Qwen35ChatHandler 继承多模态
                # MTMDChatHandler，构造函数硬性要求 mmproj；纯文本增强不需要
                # 视觉投影，改用复用同一份 Qwen3.5 原生模板的纯文本 handler，
                # 保持 enable_thinking=False 的关思考配置。
                handler = _make_qwen35_text_handler()
                if handler is None:
                    raise RuntimeError(
                        "纯文本 Qwen3.5 格式化器不可用：当前 llama-cpp-python "
                        "缺少 Jinja2ChatFormatter/Qwen35ChatHandler。"
                    )
            cls._chat_handler = handler
            cls._handler_signature = handler_signature
            try:
                cls._llm = Llama(
                    model_path=model_path,
                    chat_handler=handler,
                    # -1 requests all possible layers on the GPU. This only
                    # works when the installed llama.cpp has a GPU backend.
                    # The mtmd vision encoder is decided separately above.
                    n_gpu_layers=-1,
                    n_ctx=int(context_size),
                    n_batch=2048,
                    n_ubatch=512,
                    verbose=False,
                )
            except Exception:
                cls._close_locked()
                raise
            cls._signature = signature
            return cls._llm

    @classmethod
    def complete(
        cls,
        *,
        model_path: str,
        mmproj_path: str | None,
        system_prompt: str,
        user_prompt: str,
        images: list[torch.Tensor],
        prompt_mode: str,
        seed: int,
        unload: bool = False,
        unload_mode: str | None = None,
        reverse_mode: bool = False,
        output_language: str = "自动",
        original_user_prompt: str = "",
        transparent_background: bool = False,
        format_mode: str = "qwen_json",
        engine=None,
    ) -> dict[str, object]:
        """format_mode='raw' passes model output through verbatim (system-prompt
        driven mode). The default 'qwen_json' path is byte-for-byte unchanged.

        ``engine`` is an optional qwen_engine.QwenEngineHandle. When supplied, the
        shared llama.cpp instance is used instead of loading/unloading this
        class's own singleton; prompt building / parsing below are unchanged.
        """
        using_shared_engine = engine is not None
        if using_shared_engine:
            # Validate up front so a released engine fails before any prompt work.
            engine.ensure_valid()
        vision_mode = bool(images)
        editing_mode = prompt_mode == "I2I"
        if unload_mode is None:
            unload_mode = UNLOAD_AFTER if unload else UNLOAD_KEEP
        with cls._lock:
            started_at = time.perf_counter()
            image_count = len(images)
            if image_count == 0:
                context_size = 8192
                image_max_size = 0
            elif image_count == 1 and reverse_mode:
                context_size = 16384
                image_max_size = 1536
            elif image_count == 1:
                context_size = 8192
                image_max_size = 768
            elif image_count <= 4:
                context_size = 16384
                image_max_size = 512
            else:
                context_size = 32768
                image_max_size = 256
            if using_shared_engine:
                # Shared engine lifecycle is owned by qwen_engine's pool: never
                # run this class's unload/prepare (would close another node's llm).
                llm = engine.llm
            else:
                cls._prepare_unload_mode(unload_mode, model_path, mmproj_path)
                llm = cls._ensure(model_path, mmproj_path, vision_mode, context_size)
            loaded_at = time.perf_counter()
            raw_format = format_mode == "raw"
            if raw_format:
                # The default wrapper injects Qwen-PE-specific `rewritten_prompt`
                # / JSON language locks. In raw mode the connected system prompt
                # owns the output contract, so keep the user text verbatim.
                language_wrapped_prompt = str(user_prompt or "")
            else:
                language_wrapped_prompt = _wrap_user_prompt_for_language(
                    user_prompt,
                    output_language,
                    original_user_prompt,
                    transparent_background=bool(transparent_background),
                    image_count=image_count,
                    reverse_mode=reverse_mode,
                )
            content: list[dict[str, object]] = [{"type": "text", "text": language_wrapped_prompt}]
            for image in images:
                content.append({
                    "type": "image_url",
                    "image_url": {"url": _image_data_url(image, image_max_size)},
                })
            if vision_mode and not raw_format:
                selected = "Chinese" if (reverse_mode and output_language == "自动") else _selected_output_language(output_language, original_user_prompt)
                content.append({"type": "text", "text": _final_language_directive(selected)})
            encoded_at = time.perf_counter()
            messages = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": content if vision_mode else language_wrapped_prompt},
            ]
            try:
                completion_kwargs = {
                    "messages": messages,
                    "seed": int(seed),
                    "temperature": 0.3,
                    "top_p": 0.9,
                    "top_k": 30,
                    "min_p": 0.05,
                    "max_tokens": DEFAULT_MAX_OUTPUT_TOKENS,
                    "reasoning_budget": 0,
                    # 轻度抑制退化循环：对已出现 token 施加轻微惩罚，不改变正常输出质量
                    "repeat_penalty": 1.08,
                }
                attempts = 1
                result = _chat_completion_with_interrupt(llm, completion_kwargs)
                _raise_if_processing_interrupted()
                text = result["choices"][0]["message"]["content"]
                if raw_format:
                    # 原样透传：不解析 JSON、不触发 JSON schema 重试。
                    # 仅剥掉 think 块与代码围栏，避免把包装符号送给下游。
                    raw_text = _strip_thinking(text).strip()
                    raw_text = re.sub(
                        r"^```(?:json|text|markdown)?\s*|\s*```$",
                        "",
                        raw_text,
                        flags=re.IGNORECASE | re.DOTALL,
                    ).strip()
                    parsed = {"rewritten_prompt": raw_text, "raw_text": raw_text}
                else:
                    try:
                        parsed = _normalize_result(_parse_json(text), editing_mode)
                    except ValueError:
                        attempts += 1
                        cls._clear_state_locked(llm)
                        completion_kwargs["reasoning_budget"] = 0
                        completion_kwargs["response_format"] = {
                            "type": "json_object",
                            "schema": _schema(editing_mode),
                        }
                        # 重试提高随机性打散重复循环（首轮 0.3 太容易陷入标签复读）
                        completion_kwargs["temperature"] = 0.7
                        completion_kwargs["repeat_penalty"] = 1.12
                        completion_kwargs["max_tokens"] = DEFAULT_MAX_OUTPUT_TOKENS
                        retry = _chat_completion_with_interrupt(llm, completion_kwargs)
                        _raise_if_processing_interrupted()
                        text = retry["choices"][0]["message"]["content"]
                        parsed = _normalize_result(_parse_json(text), editing_mode)
                        result = retry
                completed_at = time.perf_counter()
                usage = result.get("usage", {}) if isinstance(result, dict) else {}
                print(
                    "[HXD Qwen] "
                    f"load={loaded_at - started_at:.2f}s, "
                    f"image={encoded_at - loaded_at:.2f}s, "
                    f"infer={completed_at - encoded_at:.2f}s, "
                    f"total={completed_at - started_at:.2f}s, images={len(images)}, "
                    f"attempts={attempts}, output_chars={len(text or '')}, "
                    f"prompt_tokens={usage.get('prompt_tokens', '?')}, "
                    f"completion_tokens={usage.get('completion_tokens', '?')}",
                    flush=True,
                )
            finally:
                cls._clear_state_locked(llm)
                # A shared engine must never be unloaded here: the pool owns it
                # and other nodes may still be using it. Only the explicit
                # unload node / global /free hook may release it.
                if not using_shared_engine:
                    should_unload = unload_mode in {UNLOAD_AFTER, UNLOAD_BEFORE_AFTER}
                    if unload_mode == UNLOAD_AUTO:
                        free, total = cls._memory_snapshot()
                        should_unload = bool(total and free * 2 < total)
                    if should_unload:
                        cls._close_locked()
            return parsed

    @staticmethod
    def _clear_state_locked(llm) -> None:
        try:
            if hasattr(llm, "n_tokens"):
                llm.n_tokens = 0
        except Exception:
            pass
        ctx = getattr(llm, "_ctx", None)
        if ctx is not None:
            for name, args in (("kv_cache_clear", ()), ("memory_clear", (True,))):
                fn = getattr(ctx, name, None)
                if callable(fn):
                    try:
                        fn(*args)
                        break
                    except Exception:
                        continue

    @classmethod
    def close(cls) -> None:
        with cls._lock:
            cls._close_locked()


def _install_comfy_unload_hook() -> None:
    if model_management is None or getattr(model_management, "_hxd_qwen_unload_hook", False):
        return
    original = getattr(model_management, "unload_all_models", None)
    if original is None:
        return

    def wrapped(*args, **kwargs):
        QwenImageRuntime.close()
        # 同步释放 qwen_engine 共享池（若该模块已加载）。延迟 import 避免
        # 导入环；try/except 保证 /free 即使池不可用也照常卸载核心模型。
        try:
            from .. import qwen_engine as _qe
            _qe.release_all()
        except Exception:
            pass
        return original(*args, **kwargs)

    model_management.unload_all_models = wrapped
    model_management._hxd_qwen_unload_hook = True


_install_comfy_unload_hook()


def append_transparency(prompt: str, enabled: bool) -> str:
    if not enabled:
        return prompt
    text = str(prompt or "").strip()
    prefix = TRANSPARENT_PREFIX.strip()
    suffix = TRANSPARENT_SUFFIX.strip()
    while text.startswith(prefix):
        text = text[len(prefix):].lstrip()
    while text.endswith(suffix):
        text = text[:-len(suffix)].rstrip()
    text = _force_transparent_background_text(text)
    if text and text[-1] not in ".。!?！？;；":
        text += "."
    return f"{TRANSPARENT_PREFIX}{text}{TRANSPARENT_SUFFIX}"


def prompt_text_from_result(result: dict[str, object], transparency: bool) -> str:
    prompt = str(result.get("rewritten_prompt", "")).strip()
    if not prompt:
        raise ValueError("模型返回的 rewritten_prompt 为空。")
    return append_transparency(prompt, transparency)


def json_text_from_result(result: dict[str, object], transparency: bool = False) -> str:
    output = dict(result)
    output["rewritten_prompt"] = append_transparency(
        str(output.get("rewritten_prompt", "")),
        transparency,
    )
    return json.dumps(output, ensure_ascii=False, separators=(",", ":"))


def reverse_prompt_instruction(transparent_background: bool = False) -> str:
    instruction = (
        "The user instruction is empty. Use the reverse-prompting mode rules above. "
        "Inspect every supplied input image and write the final detailed Qwen Image 2.1 "
        "generation prompt directly, preserving the reference subject, composition, "
        "viewpoint, lighting, materials, atmosphere, readable text, and polished finish. "
        "Do not mention the analysis process or return a caption."
    )
    if transparent_background:
        instruction += (
            " Ignore the reference image's opaque or colored background and do not describe "
            "sky, clouds, cloud layers, scenery, walls, floors, rooms, landscapes, or any "
            "other environmental background. The final output must use only a fully "
            "transparent background. FINAL RULE: 最终输出透明背景，不要出现任何与透明背景 "
            "矛盾的背景描述。"
        )
    return instruction
