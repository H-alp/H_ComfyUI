// HXD Run Timer —— 完整自包含移植（不依赖 Pixaroma 的任何模块/路由/资源）
//
// 行为对齐源插件 js/run_timer/index.js：
//   · 无标题节点，整个节点就是一块时钟，画在 canvas 上（真实节点，可拖拽/右键）
//   · execution_start 归零并实时计时；execution_success 冻结总时长并提示音
//   · 右键菜单：运行历史 / 设置面板；设置存 node.properties，历史存 localStorage
//   · 状态点：idle 灰 / run 绿（每秒闪烁）/ done 橙
//   · 底部按钮条：Free VRAM / Unload models（走 ComfyUI 核心 /free，真实生效）
//   · 拖宽节点 → 时钟等比放大，高度跟随
//
// 独立化改造（相对原版）：
//   · 提示音用 Web Audio 合成，不再依赖 /pixaroma/api/sounds 与 assets/sounds
//   · 颜色/字体选择用原生控件，不再依赖 color_picker/font_picker 等共享模块
//   · 历史面板内联实现，不再依赖 history.mjs / shared/index.mjs
//   · Vue Nodes 模式的 DOM 时钟不移植（本项目工作于经典 canvas 渲染器）

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_NAME = "RunTimer";
const STATE_PROP = "runTimerState";
// 强调色统一取 ComfyUI 系统默认蓝（运行按钮 = var(--primary) = azure-600）。
// 动态解析 CSS 变量以跟随主题，解析失败兜底 #0b8ce9。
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
const BRAND = systemAccent();
const MIN_W = 130;
const BAR_H = 32;           // 底部显存按钮条高度（按钮 24px，留出上下 4px）
const BASE_H = 86;          // 时钟区(~54) + 按钮条(32) 的基准高度
const MIN_S = 0.45;
const MAX_S = 8;
const LIVE_FRAC_GAP_MS = 250;
// 由 draw 的调用签名判定当前渲染器：经典 6 参 / Vue WidgetLegacy 5 参。
let hxdRtRendererIsVue = false;
// 诊断开关：URL 带 ?hxd_rt_nobtn=1 时退化为纯时钟（排查按钮是否干扰重绘）。
const HXD_RT_NO_BTN = typeof location !== "undefined" &&
  new URLSearchParams(location.search).has("hxd_rt_nobtn");

/* 底部显存按钮：调用 ComfyUI 核心 /free，两个 flag 各自独立生效 */
function hxdToast(text) {
  // 1.59 的 toast.add 接收对象，直接传字符串会弹出空白条。
  let severity = "info";
  if (text.startsWith("✓")) severity = "success";
  else if (text.startsWith("✗")) severity = "error";
  try { app.extensionManager?.toast?.add?.({ severity, summary: text, life: 3000 }); } catch (_e) {}
  console.log("[HXD RunTimer]", text);
}
// 点击反馈：按下立即绿，失败短暂红；到时自动复原（超时器保证无重绘也能复位）。
const BTN_HOVER = "#f2c14e";   // 鼠标悬停：黄
const BTN_OK = "#3ec371";      // 点击响应：绿
const BTN_FAIL = "#e05252";    // 失败：红
const BTN_IDLE = "rgba(255,255,255,0.07)";
const BTN_IDLE_BORDER = "rgba(255,255,255,0.16)";
const BTN_IDLE_FG = "#d8d8dc";
function hxdFlash(node, key, ok, ms = 900) {
  clearTimeout(node._hxdRtClickT);
  node._hxdRtClick = { key, ok: ok !== false, until: performance.now() + ms };
  node.setDirtyCanvas?.(true, false);
  node._hxdRtClickT = setTimeout(() => {
    if (node._hxdRtClick?.key === key) node._hxdRtClick = null;
    node._hxdRtHover = null;
    node.setDirtyCanvas?.(true, false);
  }, ms + 30);
}
async function hxdFreeMemory(kind) {
  // kind "free"   -> { free_memory: true }   只清缓存，重载模型
  // kind "unload" -> { unload_models: true } 只卸载模型，保留节点缓存
  const body = kind === "free" ? { free_memory: true } : { unload_models: true };
  try {
    const res = await api.fetchApi("/free", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok !== false;
  } catch (_e) {
    return false;
  }
}
// draw 与 mouse 共用同一套矩形，确保命中与绘制一致。
function hxdBtnRects(w, top) {
  const pad = 8, gap = 8, h = BAR_H - 8;
  const bw = Math.max(34, (w - pad * 2 - gap) / 2);
  const y = top + 4;
  return [
    { key: "free",   label: "Free VRAM", x: pad,             y, w: bw, h },
    { key: "unload", label: "Unload",    x: pad + bw + gap,  y, w: bw, h },
  ];
}
// node 级与 canvas 级共用同一命中函数，保证“鼠标已移出”判断一致。
function hxdHitBtn(node, pos) {
  const rects = node?._hxdRtBtnRects;
  if (!pos || !rects) return null;
  for (const r of rects) {
    if (pos[0] >= r.x && pos[0] <= r.x + r.w && pos[1] >= r.y && pos[1] <= r.y + r.h) return r.key;
  }
  return null;
}

const M = {
  num: 30, frac: 19, unit: 13,
  ls: 1, gap: 5, unitDx: 2, unitDy: 8,
  padX: 26, dotR: 3.5, dotAt: 11, radius: 8,
};

const DEFAULT_STATE = {
  version: 1,
  color: BRAND,
  decimals: 0,
  chime: false,
  sound: "chime",
  volume: 70,
};

const SOUNDS = [
  ["chime", "Chime (default)"],
  ["bell", "Bell"],
  ["beep", "Beep"],
];

/* ---------------- 小工具 ---------------- */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function pad(n, l) { n = String(n); while (n.length < l) n = "0" + n; return n; }
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* ---------------- 状态（存 node.properties，随工作流保存） ---------------- */
function readState(node) {
  const s = node.properties && node.properties[STATE_PROP];
  return { ...DEFAULT_STATE, ...(s && typeof s === "object" ? s : {}) };
}
function writeState(node, patch) {
  const next = { ...readState(node), ...patch };
  if (!node.properties) node.properties = {};
  node.properties[STATE_PROP] = next;
  return next;
}

const MUTE_ID = "HXD.RunTimer.Muted";
function isMuted() {
  try { return app.ui.settings.getSettingValue(MUTE_ID) === true; }
  catch (_e) { return false; }
}
function setMuted(on) {
  try {
    const s = app.ui.settings;
    const r = s.setSettingValueAsync
      ? s.setSettingValueAsync(MUTE_ID, !!on)
      : s.setSettingValue(MUTE_ID, !!on);
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch (_e) {}
}

/* ---------------- 提示音（Web Audio 合成，零外部资源） ---------------- */
let _audioCtx = null;
function audioCtx() {
  if (!_audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    _audioCtx = new AC();
  }
  if (_audioCtx.state === "suspended") _audioCtx.resume().catch(() => {});
  return _audioCtx;
}
function tone(ctx, freq, at, dur, gain) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, at);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), at + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(g); g.connect(ctx.destination);
  osc.start(at); osc.stop(at + dur + 0.02);
}
function playSound(kind, volume01) {
  const ctx = audioCtx();
  if (!ctx) return;
  const v = Number(volume01);
  const amp = (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.7) * 0.16;
  if (amp <= 0) return;
  const t = ctx.currentTime + 0.01;
  if (kind === "beep") {
    tone(ctx, 880, t, 0.16, amp);
  } else if (kind === "bell") {
    tone(ctx, 1046.5, t, 0.9, amp);
    tone(ctx, 1568, t + 0.02, 0.7, amp * 0.5);
  } else {
    // chime: 上行大三和弦
    tone(ctx, 523.25, t, 0.55, amp);
    tone(ctx, 659.25, t + 0.13, 0.55, amp);
    tone(ctx, 783.99, t + 0.26, 0.7, amp);
  }
}

/* ---------------- 时间格式 ---------------- */
function clockParts(ms, dec) {
  // 统一显示 时:分:秒 三段（00:00:00），冒号由绘制层插入；unit 留空只作占位。
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const groups = [
    { num: pad(h, 2), unit: "" },
    { num: pad(m, 2), unit: "" },
    { num: pad(s, 2), unit: "" },
  ];
  let frac = "";
  if (dec === 3) frac = "." + pad(Math.floor(ms % 1000), 3);
  else if (dec === 2) frac = "." + pad(Math.floor((ms % 1000) / 10), 2);
  return { groups, frac };
}
function readoutSigOf(parts) {
  return parts.groups.map((g) => g.num + g.unit).join(":") + parts.frac;
}
function noteShown(node, parts) {
  node._rtShownSig = readoutSigOf(parts);
  node._rtShownSec = readoutSigOf({ groups: parts.groups, frac: "" });
  node._rtShownAt = performance.now();
}
function dotDim(node) {
  return !!node._rtRunning && Math.floor((node._rtDisplayMs || 0) / 1000) % 2 === 1;
}

/* ---------------- 时钟排版与绘制 ---------------- */
function clockFonts(s) {
  const stack = "'Consolas','DejaVu Sans Mono',ui-monospace,monospace";
  return {
    num: `600 ${M.num * s}px ${stack}`,
    frac: `600 ${M.frac * s}px ${stack}`,
    unit: `500 ${M.unit * s}px ${stack}`,
  };
}
function digitCell(ctx, s) {
  let w = 0;
  for (let i = 0; i < 10; i++) w = Math.max(w, ctx.measureText(String(i)).width);
  return w + M.ls * s;
}
function numRunWidth(ctx, str, cell, dotW) {
  let w = 0;
  for (const ch of str) w += (ch === "." ? dotW : cell);
  return w;
}
function clockLayout(ctx, node, s) {
  const dec = node._pixRtDecimals ?? readState(node).decimals ?? 0;
  const parts = clockParts(node._rtDisplayMs || 0, dec);
  const f = clockFonts(s);
  ctx.font = f.num;
  const numCell = digitCell(ctx, s);
  const numDot = ctx.measureText(".").width;
  const colonW = ctx.measureText(":").width;
  ctx.font = f.frac;
  const fracCell = digitCell(ctx, s);
  const fracDot = ctx.measureText(".").width;
  const segs = parts.groups.map((g, i) => {
    ctx.font = f.num;
    const numW = numRunWidth(ctx, g.num, numCell, numDot);
    let fracW = 0;
    if (parts.frac && i === parts.groups.length - 1) {
      ctx.font = f.frac;
      fracW = numRunWidth(ctx, parts.frac, fracCell, fracDot);
    }
    ctx.font = f.unit;
    const unitW = ctx.measureText(g.unit).width;
    return { g, numW, fracW, unitW };
  });
  let total = 0;
  segs.forEach((sg, i) => {
    if (i > 0) total += M.gap * 2 * s + colonW;
    total += sg.numW + sg.fracW + (sg.unitW ? M.unitDx * s + sg.unitW : 0);
  });
  return { parts, f, segs, total, colonW, numCell, numDot, fracCell, fracDot };
}
function fillTextVC(ctx, text, x, yMid) {
  const m = ctx.measureText(text);
  if (m && m.actualBoundingBoxAscent != null && m.actualBoundingBoxDescent != null) {
    ctx.textBaseline = "alphabetic";
    ctx.fillText(text, x, yMid + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
  } else {
    ctx.textBaseline = "middle";
    ctx.fillText(text, x, yMid);
  }
}
function drawNumRun(ctx, str, x, midY, cell, dotW) {
  const dm = ctx.measureText("0");
  const haveBox = dm && dm.actualBoundingBoxAscent != null && dm.actualBoundingBoxDescent != null;
  const dy = haveBox ? (dm.actualBoundingBoxAscent - dm.actualBoundingBoxDescent) / 2 : 0;
  ctx.textBaseline = haveBox ? "alphabetic" : "middle";
  for (const ch of str) {
    const c = ch === "." ? dotW : cell;
    ctx.fillText(ch, x + (c - ctx.measureText(ch).width) / 2, midY + dy);
    x += c;
  }
  ctx.textBaseline = "alphabetic";
  return x;
}
function paintClock(node, ctx) {
  const w = node.size[0], h = node.size[1];
  // h 是扣除底部按钮条后的时钟区高度，分母用时钟区基准(BASE_H-BAR_H)保持原时钟大小
  const s = Math.min(clockScale(node, w), Math.max(MIN_S, h / (BASE_H - BAR_H)));
  const rr = (x, y, ww, hh, r) => { if (ctx.roundRect) ctx.roundRect(x, y, ww, hh, r); else ctx.rect(x, y, ww, hh); };
  ctx.save();
  const L = clockLayout(ctx, node, s);
  ctx.fillStyle = "#0c0c0e";
  ctx.beginPath(); rr(0, 0, w, h, M.radius * s); ctx.fill();
  const dm = node._rtDotState || "idle";
  const hookedDiag = _queueHooked;
  ctx.fillStyle = dm === "run" ? "#3ec371"
    : dm === "done" ? (readState(node).color || BRAND)
    : hookedDiag ? "#d99a2b" : "#6b6b72"; // 空闲：橙=新JS已装钩子，灰=旧JS未加载
  const a0 = ctx.globalAlpha;
  if (dm === "run" && dotDim(node)) ctx.globalAlpha = a0 * 0.35;
  ctx.beginPath(); ctx.arc(M.dotAt * s, M.dotAt * s, M.dotR * s, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = a0;
  const col = readState(node).color || BRAND;
  ctx.textAlign = "left";
  let x = (w - L.total) / 2;
  const midY = h / 2;
  L.segs.forEach((sg, i) => {
    if (i > 0) {
      ctx.font = L.f.num; ctx.fillStyle = col; ctx.globalAlpha = 0.7;
      fillTextVC(ctx, ":", x + M.gap * s, midY); ctx.globalAlpha = 1;
      x += M.gap * 2 * s + L.colonW;
    }
    ctx.font = L.f.num; ctx.fillStyle = col; ctx.globalAlpha = 1;
    x = drawNumRun(ctx, sg.g.num, x, midY, L.numCell, L.numDot);
    if (sg.fracW) {
      ctx.font = L.f.frac; ctx.globalAlpha = 0.85;
      x = drawNumRun(ctx, L.parts.frac, x, midY, L.fracCell, L.fracDot);
      ctx.globalAlpha = 1;
    }
    if (sg.unitW) {
      ctx.font = L.f.unit; ctx.fillStyle = col; ctx.globalAlpha = 0.5;
      ctx.textBaseline = "alphabetic";
      ctx.fillText(sg.g.unit, x + M.unitDx * s, midY - M.unitDy * s);
      ctx.globalAlpha = 1; x += M.unitDx * s + sg.unitW;
    }
  });
  ctx.restore();
  // 诊断角标（仅调试用，确认新 JS 与 queuePrompt 钩子是否生效）：
  // 右上角小方块＝钩子已装；绿色＝本表计时中，橙色＝已装但空闲，红色＝钩子未装（JS 还是旧版）。
  const hooked = _queueHooked;
  ctx.save();
  ctx.fillStyle = hooked ? (_runLive ? "#3ec371" : "#d99a2b") : "#d04545";
  ctx.beginPath(); ctx.arc(w - 9, 9, 3.5, 0, Math.PI * 2); ctx.fill();
  // 诊断：S=startAll 次数 F=finishAll 次数 T=tick 次数，ms=显示毫秒
  // 运行一次后若 S 不涨→起表信号未到；S 涨 F 跟着涨但计时短→node:null 误清（已修）；
  // S/T 都涨、ms 在变→计时链路正常，只剩绘制问题。
  ctx.fillStyle = "#9a9aa2";
  ctx.font = "10px monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  ctx.fillText(`S${_diag.start} F${_diag.finish} T${_tickCount} ${Math.round(node._rtDisplayMs || 0)}ms`, w - 17, 2);
  ctx.restore();
  noteShown(node, L.parts);
}

/* ---------------- 宽度 <-> 缩放 ---------------- */
let _measCanvas = null;
function measureCtx() {
  if (!_measCanvas) _measCanvas = document.createElement("canvas");
  return _measCanvas.getContext("2d");
}
function clockUnitWidth(node) {
  const ctx = measureCtx();
  const L = clockLayout(ctx, node, 1);
  return L.total + M.padX * 2;
}
function clockScale(node, boxW) {
  const unit = clockUnitWidth(node);
  if (!(unit > 0)) return 1;
  return Math.max(MIN_S, Math.min(MAX_S, boxW / unit));
}
function syncScaleFromSize(node) {
  node._rtScale = clockScale(node, node.size[0]);
}
function applyResizeAspect(node) {
  if (node._rtConfiguring) return;
  syncScaleFromSize(node);
  const target = Math.round(BASE_H * (node._rtScale || 1));
  if (Math.abs((node.size[1] || 0) - target) > 1 && typeof node.setSize === "function") {
    node.setSize([node.size[0], target]);
  }
}

/* ---------------- 运行状态（全局事件 → 所有节点） ---------------- */
const _timers = new Set();
const TICK_MS = 100;      // 与 AusBoss 计时器一致：每 100ms 主动 tick
let _tickTimer = null;    // setInterval 句柄，取代不可靠的 rAF 自驱
let _tickCount = 0;       // 诊断：tick 累计次数（画在节点上）
// 运行时诊断计数（直接画在节点上，用于确认哪一环不跑）
let _runStart = null;
let _runName = "";
let _runLive = false;
let _queueHooked = false; // 诊断：queuePrompt 是否成功挂钩（app/api 任一层）
const MIN_RUN_MS = 200;   // executing node:null 早于此时长到达视为空转，忽略（防止刚起表被清）
// 兜底停表：execution_start / execution_success 后端 broadcast=False，只发给提交者。
// 任务若由别处提交（桌面版 App 内部 / 别的 client / API）或页面刷新导致 WS 重连，
// 本 client 起表后收不到成功事件 → 时钟永久 running。/queue 是主动拉取、不依赖事件
// 送达，用它兜底：计时期间每 2 秒查一次，起表 3 秒宽限期后队列持续为空就停表。
const QUEUE_POLL_MS = 2000;
const QUEUE_IDLE_GRACE_MS = 3000;
let _lastQueuePoll = 0;
const _diag = { ws: 0, start: 0, finish: 0, socket: false, pollStop: 0 };

function isLiveNode(node) {
  // 计时器是全局视图：只要节点还在 _timers 里就应起表。旧实现用
  // app.graph._nodes.includes(node) 过滤，V3 节点（如 Save Image (path)）
  // 走局部执行 / 节点被前端重建 / Vue 图上下文时该数组可能不含它，
  // startAll 直接跳过 → 时钟停在上次的值不动。删除节点时 onRemoved 已
  // 从 _timers 移除，无需在这里二次过滤。
  return !!node;
}
function activeWorkflowName() {
  try {
    const wf = app.extensionManager && app.extensionManager.workflow && app.extensionManager.workflow.activeWorkflow;
    const name = wf && (wf.name || (wf.data && wf.data.name));
    if (name) return String(name);
  } catch (_e) {}
  try { return document.title ? document.title.replace(/\s*[-–].*$/, "") : ""; }
  catch (_e) { return ""; }
}
function refreshClock(node) {
  // 经典渲染器：1.59 画布空闲时不再逐帧重绘，只标脏节点不足以触发
  // onDrawForeground，必须同时标脏整张图。
  if (node.setDirtyCanvas) node.setDirtyCanvas(true, true);
  try {
    if (app && app.graph && app.graph.setDirtyCanvas) app.graph.setDirtyCanvas(true, true);
  } catch (_e) {}
  // Nodes 2.0（Vue 节点）：widget 由 WidgetLegacy 渲染成独立 DOM canvas，
  // 与 LiteGraph 画布重绘毫无关系——setDirtyCanvas 不会触发它。前端在挂载
  // 时把 widget.callback 包装成 triggerDraw→draw（见 WidgetLegacy-C_X8...js），
  // 必须显式调用 triggerDraw 才会重绘；其 draw 内部从 _rtStart 现算时间，
  // 所以每 100ms 触发一次即可得到实时跳动的数字。这就是“关掉 Node2.0 就动”
  // 的根因：经典模式靠 onDrawForeground，Vue 模式只能靠 triggerDraw。
  const w = node._hxdRtClockWidget;
  if (w && typeof w.triggerDraw === "function") {
    try { w.triggerDraw(); } catch (_e) {}
  }
}
function setDot(node, mode) {
  node._rtDotState = mode;
  refreshClock(node);
}
function warnOnce(node, where, e) {
  if (node && node._rtWarned === where) return;
  if (node) node._rtWarned = where;
  console.warn("[HXD Run Timer] " + where + " failed:", (e && e.message) || e);
}
function onScreen(node) {
  // 1.59 前端的 app.canvas.visible_nodes 在虚拟化/Vue 渲染下经常不包含
  // 实际上已绘制的节点，用它做过滤会让数字刷新被永久跳过（状态点变绿但
  // 数字卡住）。refreshClock 只是 setDirtyCanvas，开销极小，无需可见性过滤。
  return true;
}
function forgetLiveMarks(node) {
  node._rtShownSig = null; node._rtShownSec = null; node._rtShownAt = 0;
  node._rtAskedSig = null; node._rtAskedAt = 0;
}
// AusBoss 式主动 tick：setInterval 每 100ms 更新 _rtDisplayMs 并请求重绘。
// 不依赖 rAF / canvas 可见性 / widget draw 的调用节奏——此前 rAF 自驱在 1.59
// 被前端节流，状态点变绿但数字冻结；setInterval 是验证过可靠的路径。
function tick() {
  _tickCount++;
  const now = performance.now();
  let anyRunning = false;
  for (const node of _timers) {
    if (!node._rtRunning) continue;
    anyRunning = true;
    try {
      node._rtDisplayMs = Math.max(0, now - node._rtStart);
      // 数字要真实跳动：每 tick 都请求重绘，不做 sig 节流（AusBoss 同款）。
      refreshClock(node);
    } catch (e) { warnOnce(node, "live tick", e); }
  }
  if (anyRunning) pollQueueIdle();   // 兜底：只本 client 起表却收不到结束事件时自动收表
  else stopTicker();
}
function startTicker() {
  if (_tickTimer == null) _tickTimer = setInterval(tick, TICK_MS);
}
function stopTicker() {
  if (_tickTimer != null) { clearInterval(_tickTimer); _tickTimer = null; }
}
// 兜底停表：主动轮询 /queue，队列空且已过宽限期就收表。正常执行时 execution_success
// 会先停表（_runLive=false），这里直接 return，不会重复写历史或提示音。
async function pollQueueIdle() {
  if (!_runLive || _runStart == null) return;
  const now = performance.now();
  if (now - _runStart < QUEUE_IDLE_GRACE_MS) return;      // 宽限期内不判（任务可能还没入队）
  if (now - _lastQueuePoll < QUEUE_POLL_MS) return;        // 节流
  _lastQueuePoll = now;
  try {
    const res = await api.fetchApi("/queue");
    if (!res || !res.ok) return;
    const q = await res.json();
    if (!_runLive) return;                                 // await 期间已被正常停表
    const running = Array.isArray(q.queue_running) ? q.queue_running.length : 0;
    const pending = Array.isArray(q.queue_pending) ? q.queue_pending.length : 0;
    if (running === 0 && pending === 0) {
      _diag.pollStop++;
      finishAll(true);
    }
  } catch (_e) { /* 轮询失败不影响主流程，下轮再试 */ }
}
function adoptLiveRun(node) {
  if (!_runLive || _runStart == null || node._rtRunning || !isLiveNode(node)) return;
  clearTimeout(node._rtDotT);
  node._rtRunning = true;
  node._rtStart = _runStart;
  node._rtDisplayMs = performance.now() - _runStart;
  forgetLiveMarks(node);
  setDot(node, "run");
  refreshClock(node);
  startTicker();
}
function startAll(reason) {
  // reason "queue" 来自本地 api.queuePrompt 钩子：所有运行路径都经过它，
  // 不依赖 WebSocket 是否把 execution_start 送到本 client，因此强制开新表，
  // 即使上一次的 _runLive/_rtRunning 因异常残留也要重置。
  // 其余 reason 是 WebSocket 兜底事件（execution_start/status/executing），
  // 只在上次运行已结束（_runLive=false）时补起表，避免同一次运行的多个
  // 事件反复归零。注意不能用“有节点 _rtRunning”做去重：一旦某次运行
  // 异常结束没清掉该标志，后续所有 startAll 都会被永久跳过（时钟卡死）。
  _diag.start++;
  if (reason !== "queue" && _runLive) return;
  _runLive = true;
  _runStart = performance.now();
  _lastQueuePoll = 0;   // 新一次运行：重置轮询节流，宽限期后即可兜底查队列
  _runName = activeWorkflowName();
  for (const node of _timers) {
    if (!isLiveNode(node)) continue;
    try {
      clearTimeout(node._rtDotT);
      node._rtRunning = true;
      node._rtStart = _runStart;
      node._rtDisplayMs = 0;
      forgetLiveMarks(node);
      setDot(node, "run");
      refreshClock(node);
    } catch (e) { warnOnce(node, "run start", e); }
  }
  if (_timers.size) startTicker();
}
function maybeChime(node) {
  const st = readState(node);
  if (!st.chime || isMuted()) return;
  playSound(st.sound || "chime", (st.volume ?? 70) / 100);
}
function finishAll(success) {
  _diag.finish++;
  _runLive = false;
  let anyFinished = false;
  for (const node of _timers) {
    if (!node._rtRunning) continue;
    if (!isLiveNode(node)) { node._rtRunning = false; continue; }
    anyFinished = true;
    try {
      node._rtRunning = false;
      node._rtDisplayMs = performance.now() - node._rtStart;
      if (!node.properties) node.properties = {};
      node.properties.runTimerLastMs = node._rtDisplayMs;
      refreshClock(node);
      setDot(node, "done");
      if (success) maybeChime(node);
      clearTimeout(node._rtDotT);
      node._rtDotT = setTimeout(() => setDot(node, "idle"), 2200);
    } catch (e) { warnOnce(node, "run finish", e); }
  }
  if (!anyRunningNodes()) stopTicker();
  if (anyFinished && success && _runStart != null) {
    recordRun(performance.now() - _runStart, _runName);
  }
}
function anyRunningNodes() {
  for (const node of _timers) if (node._rtRunning) return true;
  return false;
}
let _listenersInstalled = false;
function installRunListeners() {
  if (_listenersInstalled) return;
  _listenersInstalled = true;
  // 主起表：本地 queuePrompt 钩子（见 installQueueHook）——不依赖事件送达。
  // 下面这些 WebSocket 事件只作兜底：传 reason 让 startAll 知道不是本地提交，
  // 已在本表计时中就直接忽略，避免二次归零。
  api.addEventListener("execution_start", () => startAll("ws"));
  api.addEventListener("status", (e) => {
    const detail = e && e.detail;
    const remaining = detail && detail.exec_info && detail.exec_info.queue_remaining;
    if (typeof remaining === "number" && remaining > 0) startAll("ws");
  });
  api.addEventListener("executing", (e) => {
    const d = e && e.detail;
    const nodeId = (d && typeof d === "object") ? d.node : d;
    if (nodeId == null) {
      // 执行循环发来的 node:null 有两种：① 刚起表时的“清空当前节点”信号（紧接着
      // execution_start 到达），② 整图真正结束。①会把刚起的表误判成结束 → 点变橙、
      // 数字冻结，但 execution_success 仍写终值（正是用户看到的现象）。用最小运行时长
      // 过滤掉①；真正的结束由 execution_success/error/interrupted 负责，不受影响。
      if (_runLive && _runStart != null && performance.now() - _runStart >= MIN_RUN_MS) finishAll(true);
    } else {
      startAll("ws"); // 收到具体节点开始执行也补一次起表
    }
  });
  api.addEventListener("execution_success", () => finishAll(true));
  api.addEventListener("execution_error", () => finishAll(false));
  api.addEventListener("execution_interrupted", () => finishAll(false));
}

// 在 queuePrompt 上挂钩：这是 ComfyUI 前端提交的唯一本地入口，
// 整图 Run / 点节点运行 / 局部执行都会经过它。在这里强制起表可以
// 绕开“execution_start 只发给提交者 client”的限制，彻底解决 SaveImagePath
// 这类运行收不到起表信号导致时钟停在上次值的问题。
function installQueueHook() {
  if (api._hxdRtQueueHooked) return;
  let hooked = false;
  // 1.59 前端所有运行入口（Queue Prompt / Queue Front / 自动队列）都调用
  // app.queuePrompt；它内部再调 api.queuePrompt。两层都钩，确保任意路径起表。
  if (app && typeof app.queuePrompt === "function") {
    const origApp = app.queuePrompt;
    app.queuePrompt = function () {
      try { startAll("queue"); } catch (_e) {}
      return origApp.apply(this, arguments);
    };
    hooked = true;
  }
  if (api && typeof api.queuePrompt === "function") {
    const origApi = api.queuePrompt;
    api.queuePrompt = function () {
      try { startAll("queue"); } catch (_e) {}
      return origApi.apply(this, arguments);
    };
    hooked = true;
  }
  api._hxdRtQueueHooked = hooked;
  _queueHooked = hooked;
}

/* ---------------- 运行历史（localStorage，全局持久） ---------------- */
const HISTORY_KEY = "HXD.RunTimer.History";
const HISTORY_MAX = 10;
function getHistory() {
  try {
    const a = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(a) ? a : [];
  } catch (_e) { return []; }
}
function saveHistory(arr) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(arr)); } catch (_e) {}
}
function recordRun(ms, name) {
  const arr = getHistory();
  arr.unshift({ ms, name: name || "Unsaved", at: Date.now() });
  saveHistory(arr.slice(0, HISTORY_MAX));
  if (_historyPanel) refreshHistoryBody();
}
function fmtDur(ms) {
  ms = Math.max(0, Math.floor(Number(ms) || 0));
  const mmm = pad(ms % 1000, 3);
  const totalS = Math.floor(ms / 1000);
  const s = totalS % 60, m = Math.floor(totalS / 60) % 60, h = Math.floor(totalS / 3600);
  if (h > 0) return h + ":" + pad(m, 2) + ":" + pad(s, 2) + "." + mmm;
  return pad(m, 2) + ":" + pad(s, 2) + "." + mmm;
}
function fmtClock(at) {
  const t = Number(at);
  if (!isFinite(t) || t <= 0) return "";
  const d = new Date(t);
  return pad(d.getHours(), 2) + ":" + pad(d.getMinutes(), 2);
}

/* ---------------- 浮动面板（可拖动 / 外部点击关闭 / Esc） ---------------- */
let _dragCleanup = null;
function makeFloating(title, width) {
  const root = el("div", "hxd-rt-panel");
  root.style.cssText = `position:fixed;z-index:10010;width:${width}px;max-width:94vw;max-height:72vh;display:flex;flex-direction:column;background:#1e1e22;border:1px solid #45454d;border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.65);font-family:system-ui,'Segoe UI',sans-serif;color:#ddd;overflow:hidden;`;
  const head = el("div", "hxd-rt-head", title);
  head.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:9px 12px;border-bottom:1px solid #38383f;font-size:13px;font-weight:600;cursor:move;flex:0 0 auto;";
  const close = el("button", "", "✕");
  close.style.cssText = "background:none;border:0;color:#aaa;cursor:pointer;font-size:15px;line-height:1;";
  head.appendChild(close);
  const body = el("div", "hxd-rt-body");
  body.style.cssText = "padding:12px;overflow:auto;font-size:12px;";
  root.appendChild(head); root.appendChild(body);
  document.body.appendChild(root);
  // 初始定位：屏幕中央偏上
  root.style.left = Math.max(8, (window.innerWidth - width) / 2) + "px";
  root.style.top = Math.max(8, (window.innerHeight - 260) / 3) + "px";
  const cleanup = [];
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  const md = (e) => { dragging = true; sx = e.clientX; sy = e.clientY; ox = root.offsetLeft; oy = root.offsetTop; e.preventDefault(); };
  const mm = (e) => { if (!dragging) return; root.style.left = (ox + e.clientX - sx) + "px"; root.style.top = (oy + e.clientY - sy) + "px"; };
  const mu = () => { dragging = false; };
  head.addEventListener("pointerdown", md);
  window.addEventListener("pointermove", mm);
  window.addEventListener("pointerup", mu);
  cleanup.push(() => { window.removeEventListener("pointermove", mm); window.removeEventListener("pointerup", mu); });
  const onKey = (e) => { if (e.key === "Escape") dismiss(); };
  window.addEventListener("keydown", onKey);
  cleanup.push(() => window.removeEventListener("keydown", onKey));
  const onOutside = (e) => { if (!root.contains(e.target)) dismiss(); };
  setTimeout(() => document.addEventListener("pointerdown", onOutside, true), 0);
  cleanup.push(() => document.removeEventListener("pointerdown", onOutside, true));
  const dismiss = () => {
    if (!root.isConnected) return;
    cleanup.forEach((f) => { try { f(); } catch (_e) {} });
    root.remove();
    if (_panelRoot === root) { _panelRoot = null; _panelNode = null; }
    if (_historyRoot === root) { _historyRoot = null; }
  };
  close.addEventListener("click", dismiss);
  return { root, body, dismiss };
}

/* ---------------- 设置面板 ---------------- */
let _panelRoot = null, _panelNode = null;
function section(title) {
  const s = el("div"); s.style.cssText = "margin:4px 0 10px;";
  const h = el("div", "", title);
  h.style.cssText = `color:${BRAND};font-weight:600;font-size:11px;letter-spacing:.04em;text-transform:uppercase;margin-bottom:7px;`;
  s.appendChild(h); return s;
}
function row(label, control) {
  const r = el("div");
  r.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0;";
  const l = el("span", "", label); l.style.cssText = "color:#ccc;";
  r.appendChild(l); if (control) r.appendChild(control); return r;
}
function checkbox(on, onChange) {
  const i = document.createElement("input");
  i.type = "checkbox"; i.checked = !!on;
  i.style.cssText = `width:16px;height:16px;accent-color:${BRAND};cursor:pointer;`;
  i.addEventListener("change", () => onChange(i.checked));
  return i;
}
function openPanel(node) {
  if (_panelRoot && _panelNode === node) { _panelRoot.remove(); _panelRoot = null; _panelNode = null; return; }
  if (_panelRoot) { _panelRoot.remove(); _panelRoot = null; }
  if (_historyRoot) { _historyRoot.remove(); _historyRoot = null; }
  const f = makeFloating("Run Timer · settings", 320);
  _panelRoot = f.root; _panelNode = node;
  const st = readState(node);
  const s1 = section("Alerts");
  s1.appendChild(row("Mute all timers", checkbox(isMuted(), (on) => { setMuted(on); const hint = s1.querySelector(".hxd-rt-hint"); if (hint) hint.textContent = on ? "All timers are muted." : ""; })));
  const hint = el("div", "hxd-rt-hint", isMuted() ? "All timers are muted." : "");
  hint.style.cssText = "color:#8a8a92;font-size:11px;padding:2px 0 6px;"; s1.appendChild(hint);
  s1.appendChild(row("Chime on finish", checkbox(st.chime, (on) => writeState(node, { chime: on }))));
  f.body.appendChild(s1);

  const s2 = section("Sound");
  const sel = document.createElement("select");
  SOUNDS.forEach(([v, label]) => { const o = document.createElement("option"); o.value = v; o.textContent = label; sel.appendChild(o); });
  sel.value = st.sound || "chime";
  sel.style.cssText = "background:#2a2a30;color:#ddd;border:1px solid #45454d;border-radius:4px;padding:3px 6px;";
  sel.addEventListener("keydown", (e) => e.stopPropagation());
  sel.addEventListener("change", () => writeState(node, { sound: sel.value }));
  s2.appendChild(row("Sound", sel));
  const vol = document.createElement("input");
  vol.type = "range"; vol.min = "0"; vol.max = "100"; vol.value = String(st.volume ?? 70);
  vol.style.cssText = `width:130px;accent-color:${BRAND};`;
  const volVal = el("span", "", (st.volume ?? 70) + "%");
  volVal.style.cssText = "min-width:34px;text-align:right;color:#aaa;";
  vol.addEventListener("input", () => { volVal.textContent = vol.value + "%"; writeState(node, { volume: Number(vol.value) }); });
  const volRow = row("Volume", vol); volRow.appendChild(volVal); s2.appendChild(volRow);
  const prev = el("button", "", "Preview");
  prev.style.cssText = "background:#33333a;color:#ddd;border:1px solid #55555f;border-radius:4px;padding:4px 10px;cursor:pointer;";
  prev.addEventListener("click", () => playSound(sel.value || "chime", (Number(vol.value) || 70) / 100));
  const pr = el("div"); pr.style.cssText = "text-align:right;padding-top:4px;"; pr.appendChild(prev); s2.appendChild(pr);
  f.body.appendChild(s2);

  const s3 = section("Clock");
  const dec = document.createElement("select");
  [["0", "Seconds (00m:00s)"], ["2", "Hundredths"], ["3", "Milliseconds"]].forEach(([v, label]) => {
    const o = document.createElement("option"); o.value = v; o.textContent = label; dec.appendChild(o);
  });
  dec.value = String(st.decimals ?? 0);
  dec.style.cssText = "background:#2a2a30;color:#ddd;border:1px solid #45454d;border-radius:4px;padding:3px 6px;";
  dec.addEventListener("keydown", (e) => e.stopPropagation());
  dec.addEventListener("change", () => {
    const d = Number(dec.value);
    writeState(node, { decimals: d }); node._pixRtDecimals = d;
    refreshClock(node);
  });
  s3.appendChild(row("Precision", dec));
  const color = document.createElement("input");
  color.type = "color"; color.value = st.color || BRAND;
  color.style.cssText = "width:38px;height:22px;padding:0;border:1px solid #45454d;border-radius:4px;background:none;cursor:pointer;";
  color.addEventListener("input", () => { writeState(node, { color: color.value }); refreshClock(node); });
  const cwrap = el("div"); cwrap.style.cssText = "display:flex;align-items:center;gap:6px;";
  const reset = el("button", "", "Reset");
  reset.style.cssText = "background:#33333a;color:#ddd;border:1px solid #55555f;border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;";
  reset.addEventListener("click", () => { color.value = BRAND; writeState(node, { color: BRAND }); refreshClock(node); });
  cwrap.appendChild(color); cwrap.appendChild(reset);
  s3.appendChild(row("Clock color", cwrap));
  f.body.appendChild(s3);

  const tip = el("div", "", "Tip: drag the node's bottom-right corner to enlarge the clock. Right-click the node for run history.");
  tip.style.cssText = "color:#7a7a84;font-size:11px;line-height:1.5;margin-top:8px;border-top:1px solid #33333a;padding-top:8px;";
  f.body.appendChild(tip);
}

/* ---------------- 运行历史面板 ---------------- */
let _historyRoot = null;
function refreshHistoryBody() {
  if (!_historyRoot) return;
  const body = _historyRoot.querySelector(".hxd-rt-body");
  if (!body) return;
  body.innerHTML = "";
  const arr = getHistory();
  if (!arr.length) {
    const e = el("div", "", "No completed runs yet.");
    e.style.cssText = "color:#8a8a92;padding:10px 2px;"; body.appendChild(e);
  }
  arr.forEach((r, i) => {
    const line = (r.name || "Unsaved") + (fmtClock(r.at) ? " · " + fmtClock(r.at) : "") + " - " + fmtDur(r.ms);
    const rowEl = el("div");
    rowEl.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 4px;border-bottom:1px solid #33333a;";
    const txt = el("span", "", (i === 0 ? "⚡ " : "") + line);
    txt.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:" + (i === 0 ? BRAND : "#ccc") + ";";
    rowEl.appendChild(txt);
    const cp = el("button", "", "Copy");
    cp.style.cssText = "background:#33333a;color:#ccc;border:1px solid #55555f;border-radius:4px;padding:2px 7px;cursor:pointer;font-size:11px;";
    cp.addEventListener("click", () => { try { navigator.clipboard.writeText(line); } catch (_e) {} });
    rowEl.appendChild(cp);
    body.appendChild(rowEl);
  });
  const foot = el("div");
  foot.style.cssText = "display:flex;gap:8px;justify-content:flex-end;padding-top:10px;";
  const exp = el("button", "", "Export .txt");
  exp.style.cssText = "background:#33333a;color:#ddd;border:1px solid #55555f;border-radius:4px;padding:4px 9px;cursor:pointer;font-size:11px;";
  exp.addEventListener("click", () => {
    const text = getHistory().map((r) => (r.name || "Unsaved") + (fmtClock(r.at) ? " · " + fmtClock(r.at) : "") + " - " + fmtDur(r.ms)).join("\n");
    try {
      const blob = new Blob([text], { type: "text/plain" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = "run-times.txt"; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (_e) {}
  });
  const clr = el("button", "", "Clear");
  clr.style.cssText = "background:#33333a;color:#ddd;border:1px solid #55555f;border-radius:4px;padding:4px 9px;cursor:pointer;font-size:11px;";
  clr.addEventListener("click", () => { saveHistory([]); refreshHistoryBody(); });
  foot.appendChild(exp); foot.appendChild(clr); body.appendChild(foot);
}
function openHistoryPanel() {
  if (_historyRoot) { _historyRoot.remove(); _historyRoot = null; return; }
  if (_panelRoot) { _panelRoot.remove(); _panelRoot = null; _panelNode = null; }
  const f = makeFloating("Run time history", 360);
  _historyRoot = f.root;
  refreshHistoryBody();
}

/* ---------------- 节点生命周期 ---------------- */
function restoreLastRun(node) {
  const ms = node.properties && node.properties.runTimerLastMs;
  if (typeof ms === "number" && isFinite(ms) && ms >= 0 && ms <= 7 * 24 * 3600 * 1000) {
    node._rtDisplayMs = ms;
  } else {
    node._rtDisplayMs = 0;
  }
}
function setupNode(node) {
  // 节点本体改深色：新前端 renderingBgColor 直接读 node.bgcolor/color，
  // 不依赖 window.LGraphCanvas（installBodyHook 在新前端不可靠）。
  // 这样时钟 widget 之外的区域（含徽章底）也是深色，不再露出浅灰本体。
  try { node.bgcolor = "#0c0c0e"; node.color = "#0c0c0e"; } catch (_e) {}
  node._pixRtDecimals = readState(node).decimals ?? 0;
  node._rtRunning = false;
  node._rtDotState = "idle";
  restoreLastRun(node);
  syncScaleFromSize(node);
  addClockWidget(node);
  // 记录用户当前时钟高度（Vue 下 DOM 按钮会撑高 node.size，不能再跟随它）。
  node._hxdRtVueClockH = Math.max(BASE_H, node.size?.[1] || BASE_H);
  _timers.add(node);
  ensureVueButtons(node);
  adoptLiveRun(node);
  if (node.setDirtyCanvas) node.setDirtyCanvas(true, false);
}

// 底部按钮条：悬停黄、点击绿、失败红，超时自动复原；标签始终固定，避免文字与按钮错位。
function hxdDrawButtons(ctx, node, w, top) {
  const now = performance.now();
  const click = node._hxdRtClick;
  for (const r of hxdBtnRects(w, top)) {
    const active = click && click.key === r.key && now < click.until;
    const hover = node._hxdRtHover === r.key;
    let fill, stroke, fg;
    if (active) {
      fill = click.ok === false ? BTN_FAIL : BTN_OK;
      stroke = fill;
      fg = "#101216";
    } else if (hover) {
      fill = BTN_HOVER;
      stroke = BTN_HOVER;
      fg = "#1a1a1c";
    } else {
      fill = BTN_IDLE;
      stroke = BTN_IDLE_BORDER;
      fg = BTN_IDLE_FG;
    }
    ctx.fillStyle = fill;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(r.x, r.y, r.w, r.h, 4);
    else ctx.rect(r.x, r.y, r.w, r.h);
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
    let fs = 12;
    ctx.font = fs + "px system-ui, sans-serif";
    while (fs > 9 && ctx.measureText(r.label).width > r.w - 10) {
      fs -= 1;
      ctx.font = fs + "px system-ui, sans-serif";
    }
    ctx.fillStyle = fg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(r.label, r.x + r.w / 2, r.y + r.h / 2 + 0.5);
  }
  // 按钮条与时钟之间的细分隔线
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(8, top + 1.5);
  ctx.lineTo(w - 8, top + 1.5);
  ctx.stroke();
  // 兜底清理（定时器也会清，避免极端情况下残留）
  if (click && now >= click.until) node._hxdRtClick = null;
}

/* ---------------- Nodes 2.0 / Vue Nodes 下的按钮 ----------------
 * Vue 的 WidgetLegacy 只把自绘 widget 画到 DOM canvas，不转发 hover；
 * node 级 onMouseMove/onMouseDown 也不会走经典路径。因此补两颗真正的
 * DOM 按钮，样式与反馈色和经典 canvas 按钮一致。surfaces 限定 vueNode，
 * 经典渲染器完全不受影响。
 */
function hxdVueBtnColors(el, fill, fg) {
  el.style.background = fill;
  el.style.borderColor = fill;
  el.style.color = fg;
}
function hxdVueFlash(node, key, el, ok, ms = 900) {
  clearTimeout(el._hxdRtFlashT);
  el.dataset.hxdRtActive = "1";
  hxdVueBtnColors(el, ok === false ? BTN_FAIL : BTN_OK, "#101216");
  el._hxdRtFlashT = setTimeout(() => {
    delete el.dataset.hxdRtActive;
    let hovered = false;
    try { hovered = el.matches(":hover"); } catch (_e) {}
    if (hovered) hxdVueBtnColors(el, BTN_HOVER, "#1a1a1c");
    else hxdVueBtnColors(el, BTN_IDLE, BTN_IDLE_FG);
    node.setDirtyCanvas?.(true, false);
  }, ms);
}
function ensureVueButtons(node) {
  if (HXD_RT_NO_BTN) return;
  if (!node || node._hxdRtVueButtons || !_timers.has(node) ||
      typeof node.addDOMWidget !== "function") return;
  node._hxdRtVueButtons = true;
  for (const key of ["free", "unload"]) {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = key === "free" ? "Free VRAM" : "Unload";
    el.dataset.hxdRtBtn = key;
    el.style.cssText = [
      "box-sizing:border-box", "display:block", "width:100%", "height:24px",
      "margin:2px 0", "border:1px solid " + BTN_IDLE_BORDER, "border-radius:4px",
      "background:" + BTN_IDLE, "color:" + BTN_IDLE_FG,
      "font:12px system-ui,sans-serif", "cursor:pointer"
    ].join(";");
    const widget = node.addDOMWidget(
      "hxd_rt_" + key + "_vue",
      "hxd_rt_button",
      el,
      { surfaces: { canvas: "never", vueNode: "shown", panel: "never" }, hideOnZoom: false }
    );
    widget.serialize = false;
    widget.options.serialize = false;
    widget.computeLayoutSize = () => ({ minHeight: 28, minWidth: 0 });
    widget.onRemove = () => { clearTimeout(el._hxdRtFlashT); };
    el.addEventListener("mouseenter", () => {
      if (el.dataset.hxdRtActive) return;
      hxdVueBtnColors(el, BTN_HOVER, "#1a1a1c");
    });
    el.addEventListener("mouseleave", () => {
      if (el.dataset.hxdRtActive) return;
      hxdVueBtnColors(el, BTN_IDLE, BTN_IDLE_FG);
    });
    el.addEventListener("click", () => {
      hxdVueFlash(node, key, el, true);
      hxdToast(key === "free" ? "正在释放显存…" : "正在卸载模型…");
      hxdFreeMemory(key).then((ok) => {
        if (!ok) hxdVueFlash(node, key, el, false);
        else node.setDirtyCanvas?.(true, false);
        hxdToast(ok
          ? (key === "free" ? "✓ 显存已释放" : "✓ 模型已卸载")
          : (key === "free" ? "✗ 释放显存失败" : "✗ 卸载模型失败"));
      });
    });
  }
}

// 时钟用自绘 widget 渲染：经典由 onDrawForeground 画（每帧可靠），
// Vue 没有该回调、由这里画；刷新驱动是 setInterval（见 startTicker），
// 且 Vue 下 refreshClock 显式触发 widget.triggerDraw()。不依赖 rAF。
function addClockWidget(node) {
  if (node._hxdRtClockWidget) return;
  const widget = node.addCustomWidget({
    name: "hxd_rt_clock",
    type: "hxd_rt_clock",
    value: "",
    options: { serialize: false }, // 不进工作流参数
    computeSize(width) {
      // Vue 下 DOM 按钮会撑高 node.size，若继续跟着它走会无限增高；用记录的时钟高度。
      const h = (hxdRtRendererIsVue && node._hxdRtVueButtons &&
                 Number.isFinite(node._hxdRtVueClockH))
        ? node._hxdRtVueClockH
        : Math.max(BASE_H, node.size[1] || BASE_H);
      return [width, h];
    },
    draw(ctx, wnode, width, y, hOrH, lowQuality) {
      // 经典 drawWidgets 传 6 参（…, y, H, lowQuality）；Vue 的 WidgetLegacy 传 5 参（…, 1, height）。
      const isVue = arguments.length === 5 && y === 1 &&
        Number.isFinite(hOrH) && hOrH > 30;
      hxdRtRendererIsVue = isVue;
      if (!isVue) wnode._hxdRtVueClockH = Math.max(BASE_H, wnode.size?.[1] || BASE_H);
      else if (!Number.isFinite(wnode._hxdRtVueClockH)) {
        wnode._hxdRtVueClockH = Math.max(BASE_H, wnode.size?.[1] || BASE_H);
      }
      const w = Math.max(MIN_W, wnode.renderingSize?.[0] || width || wnode.size?.[0] || MIN_W);
      const h = (isVue && Number.isFinite(wnode._hxdRtVueClockH))
        ? wnode._hxdRtVueClockH
        : Math.max(BASE_H, wnode.renderingSize?.[1] || wnode.size?.[1] || BASE_H);
      const clockH = (isVue || HXD_RT_NO_BTN) ? h : Math.max(32, h - BAR_H);
      if (!isVue) {
        // 记录真实按钮矩形到节点，供 node/canvas 级 mouse 命中（与绘制坐标一致）
        wnode._hxdRtBtnRects = HXD_RT_NO_BTN ? [] : hxdBtnRects(w, clockH);
        return; // 经典模式时钟由 onDrawForeground 绘制，避免重复
      }
      const vn = Object.create(wnode);
      vn.size = [w, clockH];
      if (wnode._rtRunning && wnode._rtStart != null) {
        vn._rtDisplayMs = Math.max(0, performance.now() - wnode._rtStart);
      }
      ctx.save();
      try { paintClock(vn, ctx); } catch (_e) {}
      ctx.restore();
    },
  });
  node._hxdRtClockWidget = widget;
}

// 经典渲染器：把节点底色改成深色屏幕 + 无阴影，让节点本体就是时钟屏
function installBodyHook() {
  if (typeof window === "undefined" || window._hxdRtBodyWrapped) return;
  const proto = window.LGraphCanvas && window.LGraphCanvas.prototype;
  if (!proto || typeof proto.drawNode !== "function") return;
  window._hxdRtBodyWrapped = true;
  const orig = proto.drawNode;
  proto.drawNode = function (node, ctx) {
    if (ctx && node && (node.type === NODE_NAME || node.comfyClass === NODE_NAME)) {
      const sBg = node.bgcolor, sCol = node.color, sShadow = ctx.shadowColor;
      const LG = window.LiteGraph || {};
      const sR = LG.ROUND_RADIUS;
      node.bgcolor = "#0c0c0e"; node.color = "#0c0c0e";
      if (LG) LG.ROUND_RADIUS = 8;
      ctx.shadowColor = "rgba(0,0,0,0)";
      try { return orig.apply(this, arguments); }
      finally {
        node.bgcolor = sBg; node.color = sCol; ctx.shadowColor = sShadow;
        if (LG) LG.ROUND_RADIUS = sR;
      }
    }
    return orig.apply(this, arguments);
  };
}
function injectCSS() {
  if (document.getElementById("hxd-rt-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-rt-css";
  s.textContent = [
    `.hxd-rt-panel button:hover{border-color:${BRAND};color:#fff;}`,
    ".hxd-rt-panel input[type=checkbox],.hxd-rt-panel select,.hxd-rt-panel input[type=range]{outline:none;}",
  ].join("\n");
  (document.head || document.documentElement).appendChild(s);
}

// 鼠标移出节点或画布后，node.onMouseMove 不会再触发；canvas 级兜底清 hover，
// 否则按钮会一直停在黄色。点击后的 gate 保证“移出再进入”才重新变黄。
function installHoverGuard() {
  if (window._hxdRtHoverGuard) return;
  const cv = app.canvas?.canvas;
  if (!cv) return;
  window._hxdRtHoverGuard = true;
  const clearAll = () => {
    for (const node of _timers) {
      if (!node._hxdRtHover && !node._hxdRtHoverGate) continue;
      node._hxdRtHover = null;
      node._hxdRtHoverGate = null;
      node.setDirtyCanvas?.(true, false);
    }
  };
  const onMove = (e) => {
    const cx = e?.canvasX, cy = e?.canvasY;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
    for (const node of _timers) {
      const key = hxdHitBtn(node, [cx - node.pos[0], cy - node.pos[1]]);
      const gate = node._hxdRtHoverGate;
      let dirty = false;
      if (gate && key === gate) {
        if (node._hxdRtHover) { node._hxdRtHover = null; dirty = true; }
      } else {
        if (gate) { node._hxdRtHoverGate = null; dirty = true; }
        if (node._hxdRtHover && node._hxdRtHover !== key) {
          node._hxdRtHover = null; dirty = true;
        }
      }
      if (dirty) node.setDirtyCanvas?.(true, false);
    }
  };
  cv.addEventListener("pointermove", onMove);
  cv.addEventListener("pointerleave", clearAll);
  window.addEventListener("blur", clearAll);
}

// 画布空白处右键菜单：清除显存。ComfyUI 1.62 前端里扩展的 getCanvasMenuItems 结果
// 被 litegraph 追加到菜单末尾（源码：return [...options, ...extra, ...canvasMenuItems]），
// 钩子无法置顶。故改为包装原型 getCanvasMenuOptions，在返回数组头部插入本项。
// 用 defineProperty 的 data property 覆盖（而非直接赋值），避免触发 legacyMenuCompat
// 对 monkey-patch 的 [DEPRECATED] 告警；configurable+writable 保留后续扩展可覆盖的能力。
function installVramMenuTop() {
  const PC = (typeof window !== "undefined") && window.LGraphCanvas;
  if (!PC || !PC.prototype) return;
  const proto = PC.prototype;
  if (proto._hxdVramTopPatched) return;
  const desc = Object.getOwnPropertyDescriptor(proto, "getCanvasMenuOptions");
  const orig = desc
    ? (typeof desc.get === "function" ? desc.get.call(proto) : desc.value)
    : proto.getCanvasMenuOptions;
  if (typeof orig !== "function") return;
  const vramItem = {
    content: "🧹 清除显存（Free VRAM）",
    callback: async () => {
      hxdToast("正在释放显存…");
      const ok = await hxdFreeMemory("free");
      hxdToast(ok ? "✓ 显存已释放" : "✗ 释放显存失败");
    },
  };
  const unloadItem = {
    content: "📦 卸载模型（Unload Models）",
    callback: async () => {
      hxdToast("正在卸载模型…");
      const ok = await hxdFreeMemory("unload");
      hxdToast(ok ? "✓ 模型已卸载" : "✗ 卸载模型失败");
    },
  };
  const timerItem = {
    content: "⏱ 添加运行计时器",
    callback: () => {
      const LG = (typeof window !== "undefined" && window.LiteGraph) || globalThis.LiteGraph;
      const node = LG?.createNode?.(NODE_NAME);
      if (!node) return;
      const graph = app.canvas?.graph || app.graph;
      if (!graph) return;
      const pos = app.canvas?.graph_mouse;
      node.pos = [pos?.[0] ?? 0, pos?.[1] ?? 0];
      graph.add(node);
      graph.change?.();
      app.canvas.setDirty?.(true, true);
    },
  };
  const wrapped = function () {
    const items = orig.apply(this, arguments) || [];
    // 头部插入「清除显存」「卸载模型」「添加运行计时器」+ 一条分隔线，其后保留全部原生/其他扩展菜单项。
    return [vramItem, unloadItem, timerItem, null, ...items];
  };
  Object.defineProperty(proto, "getCanvasMenuOptions", {
    configurable: true, writable: true, value: wrapped,
  });
  proto._hxdVramTopPatched = true;
}

app.registerExtension({
  name: "HXD.RunTimer",
  async setup() {
    injectCSS();
    installRunListeners();
    installQueueHook();
    console.info("[HXD RunTimer] queuePrompt hook:", _queueHooked);
    installBodyHook();
    installHoverGuard();
    installVramMenuTop();
  },
  getNodeMenuItems(node) {
    if (!node || (node.type !== NODE_NAME && node.comfyClass !== NODE_NAME)) return [];
    return [
      null,
      { content: "🕘 Run time history", callback: () => openHistoryPanel() },
      { content: "⚙ Run Timer settings", callback: () => openPanel(node) },
    ];
  },
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_NAME) return;
    const LG = (typeof window !== "undefined" && window.LiteGraph) || {};
    nodeType.title_mode = (LG.NO_TITLE != null) ? LG.NO_TITLE : 1;
    nodeType.prototype.drawBadges = function () {};
    if (nodeType.prototype._hxdRtPatched) return;
    nodeType.prototype._hxdRtPatched = true;

    const _origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (info) {
      this._rtConfiguring = true;
      const r = _origConfigure ? _origConfigure.apply(this, arguments) : undefined;
      this.flags = this.flags || {};
      if (!this.flags.no_title) this.flags.no_title = true;
      this._pixRtDecimals = readState(this).decimals ?? 0;
      restoreLastRun(this);
      syncScaleFromSize(this);
      this._rtConfiguring = false;
      return r;
    };
    const _origRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      _timers.delete(this);
      clearTimeout(this._rtDotT);
      clearTimeout(this._hxdRtClickT);
      this._hxdRtHover = null;
      this._hxdRtHoverGate = null;
      if (_panelNode === this && _panelRoot) { _panelRoot.remove(); _panelRoot = null; _panelNode = null; }
      if (_origRemoved) return _origRemoved.apply(this, arguments);
    };
    const _origResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function (size) {
      if (!this._rtConfiguring) applyResizeAspect(this);
      if (_origResize) return _origResize.apply(this, arguments);
    };
    const _origFg = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function (ctx) {
      const r = _origFg ? _origFg.apply(this, arguments) : undefined;
      if (ctx && !this._rtConfiguring) {
        const hOut = !(this.size[1] >= BASE_H - 0.5 && this.size[1] <= BASE_H * MAX_S + 0.5);
        if (hOut) applyResizeAspect(this);
        else syncScaleFromSize(this);
        // 经典渲染器下时钟与按钮条统一画在 onDrawForeground（每帧可靠调用）。
        // Vue 模式没有该回调、由自绘 widget 的 draw 画（见 addClockWidget）。
        if (!hxdRtRendererIsVue) {
          const w = Math.max(MIN_W, this.renderingSize?.[0] || this.size?.[0] || MIN_W);
          const fullH = Math.max(BASE_H, this.renderingSize?.[1] || this.size?.[1] || BASE_H);
          const clockH = HXD_RT_NO_BTN ? fullH : Math.max(32, fullH - BAR_H);
          const vn = Object.create(this);
          vn.size = [w, clockH];
          if (this._rtRunning && this._rtStart != null) {
            vn._rtDisplayMs = Math.max(0, performance.now() - this._rtStart);
          }
          ctx.save();
          try {
            paintClock(vn, ctx);
            if (!HXD_RT_NO_BTN) hxdDrawButtons(ctx, this, w, clockH);
          } catch (_e) {}
          ctx.restore();
          this._hxdRtBtnRects = HXD_RT_NO_BTN ? [] : hxdBtnRects(w, clockH);
        }
      }
      return r;
    };
    // 底部显存按钮命中：draw 记录真实矩形，node 级 + canvas 级共用 hxdHitBtn。
    const _origMove = nodeType.prototype.onMouseMove;
    nodeType.prototype.onMouseMove = function (e, pos) {
      const key = hxdHitBtn(this, pos);
      const gate = this._hxdRtHoverGate;
      if (gate && key === gate) {
        if (this._hxdRtHover) {
          this._hxdRtHover = null;
          this.setDirtyCanvas?.(true, false);
        }
        return _origMove ? _origMove.apply(this, arguments) : undefined;
      }
      if (gate) {
        this._hxdRtHoverGate = null;
        this.setDirtyCanvas?.(true, false);
      }
      if ((this._hxdRtHover || null) !== key) {
        this._hxdRtHover = key;
        this.setDirtyCanvas?.(true, false);
      }
      return _origMove ? _origMove.apply(this, arguments) : undefined;
    };
    const _origDown = nodeType.prototype.onMouseDown;
    nodeType.prototype.onMouseDown = function (e, pos) {
      const key = hxdHitBtn(this, pos);
      if (key) {
        this._hxdRtHover = null;
        this._hxdRtHoverGate = key;
        hxdFlash(this, key, true, 900);
        hxdToast(key === "free" ? "正在释放显存…" : "正在卸载模型…");
        hxdFreeMemory(key).then((ok) => {
          if (!ok) hxdFlash(this, key, false, 900);
          else this.setDirtyCanvas?.(true, false);
          hxdToast(ok
            ? (key === "free" ? "✓ 显存已释放" : "✓ 模型已卸载")
            : (key === "free" ? "✗ 释放显存失败" : "✗ 卸载模型失败"));
        });
        return true;
      }
      return _origDown ? _origDown.apply(this, arguments) : undefined;
    };
  },
  nodeCreated(node) {
    if (node.type !== NODE_NAME && node.comfyClass !== NODE_NAME) return;
    setupNode(node);
    installHoverGuard(); // setup 时 app.canvas 可能尚未就绪，这里再兜一次
  },
});
