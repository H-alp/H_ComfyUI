// 调色节点通用「实时刷新」：参数写回后防抖局部重跑本链，默认关。
// 铁律：绝不订阅 executed / execution_success 触发自身，避免执行→提交→再执行自激。
// 复用 panel_source.mjs 的 runWorkflowOnce（只排队本链下游输出节点，非全局）。
import { collectOutputTargets, runWorkflowOnce } from "./panel_source.mjs";

export const LIVE_REFRESH_HEIGHT = 18;

/**
 * 纯函数：把实时刷新按钮与状态栏提到 widget 列表最顶部，其余顺序不变。
 * 所有调色节点统一「实时刷新在上、参数在下」，不依赖节点专属排序逻辑。
 */
export function liveRefreshOrder(widgets, button, statusWidget) {
  const list = Array.isArray(widgets) ? widgets : [];
  const pinned = [button, statusWidget].filter(Boolean);
  return [...pinned, ...list.filter((w) => !pinned.includes(w))];
}

/** 按钮文案：默认 ○，开启 ●（与 H_ColorCorrect 一致）。 */
export function liveRefreshLabel(on) {
  return on ? "实时刷新 ●" : "实时刷新 ○";
}

/**
 * 给节点挂实时刷新按钮 + 状态栏 + 指定 widget 的自动重跑钩子。
 * @param {object} node litegraph 节点
 * @param {object} opts
 * @param {string} [opts.prop] node.properties 中保存开关的 key（按节点类型区分）
 * @param {string[]} [opts.watch] 变化后触发重跑的 widget 名
 * @param {number} [opts.debounce] 防抖毫秒，默认 260
 * @param {boolean} [opts.status] 是否加状态栏 DOMWidget，默认 true
 * @param {Function} [opts.afterRun] 每次局部运行成功后的回调
 * @returns {{state:object, button:object, statusEl:HTMLElement|null, requestAutoRun:Function,
 *            setStatus:Function, refresh:Function, dispose:Function, height:Function}}
 */
export function attachLiveRefresh(node, {
  prop = "hxd_live_refresh", watch = [], debounce = 260, status = true, afterRun = null,
} = {}) {
  const state = {
    live: node?.properties?.[prop] === undefined ? false : !!node.properties[prop],
    runBusy: false, timer: null, disposed: false,
  };

  let statusEl = null;
  let statusWidget = null;
  if (status && typeof document !== "undefined") {
    statusEl = document.createElement("div");
    statusEl.style.cssText = "font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:2px 4px;min-height:14px;";
    statusEl.textContent = "";
    statusWidget = node.addDOMWidget("hxd_live_status", "hxd_live_status", statusEl, {
      serialize: false,
      surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
      getMinHeight: () => LIVE_REFRESH_HEIGHT,
      getMaxHeight: () => LIVE_REFRESH_HEIGHT,
    });
  }
  const setStatus = (msg) => { if (statusEl) statusEl.textContent = msg || ""; };

  const runNow = () => {
    if (state.disposed) return false;
    // 没有下游输出节点时退化为「选中自身运行」——分析节点（OUTPUT_NODE）可直接 run。
    const found = collectOutputTargets(node);
    const targets = found.length ? found : (node?.id != null ? [String(node.id)] : []);
    return runWorkflowOnce(state, { node, targets, status: setStatus, afterRun });
  };
  const requestAutoRun = () => {
    if (!state.live || state.disposed) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!state.live || state.disposed) return;
      void runNow();
    }, Math.max(0, Number(debounce) || 0));
  };

  const watched = new Set(watch);
  for (const w of node?.widgets || []) {
    if (!watched.has(w.name) || typeof w.callback !== "function") continue;
    const prev = w.callback.bind(w);
    w.callback = (...args) => {
      const r = prev(...args);
      requestAutoRun();
      return r;
    };
  }

  const button = node.addWidget("button", liveRefreshLabel(state.live), null, () => {
    state.live = !state.live;
    try { node.properties[prop] = state.live; } catch (_) { /* 无 properties 时仅本次有效 */ }
    button.name = liveRefreshLabel(state.live);
    setStatus(state.live ? "实时刷新已开启" : "");
    if (state.live) requestAutoRun();
    else if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  });
  // 按钮只是 UI 开关：不进 widgets_values，置顶后才不会让旧工作流参数错位。
  button.serialize = false;

  // 统一置顶：按钮 + 状态栏永远排在参数曲线/画布之前，避免藏在节点底部。
  if (Array.isArray(node?.widgets)) {
    node.widgets = liveRefreshOrder(node.widgets, button, statusWidget);
    node._widgetSlotsDirty = true;
  }

  const refresh = () => {
    state.live = node?.properties?.[prop] === undefined ? state.live : !!node.properties[prop];
    button.name = liveRefreshLabel(state.live);
  };
  const dispose = () => {
    state.disposed = true;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  };

  return {
    state, button, statusEl, requestAutoRun, runNow, setStatus, refresh, dispose,
    height: () => (statusEl ? LIVE_REFRESH_HEIGHT : 0),
  };
}
