"""Qwen Image 2.1 prompt optimizer (HXD port).

Self-contained port of Goohaitools-comfyui's prompt optimizer node.
Source: nodes/"Qwen image 2.1 提示词优化.py" + resources/qwen_image_runtime.py
Original license: GPL-3.0 (preserved; this is a derivative work).
Changes: HXD namespace (routes/node id/category/private flags), default model
choices pinned to the local Qwen-Image-2.1-PE GGUFs.
Algorithms and system prompts are verbatim from the original.
"""

from __future__ import annotations

import asyncio
import importlib.metadata
import importlib.util
import json
import platform
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import folder_paths
from aiohttp import web
from server import PromptServer

_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))


def _ensure_llm_folder_registry() -> None:
    """Match llama-cpp's LLM registry, while remaining usable without that node."""
    registry = getattr(folder_paths, "folder_names_and_paths", {})
    if "LLM" not in registry:
        roots = [
            str(Path(folder_paths.models_dir) / "LLM"),
            str(Path(folder_paths.models_dir) / "llm"),
        ]
        folder_paths.folder_names_and_paths["LLM"] = (roots, {".gguf"})
    else:
        roots, extensions = registry["LLM"]
        roots = list(roots)
        extensions = set(extensions)
        for root in (
            str(Path(folder_paths.models_dir) / "LLM"),
            str(Path(folder_paths.models_dir) / "llm"),
        ):
            if root not in roots:
                roots.append(root)
        extensions.add(".gguf")
        folder_paths.folder_names_and_paths["LLM"] = (roots, extensions)


_ensure_llm_folder_registry()

_LLAMA_CPP_MIN_VERSION = (0, 3, 48)
_LLAMA_CPP_VERIFIED_VERSION = "0.4.3"
_LLAMA_CPP_RELEASES_URL = "https://github.com/JamePeng/llama-cpp-python/releases"
_LLAMA_CPP_API_URL = "https://api.github.com/repos/JamePeng/llama-cpp-python/releases?per_page=100"
_LLAMA_CPP_WHEEL_PREFIX = "https://github.com/JamePeng/llama-cpp-python/releases/download/"
_LLAMA_CPP_INSTALL_LOCK = asyncio.Lock()
_RELEASES_CACHE_TTL = 6 * 3600
_RELEASES_CACHE: dict[str, object] = {"at": 0.0, "data": None}
_HISTORY_REL_PATH = "hxd/llama_wheel_history.json"
_HISTORY_MAX = 5


def _version_tuple(value: str) -> tuple[int, int, int]:
    match = re.match(r"\s*(\d+)\.(\d+)\.(\d+)", str(value or ""))
    return tuple(map(int, match.groups())) if match else (0, 0, 0)


def _version_from_tag(tag: str) -> str:
    match = re.search(r"(\d+\.\d+\.\d+)", str(tag or ""))
    return match.group(1) if match else ""


def _fetch_llama_releases() -> list[dict[str, object]]:
    now = time.monotonic()
    cached = _RELEASES_CACHE.get("data")
    if isinstance(cached, list) and now - float(_RELEASES_CACHE.get("at") or 0) < _RELEASES_CACHE_TTL:
        return cached
    request = urllib.request.Request(
        _LLAMA_CPP_API_URL,
        headers={"Accept": "application/vnd.github+json", "User-Agent": "HXD-ComfyUI"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        releases = json.load(response)
    if isinstance(releases, list):
        _RELEASES_CACHE["at"] = now
        _RELEASES_CACHE["data"] = releases
        return releases
    raise RuntimeError("llama-cpp-python 发布列表格式异常。")


def _history_path() -> Path:
    getter = getattr(folder_paths, "get_user_directory", None)
    if callable(getter):
        try:
            return Path(getter()) / _HISTORY_REL_PATH
        except Exception:
            pass
    return Path(folder_paths.models_dir).parent / "user" / _HISTORY_REL_PATH


def _wheel_cache_dir() -> Path:
    return Path(folder_paths.models_dir) / "llama.cpp" / "wheels"


def _download_wheel(url: str, dest: Path) -> Path:
    if dest.is_file() and dest.stat().st_size > 0:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "HXD-ComfyUI"})
    with urllib.request.urlopen(request, timeout=600) as response, tmp.open("wb") as out:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
    if tmp.stat().st_size <= 0:
        tmp.unlink(missing_ok=True)
        raise RuntimeError("下载的 wheel 文件为空。")
    tmp.replace(dest)
    return dest


def _ensure_wheel_local(url: str, name: str) -> str:
    """Keep a local copy of every wheel we install so any future switch is offline-capable."""
    if not url or not name:
        return ""
    try:
        return str(_download_wheel(url, _wheel_cache_dir() / name))
    except Exception:
        return ""


def _read_wheel_history() -> list[dict[str, str]]:
    try:
        raw = json.loads(_history_path().read_text(encoding="utf-8"))
        items = raw.get("history", []) if isinstance(raw, dict) else []
        return [
            item for item in items
            if isinstance(item, dict) and item.get("url") and item.get("version")
        ]
    except Exception:
        return []


def _write_wheel_history(items: list[dict[str, str]]) -> None:
    path = _history_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"history": items[-_HISTORY_MAX:]}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _record_current_wheel() -> None:
    try:
        installed_version = importlib.metadata.version("llama-cpp-python")
    except importlib.metadata.PackageNotFoundError:
        return
    target = _llama_install_target()
    if not target.get("supported"):
        return
    try:
        url, name, _tag = _pick_llama_wheel(_fetch_llama_releases(), target, installed_version)
    except Exception:
        return
    if not url:
        return
    entry = {
        "version": installed_version,
        "wheel": name,
        "url": url,
        "recorded_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    local = _ensure_wheel_local(url, name)
    if local:
        entry["local_wheel"] = local
    items = _read_wheel_history()
    items.append(entry)
    _write_wheel_history(items)


def _llama_install_target() -> dict[str, str | bool]:
    system = platform.system()
    machine = platform.machine().casefold()
    python_tag = f"cp{sys.version_info.major}{sys.version_info.minor}"
    result: dict[str, str | bool] = {
        "supported": False,
        "system": system,
        "machine": platform.machine(),
        "python_tag": python_tag,
        "release_url": _LLAMA_CPP_RELEASES_URL,
    }
    if system == "Darwin" and machine in {"arm64", "aarch64"}:
        result.update({
            "supported": True,
            "backend": "metal",
            "tag_marker": "-metal-macos-",
            "wheel_suffix": f"-{python_tag}-{python_tag}-macosx_11_0_arm64.whl",
        })
        return result
    if system == "Windows" and machine in {"amd64", "x86_64"}:
        os_marker, wheel_platform = "-win-", "win_amd64"
    elif system == "Linux" and machine in {"amd64", "x86_64"}:
        os_marker, wheel_platform = "-linux-", "linux_x86_64"
    else:
        result["reason"] = "当前系统或 CPU 架构没有可自动选择的官方 wheel。"
        return result
    try:
        import torch
        cuda_version = str(torch.version.cuda or "")
    except Exception:
        cuda_version = ""
    cuda_match = re.match(r"(\d+)\.(\d+)", cuda_version)
    if not cuda_match:
        result["reason"] = "未检测到 PyTorch CUDA 环境，无法安全选择 GPU wheel。"
        return result
    backend = f"cu{cuda_match.group(1)}{cuda_match.group(2)}"
    result.update({
        "supported": True,
        "backend": backend,
        "cuda": cuda_version,
        "tag_marker": f"-{backend}{os_marker}",
        "wheel_suffix": f"-{python_tag}-{python_tag}-{wheel_platform}.whl",
    })
    return result


def _llama_dependency_status() -> dict[str, object]:
    target = _llama_install_target()
    try:
        installed_version = importlib.metadata.version("llama-cpp-python")
    except importlib.metadata.PackageNotFoundError:
        installed_version = ""
    reasons: list[str] = []
    if not installed_version:
        reasons.append("当前未安装 llama-cpp-python")
    elif _version_tuple(installed_version) < _LLAMA_CPP_MIN_VERSION:
        reasons.append(f"当前 llama-cpp-python 版本：{installed_version}")
    if importlib.util.find_spec("diskcache") is None:
        reasons.append("缺少运行依赖：diskcache")
    status: dict[str, object] = {
        **target,
        "installed_version": installed_version or None,
        "needs_install": bool(reasons),
        "reason": "；".join(reasons) or "依赖可用",
        "minimum_version": "0.3.48",
        "verified_version": _LLAMA_CPP_VERIFIED_VERSION,
        "latest_version": None,
        "upgrade_available": False,
        "rollback_version": None,
        "rollback_local": False,
    }
    try:
        latest_version, latest_url, _latest_wheel = _latest_llama_wheel(target)
        status["latest_version"] = latest_version
        status["upgrade_available"] = bool(
            installed_version
            and latest_version
            and latest_url
            and _version_tuple(latest_version) > _version_tuple(installed_version)
        )
    except Exception:
        pass
    history = _read_wheel_history()
    if history:
        rollback = history[-1]
        if str(rollback.get("version") or "") != installed_version:
            status["rollback_version"] = rollback.get("version")
            local = str(rollback.get("local_wheel") or "")
            status["rollback_local"] = bool(local and Path(local).is_file())
    return status


def _pick_llama_wheel(
    releases: list[dict[str, object]],
    target: dict[str, object],
    wanted_version: str | None = None,
) -> tuple[str, str, str]:
    marker = str(target["tag_marker"]).casefold()
    suffix = str(target["wheel_suffix"]).casefold()
    wanted = _version_tuple(wanted_version) if wanted_version else None
    for release in releases:
        if release.get("draft") or release.get("prerelease"):
            continue
        tag = str(release.get("tag_name", ""))
        if marker not in tag.casefold():
            continue
        if wanted is not None and _version_tuple(_version_from_tag(tag)) != wanted:
            continue
        for asset in release.get("assets", []):
            name = str(asset.get("name", ""))
            url = str(asset.get("browser_download_url", ""))
            if name.casefold().endswith(suffix) and url.startswith(_LLAMA_CPP_WHEEL_PREFIX):
                return url, name, tag
    return "", "", ""


def _find_llama_wheel(target: dict[str, object]) -> tuple[str, str]:
    url, name, _tag = _pick_llama_wheel(_fetch_llama_releases(), target)
    if not url:
        raise RuntimeError("官方发布页没有找到与当前系统、Python 和 CUDA 完全匹配的 wheel。")
    return url, name


def _latest_llama_wheel(target: dict[str, object]) -> tuple[str, str, str]:
    url, name, tag = _pick_llama_wheel(_fetch_llama_releases(), target)
    return _version_from_tag(tag), url, name


def _install_llama_wheel(wheel_source: str, wheel_name: str) -> dict[str, object]:
    command = [
        sys.executable,
        "-m",
        "pip",
        "install",
        "--upgrade",
        "--force-reinstall",
        "--no-deps",
        "--disable-pip-version-check",
        "--no-input",
        "diskcache",
        wheel_source,
    ]
    completed = subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=900,
        check=False,
    )
    output = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part.strip())
    if completed.returncode != 0:
        raise RuntimeError(f"pip 安装失败（退出码 {completed.returncode}）：\n{output[-4000:]}")
    return {
        "success": True,
        "wheel": wheel_name,
        "message": "llama-cpp-python 安装完成。请完全重启 ComfyUI 后再使用该节点。",
    }


def _install_llama_cpp() -> dict[str, object]:
    target = _llama_install_target()
    if not target.get("supported"):
        raise RuntimeError(str(target.get("reason") or "当前环境不支持自动安装。"))
    wheel_url, wheel_name = _find_llama_wheel(target)
    current = _llama_dependency_status()
    if current.get("upgrade_available"):
        _record_current_wheel()
    local = _ensure_wheel_local(wheel_url, wheel_name)
    return _install_llama_wheel(local or wheel_url, wheel_name)


def _rollback_llama_cpp() -> dict[str, object]:
    history = _read_wheel_history()
    if not history:
        raise RuntimeError("没有可回退的历史版本记录。")
    last = history[-1]
    local = str(last.get("local_wheel") or "")
    use_local = bool(local and Path(local).is_file())
    source = local if use_local else str(last["url"])
    result = _install_llama_wheel(
        source,
        str(last.get("wheel") or Path(source).name),
    )
    result["source"] = "local" if use_local else "remote"
    items = _read_wheel_history()
    if items and items[-1].get("url") == last["url"]:
        items.pop()
        _write_wheel_history(items)
    result["message"] = (
        f"已回退到 llama-cpp-python {last['version']}"
        + ("（本地 wheel）" if use_local else "（在线下载）")
        + "。请完全重启 ComfyUI 后再使用该节点。"
    )
    return result


@PromptServer.instance.routes.get("/hxd/api/qwen_prompt/llama_status")
async def qwen_image_llama_status(_request):
    return web.json_response(_llama_dependency_status())


@PromptServer.instance.routes.post("/hxd/api/qwen_prompt/install_llama")
async def qwen_image_install_llama(request):
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if payload.get("confirm") is not True:
        return web.json_response({"success": False, "message": "安装请求缺少用户确认。"}, status=400)
    if _LLAMA_CPP_INSTALL_LOCK.locked():
        return web.json_response({"success": False, "message": "安装任务正在运行。"}, status=409)
    async with _LLAMA_CPP_INSTALL_LOCK:
        try:
            result = await asyncio.to_thread(_install_llama_cpp)
            return web.json_response(result)
        except Exception as error:
            return web.json_response({
                "success": False,
                "message": str(error),
                "release_url": _LLAMA_CPP_RELEASES_URL,
            }, status=500)


@PromptServer.instance.routes.post("/hxd/api/qwen_prompt/rollback_llama")
async def qwen_image_rollback_llama(request):
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if payload.get("confirm") is not True:
        return web.json_response({"success": False, "message": "回退请求缺少用户确认。"}, status=400)
    if _LLAMA_CPP_INSTALL_LOCK.locked():
        return web.json_response({"success": False, "message": "安装任务正在运行。"}, status=409)
    async with _LLAMA_CPP_INSTALL_LOCK:
        try:
            result = await asyncio.to_thread(_rollback_llama_cpp)
            return web.json_response(result)
        except Exception as error:
            return web.json_response({
                "success": False,
                "message": str(error),
                "release_url": _LLAMA_CPP_RELEASES_URL,
            }, status=500)

from .qwen_resources.qwen_runtime import (
    I2I_SYSTEM_PROMPT,
    REVERSE_SYSTEM_PROMPT,
    T2I_SYSTEM_PROMPT,
    QwenImageRuntime,
    append_transparency,
    collect_images,
    prompt_text_from_result,
    json_text_from_result,
    reverse_prompt_instruction,
    rewrite_user_prompt_for_transparency,
    _rewrite_language_rules,
)


def _models_dir() -> str:
    return str(Path(folder_paths.models_dir))


def _all_choices() -> tuple[list[str], list[str]]:
    all_llms = folder_paths.get_filename_list("LLM")
    return (
        [name for name in all_llms if "mmproj" not in name.casefold()],
        [name for name in all_llms if "mmproj" in name.casefold()],
    )


def _default_choice(choices: list[str], wanted: str) -> str:
    """Pin the default to the local GGUF when present; degrade gracefully otherwise."""
    return wanted if wanted in choices else choices[0]


T2I_DEFAULT = "Qwen-Image-2.1-PE\\qwen3.5_9b_qwen_image_2.1_pe_t2i_heretic.mtp.Q4_K_M.gguf"
I2I_DEFAULT = "Qwen-Image-2.1-PE\\qwen3.5_9b_qwen_image_2.1_pe_i2i_heretic.mtp.Q4_K_M.gguf"
MMPROJ_DEFAULT = "Qwen-Image-2.1-PE\\qwen3.5_9b_qwen_image_2.1_pe_i2i.mmproj.bf16.gguf"


def _resolve(display: str, mmproj: bool) -> str:
    path = folder_paths.get_full_path("LLM", display)
    if path is None:
        raise ValueError(f"找不到所选模型：{display}")
    is_mmproj = "mmproj" in Path(display).name.casefold()
    if is_mmproj != bool(mmproj):
        raise ValueError(f"模型类型不匹配：{display}")
    return path


class QwenPromptOptimizer:
    @classmethod
    def INPUT_TYPES(cls):
        t2i, mmproj = _all_choices()
        if not t2i:
            t2i = ["未找到 GGUF 模型"]
        if not mmproj:
            mmproj = ["未找到 mmproj GGUF 模型"]
        return {
            "required": {
                "用户提示词": ("STRING", {"default": "", "multiline": True, "dynamicPrompts": False}),
                "文生图模型": (t2i, {"default": _default_choice(t2i, T2I_DEFAULT)}),
                "图生图模型": (t2i, {"default": _default_choice(t2i, I2I_DEFAULT)}),
                "视觉模型": (mmproj, {"default": _default_choice(mmproj, MMPROJ_DEFAULT)}),
                "输出语言": (["自动", "中文", "English"], {"default": "自动"}),
                "透明背景": ("BOOLEAN", {"default": False}),
                "种子值": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFF}),
                "种子模式": (["固定", "随机"], {"default": "固定"}),
                "卸载模型": (["自动", "保持加载", "运行后自动卸载", "运行前后自动卸载"], {"default": "自动"}),
            },
            "optional": {
                **{f"图像_{index:02d}": ("IMAGE",) for index in range(1, 11)},
                "自定义skill": ("STRING", {
                    "forceInput": True,
                    "tooltip": "连接自定义 skill 或一句简单要求作为系统提示词；未连接或文本为空时使用内置系统提示词。输出格式由节点自动处理，输出语言和透明背景仍由节点控制。",
                }),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "hxd_bypass": ("BOOLEAN", {"default": False}),
            },
        }

    RETURN_TYPES = ("STRING", "STRING", "BOOLEAN")
    RETURN_NAMES = ("prompt", "json", "是否反推")
    FUNCTION = "optimize"
    CATEGORY = "⚙️ HXD/📝 Prompt"

    @classmethod
    def IS_CHANGED(cls, 种子值=0, **kwargs):
        # 种子值若接了上游连线，1.59 在 IS_CHANGED 阶段传 None
        # （get_input_data 无 execution_list → mark_missing），int(None) 抛
        # TypeError → IsChangedCache 写 NaN → 全图缓存永久失效。返回稳定哨兵。
        try:
            return max(0, min(0xFFFFFFFF, int(种子值)))
        except (TypeError, ValueError):
            return 0

    def optimize(
        self,
        用户提示词,
        文生图模型,
        图生图模型,
        视觉模型,
        输出语言,
        透明背景,
        种子值,
        种子模式="固定",
        卸载模型="自动",
        unique_id=None,
        自定义skill=None,
        hxd_bypass=False,
        **kwargs,
    ):
        if hxd_bypass:
            user_prompt = "" if 用户提示词 is None else str(用户提示词)
            return (user_prompt, user_prompt, False)

        if isinstance(卸载模型, bool):
            卸载模型 = "运行后自动卸载" if 卸载模型 else "保持加载"
        images = collect_images(kwargs)
        has_images = bool(images)
        reverse_mode = has_images and not str(用户提示词 or "").strip()
        if reverse_mode:
            model_display = 文生图模型
            base_system = REVERSE_SYSTEM_PROMPT
            prompt_input = reverse_prompt_instruction(bool(透明背景))
        elif has_images:
            model_display = 图生图模型
            base_system = I2I_SYSTEM_PROMPT
            prompt_input = str(用户提示词 or "").strip()
        else:
            model_display = 文生图模型
            base_system = T2I_SYSTEM_PROMPT
            prompt_input = str(用户提示词 or "").strip()

        if 透明背景 and not reverse_mode:
            prompt_input = rewrite_user_prompt_for_transparency(用户提示词, True)

        custom_system = str(自定义skill or "")
        normalized_skill = " ".join(custom_system.lstrip("\ufeff").split())
        if normalized_skill and normalized_skill != " ".join(base_system.split()):
            base_system = (
                "Optimize the image prompt using these requirements:\n\n"
                + custom_system
                + "\n\nNODE OUTPUT CONTRACT (overrides conflicting format instructions): "
                'Return only JSON: {"rewritten_prompt":"complete final image prompt",'
                '"wh_ratio":"requested width:height ratio or empty string"'
                + (',"ratio_follow":"canvas image tag, e.g. <image1>, or empty string"'
                   if has_images and not reverse_mode else "")
                + "}. rewritten_prompt must be non-empty. No analysis or Markdown fences. "
                + ("ratio_follow is the exact tag of the supplied canvas image, such as "
                   "<image1>, whose aspect ratio should be followed when no explicit ratio "
                   "is requested. Never fill both wh_ratio and ratio_follow; leave "
                   "ratio_follow empty if wh_ratio is specified or no canvas image applies. "
                   if has_images and not reverse_mode else "")
                + "Put all requested content inside rewritten_prompt."
            )
        system_prompt = _rewrite_language_rules(
            base_system,
            输出语言,
            str(用户提示词 or ""),
            transparent_background=bool(透明背景),
            reverse_mode=reverse_mode,
        )
        model_path = _resolve(model_display, mmproj=False)
        mmproj_path = _resolve(视觉模型, mmproj=True)

        seed = max(0, min(0xFFFFFFFF, int(种子值)))

        result = QwenImageRuntime.complete(
            model_path=model_path,
            mmproj_path=mmproj_path,
            system_prompt=system_prompt,
            user_prompt=prompt_input,
            images=images,
            prompt_mode="I2I" if (has_images and not reverse_mode) else "T2I",
            seed=seed,
            unload_mode=卸载模型,
            reverse_mode=reverse_mode,
            output_language=输出语言,
            original_user_prompt=str(用户提示词 or ""),
            transparent_background=bool(透明背景),
        )
        return {
            "ui": {"seed": [seed]},
            "result": (
                prompt_text_from_result(result, bool(透明背景)),
                json_text_from_result(result, bool(透明背景)),
                reverse_mode,
            ),
        }


# 旧版 QwenPromptOptimizer 不再注册；共用 helper 与 H_QwenPromptOptimizer 继续提供。
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
