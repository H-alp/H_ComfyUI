# -*- coding: utf-8 -*-
"""通用系统提示词库加载节点。

数据自包含：只读插件目录内的 ``system_prompts/`` 快照，不访问任何外部路径。
来源与许可见 ``system_prompts/来源与许可.md``、``NOTICE.md`` 与 ``LICENSE-*``。

使用说明：
- 通用加载器：一个节点列出全部提示词，不按模型分节点、不绑定具体下游。
- 只剥离文件头的元数据（YAML front matter，或 Ideogram 4.6 官方的
  ``[META]...[SYSTEM]`` 段）；**正文原样保留**，包括正文里要求输出
  JSON 的指令——那是要喂给生图模型的内容格式，不是元数据，绝不能剥。
- 选中 ``SKILL.md`` 时把同级 ``references/`` 文本拼进正文，因为 QwenPromptOptimizer
  没有 documents 输入口；参考文档带文件名标题，便于模型区分主指令与资料。
- 长度有上限且截断有显式标记，避免长模板灌爆 LLM 上下文却静默丢信息。
"""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path

_DATA = Path(__file__).resolve().parent.parent / "system_prompts"
_EXTENSIONS = (".md", ".txt")
# 提升可读性的索引/许可文件不是提示词，不进下拉。
_EXCLUDED = frozenset({"index.md", "notice.md", "来源与许可.md"})
_FM_RE = re.compile(r"\A\ufeff?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.S)
# Ideogram 4.6 官方 magic-prompt 文件以 [META] 头 + [SYSTEM] 正文分段；
# 只剥 [META] 元数据，[SYSTEM] 之后的正文原样保留。
_META_BLOCK_RE = re.compile(
    r"\A\[META\][ \t]*\r?\n.*?\r?\n\[SYSTEM\][ \t]*(?:\r?\n|\Z)", re.S)
_NAME_RE = re.compile(r"^[ \t]*name[ \t]*:[ \t]*(.+?)[ \t]*$")
_CATEGORY = "⚙️ HXD/📝 Prompt"
_TRUNC_NOTE = "\n\n[已按长度上限截断：原长 {total} 字符，仅保留前 {kept} 字符。请调大「最大字符数」或换更短的提示词。]"


@lru_cache(maxsize=1)
def _library() -> tuple[str, ...]:
    """插件内提示词文件的相对路径列表，稳定排序（按模型族天然分组）。"""
    if not _DATA.is_dir():
        return ()
    keys = []
    for path in _DATA.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in _EXTENSIONS:
            continue
        if path.name.lower() in _EXCLUDED or path.name.lower().startswith("license-"):
            continue
        keys.append(path.relative_to(_DATA).as_posix())
    return tuple(sorted(keys, key=lambda s: s.casefold()))


def _resolve(key: str) -> Path:
    """把下拉里的相对路径解析成插件内文件，拒绝越界与不存在的路径。"""
    if not key or "\x00" in key:
        raise ValueError("未选择系统提示词")
    candidate = (_DATA / key).resolve()
    try:
        candidate.relative_to(_DATA.resolve())
    except ValueError:
        raise ValueError(f"路径越出插件系统提示词目录：{key}") from None
    if not candidate.is_file():
        raise ValueError(f"系统提示词文件不存在：{key}（重启 ComfyUI 可刷新列表）")
    return candidate


def _split_front_matter(text: str) -> tuple[dict[str, str], str]:
    """剥开头的 ``[META]...[SYSTEM]`` 头与 ``---`` 块，返回（元数据, 正文）。

    手写简易解析，只用 ``name`` 字段，不引入 yaml 依赖，符合本插件零第三方依赖约定。
    没有元数据块或块没闭合时按整篇正文处理，不误伤内容。
    """
    meta_match = _META_BLOCK_RE.match(text)
    if meta_match:
        text = text[meta_match.end():]
    match = _FM_RE.match(text)
    if not match:
        return {}, text
    meta: dict[str, str] = {}
    for line in match.group(1).splitlines():
        name_match = _NAME_RE.match(line)
        if name_match:
            meta["name"] = name_match.group(1).strip().strip("'\"")
            break
    return meta, text[match.end():]


def _skill_documents(path: Path) -> tuple[Path, ...]:
    """SKILL.md 同级 references/ 下的文本文件，按文件名排序。"""
    refs = path.parent / "references"
    if not refs.is_dir():
        return ()
    return tuple(sorted(
        (p for p in refs.rglob("*")
         if p.is_file() and p.suffix.lower() in _EXTENSIONS),
        key=lambda p: p.relative_to(refs).as_posix().casefold(),
    ))


def _fit(text: str, max_chars: int, omitted: int = 0) -> str:
    """超长时截断并留显式标记，不静默丢内容。"""
    limit = max(2000, int(max_chars))
    if len(text) <= limit:
        if omitted:
            return text + f"\n\n[另有 {omitted} 个参考文档因长度上限未拼接。]"
        return text

    def note_for(kept: int) -> str:
        note = _TRUNC_NOTE.format(total=len(text), kept=kept)
        if omitted:
            note += f" 另有 {omitted} 个参考文档未拼接。"
        return note

    # 两次修正：先按占位估算，再按实际 kept 位数收紧，确保总长不越过上限。
    keep = max(0, limit - len(note_for(0)))
    keep = max(0, min(keep, limit - len(note_for(keep))))
    return text[:keep] + note_for(keep)


class SystemPromptLibraryNode:
    """从插件内置库加载一条系统提示词，供 LLM 节点的系统提示词入口使用。"""

    DESCRIPTION = (
        "通用系统提示词库：下拉选择插件内置的一条提示词，输出可直接接 LLM 的系统提示词。\n\n"
        "只剥文件头的元数据（YAML front matter 或 [META]...[SYSTEM] 头），正文（包括要求输出 JSON 的指令）原样保留。\n"
        "选中 SKILL.md 会自动拼入同级 references/ 参考文档，供没有 documents 口的节点使用。\n"
        "全部数据在本插件目录内，不依赖外部文件夹。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "提示词": (_library() or ("（系统提示词库为空）",), {
                    "tooltip": "插件内置的全部系统提示词；按模型族路径排序。",
                }),
            },
            "optional": {
                "包含技能参考文档": ("BOOLEAN", {
                    "default": True,
                    "label_on": "拼入", "label_off": "只用正文",
                    "tooltip": "选中 SKILL.md 时是否把 references/ 下的文本拼进输出。",
                }),
                "最大字符数": ("INT", {
                    "default": 12000, "min": 2000, "max": 200000, "step": 1000,
                    "tooltip": "输出上限；超长会截断并标注。Qwen 9B 默认上下文建议不超过 12000 字符。",
                }),
            },
        }

    RETURN_TYPES = ("STRING", "STRING", "INT")
    RETURN_NAMES = ("系统提示词", "名称", "参考文档数")
    FUNCTION = "load"
    CATEGORY = _CATEGORY
    OUTPUT_NODE = True  # 单独放画布上也能 Run 后看到输出

    @classmethod
    def load(cls, 提示词, 包含技能参考文档=True, 最大字符数=12000):
        path = _resolve(str(提示词 or ""))
        meta, body = _split_front_matter(
            path.read_text(encoding="utf-8", errors="replace"))
        name = meta.get("name") or path.stem

        chunks = [body.strip()]
        omitted = 0
        if 包含技能参考文档 and path.name.lower() == "skill.md":
            limit = max(2000, int(最大字符数))
            for ref in _skill_documents(path):
                _, ref_body = _split_front_matter(
                    ref.read_text(encoding="utf-8", errors="replace"))
                chunk = (
                    f"\n\n--- 参考文档：{ref.relative_to(path.parent).as_posix()} ---\n"
                    + ref_body.strip()
                )
                if sum(len(c) for c in chunks) + len(chunk) > limit:
                    omitted += 1
                    continue
                chunks.append(chunk)

        text = _fit("".join(chunks), 最大字符数, omitted)
        return (text, name, int(len(chunks) - 1))


NODE_CLASS_MAPPINGS = {"SystemPromptLibrary": SystemPromptLibraryNode}
NODE_DISPLAY_NAME_MAPPINGS = {"SystemPromptLibrary": "System prompt library"}
