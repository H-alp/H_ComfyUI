// H_Constant / H_Glow 的色轮面板。
// - H_Constant：color 是 #RRGGBB 字符串（不改后端 INPUT_TYPES），色轮通过自定义
//   getRgb/setRgb 读写该 hex widget，与现有色块/吸管（hxd_color_constant.js）共存；
//   仍用「高级 ▾」单面板。
// - H_Glow：与 H_ColorCorrect 同款收纳逻辑——gain 参数行上方带「高级 ▸」按钮，
//   展开后色轮就近出现在 gain 下方；实时刷新置顶；节点高度锁死不留空白。
//   gain 是总强度，gain_r/g/b 是逐通道染色权重（0-1）；色轮读写 gain_r/g/b，
//   不传 globalName（gain 标量不是死参数，镜像会双重缩放）。
import { app } from "../../scripts/app.js";
import { attachAdvancedWheelPanel, chainPanelConfigure } from "./hxd_shared/advanced_wheel_panel.mjs";
import { attachInlineWheels } from "./hxd_shared/inline_wheel_panel.mjs?v=20261224c";
import { hexToRgb, rgbToHex } from "./hxd_shared/color_wheel.mjs";
import { normalizeHex } from "./hxd_shared/color_picker.mjs";

console.log("[HXD.Glow] v4 relaxed-exit loaded");

const PANEL_CONSTANT = "hxd_constant_wheel_panel";
const GLOW_WHEELS = [
  { key: "gain", label: "gain 染色", param: "gain", title: "gain 染色", max: 1, fallback: [1, 1, 1] },
];

function findWidget(node, name) {
  return node?.widgets?.find((w) => w.name === name);
}

// 1.59+ setValue(value, { node, canvas })：内部已调 callback，勿重复调用。
function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

function attachConstant(node) {
  const colorW = findWidget(node, "color");
  if (!colorW) return;
  attachAdvancedWheelPanel({
    node,
    panelName: PANEL_CONSTANT,
    buttonLabel: "高级",
    wheels: [{
      prefix: "constant_color",
      title: "color 纯色",
      max: 1,
      fallback: () => hexToRgb(normalizeHex(colorW.value, "#000000")),
      getRgb: () => hexToRgb(normalizeHex(colorW.value, "#000000")),
      setRgb: (rgb) => setWidgetValue(colorW, node, rgbToHex(rgb)),
    }],
  });
}

function attachGlow(node) {
  if (!["gain_r", "gain_g", "gain_b"].every((n) => findWidget(node, n))) return null;
  return attachInlineWheels(node, {
    specs: GLOW_WHEELS,
    propPrefix: "hxd_glow_grp",
    liveProp: "hxd_glow_live",
    watch: ["size", "threshold", "soft", "gain", "mix", "gain_r", "gain_g", "gain_b"],
    hideNames: ["gain_r", "gain_g", "gain_b"],
    baseRows: 5,
  });
}

app.registerExtension({
  name: "HXD.GainConstantWheels",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name === "H_Constant") {
      const created = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const r = created?.apply?.(this, arguments);
        try { attachConstant(this); } catch (e) { console.warn("[HXD] constant wheel panel failed", e); }
        return r;
      };
      chainPanelConfigure({ nodeType: nodeType.prototype, panelName: PANEL_CONSTANT, buttonLabel: "高级" });
    } else if (nodeData?.name === "H_Glow") {
      const created = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const r = created?.apply?.(this, arguments);
        try { this._hxdGlowPanel = attachGlow(this); }
        catch (e) { console.warn("[HXD] glow wheel panel failed", e); }
        return r;
      };
      const configured = nodeType.prototype.onConfigure;
      nodeType.prototype.onConfigure = function () {
        const r = configured?.apply?.(this, arguments);
        this._hxdGlowPanel?.syncFromProperties();
        return r;
      };
    }
  },
});
