// HXD Profiler Badge —— 每个节点右下角显示本次执行耗时
//
// 后端 hxd_profiler.py 用 perf_counter 计时，发 WS 事件
//   hxd.profiler.executed { node: "<display_node>", execution_time: <ms>, cached?: true }
// node 字段是 ComfyUI 官方 exec id（executing 事件的 display_node）：
//   · 普通节点：等于自身 node.id
//   · 子图内部节点：冒号层级路径，如 "54:3"（根图节点 54 → 子图内节点 3）
// 后端同时发一条根容器汇总事件（node="54"，内部耗时之和）。
// 前端用 pathToNode 把画布节点还原成 exec id 查 Map，findNodeById 解析冒号路径。
// 两种渲染器分别显示：
//   · LiteGraph 经典画布：node.badges push 一个 getter，实时查 Map
//   · Nodes 2.0 / Vue：badges 无法从外部 JS 变响应式，直接往
//     [data-node-id] 容器里注入绝对定位的 div（bottom/right 定位）
//
// 显示格式：>=1000ms 为 "x.xx s"，否则整数 "xxxms"；缓存命中显示 "cached"。
// 运行中当前节点为实时计时（100ms tick）。

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const SETTING_ENABLED = "HXD.Profiler.Enabled";
const EV_EXECUTED = "hxd.profiler.executed";
// 强调色与 RunTimer 同源：解析 ComfyUI 主题 --primary（兜底 #0b8ce9），
// 保证徽章蓝色和运行计时器一致并跟随主题。
function systemAccent() {
  try {
    const cs = getComputedStyle(document.documentElement);
    let v = (cs.getPropertyValue("--primary") || "").trim();
    for (let i = 0; i < 3 && v.startsWith("var("); i++) {
      v = (cs.getPropertyValue(v.slice(4, -1).trim()) || "").trim();
    }
    if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return v;
  } catch (_e) {}
  return "#0b8ce9";
}
const BADGE_FG = "#FFFFFF";
const BADGE_BG = systemAccent();

let enabled = true;
const timings = new Map();       // display_node -> ms（最近一次运行）
const cachedIds = new Set();     // display_node -> 本轮缓存命中（显示 "cached"）
let activeId = null;             // 当前执行节点的 display_node
let activeStart = 0;             // performance.now()
let tickTimer = null;

/* ---------------- 显示归属 id（ComfyUI 官方 display_node） ----------------
 * ComfyUI 0.49 的 exec id / display_node 是冒号层级路径，如 "54:3" 表示
 * 根图节点 54 的子图内节点 3（见前端 graphTraversalUtil.ts 的
 * executionIdToNodeLocatorId）。顶层节点才是纯数字 id。
 * 后端按 display_node 原样发事件，并额外给根容器发内部耗时总和。
 */

function rootGraph() {
  let g = app.canvas?.graph ?? app.graph;
  for (let i = 0; g?.rootGraph && g.rootGraph !== g && i < 32; i++) g = g.rootGraph;
  return g;
}

/** 从根图递归找到节点所在的层级路径，拼成 exec id（顶层节点即自身 id）。 */
function pathToNode(graph, target, path = []) {
  if (!graph) return null;
  for (const n of graph.nodes ?? []) {
    if (n === target) return [...path, String(n.id)];
    if (n.subgraph) {
      const hit = pathToNode(n.subgraph, target, [...path, String(n.id)]);
      if (hit) return hit;
    }
  }
  return null;
}

/** 节点的 exec id（用于匹配后端事件的 display_node）。 */
function getExecId(node) {
  if (!node) return "";
  const path = pathToNode(rootGraph(), node);
  return path ? path.join(":") : String(node.id);
}

/** 按 display_node 找节点：支持冒号路径逐级进入子图；也兼容纯 id 的递归搜索。 */
function findNodeById(id) {
  if (!id) return null;
  const parts = String(id).split(":").filter((p) => p !== "");
  if (!parts.length) return null;
  if (parts.length > 1) {
    let graph = rootGraph();
    let node = null;
    for (const part of parts) {
      node = graph?.getNodeById?.(part)
        ?? (graph?.nodes ?? []).find((n) => String(n.id) === part);
      if (!node) return null;
      graph = node.subgraph;
    }
    return node;
  }
  const key = parts[0];
  const search = (graph) => {
    if (!graph) return null;
    const direct = graph.getNodeById?.(key);
    if (direct) return direct;
    for (const n of graph.nodes ?? []) {
      if (n.subgraph) {
        const hit = search(n.subgraph);
        if (hit) return hit;
      }
    }
    return null;
  };
  return search(rootGraph());
}

function formatTime(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return n >= 1000 ? (n / 1000).toFixed(2) + "s" : Math.round(n) + "ms";
}

/** 子图执行期间，根容器徽章 = 已完成内部节点累计 + 当前内部节点实时耗时。 */
function activeContainerLiveMs(id, now) {
  if (!activeId || !id) return null;
  const root = activeId.split(":")[0];
  if (root === activeId || id !== root) return null;
  return (Number(timings.get(root)) || 0) + Math.max(0, now - activeStart);
}

function badgeText(node) {
  if (!enabled) return "";
  const id = getExecId(node);
  if (activeId && id === activeId) {
    return formatTime(performance.now() - activeStart);
  }
  const live = activeContainerLiveMs(id, performance.now());
  if (live != null) return formatTime(live);
  if (cachedIds.has(id) && !timings.has(id)) return "cached";
  const ms = timings.get(id);
  return ms == null ? "" : formatTime(ms);
}

/* ---------------- 徽章挂载 ---------------- */

function emptyBadge() {
  return typeof LGraphBadge !== "undefined"
    ? new LGraphBadge({ text: "" })
    : { text: "" };
}

function makeBadgeGetter(node) {
  return () => {
    if (typeof LGraphBadge === "undefined") return emptyBadge();
    // Vue 模式下由 DOM 覆盖层负责，避免重复徽章。
    if (isVueRenderer()) return emptyBadge();
    const text = badgeText(node);
    if (!text) return emptyBadge();
    return new LGraphBadge({ text, fgColor: BADGE_FG, bgColor: BADGE_BG });
  };
}

function isVueRenderer() {
  return document.querySelector("[data-node-id]") !== null;
}

function attachBadge(node) {
  if (node._hxdProfilerPatched) return;
  node._hxdProfilerPatched = true;
  if (!Array.isArray(node.badges)) node.badges = [];
  node.badges.push(makeBadgeGetter(node));
}

function walkGraph(graph, callback) {
  for (const node of graph?.nodes ?? []) {
    callback(node);
    if (node.subgraph) walkGraph(node.subgraph, callback);
  }
}

/* ---------------- Vue 渲染器：DOM 徽章（右下角） ---------------- */

function updateDomBadge(node, text) {
  const key = String(node.id);
  const nodeEl = document.querySelector(`[data-node-id="${key}"]`)
    || document.querySelector(`[data-node-id="root:${key}"]`)
    || document.querySelector(`[data-node-id$=":${key}"]`);
  if (!nodeEl) return;
  let badge = nodeEl.querySelector(".hxd-profiler-badge");
  if (!text) {
    if (badge) badge.style.display = "none";
    return;
  }
  if (!badge) {
    badge = document.createElement("div");
    badge.className = "hxd-profiler-badge";
    badge.style.cssText = [
      "position:absolute",
      "bottom:-20px",
      "right:8px",
      "background:" + BADGE_BG,
      "color:" + BADGE_FG,
      "font:11px sans-serif",
      "padding:2px 6px",
      "border-radius:4px",
      "border:2px solid " + BADGE_BG,
      "pointer-events:none",
      "z-index:10",
      "line-height:1.2",
    ].join(";");
    nodeEl.appendChild(badge);
  }
  badge.textContent = text;
  badge.style.display = "";
}

function refreshNode(node) {
  if (!node) return;
  if (isVueRenderer()) updateDomBadge(node, badgeText(node));
  node.setDirtyCanvas?.(true, false);
}

function refreshAll() {
  if (isVueRenderer()) {
    const graph = app.canvas?.graph ?? app.graph;
    walkGraph(graph, (node) => updateDomBadge(node, badgeText(node)));
  }
  app.graph?.setDirtyCanvas?.(true, false);
}

/* ---------------- 运行中实时计时 ---------------- */

function updateLive() {
  if (!activeId) return;
  refreshNode(findNodeById(activeId));
  // activeId 是后端给的 display_node（子图内部为冒号路径），
  // findNodeById 已支持逐层解析；根容器徽章也要同步跟着实时跳动。
  const root = activeId.split(":")[0];
  if (root !== activeId) refreshNode(findNodeById(root));
}

function startTicker() {
  if (tickTimer == null) tickTimer = setInterval(updateLive, 100);
}
function stopTicker() {
  if (tickTimer != null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function clearBadges() {
  stopTicker();
  activeId = null;
  activeStart = 0;
  cachedIds.clear();
  for (const el of document.querySelectorAll(".hxd-profiler-badge")) el.remove();
}

/* ---------------- 扩展注册 ---------------- */

app.registerExtension({
  name: "HXD.ProfilerBadge",

  setup() {
    try {
      app.ui.settings.addSetting({
        id: SETTING_ENABLED,
        name: "HXD Profiler - Show node execution time",
        type: "boolean",
        defaultValue: true,
        tooltip: "Show a per-node execution time badge at the bottom-right of each node after a run.",
        onChange(v) {
          enabled = v !== false;
          refreshAll();
        },
      });
      enabled = app.ui.settings.getSettingValue(SETTING_ENABLED) !== false;
    } catch (_e) { /* 设置项不可用时保持默认开启 */ }

    // 页面刷新后从后端内存恢复最近一次运行的耗时。
    fetch("/hxd/profiler/results")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data?.node_times) return;
        for (const [id, ms] of Object.entries(data.node_times)) {
          timings.set(String(id), ms);
        }
        requestAnimationFrame(refreshAll);
      })
      .catch(() => { /* 老后端无该路由 */ });

    api.addEventListener("execution_start", () => {
      timings.clear();
      clearBadges();
      app.graph?.setDirtyCanvas?.(true, false);
    });

    api.addEventListener("executing", (event) => {
      if (!enabled) return;
      const raw = event?.detail;
      // display_node 是官方显示归属：子图内部节点指向容器，徽章打在容器上。
      const nodeId = raw && typeof raw === "object"
        ? (raw.display_node ?? raw.node)
        : raw;
      if (nodeId != null && String(nodeId) !== "") {
        activeId = String(nodeId);
        activeStart = performance.now();
        cachedIds.delete(activeId);  // 正在执行，不再是上一轮的 cached
        startTicker();
      } else {
        activeId = null;
        activeStart = 0;
        stopTicker();
      }
    });

    api.addEventListener(EV_EXECUTED, (event) => {
      if (!enabled) return;
      const detail = event?.detail;
      if (!detail) return;
      const id = String(detail.node);
      if (detail.cached) {
        // 缓存命中：只标 cached，不写耗时（避免覆盖容器已累加的内部总和）。
        cachedIds.add(id);
        timings.delete(id);
      } else {
        cachedIds.delete(id);
        timings.set(id, Number(detail.execution_time) || 0);
      }
      refreshNode(findNodeById(id));
      // 子图内部节点（冒号路径）结束只是本轮子图的一步，容器徽章还要继续实时计时
      if (activeId === id && !activeId.includes(":")) {
        activeId = null;
        stopTicker();
      }
      refreshAll();
    });

    // 整图结束：清掉残留的实时态并统一刷一次终值。
    for (const ev of ["execution_success", "execution_error", "execution_interrupted"]) {
      api.addEventListener(ev, () => {
        activeId = null;
        stopTicker();
        refreshAll();
      });
    }

    // 切子图/切标签后 Vue 会重建节点 DOM，延迟重注入。
    const canvasEl = app.canvas?.canvas;
    if (canvasEl) {
      canvasEl.addEventListener("litegraph:set-graph", () => {
        if (timings.size) setTimeout(refreshAll, 50);
      });
    }
  },

  nodeCreated(node) {
    attachBadge(node);
  },

  afterConfigureGraph() {
    walkGraph(app.graph, attachBadge);
    if (timings.size) requestAnimationFrame(refreshAll);
  },
});
