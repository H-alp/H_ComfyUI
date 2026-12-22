// HXD 通用「高级 ▾」色轮面板 —— 给任意节点挂一个折叠按钮 + 一组色轮 DOMWidget。
// 复用 hxd_shared/color_wheel.mjs 的 createColorWheel；本模块只管：
//   按钮显隐 + properties 持久化 + onConfigure 同步 + DOMWidget 挂载(高度/surfaces)。
// 参考 hxd_grade_advanced.js 已验证做法（1.59+ 前端：BaseWidget.hidden 官方 setter、
// widget hidden 后 _widgetSlotsDirty + setDirtyCanvas 重排重绘、DOMWidget getMinHeight/getMaxHeight）。
//
// 纯函数部分（hidden 映射）可离线 node 测试；DOM 部分经 mock DOM 测。
import { createColorWheel } from "./color_wheel.mjs";

/** 纯函数：色轮 widget 的 hidden（展开→全 false，折叠→全 true），可离线测试。 */
export function hxdPanelWheelHidden(names, expanded) {
  const hidden = {};
  for (const name of names) hidden[name] = !expanded;
  return hidden;
}

/**
 * 给节点挂高级面板。应在 onNodeCreated 里调用一次（内部用 node._hxdPanelDone 防重入）。
 * @param {object} opts
 * @param {*} opts.node 节点实例
 * @param {string} opts.panelName  properties 键名（如 "hxd_constant_gain_wheel"），须唯一
 * @param {string} opts.buttonLabel  按钮基础文案（如 "高级"），显示为「高级 ▾」/「高级 ▸」
 * @param {Array<{prefix:string, title?:string, fallback?:number[]|Function, max?:number,
 *                globalName?:string, getRgb?:Function, setRgb?:Function}>} opts.wheels 色轮配置
 * @returns {{applyHidden:Function, sync:Function, button:object, wheelWidgets:Array}|null}
 */
export function attachAdvancedWheelPanel({ node, panelName, buttonLabel = "高级", wheels: specs = [] } = {}) {
  if (!node || node._hxdPanelDone) return null;
  node._hxdPanelDone = true;

  const displayName = (expanded) => (expanded ? `${buttonLabel} ▾` : `${buttonLabel} ▸`);
  let expanded = !!node.properties?.[panelName];
  const wheelWidgets = [];

  for (const spec of specs) {
    const wheel = createColorWheel({ node, ...spec });
    const name = `hxd_panel_wheel_${spec.prefix}`;
    const widget = node.addDOMWidget(name, name, wheel.root, {
      serialize: false,
      surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
      // 1.59+ DOMWidget 读 getMinHeight/getMaxHeight；computeLayoutSize 会被忽略导致色轮重叠。
      getMinHeight: () => 146,
      getMaxHeight: () => 220,
    });
    wheelWidgets.push({ ...wheel, name, widget });
  }
  // 供 onConfigure 同步（configure 晚于 onNodeCreated）
  node._hxdPanelWheelWidgets = wheelWidgets;
  node._hxdPanelWheelNames = wheelWidgets.map((w) => w.name);

  const applyHidden = (exp) => {
    const hidden = hxdPanelWheelHidden(wheelWidgets.map((w) => w.name), exp);
    for (const it of wheelWidgets) {
      if (it.widget) it.widget.hidden = hidden[it.name];
    }
    node._widgetSlotsDirty = true;
    node.setDirtyCanvas?.(true, true);
  };

  const sync = () => {
    for (const it of wheelWidgets) it.sync?.();
  };

  let btn = node.widgets?.find((w) => w.__hxdPanelBtn);
  if (!btn) {
    btn = node.addWidget("button", displayName(expanded), null, () => {
      expanded = !expanded;
      btn.name = displayName(expanded);
      try { node.properties[panelName] = expanded; } catch (_) {}
      applyHidden(expanded);
      sync();
    });
    btn.__hxdPanelBtn = true;
    // 不要改 btn.name —— ComfyUI 按钮 widget 用 name 作显示文本，改成内部名会显示成
    // "hxd_constant_wheel_panel"。onConfigure 靠 __hxdPanelBtn 标志查找（同 H_Grade）。
  }

  applyHidden(expanded);
  sync();
  return { applyHidden, sync, button: btn, wheelWidgets };
}

/**
 * 在扩展的 beforeRegisterNodeDef 里挂 onConfigure 同步（properties 由 configure 回填，
 * 晚于 onNodeCreated，需再同步按钮文本、显隐与色轮值）。
 * @param {object} opts
 * @param {*} opts.nodeType  nodeType.prototype
 * @param {string} opts.panelName
 * @param {string} opts.buttonLabel
 */
export function chainPanelConfigure({ nodeType, panelName, buttonLabel = "高级" }) {
  const configured = nodeType.onConfigure;
  nodeType.onConfigure = function () {
    const r = configured?.apply?.(this, arguments);
    const expanded = !!this.properties?.[panelName];
    const btn = this.widgets?.find((w) => w.__hxdPanelBtn);
    if (btn) btn.name = expanded ? `${buttonLabel} ▾` : `${buttonLabel} ▸`;
    const names = (this._hxdPanelWheelNames || []);
    const hidden = hxdPanelWheelHidden(names, expanded);
    for (const it of this._hxdPanelWheelWidgets || []) {
      if (it.widget) it.widget.hidden = hidden[it.name];
    }
    this._widgetSlotsDirty = true;
    this.setDirtyCanvas?.(true, true);
    // widgets_values 在 configure 后才写入，延迟一拍同步色轮显示
    try { requestAnimationFrame(() => {
      for (const it of this._hxdPanelWheelWidgets || []) it.sync?.();
    }); } catch (_) {
      for (const it of this._hxdPanelWheelWidgets || []) it.sync?.();
    }
    return r;
  };
}
