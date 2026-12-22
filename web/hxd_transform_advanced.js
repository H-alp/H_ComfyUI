// H_Transform —— scale_x / scale_y 收进「高级」折叠。
//
// 用户偏好：scale（全局等比）留在主区，scale_x/scale_y 作为细分项默认隐藏，
// 点「高级 ▾」按钮才显示。二者仍参与序列化与执行（只是不显示），
// 故 H_Merge 画板的 writeTransform 写这两个 widget 不受影响。
//
// 依据（ComfyUI 1.59 前端源码，沿用 hxd_image_sharpen.js 的已验证做法）：
//   - BaseWidget.hidden 官方 getter/setter，写 _visibility.suppression.byExtension；
//   - hidden 的 widget 不绘制、不占行，_arrangeWidgets 自动重排并收缩节点高度；
//   - 改 hidden 后需 node._widgetSlotsDirty = true + setDirtyCanvas 触发重排/重绘；
//   - canvas 与 Vue(Nodes 2.0) 渲染器都读同一 _visibility。

import { app } from "../../scripts/app.js";

const NODE_TYPE = "H_Transform";
const ADV_WIDGETS = ["scale_x", "scale_y"];
const BTN_NAME = "hxd_transform_advanced";

/** 纯函数：给定是否展开，返回各高级 widget 的 hidden 值。可离线测试。 */
export function hxdTransformAdvancedHidden(expanded) {
  return { scale_x: !expanded, scale_y: !expanded };
}

function applyHidden(node, expanded) {
  const hidden = hxdTransformAdvancedHidden(expanded);
  for (const name of ADV_WIDGETS) {
    const w = node.widgets?.find((it) => it.name === name);
    if (w) w.hidden = hidden[name];
  }
  node._widgetSlotsDirty = true;
  node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
  name: "HXD.TransformAdvanced",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;

    const displayName = (expanded) => (expanded ? "高级 ▾" : "高级 ▸");

    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      const node = this;
      const hasScaleX = node.widgets?.some((w) => w.name === "scale_x");
      const hasBtn = node.widgets?.some((w) => w.__hxdAdvancedBtn);
      if (hasScaleX && !hasBtn) {
        let expanded = !!node.properties?.[BTN_NAME];
        // LiteGraph 的按钮 widget 以 name 作为显示文本，故用中文 label 作 name，
        // 内部用 __hxdAdvancedBtn 标记识别，展开态存 properties（随工作流序列化）。
        const btn = node.addWidget("button", displayName(expanded), null, () => {
          expanded = !expanded;
          btn.name = displayName(expanded);
          try { node.properties[BTN_NAME] = expanded; } catch (_) {}
          applyHidden(node, expanded);
        });
        btn.__hxdAdvancedBtn = true;
      }
      applyHidden(node, !!node.properties?.[BTN_NAME]);
      return r;
    };

    // 重开工作流：properties 由 configure 回填，晚于 onNodeCreated，需再同步显隐与按钮文本。
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      const expanded = !!this.properties?.[BTN_NAME];
      const btn = this.widgets?.find((w) => w.__hxdAdvancedBtn);
      if (btn) btn.name = displayName(expanded);
      applyHidden(this, expanded);
      return r;
    };
  },
});
