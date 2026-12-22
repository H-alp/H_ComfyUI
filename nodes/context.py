# -*- coding: utf-8 -*-
"""Context（上下文打包）—— 移植自 rgthree-comfy 的 py/context.py + py/context_utils.py。

MIT License · Copyright (c) 2023 Regis Gaughan, III (rgthree)
本文件为 rgthree-comfy 的衍生作品，保留原 MIT 许可声明（源插件根目录 LICENSE）。

HXD 改动（相对原作）：
  - 注册名 "Context (rgthree)" -> Context（源插件仍在加载，显示名/注册名不撞）
  - 菜单 -> ⚙️ HXD/🔀 Logic & Flow；新增 DESCRIPTION（右侧 Node Info 新手说明）
  - 只移植基础 Context 节点；Context Big / Switch / Merge / Dynamic 不在本次范围
  - 仍使用 RGTHREE_CONTEXT 自定义类型，可与源 rgthree 的 Context 系列互通
"""
import comfy.samplers
import folder_paths

_ALL_CONTEXT_INPUT_OUTPUT_DATA = {
    "base_ctx": ("base_ctx", "RGTHREE_CONTEXT", "CONTEXT"),
    "model": ("model", "MODEL", "MODEL"),
    "clip": ("clip", "CLIP", "CLIP"),
    "vae": ("vae", "VAE", "VAE"),
    "positive": ("positive", "CONDITIONING", "POSITIVE"),
    "negative": ("negative", "CONDITIONING", "NEGATIVE"),
    "latent": ("latent", "LATENT", "LATENT"),
    "images": ("images", "IMAGE", "IMAGE"),
    "seed": ("seed", "INT", "SEED"),
    "steps": ("steps", "INT", "STEPS"),
    "step_refiner": ("step_refiner", "INT", "STEP_REFINER"),
    "cfg": ("cfg", "FLOAT", "CFG"),
    "ckpt_name": ("ckpt_name", folder_paths.get_filename_list("checkpoints"), "CKPT_NAME"),
    "sampler": ("sampler", comfy.samplers.KSampler.SAMPLERS, "SAMPLER"),
    "scheduler": ("scheduler", comfy.samplers.KSampler.SCHEDULERS, "SCHEDULER"),
    "clip_width": ("clip_width", "INT", "CLIP_WIDTH"),
    "clip_height": ("clip_height", "INT", "CLIP_HEIGHT"),
    "text_pos_g": ("text_pos_g", "STRING", "TEXT_POS_G"),
    "text_pos_l": ("text_pos_l", "STRING", "TEXT_POS_L"),
    "text_neg_g": ("text_neg_g", "STRING", "TEXT_NEG_G"),
    "text_neg_l": ("text_neg_l", "STRING", "TEXT_NEG_L"),
    "mask": ("mask", "MASK", "MASK"),
    "control_net": ("control_net", "CONTROL_NET", "CONTROL_NET"),
}

_FORCE_INPUT_TYPES = ("INT", "STRING", "FLOAT")
_FORCE_INPUT_NAMES = ("sampler", "scheduler", "ckpt_name")


def _create_context_data(input_list=None):
    """按原作规则生成 optional / RETURN_TYPES / RETURN_NAMES 三元组。"""
    if input_list is None:
        input_list = _ALL_CONTEXT_INPUT_OUTPUT_DATA.keys()
    return_types = []
    return_names = []
    optional = {}
    for key in input_list:
        data = _ALL_CONTEXT_INPUT_OUTPUT_DATA[key]
        return_types.append(data[1])
        return_names.append(data[2])
        force = data[1] in _FORCE_INPUT_TYPES or data[0] in _FORCE_INPUT_NAMES
        optional[data[0]] = (data[1], {"forceInput": True}) if force else (data[1],)
    return optional, tuple(return_types), tuple(return_names)


_ALL_OPTIONAL, ALL_RETURN_TYPES, ALL_RETURN_NAMES = _create_context_data()

_ORIG_INPUT_LIST = [
    "base_ctx", "model", "clip", "vae", "positive", "negative", "latent", "images", "seed"
]
ORIG_OPTIONAL_INPUTS, ORIG_RETURN_TYPES, ORIG_RETURN_NAMES = _create_context_data(_ORIG_INPUT_LIST)


def new_context(base_ctx, **kwargs):
    """从 base_ctx 起步，用本次显式输入覆盖同名字段，输出完整 22 字段 context。"""
    ctx = base_ctx if base_ctx is not None else None
    new_ctx = {}
    for key in _ALL_CONTEXT_INPUT_OUTPUT_DATA:
        if key == "base_ctx":
            continue
        value = kwargs[key] if key in kwargs else None
        new_ctx[key] = value if value is not None else ctx[key] if ctx is not None and key in ctx else None
    return new_ctx


def merge_new_context(*args):
    """多 context 合并：后者优先；供后续 Context Merge 移植复用。"""
    new_ctx = {}
    for key in _ALL_CONTEXT_INPUT_OUTPUT_DATA:
        if key == "base_ctx":
            continue
        value = None
        for ctx in reversed(args):
            value = ctx[key] if not is_context_empty(ctx) and key in ctx else None
            if value is not None:
                break
        new_ctx[key] = value
    return new_ctx


def get_context_return_tuple(ctx, inputs_list=None):
    """按字段顺序返回 (CONTEXT, 各字段...)。"""
    if inputs_list is None:
        inputs_list = _ALL_CONTEXT_INPUT_OUTPUT_DATA.keys()
    result = [ctx]
    for key in inputs_list:
        if key == "base_ctx":
            continue
        result.append(ctx[key] if ctx is not None and key in ctx else None)
    return tuple(result)


def get_orig_context_return_tuple(ctx):
    """只返回基础 Context 的 9 路输出。"""
    return get_context_return_tuple(ctx, _ORIG_INPUT_LIST)


def is_context_empty(ctx):
    """None 或全字段为 None 视为空 context。"""
    return not ctx or all(value is None for value in ctx.values())


class Context:
    """基础 Context：把 workflow 常用字段打成一个 CONTEXT 包并拆回独立端口。"""

    DESCRIPTION = (
        "上下文打包（Context）：把 model / clip / vae / positive / negative / latent / "
        "images / seed 打成一个 CONTEXT 包，方便在多分支工作流里整体传递，也可在输出端"
        "拆回独立端口直接接下游节点。\n\n"
        "base_ctx 是上游 CONTEXT：接入后，本次未填的字段自动继承上游值；填了的字段覆盖上游。"
        "输出 CONTEXT 包含全部 22 个上下文字段（含 steps / cfg / sampler 等），即使本节点只"
        "暴露 9 路输出，后续 Context Big / Merge 等节点仍可读取完整字段。\n\n"
        "操作：从 CONTEXT 输出拖到任意节点，会按端口类型/名称自动把 model、clip、positive、"
        "negative、latent 等接到目标节点；反向从某节点的输出拖到本节点 CONTEXT 输入，也会"
        "自动回填到本节点对应输入。按住 Ctrl 可覆盖已占用的端口。"
    )

    NAME = "Context"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": ORIG_OPTIONAL_INPUTS,
            "hidden": {"version": "FLOAT"},
        }

    RETURN_TYPES = ORIG_RETURN_TYPES
    RETURN_NAMES = ORIG_RETURN_NAMES
    FUNCTION = "convert"

    def convert(self, base_ctx=None, **kwargs):
        ctx = new_context(base_ctx, **kwargs)
        return get_orig_context_return_tuple(ctx)


NODE_CLASS_MAPPINGS = {"Context": Context}
NODE_DISPLAY_NAME_MAPPINGS = {"Context": "Context"}
