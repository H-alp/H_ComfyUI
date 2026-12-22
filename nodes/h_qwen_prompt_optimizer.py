"""H_QwenPromptOptimizer — system-prompt-driven image prompt optimizer (HXD).

Derivative of QwenPromptOptimizer (GPL-3.0), original node untouched. Adds:
1. ``系统提示词`` (STRING) — connect the system-prompt library so each model/recipe
   keeps its own output format. The text becomes the whole system message; the
   Qwen-only ``NODE OUTPUT CONTRACT`` is not injected in follow mode.
2. ``输出契约`` — ``跟随系统提示词`` (raw output) or ``Qwen JSON 兼容`` (original behavior).
3. ``CLIP 模型`` (optional) — when connected the built-in GGUF engine is bypassed
   and the core CLIP path is used (tokenize→generate→decode). Wire a core CLIPLoader
   (qwen_image/flux3/moss_image) to run official Qwen3.5-9B PE safetensors.
   The two engines are mutually exclusive: one branch per run, never two 9B models.

Model selectors list every GGUF in models/LLM, so any GGUF can be swapped in.
"""

from __future__ import annotations

import json
import os
import re

from .qwen_prompt_optimizer import (
    I2I_DEFAULT,
    MMPROJ_DEFAULT,
    T2I_DEFAULT,
    _all_choices,
    _default_choice,
    _resolve,
)
from .h_box_reverse_prompt import _find_mmproj
from .qwen_resources.qwen_runtime import (
    I2I_SYSTEM_PROMPT,
    REVERSE_SYSTEM_PROMPT,
    T2I_SYSTEM_PROMPT,
    QwenImageRuntime,
    _rewrite_language_rules,
    _strip_thinking,
    collect_images,
    json_text_from_result,
    prompt_text_from_result,
    reverse_prompt_instruction,
    rewrite_user_prompt_for_transparency,
)

CONTRACT_FOLLOW = "跟随系统提示词"
CONTRACT_QWEN = "Qwen JSON 兼容"
MMPROJ_AUTO = "自动匹配（按主模型）"


def _auto_mmproj(model_path: str | None) -> str | None:
    """Resolve the mmproj for the auto option.

    H_Box's strict prefix matcher fails on Qwen-Image-2.1-PE because the LLM is
    named ``..._pe_t2i_*`` while its sole projector is ``..._pe_i2i.mmproj.*`` —
    the family names diverge at t2i/i2i. Fall back to the folder's only mmproj
    in that case (the original node pairs t2i LLM with the very same i2i
    projector by default). Never guess when several projectors coexist: return
    None so the caller asks the user to pick one explicitly.
    """
    if not model_path:
        return None
    strict = _find_mmproj(model_path)
    if strict:
        return strict
    folder = os.path.dirname(os.path.abspath(model_path))
    try:
        candidates = [
            os.path.join(folder, name)
            for name in os.listdir(folder)
            if "mmproj" in name.lower() and name.lower().endswith(".gguf")
        ]
    except OSError:
        return None
    return candidates[0] if len(candidates) == 1 else None

_FORMAT_DIRECTIVE = (
    "Follow the SYSTEM prompt's output format exactly. Return only the requested "
    "output; do not add analysis, explanations, or Markdown fences unless the "
    "SYSTEM prompt explicitly asks for them."
)


def _raw_output_language(language: str, user_prompt: str, reverse_mode: bool) -> str:
    """Resolve the selector without importing a private runtime helper."""
    if language == "中文":
        return "Chinese"
    if language == "English":
        return "English"
    if reverse_mode:
        return "Chinese"
    return "Chinese" if re.search(r"[\u3400-\u9fff]", str(user_prompt or "")) else "English"


def _raw_system_suffix(
    language: str,
    transparent_background: bool,
    reverse_mode: bool,
    user_prompt: str,
) -> str:
    """Minimal, format-agnostic addendum for raw (system-prompt-driven) mode.

    Deliberately avoids ``rewritten_prompt`` / ``Output JSON only`` wording —
    those belong to the Qwen PE output contract and would corrupt other formats.
    """
    parts: list[str] = []
    if language != "自动" or reverse_mode:
        selected = _raw_output_language(language, user_prompt, reverse_mode)
        parts.append(
            f"Write all descriptive prose in {selected}. Keep exact text that must "
            "appear inside the image in its required original script."
        )
    if transparent_background:
        parts.append(
            "The described image has a fully transparent background. Do not describe "
            "or invent any opaque scene background, including sky, walls, floors, "
            "rooms, landscapes, or gradients."
        )
    return "\n\n" + "\n".join(parts) if parts else ""


def _raw_user_instruction(reverse_mode: bool, transparent_background: bool) -> str:
    if reverse_mode:
        text = (
            "The user instruction is empty. Inspect every supplied image carefully "
            "and describe the visible subject, composition, viewpoint, lighting, "
            "materials, atmosphere and genuine scene text faithfully."
        )
    else:
        text = "Rewrite the user's request according to the SYSTEM prompt."
    if transparent_background:
        text += " The output must describe a fully transparent background only."
    return text + "\n\n" + _FORMAT_DIRECTIVE


def _follow_output(raw_text: str) -> tuple[str, str]:
    """Return (prompt, json) verbatim in follow mode — no Qwen wrapper, no prefix."""
    text = str(raw_text or "").strip()
    try:
        parsed = json.loads(text)
    except Exception:
        parsed = None
    json_out = (
        json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
        if isinstance(parsed, dict)
        else text
    )
    return text, json_out


def _clip_text(clip, system_prompt, prompt_input, images, seed, max_length=4096):
    """Run the core CLIP text-generation path (same as core ``Generate Text``).

    Uses only the stable public CLIP API: ``tokenize`` / ``generate`` / ``decode``.
    No core-internal symbols are imported, so upstream drift cannot break import.
    No model state is carried between runs — each call is a single, independent
    turn, which matches how this node is used (one prompt in, one prompt out).
    """
    if clip is None:
        raise ValueError("CLIP 模型未连接。")
    # Core Generate Text feeds each image as [1,H,W,C] (batch dim kept):
    #   images = [batch[i:i+1] for batch in ... for i in range(batch.shape[0])]
    # collect_images() returns [H,W,C] for the GGUF/llama.cpp path, so restore
    # the batch dim here for the CLIP path. qwen_vl.process_qwen2vl_images
    # unpacks images.shape into 4 values and fails on 3-D tensors.
    clip_images = []
    for img in (images or []):
        if not hasattr(img, "ndim"):
            continue
        clip_images.append(img.unsqueeze(0) if img.ndim == 3 else img)
    tokens = clip.tokenize(
        prompt_input,
        system_prompt=str(system_prompt or ""),
        images=clip_images,
        skip_template=False,
        min_length=1,
        thinking=False,
    )
    generated = clip.generate(
        tokens,
        do_sample=False,
        max_length=max(1, min(32768, int(max_length))),
        temperature=1.0,
        top_k=50,
        top_p=1.0,
        min_p=0.0,
        repetition_penalty=1.0,
        seed=seed,
        mtp=False,
    )
    raw = clip.decode(generated)
    # 与 GGUF 链共用同一个 _strip_thinking（见 qwen_runtime.py），两条引擎行为一致：
    # 有 </think> 取其后；只有 <think> 无闭合则是思考被 max_length 截断 → 返回空；
    # 两者皆无则整段即正文。核心 Generate Text 的 partition 行为是本函数的子集。
    text = _strip_thinking(raw)
    # Strip markdown code fences (```json ... ```). The GGUF chain does this in
    # qwen_runtime.py (raw_format branch) — some PE models wrap their JSON in a
    # fence even when the system prompt forbids Markdown. Match that behavior so
    # downstream nodes receive only the raw JSON/text, never the wrapper symbols.
    text = re.sub(
        r"^```(?:json|text|markdown)?\s*|\s*```$",
        "",
        text,
        flags=re.IGNORECASE | re.DOTALL,
    ).strip()
    return text


class HQwenPromptOptimizer:
    @classmethod
    def INPUT_TYPES(cls):
        t2i, mmproj = _all_choices()
        if not t2i:
            t2i = ["未找到 GGUF 模型"]
        if not mmproj:
            mmproj = ["未找到 mmproj GGUF 模型"]
        return {
            "required": {
                "用户提示词": ("STRING", {
                    "default": "", "multiline": True, "dynamicPrompts": False,
                    "tooltip": (
                        "要增强的提示词，或反推/改写的目标说明。留空且接入图像时自动进入反推模式"
                        "（看图出描述）；填了文字且有图时按系统提示词做图生图改写；无图时做纯文本增强。"
                    ),
                }),
                "文生图模型": (t2i, {
                    "default": _default_choice(t2i, T2I_DEFAULT),
                    "tooltip": (
                        "纯文本增强/反推用的 GGUF 模型，扫描 models/LLM 里全部 GGUF，可换成任意模型。"
                        "接入 CLIP模型 后此下拉失效；官方 Qwen3.5-9B PE 请用 CLIP模型 口加载 safetensors。"
                    ),
                }),
                "图生图模型": (t2i, {
                    "default": _default_choice(t2i, I2I_DEFAULT),
                    "tooltip": (
                        "带图且有文字时用的 GGUF 模型（图生图改写），同样可换任意 GGUF。"
                        "接入 CLIP模型 后此下拉失效。"
                    ),
                }),
                "视觉模型": ([MMPROJ_AUTO] + mmproj, {
                    "default": MMPROJ_AUTO,
                    "tooltip": (
                        "默认自动：按所选主模型在同目录配对 mmproj，纯文本增强不加载视觉投影。"
                        "只有找不到配对文件或要指定特定 mmproj 时才需要手动选。接入 CLIP模型 后失效。"
                    ),
                }),
                "输出语言": (["自动", "中文", "English"], {
                    "default": "自动",
                    "tooltip": "自动：跟随用户提示词的语言（中文提示词出中文、英文出英文）；也可强制指定中文或 English。",
                }),
                "透明背景": ("BOOLEAN", {
                    "default": False,
                    "tooltip": "勾选后在指令里追加“输出必须描述纯透明背景”，适合做去背/透明素材的反推提示词。",
                }),
                "种子值": ("INT", {
                    "default": 0, "min": 0, "max": 0xFFFFFFFF,
                    "tooltip": "推理随机种子。种子模式=固定时生效；同一提示词+同一种子可复现相同结果。",
                }),
                "种子模式": (["固定", "随机"], {
                    "default": "固定",
                    "tooltip": "固定：使用上面的种子值，结果可复现。随机：每次运行取新种子，结果会有变化。",
                }),
                "卸载模型": (["自动", "保持加载", "运行后自动卸载", "运行前后自动卸载"], {
                    "default": "自动",
                    "tooltip": (
                        "GGUF 模型的显存策略。8G 显存建议“运行后自动卸载”。"
                        "接入 CLIP模型 后失效（CLIP 链由 ComfyUI 自己管理显存）。"
                    ),
                }),
                "输出契约": ([CONTRACT_FOLLOW, CONTRACT_QWEN], {
                    "default": CONTRACT_FOLLOW,
                    "tooltip": (
                        "跟随系统提示词：连接的系统提示词决定输出格式（原样输出，适合换模型/换口味）。"
                        "Qwen JSON 兼容：沿用 QwenPromptOptimizer 的 JSON 契约与解析（9B PE 微调模型适用）。"
                    ),
                }),
            },
            "optional": {
                **{
                    f"图像_{index:02d}": ("IMAGE", {
                        "tooltip": (
                            f"参考图像 {index:02d}。默认只显示 01，接入 01 后才依次出现 02…最多 10 张。"
                            "有图无字=反推；有图有字=按系统提示词做图生图改写。"
                            "接 CLIP模型 时图像按核心 CLIP 链的 [1,H,W,C] 格式送入。"
                        ),
                    })
                    for index in range(1, 11)
                },
                "系统提示词": ("STRING", {
                    "forceInput": True,
                    "tooltip": (
                        "连接「系统提示词库」的“系统提示词”输出。连接后整段文本作为 system message，"
                        "不会拼接 Qwen 专有输出契约；换模型时同时换这里即可切换提示词口味。"
                    ),
                }),
                "CLIP模型": ("CLIP", {
                    "tooltip": (
                        "接核心 CLIPLoader（type 选 qwen_image / flux3 / moss_image）加载官方"
                        " Qwen3.5-9B PE safetensors（w4a8 / gptq）。接入即关闭内置 GGUF："
                        " 三个 GGUF 模型下拉与卸载模型均失效；不接则走原 GGUF 快链。"
                    ),
                }),
                "共享引擎": ("H_QWEN_ENGINE", {
                    "tooltip": (
                        "接「H_Qwen 共享引擎加载器」输出：复用 llama.cpp 引擎，多节点共用一份模型、"
                        "不再各自加载/卸载。接入后 GGUF 下拉/mmproj/卸载模型失效（CLIP模型 仍优先）。"
                        "引擎被卸载会明确报错，需重跑加载器。"
                    ),
                }),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "hxd_bypass": ("BOOLEAN", {"default": False}),
            },
        }

    RETURN_TYPES = ("STRING", "STRING", "BOOLEAN")
    RETURN_NAMES = ("prompt", "json", "是否反推")
    OUTPUT_TOOLTIPS = (
        "增强后的提示词文本。跟随档原样输出（MOSS JSON / FLUX tag 串等都按系统提示词的格式）；"
        "Qwen JSON 兼容档输出 rewritten_prompt 字段。直接接下游 CLIPTextEncode。",
        "JSON 形式的输出：跟随档会把合法 JSON 压成紧凑串、否则原样；兼容档是含 rewritten_prompt / wh_ratio 的 Qwen JSON。",
        "是否走了反推模式（有图且用户提示词为空时为 True）。",
    )
    DESCRIPTION = (
        "提示词反推/增强节点：接系统提示词库切换输出格式，GGUF 快链与官方 CLIP/PE safetensors 双引擎互斥。"
        "有图无字=反推，有图有字=图生图改写，无图=纯文本增强。8G 显存可用。"
    )
    FUNCTION = "optimize"
    CATEGORY = "⚙️ HXD/📝 Prompt"

    @classmethod
    def IS_CHANGED(cls, 种子值=0, **kwargs):
        # 连线输入在 IS_CHANGED 阶段为 None；int(None) 会让全图缓存永久失效。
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
        输出契约=CONTRACT_FOLLOW,
        unique_id=None,
        系统提示词=None,
        CLIP模型=None,
        hxd_bypass=False,
        共享引擎=None,
        **kwargs,
    ):
        if hxd_bypass:
            user_prompt = "" if 用户提示词 is None else str(用户提示词)
            return (user_prompt, user_prompt, False)

        if isinstance(卸载模型, bool):
            卸载模型 = "运行后自动卸载" if 卸载模型 else "保持加载"

        images = collect_images(kwargs)
        has_images = bool(images)
        user_text = str(用户提示词 or "")
        reverse_mode = has_images and not user_text.strip()
        custom_system = str(系统提示词 or "").strip().lstrip("\ufeff")
        follow = bool(custom_system) and str(输出契约 or CONTRACT_FOLLOW) != CONTRACT_QWEN

        if follow:
            # 系统提示词原样作为 system message，格式完全由它决定。
            model_display = 图生图模型 if (has_images and not reverse_mode) else 文生图模型
            system_prompt = custom_system + _raw_system_suffix(
                输出语言, bool(透明背景), reverse_mode, user_text
            )
            if reverse_mode:
                prompt_input = _raw_user_instruction(True, bool(透明背景))
            else:
                base = user_text.strip()
                prompt_input = (base + "\n\n" if base else "") + _raw_user_instruction(False, bool(透明背景))
        else:
            # 逐字沿用原 QwenPromptOptimizer 的分支与契约（含 contract 拼接）。
            if reverse_mode:
                model_display = 文生图模型
                base_system = REVERSE_SYSTEM_PROMPT
                prompt_input = reverse_prompt_instruction(bool(透明背景))
            elif has_images:
                model_display = 图生图模型
                base_system = I2I_SYSTEM_PROMPT
                prompt_input = user_text.strip()
            else:
                model_display = 文生图模型
                base_system = T2I_SYSTEM_PROMPT
                prompt_input = user_text.strip()

            if 透明背景 and not reverse_mode:
                prompt_input = rewrite_user_prompt_for_transparency(用户提示词, True)

            normalized_skill = " ".join(custom_system.split())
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
                user_text,
                transparent_background=bool(透明背景),
                reverse_mode=reverse_mode,
            )

        try:
            seed = max(0, min(0xFFFFFFFF, int(种子值)))
        except (TypeError, ValueError):
            seed = 0

        # CLIP 引擎：接入即关闭内置 GGUF。两套 system/user 文本构造逻辑上面已复用，
        # 这里只换推理后端（核心 CLIP tokenize/generate/decode），不再解析 GGUF 路径、
        # 不再配对 mmproj、不再走 llama.cpp runtime，故不会与第二个 9B 同时驻留。
        if CLIP模型 is not None:
            raw_text = _clip_text(
                CLIP模型,
                system_prompt=system_prompt,
                prompt_input=prompt_input,
                images=images,
                seed=seed,
            )
            if follow:
                prompt_out, json_out = _follow_output(raw_text)
            else:
                # 与原节点同契约：解析 Qwen JSON，空 rewritten_prompt 走透明背景追加。
                parsed = None
                try:
                    parsed = json.loads(raw_text)
                except Exception:
                    parsed = None
                if not isinstance(parsed, dict):
                    parsed = {"rewritten_prompt": raw_text}
                prompt_out = prompt_text_from_result(parsed, bool(透明背景))
                json_out = json_text_from_result(parsed, bool(透明背景))
            return {
                "ui": {"seed": [seed], "engine": ["clip"]},
                "result": (prompt_out, json_out, reverse_mode),
            }

        # 共享引擎自带 handler 与 mmproj，跳过本节点的模型解析/配对，直接注入引擎。
        # model_path/mmproj_path 仍传原值：complete 在 engine 模式下忽略它们，仅用于日志。
        if 共享引擎 is not None:
            model_path = str(getattr(共享引擎, "config", {}).get("model_path", "") or model_display)
            mmproj_path = None
        else:
            model_path = _resolve(model_display, mmproj=False)
            if str(视觉模型 or MMPROJ_AUTO) == MMPROJ_AUTO:
                # 带图才挂视觉投影：纯文本增强不加载 mmproj，省一份显存。
                # 配对逻辑复用 H_Box 的“最长公共主名前缀”实现，量化后缀不影响匹配。
                mmproj_path = _auto_mmproj(model_path) if has_images else None
                if has_images and not mmproj_path:
                    raise ValueError(
                        f"主模型 {model_display} 同目录没有可自动配对的 mmproj GGUF"
                        "（严格前缀匹配失败，且目录里没有唯一的 mmproj 候选）。"
                        "请在“视觉模型”里手动选择 mmproj，或把唯一配对文件放到主模型同一目录。"
                    )
            else:
                mmproj_path = _resolve(视觉模型, mmproj=True)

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
            original_user_prompt=user_text,
            transparent_background=bool(透明背景),
            format_mode="raw" if follow else "qwen_json",
            engine=共享引擎,
        )

        if follow:
            prompt_out, json_out = _follow_output(
                result.get("raw_text") or result.get("rewritten_prompt", "")
            )
        else:
            prompt_out = prompt_text_from_result(result, bool(透明背景))
            json_out = json_text_from_result(result, bool(透明背景))
        return {
            "ui": {"seed": [seed]},
            "result": (prompt_out, json_out, reverse_mode),
        }


NODE_CLASS_MAPPINGS = {"H_QwenPromptOptimizer": HQwenPromptOptimizer}
NODE_DISPLAY_NAME_MAPPINGS = {"H_QwenPromptOptimizer": "H_QwenPromptOptimizer"}
