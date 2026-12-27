// 接 CLIP 模型口或共享引擎口时隐藏该节点上已失效的 GGUF widget（widget.hidden 不绘制、不占行，
// 但照常序列化 → 不动 schema / widgets_values，旧工作流零影响）。
// 服务三个节点：HMossImageLayoutPrompt（纯文本清洗）、HLayoutPrompt（多格式布局）、
// HBoxReversePromptFromQwenVL（视觉反推）。
import { app } from "../../scripts/app.js";

const MOSS = "HMossImageLayoutPrompt";
const LAYOUT = "HLayoutPrompt";
const REVERSE = "HBoxReversePromptFromQwenVL";
const NODE_NAMES = new Set([MOSS, LAYOUT, REVERSE]);
const CLIP_INPUT = "CLIP模型";
const ENGINE_INPUT = "共享引擎";

// 纯函数：按 CLIP / 共享引擎接入状态与节点类型返回要隐藏的 widget 集合。可离线测试（new Function 抽取）。
// 两口任一接入 → 内置 GGUF 失效（后端互斥分支：CLIP > 共享引擎 > 内置 GGUF）。
// Moss 的「种子值」仍参与 _clip_text(seed=...)、Box Reverse 的 max_new_tokens/seed/seed_mode/output_lang
// 仍参与反推，故不在隐藏名单内。
// temperature 例外：CLIP 分支不传它 → 隐藏；共享引擎分支仍传 temperature 给 _shared_generate → 保留显示。
export function hxdClipVisibility(clipConnected, nodeClass, engineConnected = false) {
    const clipOn = Boolean(clipConnected);
    const engineOn = Boolean(engineConnected);
    const on = clipOn || engineOn;
    // 无论接没接都返回完整映射：断开连线时必须显式置 false 才能恢复显示，
    // 否则 widget.hidden 会一直停在 true。
    if (nodeClass === "HMossImageLayoutPrompt" || nodeClass === "HLayoutPrompt") {
        return { gguf_model: on, 卸载模型: on };
    }
    if (nodeClass === "HBoxReversePromptFromQwenVL") {
        return { gguf_model: on, keep_loaded: on, gguf_n_ctx: on, temperature: clipOn };
    }
    return {};
}

const nodeClassOf = (node) => node?.comfyClass || node?.type || "";
const connected = (slot) => slot?.link != null;

function applyVisibility(node) {
    if (!NODE_NAMES.has(nodeClassOf(node))) return;
    const clipSlot = node.inputs?.find((input) => input.name === CLIP_INPUT);
    const engineSlot = node.inputs?.find((input) => input.name === ENGINE_INPUT);
    const hidden = hxdClipVisibility(connected(clipSlot), nodeClassOf(node), connected(engineSlot));
    let changed = false;
    for (const widget of node.widgets || []) {
        if (!Object.prototype.hasOwnProperty.call(hidden, widget.name)) continue;
        const want = Boolean(hidden[widget.name]);
        if (widget.hidden !== want) {
            widget.hidden = want;
            changed = true;
        }
    }
    if (changed) {
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
    }
}

app.registerExtension({
    name: "HXD.ClipVisibility",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (!NODE_NAMES.has(nodeData?.name)) return;
        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            originalCreated?.apply(this, arguments);
            applyVisibility(this);
        };
        const originalConnections = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            originalConnections?.apply(this, arguments);
            applyVisibility(this);
        };
        const originalConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            originalConfigure?.apply(this, arguments);
            applyVisibility(this);
        };
    },
});
