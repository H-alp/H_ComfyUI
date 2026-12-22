# -*- coding: utf-8 -*-
"""SeedHXD —— 随机种子节点（rgthree-comfy Seed 的 MIT 衍生版）。

Derivative work of rgthree-comfy's `py/seed.py`, licensed under the MIT License:
    Copyright (c) 2023 Regis Gaughan, III (rgthree)

上游保留的语义：
  - 特殊 seed 协议：-1 = 每次随机、-2 = 在上次 seed 上自增、-3 = 自减；
  - 独立的 random 状态（用时间戳播种），不被其他扩展的 random.seed() 污染；
  - API 直接调用传特殊值时，后端兜底生成随机 seed，并写回 prompt 与工作流
    元数据，避免下次重跑又被缓存/再次随机。

HXD 改动：
  - 注册名 RgthreeSeed -> SeedHXD（避免与原插件重复注册）；
  - 显示名 -> "Random Seed (HXD)"，输出名 SEED -> seed；
  - 菜单 -> ⚙️ HXD/🔀 Logic & Flow；
  - 去掉 rgthree 的 log 工具依赖，改用带 [HXD SeedHXD] 前缀的 print；
  - 前端在 web/hxd_seed.js 完全自研实现，不依赖 rgthree 的 base_node.js。

完整许可证见 licenses/rgthree-comfy-LICENSE.txt。
"""
import random
from datetime import datetime

# 独立随机状态：上游注释指出某些扩展会设置全局 random seed，导致服务端生成的
# seed 不再随机。这里在模块加载时用时间戳单独播种，取种子时切换过去、用完恢复。
_initial_state = random.getstate()
random.seed(datetime.now().timestamp())
_HXD_SEED_STATE = random.getstate()
random.setstate(_initial_state)

SEED_MIN = -1125899906842624
SEED_MAX = 1125899906842624
SPECIAL_SEEDS = (-1, -2, -3)


def new_random_seed():
    """从独立随机状态取一个新 seed；全局 random 状态调用前后保持不变。"""
    global _HXD_SEED_STATE
    prev_state = random.getstate()
    try:
        random.setstate(_HXD_SEED_STATE)
        seed = random.randint(1, SEED_MAX)
        _HXD_SEED_STATE = random.getstate()
    finally:
        random.setstate(prev_state)
    return seed


def _find_workflow_node(extra_pnginfo, node_id):
    """按 full id（含子图的 '父:子' 路径）在 extra_pnginfo['workflow'] 里找节点。"""
    try:
        workflow = (extra_pnginfo or {}).get("workflow") or {}
        nodes = workflow.get("nodes") or []
        subgraphs = (workflow.get("definitions") or {}).get("subgraphs") or []
        found = None
        for part in str(node_id).split(":"):
            found = next((n for n in nodes if str(n.get("id")) == part), None)
            if not isinstance(found, dict):
                return None
            if "type" in found:
                subgraph = next(
                    (s for s in subgraphs if str(s.get("id")) == str(found["type"])), None)
                if isinstance(subgraph, dict) and "nodes" in subgraph:
                    nodes = subgraph["nodes"]
        return found
    except Exception:
        return None


class SeedHXD:
    """产生一个随机种子值；前端在提交前替换特殊值，后端对 API 直调兜底。"""

    DESCRIPTION = (
        "随机种子：输出一个 INT 种子，可直接接到 KSampler 等节点的 seed / noise_seed 口。\n\n"
        "seed 设为 -1 时每次运行都会重新摇号；-2 / -3 会在上次实际使用的 seed 基础上"
        "自增 / 自减；填入普通整数则固定输出该值。\n\n"
        "节点上的三个按钮：「🎲 每次随机」= -1；「🎲 固定随机」= 立即生成一个随机数并固定；"
        "「♻️ 用上次种子」= 回填上一次实际提交给服务端的 seed。\n\n"
        "通过 API 直接提交且传了 -1/-2/-3 时，后端会兜底生成随机 seed，并写回 prompt 与"
        "工作流元数据，因此重跑不会读到特殊值。"
    )

    NAME = "SeedHXD"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "seed": ("INT", {"default": -1, "min": SEED_MIN, "max": SEED_MAX,
                                 "step": 1}),
            },
            "hidden": {
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO",
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("INT",)
    RETURN_NAMES = ("seed",)
    FUNCTION = "main"

    @classmethod
    def IS_CHANGED(cls, seed, prompt=None, extra_pnginfo=None, unique_id=None):
        """特殊值每次都算「已改变」，保证 API 直调时不会被缓存跳过。"""
        if seed in SPECIAL_SEEDS:
            return new_random_seed()
        return seed

    def main(self, seed=-1, prompt=None, extra_pnginfo=None, unique_id=None):
        if seed in SPECIAL_SEEDS:
            original_seed = seed
            seed = new_random_seed()
            print(f"[HXD SeedHXD] server-side special seed {original_seed} -> {seed} "
                  f"(frontend normally replaces this before queueing)")

            if unique_id is None:
                print("[HXD SeedHXD] no unique_id: cannot write generated seed back to metadata")
            else:
                # 写回工作流 widgets_values（PNG metadata 里也会带上）
                workflow_node = _find_workflow_node(extra_pnginfo, unique_id)
                if workflow_node and isinstance(workflow_node.get("widgets_values"), list):
                    for index, value in enumerate(workflow_node["widgets_values"]):
                        if value == original_seed:
                            workflow_node["widgets_values"][index] = seed
                            break

                # 写回提交给服务端的 API prompt，避免后续节点仍读到特殊值
                prompt_node = None
                if isinstance(prompt, dict):
                    prompt_node = prompt.get(str(unique_id)) or prompt.get(unique_id)
                if isinstance(prompt_node, dict) and isinstance(prompt_node.get("inputs"), dict):
                    prompt_node["inputs"]["seed"] = seed

        return (int(seed),)


NODE_CLASS_MAPPINGS = {
    "SeedHXD": SeedHXD,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "SeedHXD": "Random Seed (HXD)",
}
