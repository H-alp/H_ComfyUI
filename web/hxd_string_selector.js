// HXD 字符串选择 —— 节点内嵌选中结果显示。
// 后端 nodes/string_selector.py 回传 ui = {"hxd_string_selector": [payload]}，
// V1 get_output_from_returns 会展开一层，故 payload 必为列表中的对象。
// 无第三方依赖；沿用项目配色 var(--primary) 兜底 #0b8ce9。
import { app } from "../../scripts/app.js";

const UI_KEY = "hxd_string_selector";
const WIDGET_NAME = "hxd_string_selector_result";
const PROP = "hxd_string_selector_result";

function render(node, payload) {
  const root = node._hxdStringSelectorRoot;
  if (!root) return;
  const head = document.createElement("div");
  head.className = "hxd-ss-head";
  head.textContent = `select ${payload.select ?? 0}${payload.multiline ? " · #分段" : " · 按行"}`;
  const body = document.createElement("div");
  body.className = "hxd-ss-body";
  body.textContent = payload.selected !== undefined && payload.selected !== null
    ? (payload.selected === "" ? "（空字符串）" : payload.selected)
    : "—";
  root.replaceChildren(head, body);
  node.setDirtyCanvas?.(true, true);
}

function ensureWidget(node) {
  if (node._hxdStringSelectorRoot) return;
  const root = document.createElement("div");
  root.className = "hxd-string-selector-result";
  node._hxdStringSelectorRoot = root;
  const widget = node.addDOMWidget(WIDGET_NAME, "hxd_string_selector", root, {
    serialize: false, hideOnZoom: false,
    getMinHeight: () => 40, getMaxHeight: () => undefined,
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
    widget.options.minNodeSize = [220, 120];
  }
  node._hxdStringSelectorWidget = widget;
}

function injectCSS() {
  if (document.getElementById("hxd-string-selector-css")) return;
  const style = document.createElement("style");
  style.id = "hxd-string-selector-css";
  style.textContent = `
.hxd-string-selector-result{font:11px/1.45 ui-monospace,Consolas,monospace;color:#d8d8d8;
  background:rgba(0,0,0,.22);border:1px solid rgba(11,140,233,.35);border-radius:4px;
  padding:4px 7px;min-height:36px;box-sizing:border-box;overflow:hidden;white-space:pre-wrap;}
.hxd-string-selector-result .hxd-ss-head{color:var(--primary,#0b8ce9);font-weight:600;margin-bottom:3px;}
.hxd-string-selector-result .hxd-ss-body{word-break:break-all;}
`;
  document.head.appendChild(style);
}

app.registerExtension({
  name: "HXD.StringSelector",
  setup() { injectCSS(); },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "StringSelectorHXD") return;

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
