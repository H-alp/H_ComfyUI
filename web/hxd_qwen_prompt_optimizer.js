// HXD port of Goohaitools-comfyui qwen_image_prompt_optimizer.js.
// Namespace-only changes: HXD routes/extension/private props; algorithms verbatim.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const MAX_IMAGES = 10;
const NODE_NAMES = new Set(["QwenPromptOptimizer", "H_QwenPromptOptimizer"]);
const LEGACY_SKILL_INPUT = "自定义skill";
const SYSTEM_PROMPT_INPUT = "系统提示词";
const CLIP_INPUT = "CLIP模型";
const ENGINE_INPUT = "共享引擎";
const GGUF_WIDGETS = ["文生图模型", "图生图模型", "视觉模型", "卸载模型"];
const MODEL_LABEL_WIDGETS = new Set(["文生图模型", "图生图模型"]);

// 纯函数：按 GGUF 文件名给下拉选项加用途显示标签（文生图 T2i / 图生图 I2i）。
// 只改显示文本，不改 widget 实际值 → 旧工作流 widgets_values 零改动兼容。
// 文件名识别不到时按所属下拉兜底，保证每个模型都有用途标签。可离线测试。
export function hxdQwenModelLabel(value, widgetName) {
    const raw = String(value ?? "");
    if (!raw) return "";
    const file = raw.split(/[\\/]/).pop().toLowerCase();
    let tag = "";
    if (file.includes("t2i")) tag = "文生图(T2i)";
    else if (file.includes("i2i")) tag = "图生图(I2i)";
    else if (widgetName === "文生图模型") tag = "文生图(T2i)";
    else if (widgetName === "图生图模型") tag = "图生图(I2i)";
    return tag ? `${tag}｜${raw}` : raw;
}

function applyModelLabels(node) {
    for (const widget of node.widgets || []) {
        if (!MODEL_LABEL_WIDGETS.has(widget.name)) continue;
        widget.options = widget.options || {};
        widget.options.getOptionLabel = (value) => hxdQwenModelLabel(value, widget.name);
    }
    node.setDirtyCanvas?.(true, true);
}

// 纯函数：CLIP 或共享引擎接入时隐藏 GGUF 专属 widget（接入即关闭内置）。可离线测试。
// 两口任一接入 → 内置 GGUF 失效（后端互斥分支：CLIP > 共享引擎 > 内置 GGUF）。
// hidden 的 widget 不绘制、不占行但照常序列化，故不动 schema / widgets_values。
export function hxdQwenEngineHidden(clipConnected, engineConnected = false) {
    const hidden = Boolean(clipConnected) || Boolean(engineConnected);
    return { 文生图模型: hidden, 图生图模型: hidden, 视觉模型: hidden, 卸载模型: hidden };
}

function applyEngineVisibility(node) {
    if (!isNewQwenNode(node)) return;
    const clipSlot = node.inputs?.find((input) => input.name === CLIP_INPUT);
    const engineSlot = node.inputs?.find((input) => input.name === ENGINE_INPUT);
    const clipConnected = connected(clipSlot);
    const engineConnected = connected(engineSlot);
    const hidden = hxdQwenEngineHidden(clipConnected, engineConnected);
    let changed = false;
    for (const widget of node.widgets || []) {
        if (!Object.prototype.hasOwnProperty.call(hidden, widget.name)) continue;
        if (widget.hidden !== hidden[widget.name]) {
            widget.hidden = hidden[widget.name];
            changed = true;
        }
    }
    if (changed) {
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
    }
    // CLIP / 共享引擎接入即完全退出内置 LLM：不检查、不显示 llama-cpp 安装按钮。
    syncLlamaDependencyButton(node, Boolean(clipConnected) || Boolean(engineConnected));
}

function syncLlamaDependencyButton(node, hidden) {
    const widget = node._hxdLlamaInstallWidget;
    if (widget) {
        if (widget.hidden !== hidden) {
            widget.hidden = hidden;
            node._widgetSlotsDirty = true;
            node.setDirtyCanvas?.(true, true);
        }
        return;
    }
    if (!hidden) installLlamaDependencyButton(node);
}
const isHxdQwenNode = (node) => Boolean(node && (NODE_NAMES.has(node.comfyClass) || NODE_NAMES.has(node.type)));
const isNewQwenNode = (node) => Boolean(node && (node.comfyClass === "H_QwenPromptOptimizer" || node.type === "H_QwenPromptOptimizer"));
const systemInputName = (node) => (isNewQwenNode(node) ? SYSTEM_PROMPT_INPUT : LEGACY_SKILL_INPUT);
const PROMPT_HEIGHT_PROPERTY = "qwen_prompt_height";
const MIN_PROMPT_HEIGHT = 64;
const SEED_WIDGET_NAMES = new Set(["种子值", "seed"]);
const SEED_MODE_WIDGET_NAMES = new Set(["种子模式", "seed_mode"]);
const LAST_SEED_MODE_PROPERTY = "hxd_last_executed_seed_mode";
const LLAMA_STATUS_ROUTE = "/hxd/api/qwen_prompt/llama_status";
const LLAMA_INSTALL_ROUTE = "/hxd/api/qwen_prompt/install_llama";
const imageName = (index) => `图像_${String(index + 1).padStart(2, "0")}`;
const isImageInput = (slot) => {
    const name = String(slot?.name || "");
    return name.startsWith("图像_") || name.startsWith("image_");
};

function connected(slot) {
    return slot?.link != null;
}

function syncSkillInput(node) {
    const inputName = systemInputName(node);
    if (!node.inputs?.some((input) => input.name === inputName)) {
        node.addInput(inputName, "STRING", { shape: 7 });
    }
    const inputs = node.inputs;
    // New frontends resolve input.link by its current slot index, so capture
    // link ownership before changing the input order.
    const links = node.graph?.links;
    const inputLinks = inputs.map((input) => {
        const id = input.link;
        return id == null ? null : (links?.get ? links.get(id) : links?.[id]);
    });
    const originalInputs = [...inputs];
    const skillIndex = inputs.findIndex((input) => input.name === inputName);
    const [skill] = inputs.splice(skillIndex, 1);
    const skillLabel = isNewQwenNode(node) ? "系统提示词" : "skill";
    skill.label = skillLabel;
    skill.localized_name = skillLabel;
    const targetIndex = inputs.findLastIndex((input) => isImageInput(input)) + 1;
    inputs.splice(targetIndex, 0, skill);
    const movedLinks = originalInputs.flatMap((input, index) => {
        const link = inputLinks[index];
        const target = inputs.indexOf(input);
        return link && link.target_slot !== target ? [{ link, target }] : [];
    });
    // Free the old targets first: the topology store rejects occupied targets
    // when both skill and a displaced widget input have connections.
    movedLinks.forEach(({ link }, index) => { link.target_slot = inputs.length + index; });
    movedLinks.forEach(({ link, target }) => { link.target_slot = target; });
}

function promptWidget(node) {
    return node.widgets?.find((item) => item.name === "用户提示词" || item.name === "user_prompt");
}

function installBypassHook() {
    if (app._hxdQwenBypassHook) return;
    const originalGraphToPrompt = app.graphToPrompt;
    app.graphToPrompt = async function (graph = this.rootGraph || this.graph) {
        const bypassed = [];
        function visit(currentGraph, path = []) {
            for (const node of currentGraph._nodes || []) {
                const nodePath = [...path, node.id];
                if (isHxdQwenNode(node) && node.mode === 4) {
                    bypassed.push({ node, id: nodePath.join(":"), widget: promptWidget(node) });
                }
                if (node.isSubgraphNode?.()) visit(node.subgraph, nodePath);
            }
        }
        visit(graph);
        if (!bypassed.length) return originalGraphToPrompt.apply(this, arguments);

        // Serialize real prompt connections instead of ComfyUI's type-based bypass,
        // which can select skill or an unconnected input. No inference runs here.
        for (const { node } of bypassed) node.mode = 0;
        let prompt;
        try {
            prompt = await originalGraphToPrompt.call(this, graph);
        } finally {
            for (const { node } of bypassed) {
                if (node.mode === 0) node.mode = 4;
            }
        }
        for (const { id, widget } of bypassed) {
            const inputs = prompt.output[id]?.inputs;
            if (!inputs) continue;
            inputs["用户提示词"] ??= widget?.value ?? "";
            inputs.hxd_bypass = true;
            delete inputs[systemInputName(node)];
            for (const name of Object.keys(inputs)) {
                if (isImageInput({ name })) delete inputs[name];
            }
        }
        // Keep saved workflows in bypass mode; only the API prompt executes
        // the inexpensive string normalization above the model-loading path.
        const bypassIds = new Set(bypassed.map(({ node }) => node));
        function restoreWorkflow(savedGraph, liveGraph) {
            for (const saved of savedGraph.nodes || []) {
                const node = liveGraph.getNodeById(saved.id);
                if (bypassIds.has(node)) saved.mode = 4;
            }
            for (const saved of savedGraph.definitions?.subgraphs || []) {
                const subgraph = liveGraph.subgraphs?.get(saved.id);
                if (subgraph) restoreWorkflow(saved, subgraph);
            }
        }
        restoreWorkflow(prompt.workflow, graph);
        return prompt;
    };
    app._hxdQwenBypassHook = true;
}

function updateSeedWidget(node, seed) {
    const widget = node.widgets?.find((item) => SEED_WIDGET_NAMES.has(item.name));
    if (!widget || !Number.isFinite(Number(seed))) return;
    widget.value = Number(seed);
    widget.callback?.(widget.value);
}

function widgetValue(node, names) {
    return node.widgets?.find((item) => names.has(item.name))?.value;
}

function dependencyMessage(message, success = false) {
    const text = String(message || "未知错误");
    const escaped = text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;")
        .replaceAll("\n", "<br>");
    const content = success
        ? `<div style="display:flex;align-items:flex-start;gap:12px;color:#48c774;line-height:1.7;">`
            + `<span style="display:inline-flex;align-items:center;justify-content:center;flex:0 0 28px;width:28px;height:28px;border-radius:50%;background:#48c774;color:#fff;font-size:20px;font-weight:700;line-height:1;">✓</span>`
            + `<div>${escaped}</div></div>`
        : escaped;
    if (app.ui?.dialog?.show) app.ui.dialog.show(content);
    else window.alert(text);
}

async function installLlamaDependencyButton(node) {
    if (node._hxdLlamaDependencyChecked) return;
    node._hxdLlamaDependencyChecked = true;
    let status;
    try {
        const response = await api.fetchApi(LLAMA_STATUS_ROUTE, { cache: "no-store" });
        if (!response.ok) return;
        status = await response.json();
    } catch {
        return;
    }
    if (!status?.needs_install || node._hxdLlamaInstallWidget) return;
    const canInstall = status.supported === true;
    const label = "llama-cpp需0.3.48以上，点击自动安装";
    const widget = node.addWidget("button", label, null, async () => {
        if (!canInstall) {
            dependencyMessage(`${status.reason}\n请从以下地址手动安装：\n${status.release_url}`);
            window.open(status.release_url, "_blank", "noopener,noreferrer");
            return;
        }
        const confirmed = window.confirm(
            `${status.installed_version ? `当前 llama-cpp-python 版本：${status.installed_version}` : "当前未安装 llama-cpp-python"}`
            + `\n\n将使用当前 ComfyUI 的 Python 自动安装匹配 ${status.backend} 的最新官方 wheel。安装后必须完全重启 ComfyUI。`
            + "此安装需从github下载轮子，请确保网络能正常访问github才能安装成功。是否继续？",
        );
        if (!confirmed) return;
        widget.name = "正在安装 llama-cpp...";
        widget.label = widget.name;
        node.setDirtyCanvas?.(true, true);
        try {
            const response = await api.fetchApi(LLAMA_INSTALL_ROUTE, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ confirm: true }),
            });
            const result = await response.json();
            if (!response.ok || !result?.success) throw new Error(result?.message || `HTTP ${response.status}`);
            widget.name = "安装完成，请重启 ComfyUI";
            widget.label = widget.name;
            widget.callback = () => dependencyMessage(result.message, true);
            dependencyMessage(`${result.message}\n\n已安装：${result.wheel}`, true);
        } catch (error) {
            widget.name = "安装失败，点击重试";
            widget.label = widget.name;
            dependencyMessage(`llama-cpp-python 安装失败：\n${error?.message || error}\n\n可前往发布页手动安装：\n${status.release_url}`);
        }
        node.setDirtyCanvas?.(true, true);
    });
    widget.serialize = false;
    widget.options = { ...(widget.options || {}), serialize: false };
    node._hxdLlamaInstallWidget = widget;
    // 异步检查期间若已接上 CLIP / 共享引擎，创建后立即按当前连线状态再同步一次。
    applyEngineVisibility(node);
    requestAnimationFrame(() => applyPromptLayout(node, true));
}

function nextRandomSeed() {
    if (globalThis.crypto?.getRandomValues) {
        const value = new Uint32Array(1);
        globalThis.crypto.getRandomValues(value);
        return Number(value[0]) || 1;
    }
    return (Math.floor(Math.random() * 0xFFFFFFFF) + 1) >>> 0;
}

function prepareRuntimeSeeds() {
    const nodes = app.graph?._nodes || app.graph?._nodes_by_id && Object.values(app.graph._nodes_by_id) || [];
    for (const node of nodes) {
        if (!isHxdQwenNode(node)) continue;
        const mode = widgetValue(node, SEED_MODE_WIDGET_NAMES);
        if (mode === "随机") updateSeedWidget(node, nextRandomSeed());
    }
}

function prepareRuntimeSeedModes() {
    const nodes = app.graph?._nodes || app.graph?._nodes_by_id && Object.values(app.graph._nodes_by_id) || [];
    const restores = [];
    for (const node of nodes) {
        if (!isHxdQwenNode(node)) continue;
        const widget = node.widgets?.find((item) => SEED_MODE_WIDGET_NAMES.has(item.name));
        if (!widget) continue;
        const selectedMode = widget.value;
        const lastExecutedMode = node._hxdLastExecutedSeedMode
            || node.properties?.[LAST_SEED_MODE_PROPERTY];
        const queuedMode = selectedMode === "固定"
            && lastExecutedMode === "随机"
            ? "随机"
            : selectedMode;
        node._hxdQueuedSeedMode = selectedMode;
        if (queuedMode !== selectedMode) {
            widget.value = queuedMode;
            restores.push(() => { widget.value = selectedMode; });
        }
    }
    return restores;
}

function installQueueSeedHook() {
    if (app._hxdQwenRuntimeSeedHook) return;
    if (typeof app.queuePrompt !== "function") {
        setTimeout(installQueueSeedHook, 250);
        return;
    }
    const originalQueuePrompt = app.queuePrompt;
    app.queuePrompt = async function () {
        prepareRuntimeSeeds();
        const restores = prepareRuntimeSeedModes();
        try {
            return await originalQueuePrompt.apply(this, arguments);
        } finally {
            for (const restore of restores.reverse()) restore();
        }
    };
    app._hxdQwenRuntimeSeedHook = true;
}

function asPromptHeight(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(MIN_PROMPT_HEIGHT, Math.round(number)) : fallback;
}

function measurePromptLayout(node, widget) {
    const originalWidgetComputeSize = node._qwenOriginalWidgetComputeSize || widget.computeSize;
    const originalNodeComputeSize = node._qwenOriginalNodeComputeSize || node.computeSize;
    if (typeof originalWidgetComputeSize !== "function" || typeof originalNodeComputeSize !== "function") {
        return null;
    }

    const currentComputeSize = widget.computeSize;
    widget.computeSize = originalWidgetComputeSize;
    const naturalWidgetSize = originalWidgetComputeSize.call(widget, node.size?.[0]) || [0, 160];
    const naturalNodeSize = originalNodeComputeSize.call(node) || [0, 0];
    widget.computeSize = currentComputeSize;

    const naturalPromptHeight = Math.max(MIN_PROMPT_HEIGHT, Math.round(Number(naturalWidgetSize[1] || 160)));
    const fixedNodeHeight = Math.max(0, Math.round(Number(naturalNodeSize[1] || 0) - naturalPromptHeight));
    return { originalWidgetComputeSize, originalNodeComputeSize, naturalPromptHeight, fixedNodeHeight };
}

function applyPromptLayout(node, forceSize = false) {
    const widget = promptWidget(node);
    if (!widget) return;

    if (!node._qwenOriginalWidgetComputeSize) node._qwenOriginalWidgetComputeSize = widget.computeSize;
    if (!node._qwenOriginalNodeComputeSize) node._qwenOriginalNodeComputeSize = node.computeSize;
    const layout = measurePromptLayout(node, widget);
    if (!layout) return;

    const hadSavedHeight = node.properties && Object.prototype.hasOwnProperty.call(node.properties, PROMPT_HEIGHT_PROPERTY);
    const initialHeight = Math.max(MIN_PROMPT_HEIGHT, Math.round(layout.naturalPromptHeight * 0.5));
    const savedHeight = hadSavedHeight
        ? asPromptHeight(node.properties[PROMPT_HEIGHT_PROPERTY], initialHeight)
        : initialHeight;

    node.properties = node.properties || {};
    node.properties[PROMPT_HEIGHT_PROPERTY] = savedHeight;
    node._qwenPromptFixedNodeHeight = layout.fixedNodeHeight;
    node._qwenPromptHeight = savedHeight;
    node._qwenPromptReady = false;
    widget.computeSize = () => [0, node._qwenPromptHeight];

    const expectedHeight = layout.fixedNodeHeight + savedHeight;
    if (forceSize || !Array.isArray(node.size) || Math.abs(Number(node.size[1]) - expectedHeight) > 1) {
        node._qwenPromptInternalResize = true;
        node.setSize?.([Math.max(1, Number(node.size?.[0]) || 1), expectedHeight]);
        node._qwenPromptInternalResize = false;
    }
    node._qwenPromptReady = true;
    node.setDirtyCanvas?.(true, true);
}

function updatePromptHeightFromNodeSize(node, size) {
    if (!node._qwenPromptReady || node._qwenPromptInternalResize) return;
    const totalHeight = Number(size?.[1] ?? node.size?.[1]);
    const fixedHeight = Number(node._qwenPromptFixedNodeHeight);
    if (!Number.isFinite(totalHeight) || !Number.isFinite(fixedHeight)) return;
    const nextHeight = asPromptHeight(totalHeight - fixedHeight, node._qwenPromptHeight || MIN_PROMPT_HEIGHT);
    if (Math.abs(nextHeight - node._qwenPromptHeight) <= 1) return;
    node._qwenPromptHeight = nextHeight;
    node.properties = node.properties || {};
    node.properties[PROMPT_HEIGHT_PROPERTY] = nextHeight;
    node.setDirtyCanvas?.(true, true);
}

function sync(node) {
    let inputs = node.inputs || [];
    let imageIndexes = inputs
        .map((slot, index) => ({ slot, index }))
        .filter(({ slot }) => isImageInput(slot));
    if (!imageIndexes.length) {
        node.addInput(imageName(0), "IMAGE");
        imageIndexes = [{ slot: node.inputs[node.inputs.length - 1], index: node.inputs.length - 1 }];
    }
    let lastConnected = -1;
    imageIndexes.forEach(({ slot }, imageIndex) => {
        if (connected(slot)) lastConnected = Math.max(lastConnected, imageIndex);
    });
    const target = Math.min(MAX_IMAGES, Math.max(1, lastConnected + 2));
    while (imageIndexes.length > target) {
        const last = imageIndexes[imageIndexes.length - 1];
        if (connected(last.slot)) break;
        node.removeInput(last.index);
        imageIndexes = (node.inputs || [])
            .map((slot, index) => ({ slot, index }))
            .filter(({ slot }) => isImageInput(slot));
    }
    while (imageIndexes.length < target) {
        node.addInput(imageName(imageIndexes.length), "IMAGE");
        imageIndexes = (node.inputs || [])
            .map((slot, index) => ({ slot, index }))
            .filter(({ slot }) => isImageInput(slot));
    }
    const slots = node.inputs || [];
    let number = 0;
    for (const slot of slots) {
        if (!isImageInput(slot)) continue;
        slot.name = imageName(number);
        slot.label = `图像 ${number + 1}`;
        number += 1;
    }
    syncSkillInput(node);
    node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
    name: "HXD.QwenPromptOptimizer",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (!NODE_NAMES.has(nodeData?.name)) return;
        installBypassHook();
        installQueueSeedHook();
        const originalConfigureNode = nodeType.prototype.configure;
        nodeType.prototype.configure = function (config) {
            // Core may restore all declared image slots and reorder widget inputs.
            // Keep the saved order before clipboard links reconnect by slot index.
            const inputNames = config?.inputs?.map((input) => input.name);
            const result = originalConfigureNode.apply(this, arguments);
            if (inputNames) {
                const inputs = new Map(this.inputs.map((input) => [input.name, input]));
                this.inputs = [
                    ...inputNames.map((name) => inputs.get(name)).filter(Boolean),
                    ...this.inputs.filter((input) => !inputNames.includes(input.name) && !isImageInput(input)),
                ];
            }
            applyModelLabels(this);
            this._hxdQwenScheduleSync?.();
            return result;
        };

        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            originalCreated?.apply(this, arguments);
            applyModelLabels(this);
            this._hxdQwenSyncQueued = false;
            this._hxdQwenScheduleSync = () => {
                if (this._hxdQwenSyncQueued) return;
                this._hxdQwenSyncQueued = true;
                requestAnimationFrame(() => {
                    this._hxdQwenSyncQueued = false;
                    sync(this);
                });
            };
            this._hxdQwenScheduleSync();
            applyEngineVisibility(this);
            requestAnimationFrame(() => applyPromptLayout(this, false));
        };
        const originalResize = nodeType.prototype.onResize;
        nodeType.prototype.onResize = function () {
            originalResize?.apply(this, arguments);
            updatePromptHeightFromNodeSize(this, arguments[0]);
        };
        const originalConnections = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            originalConnections?.apply(this, arguments);
            this._hxdQwenScheduleSync?.();
            applyEngineVisibility(this);
            requestAnimationFrame(() => applyPromptLayout(this, false));
        };
        const originalConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            originalConfigure?.apply(this, arguments);
            applyModelLabels(this);
            this._hxdQwenScheduleSync?.();
            applyEngineVisibility(this);
            requestAnimationFrame(() => applyPromptLayout(this, true));
        };
        const originalExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            originalExecuted?.apply(this, arguments);
            const seed = Array.isArray(message?.seed) ? message.seed[0] : message?.seed;
            updateSeedWidget(this, seed);
            if (this._hxdQueuedSeedMode) {
                this._hxdLastExecutedSeedMode = this._hxdQueuedSeedMode;
                this.properties = this.properties || {};
                this.properties[LAST_SEED_MODE_PROPERTY] = this._hxdQueuedSeedMode;
            }
        };
    },
});
