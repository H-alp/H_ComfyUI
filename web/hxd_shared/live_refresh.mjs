// 调色节点通用「实时刷新」：参数写回后防抖局部重跑本链，默认关。
// 铁律：绝不订阅 executed / execution_success 触发自身，避免执行→提交→再执行自激。
// 复用 panel_source.mjs 的 runWorkflowOnce（只排队本链下游输出节点，非全局）。
// 统一退出机制：执行下一条命令 / 保存工作流 / 重新打开工作流时，主动关闭所有节点的实时刷新。
import { app } from "../../../scripts/app.js";
import { collectOutputTargets, isLiveRefreshQueue, runWorkflowOnce } from "./panel_source.mjs?v=20261227a";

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

// 所有实时刷新开关的注册表：共享 attachLiveRefresh、H_ColorCorrect、H_NukeMerge 统一纳入。
const liveControllers = new Set();
let activeLiveController = null;
/** 注册一个实时刷新开关控制器；turnOff(reason) 返回原本是否为开启态。 */
export function registerLiveRefreshController(node, turnOff) {
  const entry = { node, turnOff };
  liveControllers.add(entry);
  return () => {
    if (activeLiveController === entry) activeLiveController = null;
    liveControllers.delete(entry);
  };
}
/**
 * 全局互斥：开启某节点的实时刷新前，先关闭其余所有节点（含独立实现）。
 * 返回是否找到该节点对应的控制器。
 */
export function activateLiveRefresh(node) {
  for (const c of [...liveControllers]) {
    if (c.node === node) continue;
    try { c.turnOff("exclusive"); } catch (_) { /* 单节点异常不影响其余 */ }
  }
  const entry = [...liveControllers].find((c) => c.node === node) || null;
  activeLiveController = entry;
  return !!entry;
}
/** 当前处于开启态的节点（最多一个），供状态查询。 */
export function getActiveLiveRefreshNode() {
  return activeLiveController?.node ?? null;
}
/** 主动关闭所有节点的实时刷新（命令执行 / 保存 / 加载工作流）。 */
export function turnOffAllLiveRefresh(reason = "") {
  let closed = 0;
  for (const c of [...liveControllers]) {
    try { if (c.turnOff(reason)) closed++; } catch (_) { /* 单节点异常不影响其余 */ }
  }
  activeLiveController = null;
  // 仅在确实关掉了开启态开关时打一行诊断，便于定位误触发来源（正常执行/保存不刷屏）。
  if (closed > 0) {
    const stack = (typeof Error !== "undefined" ? new Error().stack : "")?.split("\n").slice(2, 5).join(" | ") || "";
    console.info(`[HXD.LiveRefresh] 退出实时刷新 reason=${reason} depth=${globalThis.__hxdLiveRefreshQueueDepth || 0} ${stack}`);
  }
  return closed;
}

const SAVE_COMMANDS = /^Comfy\.(SaveWorkflow|SaveWorkflowAs|ExportWorkflow)(\b|$)/;
let keydownHooked = false;
/** 幂等安装统一退出钩子；任一实时刷新节点创建时调用（可重复调用以补装 app.graph 钩子）。 */
export function installLiveRefreshExitHooks() {
  if (typeof window === "undefined") return;
  // ① 执行下一条命令：非实时刷新自身发起的 queuePrompt 一律停掉所有实时刷新。
  if (typeof app?.queuePrompt === "function" && !app.queuePrompt.__hxdLiveExit) {
    const orig = app.queuePrompt;
    const wrapped = function (...args) {
      if (!isLiveRefreshQueue()) turnOffAllLiveRefresh("execute");
      return orig.apply(this, args);
    };
    wrapped.__hxdLiveExit = true;
    app.queuePrompt = wrapped;
  }
  // ② 保存 / 另存 / 导出：命令系统入口（新前端 Ctrl+S 与菜单都走 Comfy.SaveWorkflow*）。
  const em = app?.extensionManager;
  if (typeof em?.execute === "function" && !em.execute.__hxdLiveExit) {
    const orig = em.execute;
    const wrapped = function (commandId) {
      if (typeof commandId === "string" && SAVE_COMMANDS.test(commandId)) turnOffAllLiveRefresh("save");
      return orig.apply(this, arguments);
    };
    wrapped.__hxdLiveExit = true;
    em.execute = wrapped;
  }
  // ③ 旧版前端 app.saveWorkflow / saveWorkflowAs 兼容。
  for (const key of ["saveWorkflow", "saveWorkflowAs"]) {
    if (typeof app?.[key] === "function" && !app[key].__hxdLiveExit) {
      const orig = app[key];
      const wrapped = function (...args) {
        turnOffAllLiveRefresh("save");
        return orig.apply(this, args);
      };
      wrapped.__hxdLiveExit = true;
      app[key] = wrapped;
    }
  }
  // ④ 刻意不挂钩 LGraph.prototype.serialize：前端在每次 queuePrompt 生成 extra_pnginfo.workflow、
  //    以及执行结束后的状态/历史同步时都会调用 serialize，把序列化当作「用户保存」会导致
  //    实时刷新刚自动跑完一次就被误关。真正的显式保存由 ②③⑥ 覆盖，不再误伤。
  // ⑤ 重新打开工作流：loadGraphData 前停掉旧图上的所有实时刷新。
  if (typeof app?.loadGraphData === "function" && !app.loadGraphData.__hxdLiveExit) {
    const orig = app.loadGraphData;
    const wrapped = function (...args) {
      turnOffAllLiveRefresh("load");
      return orig.apply(this, args);
    };
    wrapped.__hxdLiveExit = true;
    app.loadGraphData = wrapped;
  }
  // ⑥ Ctrl/Cmd+S 兜底：保存命令可能由其他入口直接调用 workflowService。
  if (!keydownHooked) {
    keydownHooked = true;
    window.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key?.toLowerCase() !== "s") return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      turnOffAllLiveRefresh("save");
    }, true);
  }
}

/**
 * 给节点挂实时刷新按钮 + 状态栏 + 指定 widget 的自动重跑钩子。
 * 实时刷新为会话内开关：默认关，且重新打开工作流一律关闭（不随工作流恢复）。
 * @param {object} node litegraph 节点
 * @param {object} opts
 * @param {string} [opts.prop] node.properties 中保存开关的 key（按节点类型区分）
 * @param {string[]} [opts.watch] 变化后触发重跑的 widget 名
 * @param {number} [opts.debounce] 防抖毫秒，默认 260
 * @param {boolean} [opts.status] 是否加状态栏 DOMWidget，默认 true
 * @param {Function} [opts.afterRun] 每次局部运行成功后的回调
 * @returns {{state:object, button:object, statusEl:HTMLElement|null, requestAutoRun:Function,
 *            turnOff:Function, setStatus:Function, refresh:Function, dispose:Function, height:Function}}
 */
export function attachLiveRefresh(node, {
  prop = "hxd_live_refresh", watch = [], debounce = 260, status = true, afterRun = null,
  container = null, button: createButton = true, onRequest = null,
} = {}) {
  installLiveRefreshExitHooks();
  const state = { live: false, runBusy: false, pending: false, timer: null, disposed: false };
  const ctrl = { onLabel: null };
  try { if (node?.properties?.[prop]) node.properties[prop] = false; } catch (_) {}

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
    // 上一轮未跑完时不再丢弃新改动：记下 pending，本轮结束后自动按最新参数补跑一次。
    if (state.runBusy) { state.pending = true; return true; }
    // 没有下游输出节点时只让 OUTPUT_NODE 自身运行；普通中间节点不要提交自身，
    // 否则后端直接拒为 prompt_no_outputs，精修一打开就刷出执行失败。
    const found = collectOutputTargets(node);
    const isOutput = !!node?.output_node || node?.constructor?.nodeData?.output_node === true
      || node?.type === "SaveImage" || node?.type === "PreviewImage";
    const targets = found.length ? found : (isOutput && node?.id != null ? [String(node.id)] : []);
    if (!targets.length) {
      setStatus("未连接下游输出节点，暂不提交运行（画布内拖动仍可本地预览）");
      return false;
    }
    return runWorkflowOnce(state, {
      node, targets, status: setStatus, liveRefresh: true,
      onSettle: (ok) => {
        if (ok !== false) { try { afterRun?.(); } catch (_) {} }
        const again = ok !== false && state.pending && state.live && !state.disposed;
        state.pending = false;
        if (again) requestAutoRun();
      },
    });
  };
  const requestAutoRun = () => {
    if (!state.live || state.disposed) return;
    if (typeof onRequest === "function") { onRequest(); return; }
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

  // 统一标签同步：节点按钮与精修窗口按钮共用同一套开关状态与全局互斥。
  const setLabel = (on) => {
    const label = liveRefreshLabel(on);
    if (button) button.name = label;
    if (container && button) button.textContent = label;
    try { ctrl.onLabel?.(on); } catch (_) {}
  };
  const toggle = () => {
    const next = !state.live;
    if (next) activateLiveRefresh(node); // 全局互斥：打开本节点即关闭其他所有实时刷新
    state.live = next;
    try { node.properties[prop] = state.live; } catch (_) { /* 无 properties 时仅本次有效 */ }
    setLabel(state.live);
    setStatus(state.live ? "实时刷新已开启" : "");
    if (state.live) requestAutoRun();
    else if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    return state.live;
  };
  let button = null;
  if (createButton && container && typeof document !== "undefined") {
    // 容器模式：按钮挂进公共按钮行（如 H_Text 的实时刷新 + 精修并排），不占 widgets。
    button = document.createElement("button");
    button.type = "button";
    button.className = "hxd-live-btn";
    button.textContent = liveRefreshLabel(state.live);
    button.addEventListener("click", () => toggle());
    container.appendChild(button);
  } else if (createButton) {
    button = node.addWidget("button", liveRefreshLabel(state.live), null, () => toggle());
    // 按钮只是 UI 开关：不进 widgets_values，置顶后才不会让旧工作流参数错位。
    button.serialize = false;
  }

  // 统一置顶：按钮 + 状态栏永远排在参数曲线/画布之前，避免藏在节点底部。
  // 容器模式下按钮已挂进公共动作行，只剩状态栏置顶。
  if (Array.isArray(node?.widgets)) {
    node.widgets = liveRefreshOrder(node.widgets, container ? null : button, statusWidget);
    node._widgetSlotsDirty = true;
  }

  const turnOff = () => {
    const was = state.live;
    state.live = false;
    state.pending = false;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    try { if (node?.properties) node.properties[prop] = false; } catch (_) {}
    setLabel(false);
    setStatus("");
    return was;
  };
  const unregister = registerLiveRefreshController(node, turnOff);

  // 恢复工作流后一律关闭：即便旧工作流 JSON 里残留 true 也不恢复。
  const refresh = () => { state.live = false; setLabel(false); };
  const dispose = () => {
    state.disposed = true;
    unregister();
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  };

  const handle = Object.assign(ctrl, {
    state, button, statusEl, requestAutoRun, runNow, toggle, turnOff, setStatus, refresh, dispose,
    height: () => (statusEl ? LIVE_REFRESH_HEIGHT : 0),
  });
  // 公共参数精修窗口直接复用同一开关控制器，保证节点与精修窗口状态/互斥一致。
  try { if (node) node._hxdLiveRefresh = handle; } catch (_) {}
  return handle;
}
