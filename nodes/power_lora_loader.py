# -*- coding: utf-8 -*-
"""PowerLoraLoader —— 自研精简 LoRA 栈加载节点。

设计取舍：
- rgthree 的 Power Lora Loader 后端逻辑就是循环调用 ComfyUI 内置
  LoraLoader，好移植；真正难的是它的前端自绘 widget 体系与全局覆写。
- 本实现保留「一个节点叠加多条 LoRA」的核心，用单个 STRING widget 存 JSON 栈，
  前端自研节点内嵌列表 + 按目录缩进折叠的 Lora 选择器（弹窗）。
- 不引入 rgthree 任何模块、不覆写 LiteGraph。栈 JSON 与 UI 解耦，工作流可读可手改。
- 选 Lora 的列表来自 HXD 自有路由 /hxd/api/loras（见 routes.py）。
"""
from __future__ import annotations

import json

import folder_paths
from nodes import LoraLoader

NODE_NAME = "PowerLoraLoader"


def _parse_rows(text) -> list[dict]:
    """把 widget 的 JSON 字符串解析为规范化行列表。"""
    if text is None or text == "":
        return []
    if isinstance(text, (list, tuple)):
        raw = list(text)
    else:
        try:
            raw = json.loads(str(text))
        except (ValueError, TypeError) as exc:
            raise ValueError(f"PowerLoraLoader: loras 不是合法 JSON: {exc}") from exc
    if not isinstance(raw, list):
        raise ValueError("PowerLoraLoader: loras 必须是 JSON 数组")

    rows = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("lora") or "").strip()
        if not name:
            continue
        try:
            strength = float(item.get("strength", 1.0))
            strength_clip = float(item.get("strengthTwo", strength))
        except (TypeError, ValueError):
            continue
        strength = max(-100.0, min(100.0, strength))
        strength_clip = max(-100.0, min(100.0, strength_clip))
        rows.append({
            "lora": name,
            "on": bool(item.get("on", True)),
            "strength": strength,
            "strengthTwo": strength_clip,
        })
    return rows


class PowerLoraLoader:
    NAME = NODE_NAME
    CATEGORY = "⚙️ HXD/🦙 Loaders"
    DESCRIPTION = (
        "LoRA 栈加载器（一个节点叠加多条 LoRA）：点节点上的「+ 选择 LoRA」打开选择器，"
        "列表按模型目录分层缩进、可折叠，不用在几百条扁平名字里翻找。\n\n"
        "每行可单独开关、设置 model 与 clip 强度（默认两者相同，也可分开）；"
        "行可上下移动调整叠加顺序，右侧 ✕ 删除。没有接 CLIP 时只作用于模型。\n\n"
        "栈内容以 JSON 存在 loras 控件里，可直接在高级视图查看/手改；"
        "文件被移动或改名会在出图前报错并点名，不会静默少加载。"
    )
    RETURN_TYPES = ("MODEL", "CLIP")
    RETURN_NAMES = ("MODEL", "CLIP")
    FUNCTION = "load_loras"

    def __init__(self):
        self._loader = LoraLoader()

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL", {"tooltip": "要叠加 LoRA 的扩散模型。"}),
                "loras": (
                    "STRING",
                    {
                        "default": "[]",
                        "multiline": True,
                        "tooltip": "LoRA 栈（JSON 数组），由节点内嵌列表编辑器维护。",
                    },
                ),
            },
            "optional": {
                "clip": ("CLIP", {"tooltip": "可选；不接则 LoRA 只作用于模型。"}),
            },
        }

    def load_loras(self, model, loras, clip=None):
        rows = _parse_rows(loras)
        for row in rows:
            if not row["on"]:
                continue
            strength_model = row["strength"]
            strength_clip = row["strengthTwo"] if clip is not None else 0.0
            if strength_model == 0 and strength_clip == 0:
                continue
            model, clip = self._loader.load_lora(
                model, clip, row["lora"], strength_model, strength_clip
            )
        return (model, clip)

    @classmethod
    def VALIDATE_INPUTS(cls, loras):
        try:
            rows = _parse_rows(loras)
        except ValueError as exc:
            return str(exc)
        # 前端把 Windows 反斜杠统一成正斜杠再建目录树、写回栈；后端拿到的
        # folder_paths 列表在 Windows 上是反斜杠。两边都归一化再比对，否则
        # 选择器选完会被误判为「文件不存在」而根本不加载。
        available = {str(p).replace("\\", "/") for p in folder_paths.get_filename_list("loras")}
        missing = [
            r["lora"] for r in rows
            if r["on"] and r["lora"].replace("\\", "/") not in available
        ]
        if missing:
            return ("PowerLoraLoader: LoRA 文件不存在: " + ", ".join(missing))
        return True

    @classmethod
    def IS_CHANGED(cls, loras, **kwargs):
        # ComfyUI 1.59 用 f(**inputs) 调 IS_CHANGED，会把 model/clip 一起传进来。
        # 若签名只收 loras 会抛 TypeError，异常被缓存层吞掉后写成 NaN，
        # NaN != NaN 导致本节点及整条下游链缓存永久失效（每次 Run 全图重跑）。
        # 这里用 **kwargs 吞掉多余输入；model/clip 本身靠祖先链参与签名，
        # 只需让 loras 决定本节点是否 changed。
        return str(loras)


NODE_CLASS_MAPPINGS = {NODE_NAME: PowerLoraLoader}
NODE_DISPLAY_NAME_MAPPINGS = {NODE_NAME: "Power Lora Loader"}

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "_parse_rows"]
