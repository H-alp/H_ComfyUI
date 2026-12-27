// H_Transform / H_Text —— 低频参数收进「高级」折叠。
//
// 主区保留常用排版与变换参数，「高级 ▸」按钮紧跟在 scale 下方；
// 只有展开后文本框对齐/尺寸、细分缩放、斜切、旋转中心、重采样滤镜与文字描边/阴影才显示。
// 所有 widget 仍在原位置参与序列化与执行，故 H_Merge 画板的 writeTransform
// 与实时刷新监听不受 hidden 影响。
//
// 依据（ComfyUI 1.59 前端源码，沿用 hxd_image_sharpen.js 的已验证做法）：
//   - BaseWidget.hidden 官方 getter/setter，写 _visibility.suppression.byExtension；
//   - widget.serialize === false 的按钮不占 widgets_values 位置，插在 scale 之后不影响回填；
//   - hidden 的 widget 不绘制、不占行，_arrangeWidgets 自动重排并收缩节点高度；
//   - 改 hidden 后需 node._widgetSlotsDirty = true + setDirtyCanvas 触发重排/重绘；
//   - canvas 与 Vue(Nodes 2.0) 渲染器都读同一 _visibility。

import { app } from "../../scripts/app.js";
import { hxdAdvancedToggleHidden } from "./hxd_shared/advanced_toggle.mjs?v=20261226e";
import { hxdAttachNodeHeightLock } from "./hxd_shared/node_height_lock.mjs?v=20261226e";

const NODE_TYPES = ["H_Transform", "H_Text"];
const TRANSFORM_ADV = [
  "scale_x", "scale_y",
  "skew_x", "skew_y", "skew_order",
  "center_x", "center_y",
  "filter",
];
const TEXT_ADV = [
  "align", "valign", "box_width", "box_height",
  ...TRANSFORM_ADV,
  "stroke_width", "stroke_color",
  "shadow_opacity", "shadow_color", "shadow_blur",
  "shadow_offset_x", "shadow_offset_y",
];
const ADV_BY_CLASS = { H_Transform: TRANSFORM_ADV, H_Text: TEXT_ADV };
const ANCHOR_WIDGET = "scale";
const BTN_NAME = "hxd_transform_advanced";

/** 按节点类别返回受折叠控制的 widget 名列表。 */
export function hxdTransformAdvancedWidgets(nodeClass = "H_Transform") {
  return ADV_BY_CLASS[nodeClass] || TRANSFORM_ADV;
}

/** 纯函数：给定是否展开，返回各高级 widget 的 hidden 值。可离线测试。 */
export function hxdTransformAdvancedHidden(expanded, nodeClass = "H_Transform") {
  return hxdAdvancedToggleHidden(hxdTransformAdvancedWidgets(nodeClass), expanded);
}

/** 纯函数：高级按钮应插在 scale 之后（scale_x 之前），使展开项出现在 scale 下方。 */
export function hxdTransformAdvancedButtonIndex(widgets = []) {
  const i = widgets.findIndex((it) => it.name === ANCHOR_WIDGET);
  return i >= 0 ? i + 1 : widgets.length;
}

function applyHidden(node, expanded, nodeClass) {
  const names = hxdTransformAdvancedWidgets(nodeClass);
  const hidden = hxdTransformAdvancedHidden(expanded, nodeClass);
  for (const name of names) {
    const w = node.widgets?.find((it) => it.name === name);
    if (w) w.hidden = hidden[name];
  }
  node._widgetSlotsDirty = true;
  node.setDirtyCanvas?.(true, true);
  // 公共锁高：litegraph 只撑高不缩小，折叠后必须每帧把 node.size 压回可见行总高。
  node.__hxdNodeHeightLock?.forceHeight();
}

function ensureAdvanced(node, nodeClass) {
  hxdAttachNodeHeightLock(node, { rowHeight: 26 });
  const names = hxdTransformAdvancedWidgets(nodeClass);
  const hasTarget = node.widgets?.some((w) => w.name === names[0]);
  const hasBtn = node.widgets?.some((w) => w.__hxdAdvancedBtn);
  if (hasTarget && !hasBtn) {
    const displayName = (expanded) => (expanded ? "高级 ▾" : "高级 ▸");
    let expanded = !!node.properties?.[BTN_NAME];
    // LiteGraph 的按钮 widget 以 name 作为显示文本，故用中文 label 作 name，
    // 内部用 __hxdAdvancedBtn 标记识别，展开态存 properties（随工作流序列化）。
    const btn = node.addWidget("button", displayName(expanded), null, () => {
      expanded = !expanded;
      btn.name = displayName(expanded);
      try { node.properties[BTN_NAME] = expanded; } catch (_) {}
      applyHidden(node, expanded, nodeClass);
    });
    btn.__hxdAdvancedBtn = true;
    btn.serialize = false;
    // addWidget 默认追加到末尾；移到 scale 之后，展开项才「从相应的 scale 下出现」。
    const idx = hxdTransformAdvancedButtonIndex(node.widgets.filter((w) => w !== btn));
    const at = node.widgets.indexOf(btn);
    if (at >= 0 && at !== idx) {
      node.widgets.splice(at, 1);
      node.widgets.splice(Math.min(idx, node.widgets.length), 0, btn);
    }
  }
  const expanded = !!node.properties?.[BTN_NAME];
  const btn = node.widgets?.find((w) => w.__hxdAdvancedBtn);
  if (btn) btn.name = expanded ? "高级 ▾" : "高级 ▸";
  applyHidden(node, expanded, nodeClass);
}

app.registerExtension({
  name: "HXD.TransformAdvanced",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (!NODE_TYPES.includes(nodeData?.name)) return;
    const nodeClass = nodeData.name;

    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      ensureAdvanced(this, nodeClass);
      return r;
    };

    // 重开工作流：properties 由 configure 回填，晚于 onNodeCreated，需再同步显隐与按钮文本。
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      ensureAdvanced(this, nodeClass);
      return r;
    };
  },
});
