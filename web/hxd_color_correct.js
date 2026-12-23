// H_ColorCorrect —— 分区调色：主界面四组（master/shadow/midtone/highlight），
// 每组五个参数 saturation/contrast/gamma/gain/offset（对标 Nuke ColorCorrect 主界面）；
// gamma 与 gain 额外带 r/g/b 色轮（复用 hxd_shared/color_wheel.mjs，写回分通道哨兵）；
// 8 个色轮默认收起、归进各组「高级」，点开后就近出现在对应 gamma/gain 参数下方。
// 「Ranges 曲线」按钮展开一张叠加 shadow/midtone/highlight 三条平滑曲线的编辑器
// （复用 hxd_shared/curve_editor.mjs）；「实时刷新」按钮开后，参数写回自动局部重跑本链出图
// （复用 hxd_shared/panel_source.mjs 的 runWorkflowOnce + collectOutputTargets，默认关）。
//
// 结构仿 hxd_grade_advanced.js / hxd_nuke_merge.js 已验证做法（1.62 前端）：
//   - 主标量 widget 显示原生数字框 + 滑块；色轮/曲线 DOMWidget 用 computeSize 覆盖隐藏收缩；
//   - 改 hidden 后 node._widgetSlotsDirty = true + setDirtyCanvas + 双重 rAF reflow；
//   - onConfigure 回填 properties 后同步按钮文本、显隐与色轮/曲线值。

import { app } from "../../scripts/app.js";
import { createColorWheel } from "./hxd_shared/color_wheel.mjs";
import { createCurveEditor } from "./hxd_shared/curve_editor.mjs";
import { collectOutputTargets, runWorkflowOnce } from "./hxd_shared/panel_source.mjs";

// 版本标记：控制台出现这行才说明浏览器已加载到本版（否则是缓存，需 Ctrl+F5）。
console.log("[HXD.ColorCorrect] v14 roomy-rows loaded");
const NODE_TYPE = "H_ColorCorrect";
const CHANNELS = ["r", "g", "b"];

export const TIERS = ["master", "shadow", "midtone", "highlight"];
// 每组五个参数（对齐 Nuke ColorCorrect 主界面）；gamma/gain 带色轮
export const PARAMS = ["saturation", "contrast", "gamma", "gain", "offset"];
export const WHEEL_PARAMS = ["gamma", "gain"];
export const PARAM_DEFAULT = { saturation: 1, contrast: 1, gamma: 1, gain: 1, offset: 0 };
export const PARAM_MAX = { saturation: 3, contrast: 3, gamma: 4, gain: 4, offset: 1 };
export const PARAM_MIN = { saturation: 0, contrast: 0, gamma: 0.1, gain: 0, offset: -1 };
// 三条平滑分区曲线：颜色与 Nuke Ranges 页对应（shadow 青 / midtone 洋红 / highlight 蓝）
// 三条共享同一组 x 锚点 [0,0.06,0.5,1]，逐点 s+m+h=1 ⇒ 任意 x 处权重和精确为 1
// （Hermite 对 y 线性）。shadow 从黑点直接陡降到 0.06 归零（对标 Nuke，无缓冲点）；
// midtone 平台 0.06~0.5；highlight 从 0.5 直接平滑升到白端 1（无 0.95 平台点）。
// 拖动联动（curve_editor.mjs::linkMove）依赖这组共享锚点。与后端 DEFAULT_*_CURVE 一致。
export const CURVES = [
  { name: "shadow_curve", title: "shadow", color: "#00d5c8",
    fallback: [[0, 1], [0.06, 0], [0.5, 0], [1, 0]] },
  { name: "midtone_curve", title: "midtone", color: "#ff3fa4",
    fallback: [[0, 0], [0.06, 1], [0.5, 1], [1, 0]] },
  { name: "highlight_curve", title: "highlight", color: "#8a95ff",
    fallback: [[0, 0], [0.06, 0], [0.5, 0], [1, 1]] },
];
const WHEEL_H = 150;
const CURVE_H = 320;
// 行高：桌面版新前端原生 widget 行高约 34px；29 行全原生会到 1100px+ 超出窗口。
// 可见参数/按钮行覆盖 computeSize 到 COMPACT_ROW_H，在可读性与高度之间取折中（默认约 930px）。
const COMPACT_ROW_H = 28;

const wheelName = (w) => `hxd_cc_wheel_${w.tier}_${w.ctrl}`;
const tierProp = (tier) => `hxd_cc_grp_${tier}`;
const CURVE_WIDGET = "hxd_cc_curve_ranges";
const RANGES_PROP = "hxd_cc_ranges";
const LIVE_PROP = "hxd_cc_live";

/** 纯函数：某组两个色轮的 hidden（该组折叠→隐藏）。可离线测试。 */
export function hxdCCWheelHidden(groupOpen) {
  const hidden = {};
  for (const t of TIERS) for (const p of WHEEL_PARAMS) {
    hidden[wheelName({ tier: t, ctrl: p })] = !groupOpen[t];
  }
  return hidden;
}

/** 纯函数：gamma/gain 的 6 分通道×4 组 = 24 个 FLOAT 永久隐藏（色轮写回）。 */
export function hxdCCAdvancedHidden() {
  const hidden = {};
  for (const t of TIERS) for (const p of WHEEL_PARAMS) for (const ch of CHANNELS) {
    hidden[`${t}_${p}_${ch}`] = true;
  }
  return hidden;
}

/** 纯函数：3 条曲线 STRING widget 永久隐藏（曲线编辑器 DOMWidget 替代）。 */
export function hxdCCCurveHidden() {
  return { shadow_curve: true, midtone_curve: true, highlight_curve: true };
}

/** 纯函数：默认四组色轮收起（归进各组「高级」）+ 曲线区折叠 + 实时刷新关。 */
export function hxdCCDefaultOpen() {
  const groups = {};
  for (const t of TIERS) groups[t] = false;
  return { groups, ranges: false, live: false };
}

/** 纯函数：图上总色轮数 = 4 组 × gamma/gain = 8。 */
export function hxdCCWheelCount() {
  return TIERS.length * WHEEL_PARAMS.length;
}

/**
 * 纯函数：默认（全收起）节点高度估算。
 * 可见 widget = 2 全局(mix_luminance/mix) + 20 主参数 + 4 组按钮 + Ranges + live + 状态栏 = 29 行；
 * 每行按 COMPACT_ROW_H 排布，外加 title/slot 等固定开销。目标约 930px。
 */
export function hxdCCDefaultHeight() {
  const visibleRows = 2 + TIERS.length * PARAMS.length + TIERS.length + 2 + 1;
  const TITLE_AND_SLOTS = 118; // title/slot/间隙等固定开销的近似值
  return visibleRows * COMPACT_ROW_H + TITLE_AND_SLOTS;
}

/**
 * 曲线面板实际高度：优先取编辑器 DOM 实测高度（随节点宽度按 3:2 等比变化），
 * 未挂载/隐藏时回退基准 CURVE_H 或 0。
 */
function curveWidgetHeight(node) {
  const w = findWidget(node, CURVE_WIDGET);
  if (w?.hidden) return 0;
  const it = node?._hxdCCCurves?.[0];
  const h = typeof it?.getHeight === "function" ? it.getHeight() : 0;
  return h > 0 ? h : CURVE_H;
}

/**
 * 纯函数：按节点当前展开状态算真实高度。
 * 新版 litegraph 会把「隐藏」的色轮/曲线 DOMWidget 仍按原尺寸计入节点高度，
 * 导致底部空白、节点虚高。改为由节点自身 state 决定，覆盖 node.computeSize 彻底绕开。
 * - 全收起：hxdCCDefaultHeight()（约 930px）
 * - 展开某组：+ 该组 gamma/gain 两个色轮高度
 * - 展开 Ranges 曲线：+ 曲线编辑器实测高度（随节点宽度等比跟随，不锁死）
 */
export function hxdCCNodeHeight(state, node) {
  let h = hxdCCDefaultHeight();
  for (const t of TIERS) {
    if (state?.groups?.[t]) h += WHEEL_PARAMS.length * WHEEL_H;
  }
  if (state?.ranges) h += curveWidgetHeight(node);
  return h;
}

/**
 * 给"可见"的原生 widget 覆盖 computeSize → 紧凑行高（隐藏的返回 0）。
 * 只处理：2 全局 + 20 主参数 + 4 组按钮 + Ranges + live + 状态栏。
 * 色轮/曲线编辑器已有自己的 computeSize（hidden?0:WHEEL_H / CURVE_H），不动。
 * 这样节点高度 ≈ 29×28 + 固定开销 ≈ 930px，比原生 34px 行高省约 170px 且行距舒展。
 */
function applyCompactRows(node) {
  const compact = (w) => {
    if (!w) return;
    w.computeSize = () => [Math.max(1, Number(w.width) || 210), w.hidden ? 0 : COMPACT_ROW_H];
  };
  for (const t of TIERS) for (const p of PARAMS) compact(findWidget(node, `${t}_${p}`));
  compact(findWidget(node, "mix_luminance"));
  compact(findWidget(node, "mix"));
  for (const it of node._hxdCCBtns || []) compact(it.btn);
  if (node._hxdCCRangeBtn) compact(node._hxdCCRangeBtn.btn);
  if (node._hxdCCLiveBtn) compact(node._hxdCCLiveBtn.btn);
  const st = findWidget(node, "hxd_cc_status");
  if (st) { st.computeSize = () => [Math.max(1, Number(st.width) || 210), st.hidden ? 0 : 18]; }
}

function findWidget(node, name) {
  return node?.widgets?.find((w) => w.name === name);
}

/**
 * 纯函数：算出"分组 + 色轮就近"后的 widgets 顺序（对标 Nuke ColorCorrect 分组布局）。
 * 输入 baseNames（原始 widget 名数组，含 20 主参数 + 24 分通道 + 3 曲线 + 按钮 + 8 色轮）。
 * 规则（仿 Nuke）：每组一个组头按钮在该组最顶部；组内 5 个参数，gamma/gain 色轮紧跟各自参数下方。
 * 即 master 段 = [master 高级▸, master_saturation, master_contrast, master_gamma, 色轮, master_gain, 色轮, master_offset]。
 * 隐藏项（分通道/曲线/status/曲线编辑器）与 Ranges/实时刷新按钮保持原相对顺序、后置。
 * 可离线测试：只返回名字数组，不碰真实 node。
 */
export function hxdCCWheelOrder(baseNames) {
  const tierOfBtn = (n) => {
    const m = /^(master|shadow|midtone|highlight) 高级 [▾▸]$/.exec(n);
    return m ? m[1] : null;
  };
  const wheelOf = (n) => {
    const m = /^hxd_cc_wheel_(master|shadow|midtone|highlight)_(gamma|gain)$/.exec(n);
    return m ? { tier: m[1], ctrl: m[2] } : null;
  };
  // 按钮名带状态后缀（Ranges ▸/▾、实时刷新 ○/●），用正则匹配，不依赖当前状态。
  const isLive = (n) => /^实时刷新 [○●]$/.test(n);
  const isRange = (n) => /^Ranges 曲线 [▸▾]$/.test(n);
  const wheels = new Set(baseNames.filter(wheelOf));
  const btnByTier = new Map();
  for (const n of baseNames) {
    const t = tierOfBtn(n);
    if (t) btnByTier.set(t, n);
  }
  const out = [];
  const used = new Set();
  // ① 实时刷新置顶
  for (const n of baseNames) if (isLive(n)) { out.push(n); used.add(n); }
  for (const tier of TIERS) {
    // 组头按钮摆在该组最顶部（Nuke 分组展开位置）
    const btn = btnByTier.get(tier);
    if (btn) { out.push(btn); used.add(btn); }
    for (const param of PARAMS) {
      const pname = `${tier}_${param}`;
      if (!baseNames.includes(pname)) continue;
      out.push(pname); used.add(pname);
      if (param === "gamma" || param === "gain") {
        const wn = wheelName({ tier, ctrl: param });
        if (wheels.has(wn)) { out.push(wn); used.add(wn); wheels.delete(wn); }
      }
    }
  }
  // ② 其余（24 分通道 + 3 曲线 + status + 曲线编辑器 + Ranges 按钮）后置，
  //    但 Ranges 按钮要紧贴曲线面板 DOMWidget（hxd_cc_curve_ranges）之上——展开时按钮在面板上方。
  const rest = baseNames.filter((n) => !used.has(n));
  const curveWidget = "hxd_cc_curve_ranges";
  const rangeBtn = rest.find(isRange);
  for (const n of rest) {
    if (isRange(n)) continue; // 单独放到曲线面板前
    if (n === curveWidget && rangeBtn) out.push(rangeBtn); // 按钮在面板之上
    out.push(n);
  }
  if (rangeBtn && !out.includes(rangeBtn)) out.push(rangeBtn); // 兜底：曲线面板缺失时按钮仍在
  for (const wn of wheels) out.push(wn); // 兜底：参数缺失时色轮追加到末尾
  return out;
}

/** 把纯函数算出的顺序实际应用到 node.widgets（保住 widget 对象引用，不重建）。 */
function applyWheelOrder(node) {
  if (!Array.isArray(node.widgets)) return;
  const order = hxdCCWheelOrder(node.widgets.map((w) => w.name));
  const byName = new Map(node.widgets.map((w) => [w.name, w]));
  node.widgets = order.map((n) => byName.get(n)).filter(Boolean);
  node._widgetSlotsDirty = true;
}

function setWidgetValueCompat(widget, value, node, canvas) {
  if (typeof widget.setValue === "function") {
    try {
      widget.setValue(value, canvas ? { node, canvas } : { node });
      return;
    } catch (_) { /* 回退 */ }
  }
  widget.value = value;
  try { widget.callback?.(value); } catch (_) {}
}

function buildWheels(node, onChange) {
  if (Array.isArray(node._hxdCCWheels) && node._hxdCCWheels.length) return;
  const wheels = [];
  for (const tier of TIERS) for (const ctrl of WHEEL_PARAMS) {
    const prefix = `${tier}_${ctrl}`;
    // 色轮写回：主标量跟随明度（保持数值框同步），分通道写 -1 哨兵或具体值，最后触发实时刷新。
    const wheel = createColorWheel({
      node,
      prefix,
      title: `${tier} ${ctrl}`,
      fallback: [PARAM_DEFAULT[ctrl], PARAM_DEFAULT[ctrl], PARAM_DEFAULT[ctrl]],
      max: PARAM_MAX[ctrl],
      onReset: onChange,
      setRgb: (rgb) => {
        const main = findWidget(node, prefix);
        const v = Math.max(...rgb);
        if (main) setWidgetValueCompat(main, v, node, globalThis.app?.canvas);
        CHANNELS.forEach((c, i) => {
          const w = findWidget(node, `${prefix}_${c}`);
          if (w) setWidgetValueCompat(w, Math.abs(rgb[i] - v) < 1e-6 ? -1 : rgb[i], node, globalThis.app?.canvas);
        });
        onChange?.();
      },
    });
    const name = wheelName({ tier, ctrl });
    wheel.root.dataset.hxdWheel = name;
    // 关键（Vue 节点模式）：新版前端 DOMWidget 的占位高度读 getMinHeight()，不读 computeSize()。
    // 收起时必须让 getMinHeight 返回 0，否则 8 个色轮各按 150px 占位 → 底部 1200px 空白。
    let widget = null;
    widget = node.addDOMWidget(name, name, wheel.root, {
      serialize: false,
      surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
      getMinHeight: () => (widget && widget.hidden ? 0 : WHEEL_H),
      getMaxHeight: () => (widget && widget.hidden ? 0 : WHEEL_H + 60),
    });
    widget.computeSize = () => [Math.max(1, Number(widget.width) || 210), widget.hidden ? 0 : WHEEL_H];
    wheels.push({ ...wheel, name, widget, tier, ctrl });
  }
  node._hxdCCWheels = wheels;
}

function buildCurves(node, onChange) {
  if (Array.isArray(node._hxdCCCurves) && node._hxdCCCurves.length) return;
  // 曲线编辑器的 writePts 需触发实时刷新：包装每个曲线 widget 的 setValue 回调不可靠，
  // 改为在 sync 之外监听 pointerup（见下方 canvas 层）——这里用轮询 callback 注入。
  const ed = createCurveEditor({ node, curves: CURVES, title: "Ranges 曲线", onReset: onChange });
  // 同色轮：Vue 节点模式按 getMinHeight 占位，收起时返回 0，避免隐藏的曲线编辑器仍占 320px。
  let widget = null;
  widget = node.addDOMWidget(CURVE_WIDGET, CURVE_WIDGET, ed.root, {
    serialize: false,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    getMinHeight: () => (widget && widget.hidden ? 0 : curveWidgetHeight(node)),
    getMaxHeight: () => (widget && widget.hidden ? 0 : curveWidgetHeight(node) + 40),
  });
  widget.computeSize = () => [Math.max(1, Number(widget.width) || 360), widget.hidden ? 0 : curveWidgetHeight(node)];
  widget.hidden = true;
  // 曲线交互结束（pointerup）触发实时刷新：编辑器 root 内所有 pointerup 冒泡到此。
  ed.root.addEventListener("pointerup", () => onChange?.());
  node._hxdCCCurves = [{ ...ed, name: CURVE_WIDGET, widget }];
  // 节点宽度变化 → canvas 按 3:2 等比变高 → 同步节点高度，不锁宽也不锁高
  ed.onResize?.(() => scheduleReflow(node));
}

function reflowNodeHeight(node) {
  try {
    if (typeof node.computeSize !== "function" || typeof node.setSize !== "function") return;
    const size = node.computeSize();
    if (!Array.isArray(size) || !Array.isArray(node.size)) return;
    const w = Math.max(1, Number(node.size[0]) || Number(size[0]) || 210);
    const h = Math.max(1, Number(size[1]) || 0);
    if (Math.abs(Number(node.size[1]) - h) > 1) node.setSize([w, h]);
  } catch (_) { /* 渲染器差异下静默跳过 */ }
}

function scheduleReflow(node) {
  try {
    if (node._hxdCCRaf1) cancelAnimationFrame(node._hxdCCRaf1);
    if (node._hxdCCRaf2) cancelAnimationFrame(node._hxdCCRaf2);
    node._hxdCCRaf1 = requestAnimationFrame(() => {
      node._hxdCCRaf1 = 0;
      node._hxdCCRaf2 = requestAnimationFrame(() => {
        node._hxdCCRaf2 = 0;
        reflowNodeHeight(node);
      });
    });
  } catch (_) {
    reflowNodeHeight(node);
  }
}

function applyHidden(node, state) {
  // 24 分通道 + 3 曲线 STRING 永久隐藏
  for (const name of Object.keys(hxdCCAdvancedHidden())) {
    const w = findWidget(node, name);
    if (w) w.hidden = true;
  }
  for (const name of Object.keys(hxdCCCurveHidden())) {
    const w = findWidget(node, name);
    if (w) w.hidden = true;
  }
  // 收起色轮/曲线时，除了 widget.hidden 标记，必须把真实 DOM 元素从布局里彻底拿掉：
  // display:none 让浏览器不计入布局；宽高/边距归零是双保险（桌面版前端按 DOM 内容算高度，
  // 收起的色轮曾仍撑出底部空白）。展开时清空这些内联样式，恢复原尺寸。
  const collapseDom = (root, hide) => {
    if (!root) return;
    const st = root.style;
    if (hide) {
      st.display = "none";
      st.width = "0px"; st.height = "0px";
      st.margin = "0px"; st.padding = "0px";
      st.overflow = "hidden";
    } else {
      st.display = ""; st.width = ""; st.height = "";
      st.margin = ""; st.padding = ""; st.overflow = "";
    }
  };
  const wheelHidden = hxdCCWheelHidden(state.groups);
  for (const it of node._hxdCCWheels || []) {
    const hide = wheelHidden[it.name];
    if (it.widget) it.widget.hidden = hide;
    collapseDom(it.root, hide);
  }
  const cw = findWidget(node, CURVE_WIDGET);
  const curvesHide = !state.ranges;
  if (cw) cw.hidden = curvesHide;
  for (const it of node._hxdCCCurves || []) collapseDom(it.root, curvesHide);
  node._widgetSlotsDirty = true;
  scheduleReflow(node);
  node.setDirtyCanvas?.(true, true);
}

function syncAll(node) {
  for (const it of node._hxdCCWheels || []) it.sync?.();
  for (const it of node._hxdCCCurves || []) it.sync?.();
}

function grpLabel(tier, open) {
  return open ? `${tier} 高级 ▾` : `${tier} 高级 ▸`;
}
function rangeLabel(open) {
  return open ? "Ranges 曲线 ▾" : "Ranges 曲线 ▸";
}
function liveLabel(on) {
  return on ? "实时刷新 ●" : "实时刷新 ○";
}

app.registerExtension({
  name: "HXD.ColorCorrect",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;

    const created = nodeType.prototype.onNodeCreated;
    const initNode = function () {
      const r = created?.apply(this, arguments);
      const node = this;
      if (!node.widgets?.some((w) => w.name === "master_saturation")) return r;

      // 状态栏（实时刷新反馈）；DOMWidget 常驻、极矮
      if (!node._hxdCCStatus) {
        const bar = document.createElement("div");
        bar.className = "hxd-cc-status";
        bar.style.cssText = "font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:2px 4px;min-height:14px;";
        bar.textContent = "";
        const sw = node.addDOMWidget("hxd_cc_status", "hxd_cc_status", bar, {
          serialize: false, surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
          getMinHeight: () => 18, getMaxHeight: () => 18,
        });
        sw.computeSize = () => [Math.max(1, Number(sw.width) || 210), 18];
        node._hxdCCStatus = bar;
      }

      const def = hxdCCDefaultOpen();
      const state = node._hxdCCState = { groups: {}, ranges: false, live: false, runBusy: false, timer: null };
      for (const t of TIERS) {
        const saved = node.properties?.[tierProp(t)];
        state.groups[t] = saved === undefined ? def.groups[t] : !!saved;
      }
      state.ranges = node.properties?.[RANGES_PROP] === undefined ? def.ranges : !!node.properties[RANGES_PROP];
      state.live = node.properties?.[LIVE_PROP] === undefined ? def.live : !!node.properties[LIVE_PROP];

      // 实时刷新：参数写回后防抖 260ms 局部重跑本链（仅下游输出节点，非全局）。
      // 铁律：绝不订阅 executed/execution_success 触发自身——会形成执行→提交→再执行自激。
      const statusEl = node._hxdCCStatus;
      const requestAutoRun = () => {
        if (!state.live || state.disposed) return;
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          state.timer = null;
          if (!state.live || state.disposed) return;
          void runWorkflowOnce(state, {
            node,
            status: (msg) => { if (statusEl) statusEl.textContent = msg; },
            afterRun: () => syncAll(node),
          });
        }, 260);
      };
      node._hxdCCRequestAutoRun = requestAutoRun;

      buildCurves(node, requestAutoRun);
      buildWheels(node, requestAutoRun);

      // 主标量 widget 的原生变更（数值框/滑块）：开实时刷新时触发重跑
      for (const w of node.widgets || []) {
        if (!w.name || w.callback === undefined) continue;
        if (!(TIERS.some((t) => PARAMS.some((p) => w.name === `${t}_${p}`)))) continue;
        const prev = w.callback;
        w.callback = function (...a) {
          const ret = typeof prev === "function" ? prev.apply(this, a) : undefined;
          requestAutoRun();
          return ret;
        };
      }

      const refresh = () => {
        applyHidden(node, state);
        for (const it of node._hxdCCBtns || []) {
          if (it.btn) it.btn.name = grpLabel(it.tier, state.groups[it.tier]);
        }
        if (node._hxdCCRangeBtn?.btn) node._hxdCCRangeBtn.btn.name = rangeLabel(state.ranges);
        if (node._hxdCCLiveBtn?.btn) node._hxdCCLiveBtn.btn.name = liveLabel(state.live);
        if (state.ranges) {
          try { requestAnimationFrame(() => syncAll(node)); } catch (_) { syncAll(node); }
        }
      };
      node._hxdCCRefresh = refresh;

      node._hxdCCBtns = TIERS.map((t) => {
        const btn = node.addWidget("button", grpLabel(t, state.groups[t]), null, () => {
          state.groups[t] = !state.groups[t];
          try { node.properties[tierProp(t)] = state.groups[t]; } catch (_) {}
          refresh();
        });
        return { btn, tier: t };
      });

      node._hxdCCRangeBtn = {
        btn: node.addWidget("button", rangeLabel(state.ranges), null, () => {
          state.ranges = !state.ranges;
          try { node.properties[RANGES_PROP] = state.ranges; } catch (_) {}
          refresh();
        }),
      };

      node._hxdCCLiveBtn = {
        btn: node.addWidget("button", liveLabel(state.live), null, () => {
          state.live = !state.live;
          try { node.properties[LIVE_PROP] = state.live; } catch (_) {}
          refresh();
          if (state.live) requestAutoRun();
          else if (state.timer) { clearTimeout(state.timer); state.timer = null; }
        }),
      };

      // 所有 widget 添加完毕后，把 8 个色轮从末尾移到各自 <tier>_<ctrl> 主参数下方。
      // 折叠按钮 / Ranges / 实时刷新仍在末尾，色轮夹在对应参数与下一个参数之间。
      applyWheelOrder(node);

      // 行高折中：桌面版新前端默认 widget 行约 34px，29 行全原生会到 1100px+；
      // 覆盖可见行 computeSize 到 28px，默认高度约 930px，兼顾可读性与窗口高度。必须在 refresh 前。
      applyCompactRows(node);

      // 关键：新版 litegraph 每帧 _arrangeWidgets 会用 contentHeight 把节点 setSize 撑回去，
      // 且隐藏的色轮/曲线 DOMWidget 仍按原尺寸计入 contentHeight → 底部空白、虚高到 795px+。
      // 双保险：① 覆盖 computeSize 给出 state 决定的高度；② hook setSize 拦截每帧的撑高调用。
      // 只在"全收起"（无展开组、无曲线）时锁定到默认高度；一旦展开任一高级/曲线则放行，
      // 避免把展开的色轮/曲线裁掉。
      node.computeSize = function () {
        const w = Math.max(1, Number(node.size?.[0]) || 210);
        return [w, hxdCCNodeHeight(state, node)];
      };
      const origSetSize = node.setSize?.bind(node);
      if (origSetSize) {
        node.setSize = function (sz) {
          if (!Array.isArray(sz)) return origSetSize(sz);
          const anyOpen = TIERS.some((t) => state.groups[t]) || state.ranges;
          if (!anyOpen) {
            // 全收起：强制压回默认高度，丢弃 litegraph 传入的虚高值。
            const w = Math.max(1, Number(sz[0]) || Number(node.size?.[0]) || 210);
            return origSetSize([w, hxdCCDefaultHeight()]);
          }
          return origSetSize(sz);
        };
      }

      // v6 根因：litegraph 的 _arrangeWidgets 只撑高、不缩小——
      //   !vueNodesMode && contentHeight > bodyHeight && setSize([w, contentHeight])
      // 从旧 workflow 恢复的 node.size[1]=795，压缩后 contentHeight=582 < bodyHeight，
      // setSize 永不触发 → 上面的 setSize hook 根本没机会执行 → 节点永远虚高。
      // 根治：hook arrange（每帧布局）与 onDraw（每帧绘制）后强制把 size 压回 state 决定的高度。
      // 这是绘制前最后一道防线，无论 litegraph 内部怎么算 contentHeight 都绕不过去。
      const forceHeight = () => {
        const target = hxdCCNodeHeight(state, node);
        if (Math.abs(Number(node.size?.[1]) - target) > 1) node.size[1] = target;
      };
      const origArrange = node.arrange?.bind(node);
      if (origArrange) {
        node.arrange = function () { const ret = origArrange(); forceHeight(); return ret; };
      }
      const origOnDraw = node.onDraw?.bind(node);
      node.onDraw = function (...a) { forceHeight(); return origOnDraw?.(...a); };

      refresh();
      syncAll(node);

      // 自动诊断：延迟打印真实高度构成，用户截图即可，无需手动贴代码。
      try {
        setTimeout(() => {
          const rows = (node.widgets || []).map((w) => ({
            name: w.name,
            hidden: !!w.hidden,
            minH: typeof w.options?.getMinHeight === "function" ? w.options.getMinHeight() : "-",
            sizeH: typeof w.computeSize === "function" ? w.computeSize(node.size?.[0] || 210)?.[1] : "-",
          }));
          console.log(
            "[HXD.ColorCorrect] v6 诊断 nodeHeight=" + (node.size?.[1]) +
            " target=" + hxdCCNodeHeight(state) +
            " widgetCount=" + rows.length +
            ((Math.abs(Number(node.size?.[1]) - hxdCCNodeHeight(state)) <= 1) ? " ✅锁定成功" : " ❌未锁定")
          );
          console.table(rows);
        }, 1200);
      } catch (_) {}
      return r;
    };
    // 单节点初始化异常绝不外泄：否则 ComfyUI 菜单回调会中断，菜单挂着、节点创建失败。
    nodeType.prototype.onNodeCreated = function () {
      try { return initNode.apply(this, arguments); }
      catch (err) { console.error("[HXD.ColorCorrect] onNodeCreated 失败", err); }
    };

    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      const st = this._hxdCCState;
      if (st && this.properties) {
        for (const t of TIERS) {
          const saved = this.properties[tierProp(t)];
          if (saved !== undefined) st.groups[t] = !!saved;
        }
        if (this.properties[RANGES_PROP] !== undefined) st.ranges = !!this.properties[RANGES_PROP];
        if (this.properties[LIVE_PROP] !== undefined) st.live = !!this.properties[LIVE_PROP];
      }
      this._hxdCCRefresh?.();
      try { requestAnimationFrame(() => syncAll(this)); } catch (_) { syncAll(this); }
      return r;
    };
  },
});
