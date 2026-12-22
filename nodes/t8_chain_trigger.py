# -*- coding: utf-8 -*-
"""T8 一键建链的三个「触发器节点」。

它们唯一的用途：在「添加节点」菜单的 `⚙️ HXD/⚡ Speed/Qwen2.1（T8）`
分类下提供三个入口。用户把某个触发器放到画布时，前端扩展
`web/hxd_t8_chain_menu.js` 的 `beforeRegisterNodeDef` 会拦截它的
`onNodeCreated`，按档位自动建出 Block / Spectrum（Sage 档多一个 Sage）
节点链，链首 MODEL 输入留空，随后把触发器自身移除。

因此这些节点不会被真正执行：`FUNCTION` 是空实现，即便前端未加载、
触发器残留在画布上，运行一次也只是空输出，不会报错或污染工作流。
"""
from __future__ import annotations

CATEGORY = "⚙️ HXD/⚡ Speed/Qwen2.1（T8）"

_BASE_DESCRIPTION = (
    "T8 一键建链触发器：放到画布上会立刻展开为对应档位的加速节点链，"
    "本节点随即自动消失。展开后的链首 MODEL 输入是空的，"
    "请自行把模型加载器（如 Load Diffusion Model）接上去。"
)


class _T8ChainTrigger:
    """占位触发器：前端 onNodeCreated 拦截并替换为真实节点链。"""

    OUTPUT_NODE = True
    CATEGORY = CATEGORY
    DESCRIPTION = _BASE_DESCRIPTION

    @classmethod
    def INPUT_TYPES(cls):
        # 空输入：节点刚放下就被前端替换，不需要任何控件。
        return {"required": {}}

    RETURN_TYPES = ()
    RETURN_NAMES = ()
    FUNCTION = "trigger"

    @staticmethod
    def trigger():
        # 正常路径下前端已移除本节点，执行不到这里；
        # 前端未加载时残留也只返回空，不影响工作流。
        return ()


class T8ChainConservative(_T8ChainTrigger):
    DESCRIPTION = _BASE_DESCRIPTION + "\n\n档位：保守组合（Block 0.03 + Spectrum 0.08，画质最接近原图，推荐）。"


class T8ChainSageCombo(_T8ChainTrigger):
    DESCRIPTION = _BASE_DESCRIPTION + (
        "\n\n档位：Sage 组合（已装 SageAttention 时串接 T8 Sage 节点；"
        "未装时改为官方 Model Attention Backend 节点，优先用 comfy kitchen attention，"
        "无 Kitchen 则回退 pytorch attention）。"
    )


NODE_CLASS_MAPPINGS = {
    "T8ChainConservative": T8ChainConservative,
    "T8ChainSageCombo": T8ChainSageCombo,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "T8ChainConservative": "创建 T8 节点链 · 保守组合（推荐）",
    "T8ChainSageCombo": "创建 T8 节点链 · Sage 组合",
}
