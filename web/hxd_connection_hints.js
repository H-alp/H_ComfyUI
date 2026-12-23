// 拖线上下文菜单快捷入口：在槽位连接菜单里补 HXD 常用配对节点。
// 独立扩展，与 KJNodes 的 Set/Get 注入互不依赖（即使装回 KJNodes 也生效）。
// 纯函数 hxdConnectionHintFor / hxdHintSlotIndex 供离线测试抽取（new Function）。
import { app } from "../../scripts/app.js";

// 每条 hint：从输出口拖(from) 或从输入口拖(to) 时命中；
// targetInput/sourceOutput 用端口名定位，端口顺序变化也不会接错口。
const HXD_CONNECTION_HINTS = [
    {
        to: "H_QwenPromptOptimizer", input: "系统提示词",
        nodeType: "SystemPromptLibrary", sourceOutput: "系统提示词",
        label: "系统提示词库",
    },
    {
        from: "H_layoutBBox", output: "elements",
        nodeType: "HMossImageLayoutPrompt", targetInput: "element",
        label: "H_MossImageLayoutPrompt",
        after: "MOSSImageLayoutPrompt", // 贴着系统同类节点下方；菜单里没有该项时回退末尾
    },
    {
        to: "HMossImageLayoutPrompt", input: "element",
        nodeType: "H_layoutBBox", sourceOutput: "elements",
        label: "H_layoutBBox 布局框",
    },
    {
        from: "H_layoutBBox", output: "boxes",
        nodeType: "HBoxReversePromptFromQwenVL", targetInput: "boxes",
        label: "H_Box Reverse Prompt (Qwen-VL)",
    },
    {
        to: "HBoxReversePromptFromQwenVL", input: "boxes",
        nodeType: "H_layoutBBox", sourceOutput: "boxes",
        label: "H_layoutBBox 布局框",
    },
    {
        fromAny: true, outputType: "IMAGE", // 任意图像出口都能拉出对比节点
        nodeType: "ImageCompareHXD", targetInput: "image_a",
        label: "图像对比",
    },
    {
        from: "ModelPreviewOverrideHXD", output: "model",
        nodeType: "GetPreviewOverrideFramesHXD", targetInput: "model",
        label: "获取预览帧（每步 IMAGE）",
    },
    {
        to: "GetPreviewOverrideFramesHXD", input: "model",
        nodeType: "ModelPreviewOverrideHXD", sourceOutput: "model",
        label: "模型预览覆盖（实时画板）",
    },
    {
        from: "GetPreviewOverrideFramesHXD", output: "frames",
        nodeType: "PreviewFramesGridHXD", targetInput: "frames",
        label: "预览帧拼图（网格）",
    },
];

// 端口名 → 索引；找不到时回退 0，保证仍能连上（多数目标首口就是主口）。
export function hxdHintSlotIndex(node, name, isInput) {
    if (!node || !name) return -1;
    const list = isInput ? node.inputs : node.outputs;
    if (!Array.isArray(list)) return -1;
    const i = list.findIndex((s) => s && s.name === name);
    return i >= 0 ? i : 0;
}

// 纯函数：按当前拖线方向、节点 type、端口名返回要插入菜单的 hint 列表。
export function hxdConnectionHintFor(optPass) {
    if (!optPass) return [];
    const isFrom = !!(optPass.nodeFrom && optPass.slotFrom != null);
    const node = isFrom ? optPass.nodeFrom : optPass.nodeTo;
    if (!node) return [];
    const slot = isFrom ? optPass.slotFrom : optPass.slotTo;
    const list = isFrom ? node.outputs : node.inputs;
    let slotObj = null;
    if (typeof slot === "number") slotObj = list?.[slot] ?? null;
    else if (slot && typeof slot === "object") slotObj = slot;
    const slotName = slotObj?.name ?? null;
    const slotType = slotObj?.type ?? null;
    if (!slotName && !slotType) return [];
    const type = node.type || node.comfyClass || "";
    return HXD_CONNECTION_HINTS
        .filter((h) => {
            if (isFrom) {
                if (h.fromAny) return !!h.outputType && slotType === h.outputType;
                return h.from === type && h.output === slotName;
            }
            return h.to === type && h.input === slotName;
        })
        .map((h) => ({ ...h, isFrom }));
}

function hxdCreateHintNode(hint, optPass) {
    const node = LiteGraph.createNode(hint.nodeType);
    if (!node) return false;
    const graph = app.canvas?.graph || app.graph;
    if (!graph) return false;
    graph.add(node);
    node.pos = [optPass.e?.canvasX ?? 0, optPass.e?.canvasY ?? 0];
    const rerouteId = optPass.afterRerouteId;
    if (hint.isFrom && optPass.nodeFrom) {
        const out = typeof optPass.slotFrom === "number"
            ? optPass.slotFrom
            : optPass.nodeFrom.findOutputSlot(optPass.slotFrom?.name);
        const inn = hxdHintSlotIndex(node, hint.targetInput, true);
        if (out >= 0 && inn >= 0) optPass.nodeFrom.connect(out, node, inn, rerouteId);
    } else if (optPass.nodeTo) {
        const inn = typeof optPass.slotTo === "number"
            ? optPass.slotTo
            : optPass.nodeTo.findInputSlot(optPass.slotTo?.name);
        const out = hxdHintSlotIndex(node, hint.sourceOutput, false);
        if (out >= 0 && inn >= 0) node.connect(out, optPass.nodeTo, inn, rerouteId);
    }
    graph.change?.();
    app.canvas.setDirty?.(true, true);
    return true;
}

app.registerExtension({
    name: "HXD.ConnectionHints",
    async setup(app) {
        if (typeof LiteGraph?.ContextMenu !== "function") return;
        const OrigCM = LiteGraph.ContextMenu;

        // 全局只替换一次 ContextMenu：读 canvas 上由 showConnectionMenu wrapper 放入的 optPass。
        // KJNodes 用同样的拦截手法，它临时替换 ContextMenu 时会把本 wrapper 当作 OrigCM，
        // 两套注入因此可链式共存，不会互相覆盖。
        LiteGraph.ContextMenu = function (options, menuOpts) {
            const pending = app.canvas.__hxdConnectionHint;
            if (!pending || !Array.isArray(options) || !menuOpts) return new OrigCM(options, menuOpts);
            const hints = hxdConnectionHintFor(pending);
            if (!hints.length) return new OrigCM(options, menuOpts);

            const origCb = menuOpts.callback;
            // 只有 KJ 的 Set/Get 留在顶部；HXD 快捷项一律放下面：
            // 优先贴着同类官方节点（如 MOSSImageLayoutPrompt）下方，找不到锚点就放菜单末尾。
            let cursor = -1;
            for (const h of hints) {
                let at = h.after ? options.indexOf(h.after) : -1;
                if (at === -1) at = options.length;
                else {
                    at += 1;
                    if (cursor >= at) at = cursor + 1;
                }
                options.splice(at, 0, h.label);
                cursor = at;
            }

            menuOpts.callback = function (v, cbOpts, e) {
                const hit = hints.find((h) => h.label === v);
                if (hit) {
                    hxdCreateHintNode(hit, pending);
                    return;
                }
                return origCb?.call(this, v, cbOpts, e);
            };
            return new OrigCM(options, menuOpts);
        };
        LiteGraph.ContextMenu.prototype = OrigCM.prototype;

        const origShow = app.canvas.showConnectionMenu.bind(app.canvas);
        app.canvas.showConnectionMenu = function (optPass) {
            app.canvas.__hxdConnectionHint = optPass;
            try {
                return origShow(optPass);
            } finally {
                app.canvas.__hxdConnectionHint = null;
            }
        };
    },
});
