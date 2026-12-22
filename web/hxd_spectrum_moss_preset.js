// Spectrum MOSS 步数预设：下拉选 25/50 步时批量填入推荐参数。
// 预设仅是前端填值入口，真正的参数值仍是各输入项当前值（后端不读 preset）。
import { app } from "../../scripts/app.js";

const NODE_SPECS = {
    SpectrumMOSSImageManual: {
        fields: {
            warmup_steps: { "25步 / er_sde": 5, "50步 / Euler": 8 },
            max_consecutive_forecasts: { "25步 / er_sde": 1, "50步 / Euler": 2 },
        },
    },
    SpectrumMOSSImageAdaptive: {
        fields: {
            warmup_steps: { "25步 / er_sde": 5, "50步 / Euler": 8 },
            detail_guard_steps: { "25步 / er_sde": 4, "50步 / Euler": 8 },
        },
    },
};

const CUSTOM = "自定义";
const PRESET_NAME = "preset";

function findWidget(node, name) {
    return node?.widgets?.find((widget) => widget.name === name);
}

function isPresetValue(value) {
    return value === "25步 / er_sde" || value === "50步 / Euler";
}

// 选预设 → 把每个受控参数设成该预设的值，并触发其 callback 让 ComfyUI 记录脏状态。
function applyPreset(node, spec, preset) {
    if (!isPresetValue(preset)) return;
    node._hxdMossApplying = true;
    try {
        for (const [name, values] of Object.entries(spec.fields)) {
            const widget = findWidget(node, name);
            const value = values[preset];
            if (widget && value !== undefined) {
                widget.value = value;
                widget.callback?.(widget.value);
            }
        }
        node.setDirtyCanvas?.(true, true);
    } finally {
        node._hxdMossApplying = false;
    }
}

// 手动改受控参数 → 把下拉切回「自定义」，避免下拉显示与参数值不一致。
function markCustom(node) {
    if (node._hxdMossApplying) return;
    const presetWidget = findWidget(node, PRESET_NAME);
    if (!presetWidget || presetWidget.value === CUSTOM) return;
    presetWidget.value = CUSTOM;
    presetWidget.callback?.(CUSTOM);
    node.setDirtyCanvas?.(true, true);
}

function install(node, spec) {
    if (node._hxdMossPresetInstalled) return;
    const presetWidget = findWidget(node, PRESET_NAME);
    if (!presetWidget) return;
    node._hxdMossPresetInstalled = true;

    const originalPresetCallback = presetWidget.callback;
    presetWidget.callback = function (...args) {
        originalPresetCallback?.apply(this, args);
        applyPreset(node, spec, presetWidget.value);
    };

    for (const name of Object.keys(spec.fields)) {
        const widget = findWidget(node, name);
        if (!widget) continue;
        const originalCallback = widget.callback;
        widget.callback = function (...args) {
            originalCallback?.apply(this, args);
            markCustom(node);
        };
    }
}

app.registerExtension({
    name: "HXD.SpectrumMOSSPreset",
    beforeRegisterNodeDef(nodeType, nodeData) {
        const spec = NODE_SPECS[nodeData?.name];
        if (!spec) return;

        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = originalCreated?.apply(this, arguments);
            install(this, spec);
            return result;
        };

        // 旧工作流加载会走 configure 恢复 widgets_values；此时只重装 hook，
        // 不主动改参数值，避免把用户已保存的值覆盖成预设。
        const originalConfigure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (...args) {
            const result = originalConfigure?.apply(this, args);
            install(this, spec);
            return result;
        };
    },
});
