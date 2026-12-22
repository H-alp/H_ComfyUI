// QwenTextEncodeNoNegative 的 resolution 输入兜底。
//
// 现象：工作流里 resolution widget 变成空字符串（V3 前端 number 控件被清空，
// 或旧工作流保存了 ""），出图前 execution.py 对 INT 直接 int(val) 抛
// "invalid literal for int() with base 10: ''"，整个 prompt 被判无效。
// 后端 execute 里的 `resolution or 1024` 来不及生效（转换发生在 execute 之前），
// 所以只能在写 prompt 前把 widget 值规范化。
//
// 不依赖任何第三方模块；系统蓝等 UI 无关；只保证 widget 恒为有效整数。

import { app } from "../../scripts/app.js";

const NODE_NAME = "QwenTextEncodeNoNegative";
const DEFAULT_RESOLUTION = 1024;

function normalizeResolution(node) {
  const state = node._hxdQwenTe;
  if (state?.writing) return;
  const widget = node.widgets?.find((w) => w.name === "resolution");
  if (!widget) return;
  const raw = widget.value;
  let value = Number(raw);
  if (raw === "" || raw === null || raw === undefined || !Number.isFinite(value)) {
    value = DEFAULT_RESOLUTION;
  }
  value = Math.max(0, Math.min(4096, Math.round(value)));
  if (value === Number(raw)) return;
  if (state) state.writing = true;
  try {
    if (typeof widget.setValue === "function") {
      widget.setValue(value, { node, canvas: app.canvas });
    } else {
      widget.value = value;
      widget.callback?.(value);
    }
  } finally {
    if (state) state.writing = false;
  }
}

app.registerExtension({
  name: "HXD.QwenTextEncodeNoNegative",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_NAME) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      this._hxdQwenTe = { writing: false };
      normalizeResolution(this);

      const originalConfigure = this.onConfigure;
      this.onConfigure = function () {
        const configured = originalConfigure?.apply(this, arguments);
        // configure 之后 widget 才带上工作流里的值：同步修一次 + 延后一帧再兜底。
        normalizeResolution(this);
        requestAnimationFrame(() => normalizeResolution(this));
        return configured;
      };

      const originalChanged = this.onWidgetChanged;
      this.onWidgetChanged = function (name) {
        const changed = originalChanged?.apply(this, arguments);
        if (name === "resolution") normalizeResolution(this);
        return changed;
      };
      return result;
    };
  },
});
