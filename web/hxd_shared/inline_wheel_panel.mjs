// 调色节点通用「就近色轮行」：每个带色轮的参数自带一个「高级 ▸」按钮，
// 展开后色轮就近出现在该参数下方；实时刷新与状态栏统一置顶；节点高度按状态精确保持。
// 参考 H_ColorCorrect v13 的收纳/锁高做法，供 H_Grade / H_Glow 等复用。
//
// 结构：实时刷新 ○ / 状态栏 / [参数 高级▸ → 主参数 → 色轮] × N / 其余参数 / 隐藏分通道。
// 铁律：色轮 DOMWidget 折叠时 getMinHeight/computeSize 必须返回 0，且 DOM 要 display:none，
// 否则新版 litegraph 仍按 150px 占位，节点底部出现大块空白。

import { createColorWheel } from "./color_wheel.mjs";
import { attachLiveRefresh } from "./live_refresh.mjs";

export const INLINE_WHEEL_H = 150;
export const COMPACT_ROW_H = 16;
export const TITLE_AND_SLOTS = 118;

/**
 * 纯函数：算出「实时刷新置顶 + 色轮就近参数下方」的 widget 顺序。
 * @param {string[]} names 当前 widget 名（按钮名含 ▸/▾ 后缀，按前缀匹配）
 * @param {{key:string,label:string,param:string}[]} specs 色轮规格
 */
export function inlineWheelOrder(names, specs = []) {
  const list = Array.isArray(names) ? names : [];
  const out = [];
  const used = new Set();
  // ① 实时刷新按钮 + 状态栏置顶
  for (const n of list) {
    if (/^实时刷新 [○●]$/.test(n) || n === "hxd_live_status") { out.push(n); used.add(n); }
  }
  // ② 每组：按钮 → 主参数 → 色轮（色轮紧跟自己的参数）
  for (const s of specs) {
    const head = `${s.label} 高级`;
    const btn = list.find((n) => !used.has(n) && n.startsWith(head + " "));
    if (btn) { out.push(btn); used.add(btn); }
    if (list.includes(s.param) && !used.has(s.param)) { out.push(s.param); used.add(s.param); }
    const wn = `hxd_inline_wheel_${s.key}`;
    if (list.includes(wn) && !used.has(wn)) { out.push(wn); used.add(wn); }
  }
  // ③ 其余保持原相对顺序
  for (const n of list) if (!used.has(n)) out.push(n);
  return out;
}

/** 纯函数：节点高度 = 可见行×紧凑行高 + 固定开销 + 展开色轮数×色轮高。 */
export function inlineWheelHeight({
  rowCount = 0, openCount = 0, wheelHeight = INLINE_WHEEL_H,
  compactRow = COMPACT_ROW_H, titleAndSlots = TITLE_AND_SLOTS, extra = 0,
} = {}) {
  return Math.max(1, Math.round(
    rowCount * compactRow + titleAndSlots + openCount * wheelHeight + extra));
}

/**
 * 给节点挂完整就近色轮面板（含实时刷新、紧凑行高、状态锁高）。
 * @param {object} node litegraph 节点
 * @param {object} opts
 * @param {Array} opts.specs [{key,label,param,title,fallback,max,globalName,getRgb,setRgb}]
 * @param {string} opts.propPrefix properties 持久化前缀（每组键 = prefix_key）
 * @param {string} opts.liveProp 实时刷新开关键
 * @param {string[]} opts.watch 触发自动重跑的 widget 名
 * @param {string[]} opts.hideNames 永久隐藏的分通道 widget 名
 * @param {number} opts.baseRows 原有可见主参数行数（不含按钮与实时刷新）
 */
export function attachInlineWheels(node, {
  specs = [], propPrefix = "hxd_inline", liveProp = "hxd_inline_live",
  watch = [], hideNames = [], baseRows = 0,
  wheelHeight = INLINE_WHEEL_H, compactRow = COMPACT_ROW_H,
  titleAndSlots = TITLE_AND_SLOTS, afterRun = null,
} = {}) {
  const findWidget = (name) => node?.widgets?.find((w) => w.name === name);
  const state = {};
  for (const s of specs) {
    const key = `${propPrefix}_${s.key}`;
    state[s.key] = node.properties?.[key] === undefined ? false : !!node.properties[key];
  }

  // 实时刷新：默认关，按钮+状态栏由模块内部置顶；不订阅 executed 防自激。
  const live = attachLiveRefresh(node, { prop: liveProp, watch, afterRun });

  const wheels = [];
  for (const s of specs) {
    const wheel = createColorWheel({
      node,
      prefix: s.key,
      title: s.title || s.label,
      fallback: s.fallback,
      max: s.max,
      globalName: s.globalName,
      getRgb: s.getRgb,
      setRgb: s.setRgb,
      onReset: () => live.requestAutoRun(),
    });
    const name = `hxd_inline_wheel_${s.key}`;
    wheel.root.dataset.hxdWheel = name;
    let widget = null;
    widget = node.addDOMWidget(name, name, wheel.root, {
      serialize: false,
      surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
      // 折叠必须给 0：新版 DOMWidget 占位读 getMinHeight，固定 150 会留下空白。
      getMinHeight: () => (widget && widget.hidden ? 0 : wheelHeight),
      getMaxHeight: () => (widget && widget.hidden ? 0 : wheelHeight + 40),
    });
    widget.computeSize = () => [Math.max(1, Number(widget.width) || 210), widget.hidden ? 0 : wheelHeight];
    wheel.root.addEventListener("pointerup", () => live.requestAutoRun());

    const btnPrefix = `${s.label} 高级`;
    const btnLabel = (open) => (open ? `${btnPrefix} ▾` : `${btnPrefix} ▸`);
    const btnProp = `${propPrefix}_${s.key}`;
    const button = node.addWidget("button", btnLabel(state[s.key]), null, () => {
      state[s.key] = !state[s.key];
      try { node.properties[btnProp] = state[s.key]; } catch (_) {}
      refresh();
    });
    button.serialize = false;
    wheels.push({ spec: s, wheel, widget, button, name, btnLabel, btnProp });
  }

  const wheelWidgets = new Set(wheels.map((w) => w.widget));
  const collapseDom = (root, hide) => {
    if (!root) return;
    const st = root.style;
    if (hide) {
      st.display = "none"; st.width = "0px"; st.height = "0px";
      st.margin = "0px"; st.padding = "0px"; st.overflow = "hidden";
    } else {
      st.display = ""; st.width = ""; st.height = "";
      st.margin = ""; st.padding = ""; st.overflow = "";
    }
  };

  const applyCompactRows = () => {
    for (const w of node.widgets || []) {
      if (!w || wheelWidgets.has(w)) continue;
      const h = w.name === "hxd_live_status" ? 18 : compactRow;
      w.computeSize = () => [Math.max(1, Number(w.width) || 210), w.hidden ? 0 : h];
    }
  };

  const rowCount = () => baseRows + specs.length + 2; // 主参数 + 每组按钮 + 实时刷新按钮 + 状态栏
  const getHeight = () => inlineWheelHeight({
    rowCount: rowCount(),
    openCount: specs.filter((s) => state[s.key]).length,
    wheelHeight, compactRow, titleAndSlots,
  });

  const forceHeight = () => {
    const h = getHeight();
    if (Math.abs(Number(node.size?.[1]) - h) > 1) node.size[1] = h;
  };
  const scheduleReflow = () => {
    try {
      if (node._hxdIRaf1) cancelAnimationFrame(node._hxdIRaf1);
      if (node._hxdIRaf2) cancelAnimationFrame(node._hxdIRaf2);
      node._hxdIRaf1 = requestAnimationFrame(() => {
        node._hxdIRaf1 = 0;
        node._hxdIRaf2 = requestAnimationFrame(() => { node._hxdIRaf2 = 0; forceHeight(); });
      });
    } catch (_) { forceHeight(); }
  };

  const refresh = () => {
    for (const name of hideNames) {
      const w = findWidget(name);
      if (w) w.hidden = true;
    }
    for (const it of wheels) {
      const open = !!state[it.spec.key];
      if (it.widget) it.widget.hidden = !open;
      collapseDom(it.wheel.root, !open);
      it.button.name = it.btnLabel(open);
    }
    live.refresh();
    if (Array.isArray(node.widgets)) {
      const byName = new Map(node.widgets.map((w) => [w.name, w]));
      const order = inlineWheelOrder(node.widgets.map((w) => w.name), specs);
      node.widgets = order.map((n) => byName.get(n)).filter(Boolean);
    }
    applyCompactRows();
    node._widgetSlotsDirty = true;
    scheduleReflow();
    node.setDirtyCanvas?.(true, true);
  };

  const syncAll = () => { for (const it of wheels) it.wheel.sync?.(); };

  // computeSize + arrange/onDraw 双保险：litegraph 每帧 _arrangeWidgets 只撑高不缩小，
  // 只改 setSize 无法把旧工作流残留的虚高压回去。
  node.computeSize = () => [Math.max(1, Number(node.size?.[0]) || 210), getHeight()];
  const origSetSize = node.setSize?.bind(node);
  if (origSetSize) {
    node.setSize = function (sz) {
      if (!Array.isArray(sz)) return origSetSize(sz);
      const w = Math.max(1, Number(sz[0]) || Number(node.size?.[0]) || 210);
      return origSetSize([w, getHeight()]);
    };
  }
  const origArrange = node.arrange?.bind(node);
  if (origArrange) node.arrange = function () { const r = origArrange(); forceHeight(); return r; };
  const origDraw = node.onDraw?.bind(node);
  node.onDraw = function (...a) { forceHeight(); return origDraw?.(...a); };

  const syncFromProperties = () => {
    for (const it of wheels) {
      const v = node.properties?.[it.btnProp];
      if (v !== undefined) state[it.spec.key] = !!v;
    }
    refresh();
    try { requestAnimationFrame(() => syncAll()); } catch (_) { syncAll(); }
  };

  refresh();
  syncAll();

  return {
    live, refresh, syncAll, syncFromProperties, getHeight,
    dispose: () => live.dispose(),
    state, wheels,
  };
}
