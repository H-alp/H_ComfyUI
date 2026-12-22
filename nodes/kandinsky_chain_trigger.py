# -*- coding: utf-8 -*-
"""Kandinsky 超分一键建链的两个「触发器节点」。

唯一用途：在「添加节点」菜单的 `⚙️ HXD/🔍 Upscale/Kandinsky 链路`
分类下提供两个入口。用户把某个触发器放到画布时，前端扩展
`web/hxd_kandinsky_chain.js` 的 `beforeRegisterNodeDef` 会拦截它的
`onNodeCreated`，按类型自动建出对应的超分节点链：

  * Image：KandinskyImageSRLoader → KandinskyImageSRUpscale
  * Video：KandinskyVideoSRLoader → KandinskyVideoSRUpscale

链首输入留空，由用户自行接上图片/视频；链下方生成一个 H_Backdrop
托盘，用 Markdown 解释每个参数的含义。随后触发器自身移除。

这些节点不会被真正执行：`FUNCTION` 是空实现，即便前端未加载、
触发器残留在画布上，运行一次也只是空输出，不会报错或污染工作流。
"""
from __future__ import annotations

CATEGORY = "⚙️ HXD/🔍 Upscale/Kandinsky 链路"

_BASE_DESCRIPTION = (
    "Kandinsky 超分一键建链触发器：放到画布上会立刻展开为对应的超分节点链，"
    "本节点随即自动消失。链下方托盘会解释每个参数的含义。"
)


class _KandinskyChainTrigger:
    """占位触发器：前端 onNodeCreated 拦截并替换为真实节点链。"""

    OUTPUT_NODE = True
    CATEGORY = CATEGORY
    DESCRIPTION = _BASE_DESCRIPTION

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {}}

    RETURN_TYPES = ()
    RETURN_NAMES = ()
    FUNCTION = "trigger"

    @staticmethod
    def trigger():
        return ()


class KandinskyImageChain(_KandinskyChainTrigger):
    DESCRIPTION = _BASE_DESCRIPTION + (
        "\n\n展开：Load Kandinsky Image SR Model → Load VAE(ae) → Kandinsky Image SR Upscale。"
        "VAE 已预置为 FLUX.1 的 ae.safetensors；只需把要放大的图片接到 Upscale 的 image 输入。"
    )


class KandinskyVideoChain(_KandinskyChainTrigger):
    DESCRIPTION = _BASE_DESCRIPTION + (
        "\n\n展开：Load Kandinsky Video SR Models → Kandinsky Video SR Upscale。"
        "链首的 video（或 images）输入留空，请自行接上要放大的视频。"
    )


NODE_CLASS_MAPPINGS = {
    "KandinskyImageChain": KandinskyImageChain,
    "KandinskyVideoChain": KandinskyVideoChain,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "KandinskyImageChain": "创建 Kandinsky 图像超分链",
    "KandinskyVideoChain": "创建 Kandinsky 视频超分链",
}
