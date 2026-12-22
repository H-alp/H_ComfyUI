// HXD 简易数学计算 —— 节点内嵌结果显示（int/float/boolean）。
// 后端 nodes/simple_math.py 回传 ui = {"hxd_simple_math": [payload]}，
// V1 get_output_from_returns 会展开一层，故 payload 必为列表中的对象。
// 无第三方依赖；沿用项目配色 var(--primary) 兜底 #0b8ce9。
import { app } from "../../scripts/app.js";

const UI_KEY = "hxd_simple_math";
const WIDGET_NAME = "hxd_simple_math_result";
const PROP = "hxd_simple_math_result";

function fmt(value) {
  if (Array.isArray(value)) return "[" + value.map(fmt).join(", ") + "]";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

function render(node, payload) {
  const root = node._hxdSimpleMathRoot;
  if (!root) return;
  const formula = document.createElement("div");
  formula.className = "hxd-sm-formula";
  formula.textContent = payload.formula ? `ƒ ${payload.formula}` : "ƒ —";
  const row = document.createElement("div");
  row.className = "hxd-sm-row";
  row.textContent =
    `int: ${fmt(payload.int)}   float: ${fmt(payload.float)}   bool: ${fmt(payload.boolean)}`;
  root.replaceChildren(formula, row);
  if (payload.error) {
    const err = document.createElement("div");
    err.className = "hxd-sm-error";
    err.textContent = `⚠ ${payload.error}`;
    root.appendChild(err);
  }
  node.setDirtyCanvas?.(true, true);
}

function ensureWidget(node) {
  if (node._hxdSimpleMathRoot) return;
  const root = document.createElement("div");
  root.className = "hxd-simple-math-result";
  node._hxdSimpleMathRoot = root;
  const widget = node.addDOMWidget(WIDGET_NAME, "hxd_simple_math", root, {
    serialize: false, hideOnZoom: false,
    getMinHeight: () => 54, getMaxHeight: () => undefined,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
  });
  if (widget) {
    widget.serialize = false;
    if (widget.visibility?.surfaces) {
      widget.visibility.surfaces.canvas = "shown";
      widget.visibility.surfaces.vueNode = "shown";
      widget.visibility.surfaces.panel = "never";
    }
    widget.options ??= {};
    widget.options.minNodeSize = [240, 130];
  }
  node._hxdSimpleMathWidget = widget;
}

function injectCSS() {
  if (document.getElementById("hxd-simple-math-css")) return;
  const style = document.createElement("style");
  style.id = "hxd-simple-math-css";
  style.textContent = `
.hxd-simple-math-result{font:11px/1.45 ui-monospace,Consolas,monospace;color:#d8d8d8;
  background:rgba(0,0,0,.22);border:1px solid rgba(11,140,233,.35);border-radius:4px;
  padding:4px 7px;min-height:48px;box-sizing:border-box;overflow:hidden;white-space:pre-wrap;}
.hxd-simple-math-result .hxd-sm-formula{color:var(--primary,#0b8ce9);font-weight:600;margin-bottom:3px;}
.hxd-simple-math-result .hxd-sm-row{word-break:break-all;}
.hxd-simple-math-result .hxd-sm-error{color:#e08b6b;margin-top:3px;}
`;
  document.head.appendChild(style);
}

app.registerExtension({
  name: "HXD.SimpleMath",
  setup() { injectCSS(); },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "SimpleMathHXD") return;

    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = origConfigure?.apply(this, arguments);
      const saved = this.properties?.[PROP];
      if (saved) {
        ensureWidget(this);
        render(this, saved);
      }
      return result;
    };

    const origExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      const result = origExecuted?.apply(this, arguments);
      const payload = message?.[UI_KEY]?.[0];
      if (payload) {
        ensureWidget(this);
        this.properties = this.properties || {};
        this.properties[PROP] = payload;
        render(this, payload);
      }
      return result;
    };
  },
});
