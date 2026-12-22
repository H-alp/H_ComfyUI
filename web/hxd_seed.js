// HXD SeedHXD —— rgthree-comfy Seed 节点的自研前端（MIT 衍生，完全自包含）
//
// 上游保留的语义：seed 用 -1/-2/-3 作特殊值，在提交队列前替换成真实 seed
// （-1 每次随机 / -2 上次 +1 / -3 上次 -1），并把真实值写回 API prompt 的
// inputs 与 workflow.widgets_values，让 PNG metadata 和重跑都拿到同一个值。
//
// HXD 改动：上游依赖 rgthree 的 base_node.js（全局覆写 registerNodeType，
// 项目明令禁引）与自定义事件总线的写法全部去掉；改为在 api.queuePrompt 上
// 挂钩（1.59 唯一稳定入口，已核对前端 bundle：queuePrompt(number, {output,
// workflow}, options)），对当前工作流里所有 SeedHXD 节点统一注入。
//
// 许可证：MIT License, Copyright (c) 2023 Regis Gaughan, III (rgthree)
// 完整文本见 licenses/rgthree-comfy-LICENSE.txt。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_TYPE = "SeedHXD";
const SPECIAL_RANDOM = -1;
const SPECIAL_INCREMENT = -2;
const SPECIAL_DECREMENT = -3;
const SPECIAL_SEEDS = [SPECIAL_RANDOM, SPECIAL_INCREMENT, SPECIAL_DECREMENT];
const SEED_MIN = 0;
const SEED_MAX = 1125899906842624;
const LAST_SEED_LABEL = "♻️ 用上次种子";

/** 生成一个随机正整数 seed，避开三个特殊值。 */
function generateRandomSeed() {
    let seed = 0;
    do {
        seed = Math.floor(Math.random() * (SEED_MAX - SEED_MIN + 1)) + SEED_MIN;
    } while (SPECIAL_SEEDS.includes(seed));
    return seed;
}

/** 收集所有图（含 1.59 子图）里的 SeedHXD 节点实例。 */
function collectSeedNodes() {
    const out = [];
    const seen = new Set();
    const root = app.rootGraph || app.graph;
    if (!root) return out;
    const stack = [root];
    while (stack.length) {
        const graph = stack.pop();
        if (!graph || seen.has(graph)) continue;
        seen.add(graph);
        for (const node of graph.nodes || []) {
            if (node.type === NODE_TYPE && node._hxdSeedWidget) out.push(node);
        }
        const subs = graph.subgraphs;
        if (subs instanceof Map) {
            for (const sub of subs.values()) stack.push(sub);
        } else if (Array.isArray(subs)) {
            for (const sub of subs) stack.push(sub);
        }
    }
    return out;
}

/** 子图里的节点 id 在 API prompt 中是 "父:子" 形式，这里做等价定位。 */
function getFullNodeId(output, id) {
    if (output && Object.prototype.hasOwnProperty.call(output, String(id))) return String(id);
    const found = Object.keys(output || {}).find((key) => String(key).endsWith(`:${id}`));
    return found != null ? found : String(id);
}

/** 按 full id 在 workflow 的 nodes / definitions.subgraphs 里找节点。 */
function getWorkflowNode(workflow, fullId) {
    try {
        let nodes = (workflow && workflow.nodes) || [];
        const subgraphs = ((workflow && workflow.definitions && workflow.definitions.subgraphs) || []);
        let found = null;
        for (const part of String(fullId).split(":")) {
            found = nodes.find((n) => String(n.id) === String(part)) || null;
            if (found && found.type) {
                const sub = subgraphs.find((s) => String(s.id) === String(found.type));
                if (sub && Array.isArray(sub.nodes)) nodes = sub.nodes;
            }
        }
        return found;
    } catch (_e) {
        return null;
    }
}

/** 把节点上的特殊 seed 解析为本次提交实际使用的整数。 */
function getSeedToUse(node) {
    const input = Number(node._hxdSeedWidget.value);
    if (!SPECIAL_SEEDS.includes(input)) return input;

    const last = node._hxdLastSeed;
    if (typeof last === "number" && !SPECIAL_SEEDS.includes(last)) {
        if (input === SPECIAL_INCREMENT) return last + 1;
        if (input === SPECIAL_DECREMENT) return last - 1;
    }
    return generateRandomSeed();
}

/** 更新「用上次种子」按钮的文字与可用状态。 */
function refreshLastSeedButton(node) {
    const btn = node._hxdLastSeedButton;
    if (!btn) return;
    const last = node._hxdLastSeed;
    const usable = typeof last === "number" && !SPECIAL_SEEDS.includes(last);
    btn.label = usable ? `♻️ 用上次种子 ${last}` : LAST_SEED_LABEL;
    btn.disabled = !usable;
    node.setDirtyCanvas?.(true, true);
}

/** 在提交前把一个节点的真实 seed 写回 API prompt 和 workflow。 */
function patchNode(node, prompt) {
    const output = prompt && prompt.output;
    if (!output) return;
    const fullId = getFullNodeId(output, node.id);
    const inputs = output[fullId] && output[fullId].inputs;
    const name = node._hxdSeedWidget.name || "seed";
    if (!inputs || inputs[name] === undefined) return;

    const seed = getSeedToUse(node);
    inputs[name] = seed;

    const workflowNode = getWorkflowNode(prompt.workflow, fullId);
    if (workflowNode && Array.isArray(workflowNode.widgets_values)) {
        const values = workflowNode.widgets_values;
        const index = node.widgets ? node.widgets.indexOf(node._hxdSeedWidget) : -1;
        if (index >= 0 && index < values.length) {
            values[index] = seed;
        } else {
            // control_after_generate 被移除后索引可能对不上；按当前 widget 值兜底定位。
            const current = Number(node._hxdSeedWidget.value);
            const byValue = values.indexOf(current);
            if (byValue >= 0) values[byValue] = seed;
        }
    }

    node._hxdLastSeed = seed;
    refreshLastSeedButton(node);
}

/** 全局只装一次：1.59 所有运行入口最终都会调用 api.queuePrompt。 */
function installQueueHook() {
    if (!api || api._hxdSeedQueueHooked) return;
    if (typeof api.queuePrompt !== "function") return;
    const original = api.queuePrompt;
    api.queuePrompt = function () {
        try {
            const prompt = arguments[1];
            if (prompt && prompt.output) {
                for (const node of collectSeedNodes()) patchNode(node, prompt);
            }
        } catch (error) {
            console.warn("[HXD SeedHXD] failed to inject seed before queue:", error);
        }
        return original.apply(this, arguments);
    };
    api._hxdSeedQueueHooked = true;
}

installQueueHook();

app.registerExtension({
    name: "HXD.SeedHXD",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (!nodeData || nodeData.name !== NODE_TYPE) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;

            this.properties = this.properties || {};
            this._hxdLastSeed = undefined;

            for (const widget of this.widgets || []) {
                if (widget.name === "seed") {
                    this._hxdSeedWidget = widget;
                    // 上游同样移除原生控件：它的随机化发生在提交前，会覆盖我们的特殊值。
                    // 注意 widgets_values 里的槽位不动，seed 仍是第一个 widget（索引 0）。
                }
            }
            this.widgets = (this.widgets || []).filter(
                (w) => w.name !== "control_after_generate");

            if (this._hxdSeedWidget) {
                this._hxdSeedWidget.value = SPECIAL_RANDOM;

                this.addWidget("button", "🎲 每次随机", "", () => {
                    this._hxdSeedWidget.value = SPECIAL_RANDOM;
                    this.setDirtyCanvas?.(true, true);
                }, { serialize: false });

                this.addWidget("button", "🎲 固定随机", "", () => {
                    this._hxdSeedWidget.value = generateRandomSeed();
                    this.setDirtyCanvas?.(true, true);
                }, { serialize: false });

                this._hxdLastSeedButton = this.addWidget(
                    "button", LAST_SEED_LABEL, "", () => {
                        if (typeof this._hxdLastSeed === "number") {
                            this._hxdSeedWidget.value = this._hxdLastSeed;
                            this.setDirtyCanvas?.(true, true);
                        }
                    }, { serialize: false });
                refreshLastSeedButton(this);
            }
            return r;
        };
    },
});
