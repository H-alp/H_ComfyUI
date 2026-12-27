// H_Backdrop —— 画布背板（自建 Group 系统：折叠 + 圆角 UI + Markdown 标注）
//
// 【架构】完全自建 group 容器，数据存 graph.extra.hxdBackdrops（随工作流序列化），
// 画在 canvas.onDrawBackground（bgcanvas，节点/连线天然在其上层），交互用 window
// capture pointerdown。从 Pixaroma pixgroup 移植并裁剪，去掉其生态专属 bridge
// （Align / NodeColors / GroupSwitch / Help），加入独有 Markdown 标注
// （背景文字渲染 + 双击就地编辑 + header MD 按钮）。
//
// 【为什么不用 LGraphGroup / DOM 面板】DOM 面板浮在连线与 Nodes 2.0 节点之上必然盖住它们
// （物理死结）；原生 LGraphGroup 无法折叠/卸载成员、无圆角 UI、无自定义 header 按钮。
// 自建 group 画在 bgcanvas + 折叠时隐藏成员与连线 → 全部可控。
//
// 【能力】四角 resize / 拖 header 带走成员 / 框选 Ctrl+G 自动包围+避让 / 折叠展开（悬停展开按钮显示展开区域虚线预览） /
// header 按钮(MD·Run·Mute·Bypass·Fold) + header 右端 Z Order 控件(数字框·上下箭头) /
// 连线重路由到折叠栏 / 运行中绿条 / 折叠栏右下角共同计时 /
// 轻量 Markdown(# 粗 斜 码 列表 引用 链接 分割线) / 字号·对齐·文字样式·徽章 /
// 选中·复制粘贴·删除 / 右键菜单 / 序列化 / 子图隔离 / 多开隔离。
//
// 【铁律】不挂 app.canvas 全局属性做状态（曾致左键退回 panning）；异常不静默吞。

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { normalizeHex, openColorPicker } from "./hxd_shared/color_picker.mjs";
import { backdropBridge } from "./hxd_shared/backdrop_bridge.mjs";

const NODE_TYPE = "H_Backdrop";
const NODE_NAMES = ["H_Backdrop", "HXDBackdrop"]; // 工厂 hook 兼容新旧名
const DATA_KEY = "hxdBackdrops";                  // graph.extra[DATA_KEY] = group[]
const FLAG = "hxd";                               // 数据对象标记（兼容旧契约）

const DEF_TITLE = "#4a4a4e", DEF_BODY = "#242629";
const DEF_TITLE_A = 0.92, DEF_BODY_A = 0.48, DEF_FONT = 22;
const BRAND = "#f66744", RUN_GREEN = "#3ec371";
const SEL_COLOR = "#0b8ce9";                      // 选中外框蓝，和项目节点常用蓝一致（原橘色 BRAND 只留给 toast）
const MIN_W = 180, MIN_H = 120, HANDLE = 18;
const PAD = 26, GAP = 28, MIN_HEADER = 104;
const NOTE_PAD = 20; // 背板内文字区留白：左右、顶部（距头部条）、底部统一，绘制与就地编辑框共用防错位

function defaultGroup() {
  return {
    title: "H_Backdrop", note: "", color: "", font: DEF_FONT,
    align: "left", textStyle: "plain", badge: "", label: "",
    titleColor: DEF_TITLE, bodyColor: DEF_BODY,
    titleAlpha: DEF_TITLE_A, bodyAlpha: DEF_BODY_A,
    zOrder: 0,
  };
}
// Z Order（Nuke 语义）：数字越小越靠后（底），越大越靠前（顶）；旧工作流无字段自动当 0。
function gZOrder(g) { return Number.isFinite(g?.zOrder) ? Math.max(-99, Math.min(99, Math.round(g.zOrder))) : 0; }
function newId() { return "hxd_" + Date.now().toString(36) + "_" + (newId._n = (newId._n || 0) + 1) + "_" + Math.random().toString(36).slice(2, 6); }

// 当前参与绘制/交互的画布：主画布 app.canvas，浮窗打开时由 __hxdBackdropDrawForCanvas 临时切换
let _canvasOverride = null;
function activeCanvas() {
  if (_canvasOverride) return _canvasOverride;
  const f = globalThis.__hxdActiveFloatCanvas;
  // 浮窗已关闭（__hxdBackdropFloatCanvas 已清）或其图已 detach 时，不得再据它取图，
  // 否则主画布画背板会读到错误/空图，表现为「背板突然全部消失，刷新页面才恢复」。
  if (f && (!f.graph || globalThis.__hxdBackdropFloatCanvas !== f)) return app.canvas;
  return f || app.canvas;
}
function curGraph() { return activeCanvas()?.graph || app.graph; }
// 交互事件所属画布：落在子图浮窗 canvas 上时取浮窗，否则取主画布
function eventCanvas(e) {
  const f = globalThis.__hxdBackdropFloatCanvas;
  if (f?.canvas && e?.target === f.canvas) return f;
  return app.canvas;
}
function withEventCanvas(e, fn) {
  const prev = _canvasOverride;
  _canvasOverride = eventCanvas(e);
  try { return fn(); } finally { _canvasOverride = prev; }
}
function ensureGroups() {
  const g = curGraph();
  if (!g) return [];
  if (!g.extra) g.extra = {};
  if (!Array.isArray(g.extra[DATA_KEY])) g.extra[DATA_KEY] = [];
  return g.extra[DATA_KEY];
}

// ---- 外观取值 ----
function gTitleColor(g) { return g.titleColor || g.color || DEF_TITLE; }
function gBodyColor(g) { return g.bodyColor || g.color || DEF_BODY; }
function gTitleAlpha(g) { return Number.isFinite(g.titleAlpha) ? g.titleAlpha : DEF_TITLE_A; }
function gBodyAlpha(g) { return Number.isFinite(g.bodyAlpha) ? g.bodyAlpha : DEF_BODY_A; }
function gFontSize(g) { return Number.isFinite(g.font) ? Math.max(10, Math.min(64, g.font)) : DEF_FONT; }
// Markdown 标题放大系数：一级标题明显大于正文。render 与高度估算共用同一处，避免数值漂移。
function headingScale(lvl) { return lvl === 1 ? 1.9 : lvl === 2 ? 1.5 : lvl === 3 ? 1.2 : 1; }
// 头部条略加高：容纳右端 Z Order 数字框 + 上下箭头，按钮与标题留白更从容
function headerH(g) { return Math.round(Math.max(30, gFontSize(g) + 20)); }
function headerHeight(g) {
  const str = String(g.note || "");
  if (!str) return MIN_HEADER;
  const base = gFontSize(g);
  let need = 0;
  for (const raw of str.split("\n")) {
    const hm = /^\s*#{1,6}\s+/.exec(raw);
    const scale = hm ? headingScale((hm[0].match(/#+/) || ["#"])[0].length) : 1;
    const px = Math.max(10, Math.round(base * scale));
    const perLine = Math.max(12, Math.floor(52 / scale)); // 字号越大，每行容纳字符越少
    const wraps = Math.max(1, Math.ceil(raw.length / perLine));
    need += Math.round(px * 1.42) * wraps;
  }
  return Math.min(360, Math.max(MIN_HEADER, 26 + need));
}
// 文字区矩形（Nuke 便签风格）：从标题栏下方一直铺满到背板底部，随背板 resize 自动重排。
// 返回相对 g.y 的 { top, height }；绘制/命中/编辑三处共用同一处，避免错位。
function noteAreaBox(g) {
  const hH = headerH(g);
  const labelOff = g.label ? Math.round(gFontSize(g) * 1.1) : 0;
  const top = hH + NOTE_PAD + labelOff;
  const height = Math.max(0, g.h - top - NOTE_PAD); // 底部留 NOTE_PAD
  return { top, height };
}

// ---- 颜色 ----
function hexToRgb(hex) {
  let h = String(hex || "").trim();
  if (/^#[\da-fA-F]{3}$/.test(h)) h = "#" + h.slice(1).split("").map((c) => c + c).join("");
  const m = h.match(/^#([\da-fA-F]{6})$/);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgba(hex, a) { const c = hexToRgb(hex) || [74, 74, 78]; return `rgba(${c[0]},${c[1]},${c[2]},${a})`; }
function ink(hex) {
  const c = hexToRgb(hex); if (!c) return "#ffffff";
  const lum = (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
  return lum > 0.6 ? "#1a1a1a" : "#ffffff";
}
function systemAccent() {
  try {
    const cs = getComputedStyle(document.documentElement);
    let v = (cs.getPropertyValue("--primary") || "").trim();
    if (v.startsWith("var(")) { const m = v.match(/var\(\s*(--[\w-]+)/); if (m) v = (cs.getPropertyValue(m[1]) || "").trim(); }
    return /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : "#4ea1f5";
  } catch (_) { return "#4ea1f5"; }
}

// ---- 坐标 / 网格 ----
function screenToGraph(clientX, clientY) {
  const c = activeCanvas(), el = c?.canvas, ds = c?.ds;
  if (!el || !ds) return null;
  const r = el.getBoundingClientRect();
  const scale = ds.scale || 1, off = ds.offset || [0, 0];
  return [(clientX - r.left) / scale - off[0], (clientY - r.top) / scale - off[1]];
}
function rectToPage(rx, ry, rw, rh) {
  const c = activeCanvas(), el = c?.canvas, ds = c?.ds;
  const r = el?.getBoundingClientRect?.() || { left: 0, top: 0 };
  const s = ds?.scale || 1, ox = ds?.offset?.[0] || 0, oy = ds?.offset?.[1] || 0;
  // 与 screenToGraph 互逆：graph = (screen-left)/scale - offset ⇒ screen = left + (graph+offset)*scale
  return { left: r.left + (rx + ox) * s, top: r.top + (ry + oy) * s, width: rw * s, height: rh * s, scale: s };
}
function viewportCenterWorld() {
  try {
    const c = activeCanvas(), el = c?.canvas, ds = c?.ds;
    const w = el?.clientWidth || window.innerWidth, h = el?.clientHeight || window.innerHeight;
    if (c?.convertScreenToCanvas) { const p = c.convertScreenToCanvas([w / 2, h / 2]); if (hasXY(p)) return [p[0], p[1]]; }
    if (ds && hasXY(ds.offset)) return [ds.offset[0] + w / (2 * (ds.scale || 1)), ds.offset[1] + h / (2 * (ds.scale || 1))];
  } catch (_) {}
  return null;
}
function gridSnapOn() { const L = window.LiteGraph; return !!(L && L.alwaysSnapToGrid); }
function gridSnap(v) { const L = window.LiteGraph; const gs = (L && L.CANVAS_GRID_SIZE) || 10; return Math.round(v / gs) * gs; }

// ---- 几何判定 ----
function hasXY(v) { return !!v && Number.isFinite(v[0]) && Number.isFinite(v[1]); }
function inRect(g, p) { return p[0] >= g.x && p[0] <= g.x + g.w && p[1] >= g.y && p[1] <= g.y + g.h; }
function inHeader(g, p) { const h = Math.max(headerH(g), g.folded ? g.h : 0); return p[0] >= g.x && p[0] <= g.x + g.w && p[1] >= g.y && p[1] <= g.y + h; }
function inNoteArea(g, p) {
  if (g.folded) return false;
  const nb = noteAreaBox(g);
  return p[0] >= g.x && p[0] <= g.x + g.w && p[1] >= g.y + nb.top && p[1] <= g.y + nb.top + nb.height;
}
function cornerAt(g, p) {
  if (g.folded || g.pinned) return null;
  if (p[0] < g.x || p[0] > g.x + g.w || p[1] < g.y || p[1] > g.y + g.h) return null;
  const L = p[0] <= g.x + HANDLE, R = p[0] >= g.x + g.w - HANDLE;
  const T = p[1] <= g.y + HANDLE, B = p[1] >= g.y + g.h - HANDLE;
  if (T && L) return "tl"; if (T && R) return "tr";
  if (B && L) return "bl"; if (B && R) return "br";
  return null;
}
function cornerCursor(c) { return (c === "tl" || c === "br") ? "nwse-resize" : "nesw-resize"; }
function containsBox(outer, inner) { return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h; }

let _ordArr = null, _ordSig = "", _ordOut = null;
// 显式 zOrder 优先，原包含深度 d 兜底（大背板天然在下层），再按创建顺序；绘制与命中共用本顺序。
function sortGroupRows(rows) {
  rows.sort((a, b) => (a.z - b.z) || (a.d - b.d) || (a.i - b.i));
  return rows;
}
function orderedGroups() {
  const gs = ensureGroups();
  if (gs.length < 2) return gs;
  let sig = "";
  for (const g of gs) sig += g.id + ":" + g.x + "," + g.y + "," + g.w + "," + g.h + ":" + gZOrder(g) + ";";
  if (_ordArr === gs && sig === _ordSig && _ordOut) return _ordOut;
  // z 深度按展开尺寸判定，折叠成短条时层级不乱跳
  const openBox = (g) => g.folded ? { x: g.x, y: g.y, w: g.wOpen || g.w, h: g.hOpen || g.h } : g;
  const rows = gs.map((g, i) => { let d = 0; const gb = openBox(g); for (const o of gs) if (o !== g && containsBox(openBox(o), gb)) d++; return { g, i, d, z: gZOrder(g) }; });
  sortGroupRows(rows);
  _ordArr = gs; _ordSig = sig; _ordOut = rows.map((r) => r.g);
  return _ordOut;
}
function groupAt(p) {
  const gs = orderedGroups();
  for (let i = gs.length - 1; i >= 0; i--) if (!isHiddenGroup(gs[i]) && inRect(gs[i], p)) return gs[i];
  return null;
}

// ---- 成员节点 ----
function nodeVisualBounds(n) {
  const titleH = (window.LiteGraph?.NODE_TITLE_HEIGHT) || 30;
  const collapsed = !!n.flags?.collapsed;
  return { x: n.pos[0], y: n.pos[1] - titleH, w: n.size?.[0] || 0, h: (collapsed ? 0 : (n.size?.[1] || 0)) + titleH };
}
function containedNodes(g) {
  const out = [];
  const { owner } = hiddenMaps();
  const own = g && g.folded ? g : null;
  for (const n of (curGraph()?._nodes || [])) {
    // 已被别的折叠背板收起的节点不再按几何计入当前背板，避免折叠条靠近时成员「串」板
    const o = owner.get(String(n.id));
    if (o && o !== own) continue;
    const b = nodeVisualBounds(n);
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    if (cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h) out.push(n);
  }
  return out;
}
function groupMemberNodes(g) {
  if (g.folded && Array.isArray(g.foldNodes)) {
    const byId = {}; for (const n of (curGraph()?._nodes || [])) byId[String(n.id)] = n;
    return g.foldNodes.map((id) => byId[String(id)]).filter(Boolean);
  }
  return containedNodes(g);
}
function containedGroups(g) {
  const out = [];
  // 折叠态背板缩成短条，几何包含已失效，必须以折叠时显式捕获的 foldGroups 为准
  if (g.folded && Array.isArray(g.foldGroups)) {
    const byId = new Map(ensureGroups().map((o) => [String(o.id), o]));
    for (const id of g.foldGroups) {
      const o = byId.get(String(id));
      if (o && o !== g && !out.includes(o)) out.push(o);
    }
    return out;
  }
  const hiddenGroups = hiddenMaps().hiddenGroups;
  for (const o of ensureGroups()) {
    if (o === g) continue;
    // 归属其他折叠背板的子背板已被隐藏，不能被相邻背板按几何认领
    if (hiddenGroups.has(String(o.id))) continue;
    if (containsBox(g, o)) out.push(o);
  }
  return out;
}
const _countCache = new WeakMap();
function memberCount(g) {
  if (g.folded) return Array.isArray(g.foldNodes) ? g.foldNodes.length : 0;
  const now = performance.now ? performance.now() : Date.now();
  const c = _countCache.get(g);
  if (c && now - c.at < 200) return c.count;
  const n = containedNodes(g).length; _countCache.set(g, { count: n, at: now }); return n;
}

// ---- 折叠隐藏 ----
let _hiddenCache = null;
function invalidateHidden() { _hiddenCache = null; }
function buildHidden() {
  const hidden = new Set(), owner = new Map(), hiddenGroups = new Set();
  for (const g of ensureGroups()) {
    if (!g.folded || !Array.isArray(g.foldNodes)) continue;
    for (const id of g.foldNodes) { const s = String(id); hidden.add(s); if (!owner.has(s)) owner.set(s, g); }
    if (Array.isArray(g.foldGroups)) for (const gid of g.foldGroups) hiddenGroups.add(String(gid));
  }
  return { hidden, owner, hiddenGroups };
}
function hiddenMaps() { if (!_hiddenCache) _hiddenCache = buildHidden(); return _hiddenCache; }
function isHiddenGroup(g) { return hiddenMaps().hiddenGroups.has(String(g.id)); }
function barOut(g) { return [g.x + g.w, g.y + g.h / 2]; }
function barIn(g) { return [g.x, g.y + g.h / 2]; }

// ---- 绘制辅助 ----
function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function roundRectTop(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  ctx.beginPath(); ctx.moveTo(x, y + h); ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r); ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r); ctx.lineTo(x + w, y + h); ctx.closePath();
}
function fillTextVCenter(ctx, text, x, yMid) {
  ctx.textBaseline = "alphabetic";
  const m = ctx.measureText(text);
  if (m.actualBoundingBoxAscent != null && m.actualBoundingBoxDescent != null)
    ctx.fillText(text, x, yMid + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
  else { ctx.textBaseline = "middle"; ctx.fillText(text, x, yMid); }
}

/* ----- 轻量 Markdown → canvas 行布局 ----- */
// 词内下划线不参与强调：H_layoutBBox / my_var 这类标识符里的 _ 必须原样显示。
// CommonMark 规则：_ 只有在「左侧不是字母数字、右侧不是空白」时才可能开/闭强调；* 无此限制。
function isWordChar(ch) { return !!ch && /[\w\u4e00-\u9fff]/.test(ch); }
function tokenizeInline(text) {
  const tokens = []; let buf = "";
  const flush = () => { if (buf) { tokens.push({ t: buf, s: "plain" }); buf = ""; } };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    // 图片 ![alt](url)：在链接前匹配，渲染成可点击链接样式（alt 作文字），href 供点击打开。
    if (c === "!" && text[i + 1] === "[") { const m = /^!\[([^\]]*)\]\(([^)]+)\)/.exec(text.slice(i)); if (m) { flush(); tokens.push({ t: m[1] || "图片", s: "link", href: m[2] }); i += m[0].length; continue; } }
    if (c === "[") { const m = /^\[([^\]]+)\]\(([^)]+)\)/.exec(text.slice(i)); if (m) { flush(); tokens.push({ t: m[1], s: "link", href: m[2] }); i += m[0].length; continue; } }
    if (c === "`") { const j = text.indexOf("`", i + 1); if (j > i) { flush(); tokens.push({ t: text.slice(i + 1, j), s: "code" }); i = j + 1; continue; } }
    if (c === "~" && text[i + 1] === "~") { const j = text.indexOf("~~", i + 2); if (j > i + 1) { flush(); tokens.push({ t: text.slice(i + 2, j), s: "strike" }); i = j + 2; continue; } }
    if (c === "*" && text[i + 1] === "*") { const j = text.indexOf("**", i + 2); if (j > i + 1) { flush(); tokens.push({ t: text.slice(i + 2, j), s: "bold" }); i = j + 2; continue; } }
    // 下划线强调：左侧必须是边界（行首/空白/标点），右侧不能空白；否则就是标识符里的普通下划线
    const underscoreOk = c === "_" && !isWordChar(text[i - 1]) && !/\s/.test(text[i + 1] || " ");
    if ((c === "*" || underscoreOk)) {
      const j = text.indexOf(c, i + 1);
      // 闭合同样要求是边界：右侧不能是字母数字（词内 _ 不算闭合）
      if (j > i && (c === "*" || !isWordChar(text[j + 1]))) {
        flush(); tokens.push({ t: text.slice(i + 1, j), s: "italic" }); i = j + 1; continue;
      }
    }
    buf += c; i++;
  }
  flush(); return tokens.length ? tokens : [{ t: "", s: "plain" }];
}
function fontFor(style, px) {
  const pre = style === "bold" ? "700 " : style === "italic" ? "italic " : "";
  const fam = style === "code" ? "ui-monospace, monospace" : "sans-serif";
  return `${pre}${px}px ${fam}`;
}
// ---- GFM 表格 ----
// 拆分一行表格：按未转义的 | 切列，去掉首尾空列，保留 \| 转义的竖线。
function splitTableRow(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !/\\\|$/.test(s)) s = s.slice(0, -1);
  const cells = []; let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (s[i] === "|") { cells.push(cur.trim()); cur = ""; continue; }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}
// 分隔行：| --- | :---: | ---: |，每个单元格必须是 :?-+:?（至少三个 -）。
function isTableDelim(raw) {
  if (!/\|/.test(raw)) return false;
  const cells = splitTableRow(raw);
  if (!cells.length) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c));
}
// 一列看起来是表格行：含至少一个未转义的 |。
function isTableRow(raw) {
  return /\|/.test(String(raw || "")) && !/^\s*\\\|/.test(String(raw || ""));
}
// 由分隔行推断每列对齐：left / center / right / null(默认左)。
function tableAligns(delimRaw) {
  return splitTableRow(delimRaw).map((c) => {
    const left = c.startsWith(":"), right = c.endsWith(":");
    return left && right ? "center" : right ? "right" : left ? "left" : null;
  });
}
// 把一段表格行（表头 + 分隔 + 数据）布局成一个 kind:"table" 行。
// 复用 tokenizeInline 处理单元格内行内元素；每格 segs 与 align 一起存，绘制/命中共用。
function layoutTable(ctx, headerRaw, delimRaw, bodyRows, maxW, basePx, blockAlign) {
  const px = Math.max(10, Math.round(basePx * 0.94)); // 表格字略小于正文，避免宽表溢出
  const header = splitTableRow(headerRaw);
  const aligns = tableAligns(delimRaw);
  const colCount = header.length;
  const rows = [header, ...bodyRows.map(splitTableRow)];
  // 每列取所有单元格（含表头）文本宽度最大值，平分可用宽度，宽列优先。
  const avail = Math.max(40, maxW);
  const pad = Math.max(5, Math.round(px * 0.4));
  const widths = new Array(colCount).fill(0);
  const grid = rows.map((cells) => cells.map((cell, ci) => {
    const tokens = tokenizeInline(cell);
    let w = 0;
    for (const tk of tokens) { ctx.font = fontFor(tk.s, px); for (const ch of tk.t) w += ctx.measureText(ch).width; }
    widths[ci] = Math.max(widths[ci], w + pad * 2);
    return { tokens, w };
  }));
  const totalMin = widths.reduce((a, b) => a + b, 0);
  const colWidths = widths.map((w) => totalMin > avail ? Math.max(pad * 2 + 8, w * avail / totalMin) : w);
  // 每格 segs：按列宽裁切换行（超宽单元格折成多行 segs）。
  const lh = Math.round(px * 1.38);
  const builtRows = grid.map((cells, ri) => {
    const builtCells = cells.map((cell, ci) => {
      const cellW = colWidths[ci] - pad * 2;
      const segs = []; let used = 0, line = [];
      for (const tk of cell.tokens) {
        ctx.font = fontFor(tk.s, px);
        for (const ch of tk.t) {
          const cw = ctx.measureText(ch).width;
          if (used + cw > cellW && used > 0) { segs.push({ line, w: used }); line = []; used = 0; }
          const last = line[line.length - 1];
          if (last && last.s === tk.s && last.px === px && last.href === tk.href) { last.t += ch; last.w += cw; }
          else line.push({ t: ch, s: tk.s, w: cw, px, href: tk.href });
          used += cw;
        }
      }
      segs.push({ line, w: used });
      return { segs, align: ri === 0 ? (aligns[ci] || "center") : (aligns[ci] || "left") };
    });
    const rowH = Math.max(1, ...builtCells.map((c) => c.segs.length)) * lh;
    return { cells: builtCells, h: rowH };
  });
  const totalH = builtRows.reduce((a, r) => a + r.h, 0);
  return { kind: "table", colWidths, rows: builtRows, lh, pad, h: totalH, blockAlign: blockAlign || "center" };
}
function layoutMarkdown(ctx, md, maxW, basePx) {
  const out = [];
  const srcLines = String(md || "").split("\n");
  let pendingTableAlign = null; // 由标记行设置，作用于紧随其后的第一个表格
  for (let li = 0; li < srcLines.length; li++) {
    let raw = srcLines[li];
    // 表格整块对齐标记：<!-- hxd-table: left | center | right -->，只作用于紧跟的表格
    const ta = /^\s*<!--\s*hxd-table\s*:\s*(left|center|right)\s*-->\s*$/i.exec(raw);
    if (ta) { pendingTableAlign = ta[1].toLowerCase(); continue; }
    // GFM 表格：当前行是表格行且下一行是分隔行 → 吞掉表头/分隔/所有连续数据行。
    if (isTableRow(raw) && li + 1 < srcLines.length && isTableDelim(srcLines[li + 1])) {
      const headerRaw = raw, delimRaw = srcLines[li + 1];
      const body = [];
      li += 2;
      while (li < srcLines.length && isTableRow(srcLines[li]) && srcLines[li].trim() !== "") { body.push(srcLines[li]); li++; }
      li--; // 外层 for 会 +1
      out.push(layoutTable(ctx, headerRaw, delimRaw, body, maxW, basePx, pendingTableAlign));
      pendingTableAlign = null; // 标记只作用于紧跟的这一个表格
      continue;
    }
    // 围栏代码块：```lang ... ```，吞掉整段，逐行等宽渲染（不解析行内标记）。
    const fence = /^\s*```/.exec(raw);
    if (fence) {
      pendingTableAlign = null; // 遇到非表格内容，标记作废
      const codeLines = [];
      li++;
      while (li < srcLines.length && !/^\s*```/.test(srcLines[li])) { codeLines.push(srcLines[li]); li++; }
      const px = Math.max(10, Math.round(basePx * 0.9));
      ctx.font = fontFor("code", px);
      const lh = Math.round(px * 1.35);
      out.push({ kind: "codeblock", codeLines, lh, h: Math.max(1, codeLines.length) * lh + 8, px });
      continue; // 闭合 ``` 行（或到末尾）由外层 for 的 li++ 跳过
    }
    if (raw.trim() !== "") pendingTableAlign = null; // 标记后若先出现其它内容则作废（空行不打断）
    let kind = "p", prefix = "", indent = 0, scale = 1;
    if (/^\s*#{1,6}\s+/.test(raw)) { kind = "h"; const lvl = (raw.match(/^#+/) || ["#"])[0].length; scale = headingScale(lvl); raw = raw.replace(/^\s*#{1,6}\s+/, ""); }
    else if (/^\s*[-*+]\s+/.test(raw)) {
      kind = "li"; raw = raw.replace(/^\s*[-*+]\s+/, "");
      // 任务列表：- [ ] / - [x] → ☐ / ☑
      const task = /^\[([ xX])\]\s*/.exec(raw);
      if (task) { prefix = task[1] === " " ? "☐ " : "☑ "; raw = raw.replace(/^\[([ xX])\]\s*/, ""); }
      else prefix = "• ";
      indent = 14;
    }
    else if (/^\s*\d+[.)]\s+/.test(raw)) { kind = "li"; const m = /^\s*(\d+[.)])\s+/.exec(raw); prefix = m[1] + " "; raw = raw.replace(/^\s*\d+[.)]\s+/, ""); indent = 18; }
    else if (/^\s*>\s?/.test(raw)) { kind = "quote"; raw = raw.replace(/^\s*>\s?/, ""); indent = 12; }
    else if (/^\s*(---+|\*\*\*+)\s*$/.test(raw)) { out.push({ kind: "hr", segs: [], lh: Math.round(basePx * 1.2), indent: 0 }); continue; }
    const px = Math.max(10, Math.round(basePx * scale));
    const tokens = tokenizeInline(raw);
    const avail = Math.max(20, maxW - indent);
    let segs = [], used = 0, indentHere = indent;
    if (prefix) { ctx.font = fontFor("plain", px); const w = ctx.measureText(prefix).width; segs.push({ t: prefix, s: "plain", w, px }); used += w; }
    for (const tk of tokens) {
      ctx.font = fontFor(tk.s, px);
      for (const ch of tk.t) {
        const w = ctx.measureText(ch).width;
        if (used + w > avail && used > 0) { out.push({ kind, segs, lh: Math.round(px * 1.42), indent: indentHere }); segs = []; used = 0; indentHere = indent; }
        const last = segs[segs.length - 1];
        // 链接 seg 必须带上 href，否则绘制成蓝色下划线却无法命中点击。
        // 合并相邻字符时只在 href 相同才并（不同链接各自独立命中）。
        if (last && last.s === tk.s && last.px === px && last.href === tk.href) { last.t += ch; last.w += w; }
        else segs.push({ t: ch, s: tk.s, w, px, href: tk.href });
        used += w;
      }
    }
    out.push({ kind, segs, lh: Math.round(px * 1.42), indent: indentHere });
  }
  return out;
}
// 表格整块在可用宽度内的水平位置：left / center / right，默认 center。
// drawTable 与 tableLinkAt 共用同一公式，保证「所见即所点」。
function tableBaseX(tbl, x, areaW) {
  const totalW = tbl.colWidths.reduce((a, b) => a + b, 0);
  const slack = Math.max(0, areaW - totalW);
  return x + (tbl.blockAlign === "left" ? 0 : tbl.blockAlign === "right" ? slack : slack / 2);
}
// 绘制 GFM 表格：表头底色 + 单元格边框 + 每格内 segs（行内元素/链接沿用同一套样式）。
function drawTable(ctx, tbl, x, y, areaW, rgb, inkColor, textStyle) {
  const totalW = tbl.colWidths.reduce((a, b) => a + b, 0);
  const baseX = tableBaseX(tbl, x, areaW);
  // 表头行底色
  let ry = y;
  for (let ri = 0; ri < tbl.rows.length; ri++) {
    const row = tbl.rows[ri];
    if (ri === 0) { ctx.fillStyle = `rgba(${rgb.join(",")},0.16)`; ctx.fillRect(baseX, ry, totalW, row.h); }
    let cx = baseX;
    for (let ci = 0; ci < tbl.colWidths.length; ci++) {
      const cw = tbl.colWidths[ci];
      const cell = row.cells[ci];
      if (cell) {
        let ty = ry + Math.max(1, (row.h - cell.segs.length * tbl.lh) / 2);
        for (const segLine of cell.segs) {
          let tx = cx + tbl.pad;
          if (cell.align === "center") tx = cx + (cw - segLine.w) / 2;
          else if (cell.align === "right") tx = cx + cw - tbl.pad - segLine.w;
          for (const s of segLine.line) {
            ctx.font = fontFor(s.s, s.px || 14);
            if (s.s === "code") { ctx.fillStyle = "rgba(255,255,255,0.09)"; ctx.fillRect(tx - 1, ty - 1, s.w + 3, tbl.lh - 2); ctx.fillStyle = "#ffd58a"; }
            else if (s.s === "link") { ctx.fillStyle = "#9ecbff"; ctx.fillRect(tx, ty + tbl.lh - 3, s.w, 1); }
            else ctx.fillStyle = ri === 0 ? "#ffffff" : inkColor;
            if (textStyle === "outline" && s.s !== "code") { ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.strokeText(s.t, tx, ty); }
            ctx.fillText(s.t, tx, ty);
            tx += s.w;
          }
          ty += tbl.lh;
        }
      }
      cx += cw;
    }
    ry += row.h;
  }
  // 边框：外框 + 表头分隔线 + 竖线
  ctx.strokeStyle = `rgba(${rgb.join(",")},0.55)`; ctx.lineWidth = 1;
  ctx.strokeRect(baseX + 0.5, y + 0.5, totalW - 1, tbl.h - 1);
  let hy = y + tbl.rows[0].h; ctx.beginPath(); ctx.moveTo(baseX, hy); ctx.lineTo(baseX + totalW, hy); ctx.stroke();
  let vx = baseX; for (const ci of tbl.colWidths) { vx += ci; ctx.beginPath(); ctx.moveTo(vx, y); ctx.lineTo(vx, y + tbl.h); ctx.stroke(); }
}
// 表格内链接命中：坐标公式与 drawTable 完全一致，保证所见即所点。
function tableLinkAt(tbl, x, y, areaW, p) {
  const baseX = tableBaseX(tbl, x, areaW);
  let ry = y;
  for (let ri = 0; ri < tbl.rows.length; ri++) {
    const row = tbl.rows[ri];
    let cx = baseX;
    for (let ci = 0; ci < tbl.colWidths.length; ci++) {
      const cw = tbl.colWidths[ci];
      const cell = row.cells[ci];
      if (cell) {
        let ty = ry + Math.max(1, (row.h - cell.segs.length * tbl.lh) / 2);
        for (const segLine of cell.segs) {
          let tx = cx + tbl.pad;
          if (cell.align === "center") tx = cx + (cw - segLine.w) / 2;
          else if (cell.align === "right") tx = cx + cw - tbl.pad - segLine.w;
          for (const s of segLine.line) {
            if (s.s === "link" && s.href && p[0] >= tx && p[0] <= tx + s.w && p[1] >= ty && p[1] <= ty + tbl.lh) return s.href;
            tx += s.w;
          }
          ty += tbl.lh;
        }
      }
      cx += cw;
    }
    ry += row.h;
  }
  return null;
}
function drawMarkdownBlock(ctx, lines, x, y, areaW, maxH, align, rgb, inkColor, textStyle) {
  ctx.save(); ctx.textBaseline = "top";
  let cy = y;
  for (const ln of lines) {
    const lineH = (ln.kind === "table" || ln.kind === "codeblock" ? ln.h : ln.lh);
    if (cy + lineH > y + maxH) break;
    if (ln.kind === "table") { drawTable(ctx, ln, x, cy, areaW, rgb, inkColor, textStyle); cy += lineH; continue; }
    if (ln.kind === "codeblock") {
      ctx.fillStyle = "rgba(0,0,0,0.35)"; ctx.fillRect(x, cy, areaW, ln.h);
      ctx.fillStyle = `rgba(${rgb.join(",")},0.35)`; ctx.fillRect(x, cy, 3, ln.h);
      ctx.font = fontFor("code", ln.px); ctx.fillStyle = "#ffd58a";
      ln.codeLines.forEach((cl, i) => ctx.fillText(cl, x + 10, cy + 4 + i * ln.lh));
      cy += lineH; continue;
    }
    if (ln.kind === "hr") {
      ctx.strokeStyle = `rgba(${rgb.join(",")},0.55)`; ctx.lineWidth = 1;
      const hy = cy + ln.lh / 2; ctx.beginPath(); ctx.moveTo(x, hy); ctx.lineTo(x + areaW, hy); ctx.stroke();
      cy += ln.lh; continue;
    }
    const total = ln.segs.reduce((a, s) => a + s.w, 0);
    let sx = align === "center" ? x + (areaW - total) / 2 : align === "right" ? x + areaW - total : x + (ln.indent || 0);
    if (sx < x) sx = x;
    if (ln.kind === "quote") { ctx.fillStyle = `rgba(${rgb.join(",")},0.85)`; ctx.fillRect(x, cy, 3, ln.lh - 2); }
    for (const s of ln.segs) {
      ctx.font = fontFor(s.s, s.px || 14);
      if (s.s === "code") { ctx.fillStyle = "rgba(255,255,255,0.09)"; ctx.fillRect(sx - 1, cy - 1, s.w + 3, ln.lh - 2); ctx.fillStyle = "#ffd58a"; }
      else if (s.s === "link") { ctx.fillStyle = "#9ecbff"; ctx.fillRect(sx, cy + ln.lh - 3, s.w, 1); }
      else if (ln.kind === "quote") ctx.fillStyle = "#cdd2da";
      else ctx.fillStyle = inkColor;
      if (textStyle === "outline" && s.s !== "code") { ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.strokeText(s.t, sx, cy); }
      ctx.fillText(s.t, sx, cy);
      if (s.s === "strike") { ctx.fillRect(sx, cy + Math.round(s.px * 0.55), s.w, Math.max(1, Math.round(s.px / 14))); }
      sx += s.w;
    }
    cy += ln.lh;
  }
  ctx.restore();
}

/* 命中检测：点击/悬停是否落在 Markdown 链接上，返回 href 或 null。
   与 drawMarkdownBlock 用同一套 layoutMarkdown + 对齐/换行定位，保证所见即所点。 */
function linkAt(ctx, g, p) {
  if (!ctx || !g.note || g.folded) return null;
  const nb = noteAreaBox(g);
  const noteTop = g.y + nb.top, maxH = nb.height;
  if (p[1] < noteTop || p[1] > noteTop + maxH) return null;
  const pad = NOTE_PAD;
  const areaW = Math.max(40, g.w - pad * 2);
  const fs = gFontSize(g);
  const align = g.align === "center" ? "center" : g.align === "right" ? "right" : "left";
  ctx.font = fontFor("plain", fs);
  const lines = layoutMarkdown(ctx, g.note, areaW, fs);
  let cy = noteTop;
  for (const ln of lines) {
    const lineH = (ln.kind === "table" || ln.kind === "codeblock" ? ln.h : ln.lh);
    if (cy + lineH > noteTop + maxH) break;
    if (ln.kind === "table") {
      const href = tableLinkAt(ln, g.x + pad, cy, areaW, p);
      if (href) return href;
      cy += lineH; continue;
    }
    if (ln.kind === "codeblock") { cy += lineH; continue; }
    if (ln.kind === "hr") { cy += ln.lh; continue; }
    const total = ln.segs.reduce((a, s) => a + s.w, 0);
    let sx = align === "center" ? g.x + pad + (areaW - total) / 2
      : align === "right" ? g.x + pad + areaW - total : g.x + pad + (ln.indent || 0);
    if (sx < g.x + pad) sx = g.x + pad;
    for (const s of ln.segs) {
      if (s.s === "link" && s.href && p[0] >= sx && p[0] <= sx + s.w && p[1] >= cy && p[1] <= cy + ln.lh) return s.href;
      sx += s.w;
    }
    cy += ln.lh;
  }
  return null;
}

/* 打开 Markdown 链接：只放行 http/https，避免 javascript: 等危险协议。 */
function openBackdropLink(href) {
  try {
    const u = new URL(href, window.location?.href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    window.open(u.href, "_blank", "noopener,noreferrer");
    return true;
  } catch (_) { return false; }
}

/* ----- header 按钮（矢量图标，Pixaroma 风格 + 我们的 MD 按钮）----- */
// 全部采用 Material 24×24 规范图标，path 干净闭合（不再有画到圆外的斜线）。
// bypass/bypass 语义为「绕过」→ 标准 block（圆环+45°斜杠）；fold/unfold → 标准 unfold_less/unfold_more（双 chevron）。
const ICONS = {
  md:     { w: 24, h: 24, d: "M3 3h18a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm2 4v2h14V7H5Zm0 4v2h10v-2H5Zm0 4v2h12v-2H5Z" },
  run:    { w: 24, h: 24, d: "M8 5v14l11-7z" },
  mute:   { w: 24, h: 24, d: "M3 9v6h4l5 5V4L7 9H3Zm13.5 3a4.5 4.5 0 0 0-2.5-4.03v8.05A4.5 4.5 0 0 0 16.5 12Zm-2.5-8.92v2.06a7 7 0 0 1 0 13.72v2.06a9 9 0 0 0 0-17.84Z" },
  bypass: { w: 24, h: 24, d: "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zM4 12c0-4.42 3.58-8 8-8 1.85 0 3.55.63 4.9 1.69L5.69 16.9C4.63 15.55 4 13.85 4 12zm8 8c-1.85 0-3.55-.63-4.9-1.69L18.31 7.1C19.37 8.45 20 10.15 20 12c0 4.42-3.58 8-8 8z" },
  fold:   { w: 24, h: 24, d: "M7.41 18.59 8.83 20 12 16.83 15.17 20l1.41-1.41L12 14.01l-4.59 4.58zm0-13.18L8.83 4 12 7.17 15.17 4l1.41 1.41L12 9.99 7.41 5.41z" },
  unfold: { w: 24, h: 24, d: "M7.41 12.59 12 17.17l4.59-4.58L18 14.99l-6 6-6-6 1.41-1.4zM18 9.01l-6-6-6 6L7.41 7.4 12 2.83l4.59 4.58L18 9.01z" },
};
function drawIcon(ctx, name, x, y, size, color) {
  const spec = ICONS[name]; if (!spec) return;
  ctx.save(); ctx.translate(x, y); ctx.scale(size / spec.w, size / spec.h);
  ctx.fillStyle = color; ctx.beginPath();
  const p = new Path2D(spec.d); ctx.fill(p); ctx.restore();
}

// Header 按钮布局（绘制与命中测试共用，不会漂移）
let _selectedId = null, _selectedIds = new Set(), _hoverId = null, _hotBtn = null;
const BSZ = 18, BGAP = 4, BPAD = 8, BICON = 12; // 基准尺寸（字号 = DEF_FONT 时 1×）
// 图标/按钮随背板字号等比放大；字号越大图标越大，上下限防止挤爆 header 或缩到看不清。
function btnScale(g) {
  const s = gFontSize(g) / DEF_FONT;
  return Math.max(0.9, Math.min(2.2, s));
}

/* ----- 折叠栏共同计时：背板内所有节点共用一只表，挂在折叠条右下角 -----
 * 与 hxd_profiler_badge.js 节点右下角耗时徽章同款（主题蓝底白字，x.xxs / xxxms）。
 * 执行事件驱动：板内首节点开始 → 起表并挂出徽章；板内其余节点沿用同一只表；执行离开该背板 /
 * 整图结束 → 停表冻结本次共同耗时并隐藏徽章（空闲不常驻）。刷新由 100ms 心跳驱动，仅在跑表时重绘。
 */
const FOLD_CLOCK_W = 52;                 // 蓝底白字耗时徽章（"6.20s" / "999ms"）
const FOLD_CLOCK_TICK_MS = 100;
const _foldTimers = new Map();           // String(g.id) -> { start, end, running, lastMs, hit }
let _execNodeId = null, _execStart = null;

function foldClockWidth(g) { return Math.round(FOLD_CLOCK_W * btnScale(g)); }
function foldTimerOf(g) {
  const k = String(g.id);
  let t = _foldTimers.get(k);
  if (!t) { t = { start: 0, end: 0, running: false, lastMs: 0, hit: false }; _foldTimers.set(k, t); }
  return t;
}
function foldClockMs(g, now) {
  const t = foldTimerOf(g);
  return t.running ? Math.max(0, now - t.start) : Math.max(0, t.lastMs || 0);
}
/** 仅在板内节点正在渲染（跑表）时挂右下角蓝色计时徽章，空闲不常驻 0ms。 */
function foldClockVisible(g) {
  const t = _foldTimers.get(String(g.id));
  return !!(t && t.running);
}
// 与 hxd_profiler_badge.js 的 formatTime 完全同口径：>=1000ms 为 "x.xxs"，否则整数 "xxxms"
function fmtFoldClock(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return n >= 1000 ? (n / 1000).toFixed(2) + "s" : Math.round(n) + "ms";
}
function isFoldMember(g, id) {
  if (id == null) return false;
  const sid = String(id);
  const ids = Array.isArray(g.foldNodes) ? g.foldNodes : containedNodes(g).map((n) => String(n.id));
  for (const raw of ids) {
    const s = String(raw);
    if (sid === s || sid.startsWith(s + ":")) return true;
  }
  return false;
}
function foldTimerStop(g, now) {
  const t = foldTimerOf(g);
  if (t.running) {
    t.running = false;
    t.end = now;
    t.lastMs = Math.max(0, now - t.start);
  }
  t.hit = false;
}
function foldTimerStopAll(now) {
  for (const g of ensureGroups()) foldTimerStop(g, now);
  _execNodeId = null; _execStart = null;
}
function foldTimerOnExecuting(nodeId, now) {
  _execNodeId = nodeId;
  if (nodeId == null) { foldTimerStopAll(now); return; }
  if (_execStart == null) _execStart = now;
  for (const g of ensureGroups()) {
    if (!g.folded) continue;
    const t = foldTimerOf(g);
    if (isFoldMember(g, nodeId)) {
      if (!t.running) { t.start = now; t.running = true; }
      t.hit = true;
    } else if (t.running) {
      // 执行已离开该背板：板内节点已全部跑完，停表冻结共同耗时
      foldTimerStop(g, now);
    }
  }
}
function foldTimerOnFold(g, now) {
  // 折叠瞬间若正在执行且板内节点已命中本轮，接续全局起表时刻
  const t = foldTimerOf(g);
  t.hit = false; t.running = false;
  if (_execStart != null && _execNodeId != null && isFoldMember(g, _execNodeId)) {
    t.start = _execStart; t.running = true; t.hit = true;
  }
}
function foldTimerTick() {
  let any = false;
  for (const t of _foldTimers.values()) if (t.running) { any = true; break; }
  if (any) repaint();
  return any;
}
// 与 hxd_profiler_badge.js 节点右下角徽章同款：系统蓝底 + 白字 + 4px 圆角，不另加状态点/绿边
function drawFoldClock(ctx, g, c, now) {
  const ms = foldClockMs(g, now);
  const s = c.s || 1;
  const blue = systemAccent();
  ctx.save();
  ctx.fillStyle = blue;
  roundRect(ctx, c.x, c.y, c.w, c.h, Math.round(4 * s)); ctx.fill();
  ctx.strokeStyle = blue;
  ctx.lineWidth = Math.max(1, Math.round(2 * s));
  roundRect(ctx, c.x, c.y, c.w, c.h, Math.round(4 * s)); ctx.stroke();
  ctx.fillStyle = "#FFFFFF";
  ctx.font = `600 ${Math.max(9, Math.round(11 * s))}px 'Segoe UI', system-ui, sans-serif`;
  ctx.textAlign = "center";
  fillTextVCenter(ctx, fmtFoldClock(ms), c.x + c.w / 2, c.y + c.h / 2);
  ctx.restore();
}

let _hdrMeasCtx = null;
function headerButtons(g, revealed) {
  const s = btnScale(g);
  const bs = Math.max(14, Math.round(BSZ * s));      // 按钮边长
  const gap = Math.max(3, Math.round(BGAP * s));     // 按钮间距
  const pad = Math.max(6, Math.round(BPAD * s));     // 右端留白
  const bw = Math.round(24 * s), bh = Math.round(16 * s);
  const zh = Math.round(20 * s);                     // Z 控件高度（略高于图标按钮，方便点箭头）
  const hH = headerH(g);
  const showBadge = revealed || true; // 计数徽章常显
  // 折叠态：共同计时器像节点右下角 profiler 徽章一样挂在折叠条右下角（条底外侧），不占 header 排布
  const cw = g.folded ? foldClockWidth(g) : 0;
  const clock = g.folded ? {
    x: g.x + g.w - Math.max(6, Math.round(8 * s)) - cw,
    y: g.y + g.h - Math.max(1, Math.round(1 * s)),
    w: cw, h: Math.round(20 * s), s,
  } : null;
  // Z Order 控件放在 header 最右端：数字输入口 + 上下箭头，不占公共右键菜单
  const zw = Math.round(42 * s), arrowW = Math.round(12 * s);
  const zRight = g.x + g.w - pad;
  const zBox = { x: zRight - zw, y: g.y + (hH - zh) / 2, w: zw, h: zh, s };
  const z = {
    box: zBox, s,
    input: { x: zBox.x, y: zBox.y, w: zw - arrowW, h: zh },
    up:    { x: zBox.x + zw - arrowW, y: zBox.y, w: arrowW, h: zh / 2 },
    down:  { x: zBox.x + zw - arrowW, y: zBox.y + zh / 2, w: arrowW, h: zh / 2 },
  };
  const badge = { x: zBox.x - gap - bw, y: g.y + (hH - bh) / 2, w: bw, h: bh, show: showBadge, s };
  // 右端按钮组：MD 不在此组，MD 单独放到标题文字右侧（大背板不用拖视窗去右端编辑）
  let rx = badge.x - gap;
  let keys;
  if (g.folded) keys = ["unfold"];
  else keys = revealed ? ["run", "mute", "bypass", "fold"] : ["fold"];
  const by = g.y + (hH - bs) / 2;
  const btns = [];
  for (let i = keys.length - 1; i >= 0; i--) { rx -= bs; btns.unshift({ key: keys[i], x: rx, y: by, w: bs, h: bs, s }); rx -= gap; }
  const rightLeftmost = btns.length ? btns[0].x : badge.x;

  // MD + 颜色按钮：并排紧挨标题文字右侧（MD 编辑 / 调色板）；标题再长也不越过右端按钮组（标题被 titleClipW 裁掉尾部）
  let mdBtn = null;
  // 空间足够才放 MD + 颜色两枚按钮；极窄背板不重叠（双击 header 仍可进 MD 编辑）
  if (!g.folded && rightLeftmost - (g.x + 6) >= 2 * bs + gap + 4) {
    if (!_hdrMeasCtx) _hdrMeasCtx = document.createElement("canvas").getContext("2d");
    _hdrMeasCtx.font = `600 ${gFontSize(g)}px 'Segoe UI', system-ui, sans-serif`;
    const titleW = _hdrMeasCtx.measureText(g.title || "H_Backdrop").width + 12; // +12 留视觉间距（pinned/running 前缀靠 clip 防盖住）
    const extraW = 2 * bs + gap;                                   // MD + 颜色两枚按钮总宽（含中间间距）
    // 上限：不越过右端按钮组；下限：极窄背板时图标也不跑出背板左边界
    const mdX = Math.max(g.x + 6, Math.min(g.x + 12 + titleW + 10, rightLeftmost - gap - extraW));
    mdBtn = { key: "md", x: mdX, y: by, w: bs, h: bs, s };
    btns.push(mdBtn, { key: "color", x: mdX + bs + gap, y: by, w: bs, h: bs, s });
    btns.sort((a, b) => a.x - b.x); // 从左到右排列，绘制/命中不依赖顺序
  }

  const titleLimit = mdBtn ? mdBtn.x : rightLeftmost;
  const titleClipW = Math.max(20, titleLimit - 6 - (g.x + 12));
  return { btns, badge, z, clock, titleClipW };
}
// Z Order 控件：数字输入口 + 上/下箭头，绘制与命中共用 headerButtons 返回值
function drawZControl(ctx, z, g, tInk) {
  const light = tInk === "#ffffff", zv = gZOrder(g);
  const hot = (key) => _hotBtn && _hotBtn.gid === g.id && _hotBtn.key === key;
  const fill = (hotKey) => light
    ? (hot(hotKey) ? "rgba(255,255,255,0.32)" : "rgba(255,255,255,0.13)")
    : (hot(hotKey) ? "rgba(0,0,0,0.30)" : "rgba(0,0,0,0.13)");
  const r = Math.round(4 * (z.s || 1));
  ctx.fillStyle = fill("zInput"); roundRect(ctx, z.input.x, z.input.y, z.input.w, z.input.h, r); ctx.fill();
  ctx.fillStyle = fill("zUp");    roundRect(ctx, z.up.x, z.up.y, z.up.w, z.up.h, r); ctx.fill();
  ctx.fillStyle = fill("zDown");  roundRect(ctx, z.down.x, z.down.y, z.down.w, z.down.h, r); ctx.fill();
  // 非零层级高亮，0 用淡色，一眼区分哪些背板被调过层次
  const active = zv !== 0;
  ctx.fillStyle = active ? (light ? "#ffe08a" : "#8a4b00") : tInk;
  if (!active) ctx.globalAlpha = 0.72;
  ctx.font = `600 ${Math.max(10, Math.round(11 * (z.s || 1)))}px 'Segoe UI', system-ui, sans-serif`;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  fillTextVCenter(ctx, String(zv), z.input.x + z.input.w / 2, z.input.y + z.input.h / 2);
  ctx.globalAlpha = 1;
  // 上下三角箭头（Material keyboard_arrow_up / down 的三角形）
  const tri = (cx, cy, up) => {
    const hw = Math.max(2.5, z.up.w * 0.26), hh = Math.max(2, z.up.h * 0.24);
    ctx.beginPath();
    ctx.moveTo(cx, cy + (up ? -hh : hh));
    ctx.lineTo(cx - hw, cy + (up ? hh : -hh));
    ctx.lineTo(cx + hw, cy + (up ? hh : -hh));
    ctx.closePath(); ctx.fill();
  };
  ctx.fillStyle = tInk;
  tri(z.up.x + z.up.w / 2, z.up.y + z.up.h / 2, true);
  tri(z.down.x + z.down.w / 2, z.down.y + z.down.h / 2, false);
  ctx.textAlign = "left";
}
function zHit(g, p, revealed) {
  const { z } = headerButtons(g, revealed);
  for (const key of ["input", "up", "down"]) {
    const r = z[key];
    if (p[0] >= r.x && p[0] <= r.x + r.w && p[1] >= r.y && p[1] <= r.y + r.h) return "z" + key[0].toUpperCase() + key.slice(1);
  }
  return null;
}
function setZOrder(g, val) {
  const next = Math.max(-99, Math.min(99, Math.round(Number(val) || 0)));
  if (gZOrder(g) === next && g.zOrder === next) return;
  g.zOrder = next; markChanged();
}
function openZOrderEditor(g, rect) {
  const box = rectToPage(rect.x, rect.y, rect.w, rect.h);
  const input = document.createElement("input");
  input.type = "text"; input.inputMode = "numeric"; input.value = String(gZOrder(g));
  input.title = "Z Order：数字越小越靠后（底），越大越靠前（顶）";
  input.style.cssText = `position:fixed;left:${Math.round(box.left)}px;top:${Math.round(box.top)}px;width:${Math.round(box.width)}px;height:${Math.round(box.height)}px;z-index:2147483000;background:#1b1f27;color:#ffe08a;border:1px solid ${SEL_COLOR};border-radius:3px;padding:0 2px;font:600 11px sans-serif;text-align:center;outline:none;box-sizing:border-box`;
  document.body.appendChild(input);
  let closed = false;
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); finish(false); return; }
    if (e.key === "Enter") { e.preventDefault(); e.stopImmediatePropagation(); finish(true); return; }
    e.stopPropagation();
  };
  const onOutside = (e) => { if (e.target !== input) finish(true); };
  // 本次 pointerdown 尚在 window capture 分发中，延后一拍挂外部点击监听，避免被同一次点击自己关掉
  const outsideTimer = setTimeout(() => document.addEventListener("pointerdown", onOutside, true), 0);
  const finish = (commit) => {
    if (closed) return; closed = true;
    if (commit) { const n = Number(String(input.value).trim()); if (Number.isFinite(n)) setZOrder(g, n); }
    input.remove();
    clearTimeout(outsideTimer);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onOutside, true);
    repaint();
  };
  document.addEventListener("keydown", onKey, true);
  input.focus(); input.select();
}
function drawButton(ctx, b, g, tInk) {
  const s = b.s || 1;
  const icon = Math.max(10, Math.round(BICON * s));
  const hot = _hotBtn && _hotBtn.gid === g.id && _hotBtn.key === b.key;
  const light = tInk === "#ffffff";
  // 颜色按钮 = 当前主题色的色块（同 V2 background_color 色块），所见即所得
  if (b.key === "color") {
    ctx.fillStyle = gBodyColor(g);
    roundRect(ctx, b.x, b.y, b.w, b.h, Math.round(4 * s)); ctx.fill();
    ctx.strokeStyle = hot ? SEL_COLOR : (light ? "rgba(255,255,255,0.55)" : "rgba(0,0,0,0.45)");
    ctx.lineWidth = Math.max(1, Math.round(1.5 * s));
    roundRect(ctx, b.x, b.y, b.w, b.h, Math.round(4 * s)); ctx.stroke();
    return;
  }
  ctx.fillStyle = light ? (hot ? "rgba(255,255,255,0.32)" : "rgba(255,255,255,0.13)")
                        : (hot ? "rgba(0,0,0,0.30)" : "rgba(0,0,0,0.13)");
  roundRect(ctx, b.x, b.y, b.w, b.h, Math.round(4 * s)); ctx.fill();
  drawIcon(ctx, b.key, b.x + (b.w - icon) / 2, b.y + (b.h - icon) / 2, icon, tInk);
}

let _runningNodeId = null, _progress = null;
function drawOne(ctx, g) {
  const tColor = gTitleColor(g), bColor = gBodyColor(g);
  const tA = gTitleAlpha(g), bA = gBodyAlpha(g), fs = gFontSize(g), hH = headerH(g);
  const sel = _selectedIds.has(g.id);
  const scale = activeCanvas()?.ds?.scale || 1;
  const tInk = ink(tColor);
  const revealed = (g.id === _hoverId) || sel;
  const layout = headerButtons(g, revealed);

  // 运行指示（仅折叠栏）
  let running = false, runTitle = "", prog = null;
  if (g.folded && _runningNodeId != null && Array.isArray(g.foldNodes)) {
    for (const id of g.foldNodes) {
      if (String(_runningNodeId) === String(id) || String(_runningNodeId).startsWith(String(id) + ":")) {
        running = true;
        const rn = (curGraph()?._nodes || []).find((n) => String(n.id) === String(_runningNodeId));
        runTitle = (rn && (rn.title || rn.type)) || "running";
        if (_progress && _progress.max > 0) prog = Math.max(0, Math.min(1, _progress.value / _progress.max));
        break;
      }
    }
  }

  // 背景体
  ctx.fillStyle = rgba(bColor, bA); roundRect(ctx, g.x, g.y, g.w, g.h, 8); ctx.fill();
  // 顶部标题栏
  ctx.fillStyle = rgba(tColor, tA); roundRectTop(ctx, g.x, g.y, g.w, Math.min(hH, g.h), 8); ctx.fill();
  // 边框（选中蓝、运行绿）
  ctx.strokeStyle = sel ? SEL_COLOR : rgba(tColor, Math.max(0.5, tA));
  ctx.lineWidth = (sel ? 2.5 : 1.5) / scale;
  roundRect(ctx, g.x, g.y, g.w, g.h, 8); ctx.stroke();
  if (running) { ctx.strokeStyle = RUN_GREEN; ctx.lineWidth = 2.5 / scale; roundRect(ctx, g.x, g.y, g.w, g.h, 8); ctx.stroke(); }

  // 标题
  ctx.save(); ctx.beginPath(); ctx.rect(g.x, g.y, layout.titleClipW, hH); ctx.clip();
  ctx.fillStyle = running ? RUN_GREEN : tInk;
  ctx.font = `600 ${fs}px 'Segoe UI', system-ui, sans-serif`;
  ctx.textBaseline = "middle"; ctx.textAlign = "left";
  const titleStr = running ? ("▶ " + runTitle) : ((g.pinned ? "📌 " : "") + (g.title || "H_Backdrop"));
  ctx.fillText(titleStr, g.x + 12, g.y + hH / 2 + 1);
  ctx.restore();

  // 计数徽章
  if (layout.badge.show) {
    const bd = layout.badge, count = memberCount(g);
    ctx.fillStyle = tInk === "#ffffff" ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.22)";
    roundRect(ctx, bd.x, bd.y, bd.w, bd.h, Math.round(8 * (bd.s || 1))); ctx.fill();
    ctx.fillStyle = tInk; ctx.font = `${Math.round(11 * (bd.s || 1))}px 'Segoe UI', system-ui, sans-serif`; ctx.textAlign = "center";
    fillTextVCenter(ctx, String(count), bd.x + bd.w / 2, bd.y + bd.h / 2);
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
  }
  for (const b of layout.btns) drawButton(ctx, b, g, tInk);
  drawZControl(ctx, layout.z, g, tInk);

  // 进度条（折叠栏底边）
  if (prog != null) { ctx.fillStyle = RUN_GREEN; ctx.fillRect(g.x + 2, g.y + hH - 3, (g.w - 4) * prog, 2.5); }

  // ===== 我们的 Markdown 标注（展开时画在标题栏下方的文字区）=====
  if (!g.folded) {
    const rgb = hexToRgb(tColor) || [78, 161, 245];
    const pad = NOTE_PAD;
    const areaW = Math.max(40, g.w - pad * 2);
    const nb = noteAreaBox(g);
    const noteTop = g.y + nb.top;
    const maxH = nb.height;
    const align = g.align === "center" ? "center" : g.align === "right" ? "right" : "left";
    ctx.save(); ctx.textBaseline = "top";
    // shaded：文字区铺满背板剩余高度的半透明底提升可读性
    if (g.textStyle === "shaded" && g.note) { ctx.fillStyle = "rgba(0,0,0,0.34)"; ctx.fillRect(g.x + 2, noteTop, Math.max(0, g.w - 4), maxH); }
    // 编号标签
    if (g.label) {
      ctx.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.95)`;
      ctx.font = `700 ${Math.max(13, fs + 2)}px sans-serif`;
      ctx.textAlign = align;
      const lx = align === "center" ? g.x + g.w / 2 : align === "right" ? g.x + g.w - pad : g.x + pad;
      ctx.fillText(g.label, lx, g.y + hH + 3);
    }
    // 徽章符号（标题栏右端，计数徽章左侧 space 有限，画在标题文字之后）
    if (g.badge) {
      ctx.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.95)`;
      ctx.font = "700 13px sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText(String(g.badge).slice(0, 4), g.x + 14 + layout.titleClipW * 0 + (g.title || "H_Backdrop").length * fs * 0.5, g.y + hH / 2 + 1);
    }
    ctx.restore();
    if (g.note) {
      ctx.font = fontFor("plain", fs);
      const lines = layoutMarkdown(ctx, g.note, areaW, fs);
      drawMarkdownBlock(ctx, lines, g.x + pad, noteTop, areaW, maxH, align, rgb, "#f2f4f8", g.textStyle);
    }
  }

  // resize 手柄（底边左右两角，折叠时隐藏）
  if (!g.folded) {
    ctx.fillStyle = rgba(tColor, sel ? 1 : 0.85);
    for (const left of [true, false]) {
      const ex = left ? g.x : g.x + g.w;            // 外边缘 x
      const ix = left ? 8 : -8;                      // 圆角朝内偏移
      const hx = left ? g.x + HANDLE : g.x + g.w - HANDLE; // 底边手柄终点
      ctx.beginPath();
      ctx.moveTo(ex, g.y + g.h - HANDLE);
      ctx.lineTo(ex, g.y + g.h - 8);
      ctx.arcTo(ex, g.y + g.h, ex + ix, g.y + g.h, 8);
      ctx.lineTo(hx, g.y + g.h);
      ctx.closePath(); ctx.fill();
    }
  }
}

// 悬停折叠栏的「展开」按钮时，用虚线框提示展开后背板将占的区域
function drawUnfoldPreview(ctx, g) {
  if (!g.folded || !_hotBtn || _hotBtn.gid !== g.id || _hotBtn.key !== "unfold") return;
  const { w, h } = openedSize(g);
  const scale = activeCanvas()?.ds?.scale || 1;
  ctx.save();
  ctx.fillStyle = "rgba(11,140,233,0.06)";
  roundRect(ctx, g.x, g.y, w, h, 8); ctx.fill();
  ctx.strokeStyle = SEL_COLOR;
  ctx.lineWidth = 1.5 / scale;
  ctx.setLineDash([8 / scale, 6 / scale]);
  roundRect(ctx, g.x, g.y, w, h, 8); ctx.stroke();
  ctx.restore();
}

/* ----- 绘制注册：画在 bgcanvas ----- */
let _drawCtx = null; // 背板绘制用 ctx（onDrawBackground 注入），供 Markdown 链接命中复用
function repaint() {
  try { app.canvas?.setDirty(true, true); } catch (_e) {}
  try { window.__hxdBackdropFloatCanvas?.setDirty?.(true, true); } catch (_e) {}
}
function markChanged() { try { curGraph()?.change?.(); } catch (_e) {} repaint(); }
// 背板绘制主体：读当前 activeCanvas 对应 graph 的 extra，供主画布与子图浮窗共用
let _lastDrawAt = 0;
function drawBackdrops(ctx, area) {
  _lastDrawAt = performance.now ? performance.now() : Date.now();
  // 主画布与浮窗可能显示不同图，折叠隐藏成员映射须按当前图重建
  invalidateHidden();
  _drawCtx = ctx; // 缓存绘制 ctx：链接命中复用同一 measureText 环境，保证所见即所点
  try {
    const gs = orderedGroups();
    if (gs.length) {
      const { hiddenGroups } = hiddenMaps();
      const va = (area && area.length >= 4 && area[2] > 0 && area[3] > 0) ? area : null;
      ctx.save();
      for (const g of gs) {
        if (hiddenGroups.has(String(g.id))) continue;
        if (va && (g.x > va[0] + va[2] || g.x + g.w < va[0] || g.y > va[1] + va[3] || g.y + g.h < va[1])) continue;
        // 单个背板绘制异常不得中断整批（旧实现 try 包在循环外，一个坏背板会让后续全部消失）
        try { drawOne(ctx, g); } catch (err) { console.warn("[HXD Backdrop] 单个背板绘制失败", g?.id, err); }
      }
      // 折叠条右下角计时徽章挂在条外，统一画在所有背板之后，避免被相邻背板盖住
      for (const g of gs) {
        if (!g.folded || hiddenGroups.has(String(g.id))) continue;
        if (va && (g.x > va[0] + va[2] || g.x + g.w < va[0] || g.y > va[1] + va[3] || g.y + g.h + 30 < va[1])) continue;
        const c = headerButtons(g, true).clock;
        if (c && foldClockVisible(g)) drawFoldClock(ctx, g, c, performance.now());
      }
      // 展开区域虚线预览画在所有背板之后，避免被其他背板遮住
      if (_hotBtn && _hotBtn.key === "unfold") {
        const target = gs.find((g) => g.id === _hotBtn.gid && g.folded && !hiddenGroups.has(String(g.id)));
        if (target) {
          const pv = openedSize(target);
          if (!va || !(target.x > va[0] + va[2] || target.x + pv.w < va[0] || target.y > va[1] + va[3] || target.y + pv.h < va[1])) {
            drawUnfoldPreview(ctx, target);
          }
        }
      }
      ctx.restore();
    }
  } catch (err) { console.warn("[HXD Backdrop] 绘制失败", err); }
}
let _hxdBgWrapper = null;
function installDraw() {
  const c = app.canvas;
  if (!c) { setTimeout(installDraw, 150); return; }
  // 只认「当前函数仍是我们装的」而非一次性标记：钩子被后续扩展/官方流程覆盖时，
  // 700ms 自愈能重新包装；否则背板永久不画，只能靠刷新页面恢复。
  if (c._hxdBgWrapped && c.onDrawBackground === _hxdBgWrapper) return;
  // 若我们的 wrapper 只是被别人包了一层、每帧仍在绘制，不重装以免双重绘制
  const now = performance.now ? performance.now() : Date.now();
  if (c._hxdBgWrapped && _lastDrawAt && now - _lastDrawAt < 1500) return;
  const prevFn = c.onDrawBackground;
  const prev = (typeof prevFn === "function" && prevFn !== _hxdBgWrapper) ? (...a) => prevFn.apply(c, a) : null;
  c.onDrawBackground = function (ctx, area) {
    if (prev) { try { prev(ctx, area); } catch (_e) {} }
    const prevOverride = _canvasOverride;
    _canvasOverride = c;
    try { drawBackdrops(ctx, area); } finally { _canvasOverride = prevOverride; }
  };
  c._hxdBgWrapped = true;
  _hxdBgWrapper = c.onDrawBackground;
}
// 子图浮窗第二画布绘制背板：同步切换图上下文，结束后还原，绝不污染主画布绘制缓存
window.__hxdBackdropDrawForCanvas = function (c, ctx, area) {
  if (!c) return;
  const prevCanvas = _canvasOverride, prevCtx = _drawCtx;
  _canvasOverride = c;
  try { drawBackdrops(ctx, area); } finally { _canvasOverride = prevCanvas; _drawCtx = prevCtx; }
};

/* ----- 选中 ----- */
function clearNativeSelection() {
  const c = activeCanvas(); if (!c) return;
  try { if (typeof c.deselectAllNodes === "function") c.deselectAllNodes(); } catch (_e) {}
  try { if (c.selectedItems && typeof c.deselect === "function") for (const it of [...c.selectedItems]) c.deselect(it); } catch (_e) {}
  try { if (c.selectedItems && c.selectedItems.clear) c.selectedItems.clear(); } catch (_e) {}
  try { if (c.selected_nodes) for (const k of Object.keys(c.selected_nodes)) delete c.selected_nodes[k]; } catch (_e) {}
}
function selectGroup(g) { _selectedId = g.id; _selectedIds = new Set([g.id]); clearNativeSelection(); }
function toggleSelectGroup(g) {
  if (_selectedIds.has(g.id)) { _selectedIds.delete(g.id); if (_selectedId === g.id) _selectedId = null; }
  else { _selectedIds.add(g.id); _selectedId = g.id; }
}
function getSelectedGroups() { const gs = ensureGroups(); return [..._selectedIds].map((id) => gs.find((g) => g.id === id)).filter(Boolean); }

/* ----- 创建 / 删除 / 折叠 ----- */
function addGroup(p, nodes = null) {
  const gs = ensureGroups();
  const members = Array.isArray(nodes) ? nodes.filter((n) => n && hasXY(n.pos)) : [];
  let x, y, w, h;
  if (members.length) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const n of members) {
      const b = nodeVisualBounds(n);
      minx = Math.min(minx, b.x); miny = Math.min(miny, b.y);
      maxx = Math.max(maxx, b.x + b.w); maxy = Math.max(maxy, b.y + b.h);
    }
    const base = defaultGroup(), hH = headerHeight(base);
    // 期望矩形（含四周 PAD + 顶部文字区），再让背板自己收缩避开外部节点（不动别人）
    const want = { x: minx - PAD, y: miny - PAD - hH, w: (maxx - minx) + PAD * 2, h: (maxy - miny) + PAD * 2 + hH };
    const box = shrinkToAvoid(want, { x: minx, y: miny, w: maxx - minx, h: maxy - miny }, new Set(members.map((n) => String(n.id))));
    x = box.x; y = box.y; w = box.w; h = box.h;
  } else {
    const c = p || viewportCenterWorld() || [100, 100];
    x = c[0] - 280; y = c[1] - 180; w = 560; h = 360;
  }
  const g = { ...defaultGroup(), id: newId(), x, y, w: Math.max(MIN_W, w), h: Math.max(MIN_H, h) };
  gs.push(g); selectGroup(g); markChanged();
  console.log(`[HXD Backdrop] Ctrl+G 已生成背板（框住 ${members.length} 个节点）`, g);
  return g;
}
function deleteGroup(g) {
  const gs = ensureGroups(), i = gs.indexOf(g);
  if (i >= 0) gs.splice(i, 1);
  _selectedIds.delete(g.id); if (_selectedId === g.id) _selectedId = null;
  invalidateHidden(); updateFoldNodeHideCSS(); markChanged();
}
// 背板自己让开：只收缩「成员盒之外的留白」，绝不移动任何外部节点。
// want = 期望矩形（含 PAD + 顶部文字区）；core = 成员节点紧包围盒（不可侵犯）。
// 对每个外部节点，若它落在 want 扩出的某条边带里，就把那条边收回：
//   左/上边 = max(当前, 节点边 + 4)；右/下边 = min(当前, 节点边 - 4)，但都不得越过 core。
function shrinkToAvoid(want, core, memberIds) {
  let { x, y, w, h } = want;
  let L = x, T = y, R = x + w, B = y + h;
  const coreL = core.x, coreT = core.y, coreR = core.x + core.w, coreB = core.y + core.h;
  const GAP_S = 4;
  const all = (curGraph()?._nodes || []).filter((n) => n && !n.flags?.removed && !memberIds.has(String(n.id)));
  const rectOf = (n) => {
    const b = nodeVisualBounds(n);
    return { l: b.x, t: b.y, r: b.x + b.w, b: b.y + b.h };
  };
  for (const n of all) {
    const o = rectOf(n);
    // 与该节点无交集则不用让
    if (o.r <= L || o.l >= R || o.b <= T || o.t >= B) continue;
    // 它是否侵占左侧留白（在成员盒左边界以左）？把左边收到它右边之外，但不越过成员盒
    if (o.l < coreL && o.r > L) L = Math.min(coreL, Math.max(L, o.r + GAP_S));
    // 右侧留白
    if (o.r > coreR && o.l < R) R = Math.max(coreR, Math.min(R, o.l - GAP_S));
    // 顶部留白（含文字区）
    if (o.t < coreT && o.b > T) T = Math.min(coreT, Math.max(T, o.b + GAP_S));
    // 底部留白
    if (o.b > coreB && o.t < B) B = Math.max(coreB, Math.min(B, o.t - GAP_S));
  }
  return { x: L, y: T, w: Math.max(MIN_W, R - L), h: Math.max(MIN_H, B - T) };
}
// 折叠：捕获成员 id / 子 group，缩成短条，隐藏成员
let _measCtx = null;
function computeBarWidth(g) {
  if (!_measCtx) _measCtx = document.createElement("canvas").getContext("2d");
  _measCtx.font = `600 ${gFontSize(g)}px 'Segoe UI', system-ui, sans-serif`;
  const tw = _measCtx.measureText(g.title || "H_Backdrop").width;
  // 折叠短条容纳：Z Order 数字框/上下箭头 + 计数徽章 + 展开按钮（共同计时器挂在右下角条外，不占宽度）
  return Math.round(Math.max(180, 12 + tw + 16 + BSZ * 4 + 8 + 24 + BPAD + 10 + 42 + BGAP));
}
function foldGroup(g) {
  if (g.folded) return;
  const subs = containedGroups(g);
  const ids = new Set(containedNodes(g).map((n) => String(n.id)));
  for (const sg of subs) for (const n of groupMemberNodes(sg)) ids.add(String(n.id));
  g.foldNodes = [...ids]; g.foldGroups = subs.map((sg) => sg.id);
  // 记录成员节点/子背板相对背板左上角的偏移：折叠期间无论怎么移动，展开都能保证归位
  const offsets = {};
  for (const sg of subs) offsets["g:" + sg.id] = [sg.x - g.x, sg.y - g.y];
  const byId = new Map((curGraph()?._nodes || []).map((n) => [String(n.id), n]));
  for (const id of ids) {
    const n = byId.get(String(id));
    if (n?.pos) offsets[String(id)] = [n.pos[0] - g.x, n.pos[1] - g.y];
  }
  g.foldOffsets = offsets;
  g.hOpen = g.h; g.wOpen = g.w;
  g.folded = true; g.h = headerH(g); g.w = computeBarWidth(g);
  foldTimerOnFold(g, performance.now());
  if (g.showLinks == null) g.showLinks = true;
  invalidateHidden(); updateFoldNodeHideCSS(); markChanged();
}
// 展开后的目标尺寸：折叠态悬停预览与 unfoldGroup 共用，保证虚线框与实际展开 100% 一致
function openedSize(g) {
  return { w: Math.max(MIN_W, g.wOpen || g.w), h: Math.max(MIN_H, g.hOpen || MIN_H) };
}
function unfoldGroup(g) {
  if (!g.folded) return;
  const { w, h } = openedSize(g);
  g.folded = false; g.h = h; g.w = w;
  // 按折叠时记录的相对偏移强制归位，兜底任何漏移/重复吸附造成的错位
  const offsets = g.foldOffsets;
  if (offsets) {
    const byId = new Map((curGraph()?._nodes || []).map((n) => [String(n.id), n]));
    for (const [key, off] of Object.entries(offsets)) {
      if (!Array.isArray(off) || off.length !== 2) continue;
      if (key.startsWith("g:")) {
        const sg = ensureGroups().find((o) => String(o.id) === key.slice(2));
        if (sg) { sg.x = g.x + off[0]; sg.y = g.y + off[1]; }
      } else {
        const n = byId.get(key);
        if (n?.pos) {
          const nx = g.x + off[0], ny = g.y + off[1];
          n.pos[0] = nx; n.pos[1] = ny;
          if ("x" in n.pos) { n.pos.x = nx; n.pos.y = ny; }
        }
      }
    }
  }
  delete g.foldNodes; delete g.foldGroups; delete g.foldOffsets;
  invalidateHidden(); updateFoldNodeHideCSS(); markChanged();
}
function toggleFold(g) { g.folded ? unfoldGroup(g) : foldGroup(g); }

/* ----- 折叠隐藏 hook：隐藏成员节点 + 连线重路由到折叠栏 ----- */
let _foldHooksInstalled = false;
function installFoldHooks() {
  if (_foldHooksInstalled) return;
  const proto = (window.LiteGraph?.LGraphCanvas || window.LGraphCanvas)?.prototype;
  if (!proto) { setTimeout(installFoldHooks, 200); return; }
  if (typeof proto.computeVisibleNodes === "function") {
    const orig = proto.computeVisibleNodes;
    proto.computeVisibleNodes = function (nodes, out) {
      const res = orig.call(this, nodes, out);
      try {
        const { hidden } = hiddenMaps();
        if (hidden.size && Array.isArray(res)) {
          for (let i = res.length - 1; i >= 0; i--) if (hidden.has(String(res[i].id))) res.splice(i, 1);
          const vn = this.visible_nodes;
          if (Array.isArray(vn) && vn !== res) for (let i = vn.length - 1; i >= 0; i--) if (hidden.has(String(vn[i].id))) vn.splice(i, 1);
        }
      } catch (_e) {}
      return res;
    };
  }
  // 官方 _renderAllLinkSegments 在调用 renderLink 之前就用 startPos/endPos 计算 link_bounding
  // 并与 margin_area 做视口裁剪；放大视窗后，被隐藏成员节点的原始端点会落到可视区外，
  // 连线在到达 renderLink 前就被整条跳过。必须在裁剪前先把端点重路由到折叠栏。
  if (typeof proto._renderAllLinkSegments === "function") {
    const origSegments = proto._renderAllLinkSegments;
    proto._renderAllLinkSegments = function (ctx, link, startPos, endPos, ...rest) {
      try {
        if (link && link.origin_id != null) {
          const { owner } = hiddenMaps();
          if (owner.size) {
            const oG = owner.get(String(link.origin_id)), tG = owner.get(String(link.target_id));
            if (oG || tG) {
              const internal = !!(oG && tG && oG === tG);
              const show = !internal && (oG ? oG.showLinks !== false : true) && (tG ? tG.showLinks !== false : true);
              if (!show) return;
              if (oG) startPos = barOut(oG);
              if (tG) endPos = barIn(tG);
            }
          }
        }
      } catch (_e) {}
      return origSegments.call(this, ctx, link, startPos, endPos, ...rest);
    };
  }
  if (typeof proto.renderLink === "function") {
    const origLink = proto.renderLink;
    proto.renderLink = function (ctx, a, b, link, skipBorder, flow, color, startDir, endDir, opts) {
      try {
        if (link && link.origin_id != null) {
          const { owner } = hiddenMaps();
          if (owner.size) {
            const oG = owner.get(String(link.origin_id)), tG = owner.get(String(link.target_id));
            if (oG || tG) {
              const internal = !!(oG && tG && oG === tG);
              const show = !internal && (oG ? oG.showLinks !== false : true) && (tG ? tG.showLinks !== false : true);
              if (!show) return;
              const rr = opts && opts.reroute, rk = !!opts && "reroute" in opts;
              const g = this.graph;
              const firstPiece = rr ? !(rr.parentId != null && g && typeof g.getReroute === "function" && g.getReroute(rr.parentId)) : (!opts || rk);
              const lastPiece = !rk;
              const na = oG && firstPiece ? barOut(oG) : a;
              const nb = tG && lastPiece ? barIn(tG) : b;
              let no = opts;
              if (opts) { no = Object.assign({}, opts); if (na !== a) no.startControl = undefined; if (nb !== b) no.endControl = undefined; }
              return origLink.call(this, ctx, na || a, nb || b, link, skipBorder, flow, color, startDir, endDir, no);
            }
          }
        }
      } catch (_e) {}
      return origLink.call(this, ctx, a, b, link, skipBorder, flow, color, startDir, endDir, opts);
    };
  }
  _foldHooksInstalled = true;
}
// Nodes 2.0：成员是 Vue DOM，canvas 隐藏无效 → 用 CSS 规则（!important 抗 Vue 重绘）。
// Vue 的 data-node-id 是 locatorId（如 root:1270），不是裸 node.id；按真实 DOM 值精确隐藏，
// 避免全局尾号选择器误伤其他画布里的同号节点。
let _foldCSSEl = null, _foldCSSKey = "";
function foldHideCssRules(hidden) {
  const esc = (s) => String(s).replace(/["\\]/g, "\\$&");
  const exact = new Set(), matchedTails = new Set(), parts = [];
  try {
    for (const el of document.querySelectorAll("[data-node-id]")) {
      const raw = String(el.getAttribute("data-node-id") || "");
      const tail = raw.split(":").pop();
      if (hidden.has(tail)) { exact.add(raw); matchedTails.add(tail); }
    }
  } catch (_e) {}
  for (const raw of exact) parts.push(`[data-node-id="${esc(raw)}"]`);
  for (const id of hidden) {
    if (matchedTails.has(id)) continue;
    parts.push(`[data-node-id="${esc(id)}"],[data-node-id$=":${esc(id)}"]`);
  }
  return parts.length ? parts.join(",") + "{display:none !important;}" : "";
}
function updateFoldNodeHideCSS() {
  let ids = [];
  try { ids = (window.__hxdIsVue?.() || document.querySelector("[data-node-id]")) ? [...hiddenMaps().hidden] : []; } catch (_e) {}
  const css = foldHideCssRules(new Set(ids));
  if (css === _foldCSSKey && _foldCSSEl?.isConnected) return;
  _foldCSSKey = css;
  if (!_foldCSSEl || !_foldCSSEl.isConnected) {
    _foldCSSEl = document.createElement("style");
    _foldCSSEl.id = "hxd-backdrop-fold-hide";
    (document.head || document.documentElement).appendChild(_foldCSSEl);
  }
  _foldCSSEl.textContent = css;
}

/* ----- 序列化：group 数据随工作流保存/加载（每图独立）----- */
function installPersistence() {
  const G = app.graph?.constructor?.prototype || window.LGraph?.prototype;
  if (!G || G._hxdPersistWrapped) return;
  const origSerialize = G.serialize;
  G.serialize = function () {
    const data = origSerialize.apply(this, arguments);
    try {
      if (data) {
        const groups = this.extra && this.extra[DATA_KEY];
        if (Array.isArray(groups) && groups.length) { if (!data.extra) data.extra = {}; data.extra[DATA_KEY] = JSON.parse(JSON.stringify(groups)); }
        else if (data.extra && DATA_KEY in data.extra) delete data.extra[DATA_KEY];
      }
    } catch (_e) {}
    return data;
  };
  const origConfigure = G.configure;
  G.configure = function (data) {
    const r = origConfigure.apply(this, arguments);
    try {
      if (!this.extra) this.extra = {};
      const arr = data && data.extra && data.extra[DATA_KEY];
      this.extra[DATA_KEY] = Array.isArray(arr) ? arr.map((x) => ({ ...x })) : [];
      if (this === curGraph()) { invalidateHidden(); try { updateFoldNodeHideCSS(); } catch (_e) {} }
    } catch (_e) {}
    return r;
  };
  G._hxdPersistWrapped = true;
}

/* ----- 复制粘贴：背板随选中节点一起 Ctrl+C/V -----
 * 根因（ComfyUI 1.61 前端源码实证）：Ctrl+C 监听 document 的 copy 事件、Ctrl+V 监听 document 的
 * paste 事件，直接调模块函数 copyToCanvasClipboard / pasteFromCanvasClipboard，
 * 根本不走 LGraphCanvas.copyToClipboard / _pasteFromClipboard —— 挂在那两个方法上的旧 hook 是死代码。
 * 新方案：document copy(capture) 写旁路（选中节点 pos + 相交背板 + minPos）；document paste(capture)
 * 记粘贴前节点 id 集合，ComfyUI 同步插入完成后按 dx=graph_mouse-minX 还原背板坐标，
 * 用「粘贴前后节点 id 差集 + 目标位置」重映射折叠成员 id。右键菜单 Paste 走
 * canvas.pasteFromClipboard，用 _pasteFromClipboard hook 兜底（两条路径共享同一旁路 + 重建函数）。
 * 纯函数 hxdNodeBounds / hxdBackdropClipboardCapture / hxdBackdropClipboardRestore 供离线测试抽取。
 */
const CLIP_KEY = "hxd.backdrop.clipboard.v2";
// 旁路必须用 localStorage：sessionStorage 按浏览器标签页隔离，复制到另一个页面时读不到。
// ComfyUI 自己把节点剪贴板放在 localStorage 的 litegrapheditor_clipboard（同源跨标签页共享）。
const LITEGRAPH_CLIP_KEY = "litegrapheditor_clipboard";
// 粘贴前核对：若期间在别处复制过普通节点，ComfyUI 剪贴板串会变，旧背板旁路已过期，
// 直接丢弃，避免跨页面粘贴时把上一次的背板重建出来。
function clipboardStillMatches(p) {
  if (!p || typeof p.clipboard !== "string") return true;
  try {
    const cur = localStorage.getItem(LITEGRAPH_CLIP_KEY);
    return cur == null || cur === p.clipboard;
  } catch (_e) { return true; }
}

// 与 nodeVisualBounds 同一算法（不依赖 window.LiteGraph，便于离线测试）
function hxdNodeBounds(n) {
  const titleH = 30;
  const h = (n?.flags?.collapsed ? 0 : (n?.size?.[1] || 0)) + titleH;
  return { x: n.pos[0], y: n.pos[1] - titleH, w: n.size?.[0] || 0, h };
}

// 递归收集背板树：坐标完全包含（项目既有 containsBox 判定，与层级/拖拽一致），
// foldGroups 显式引用兜底（折叠态下坐标可能已变）。大背板里的小背板必须跟着一起复制，
// 否则粘贴后只剩外层空壳、子背板的颜色和 MD 文字全丢。
function collectBackdropTree(root, groups) {
  const out = [], seen = new Set();
  const queue = [root];
  const all = Array.isArray(groups) ? groups : [];
  while (queue.length) {
    const g = queue.shift();
    if (!g) continue;
    const key = String(g.id);
    if (seen.has(key)) continue;
    seen.add(key); out.push(g);
    const subs = [];
    const add = (o) => { if (o && !seen.has(String(o.id)) && !subs.includes(o)) subs.push(o); };
    for (const o of all) if (o !== g && containsBox(g, o)) add(o);
    if (Array.isArray(g.foldGroups)) for (const id of g.foldGroups) {
      add(all.find((x) => x && String(x.id) === String(id)));
    }
    queue.push(...subs);
  }
  return out;
}

// 复制旁路：选中节点（旧 id + 位置）+ 与其中心相交的背板（含嵌套子背板）+ 剪贴板包围盒左上角。
// minX/minY 对齐 graphTransfer.ts clipboardOffset()（取节点 pos 最小值，不含 titleH），
// 粘贴偏移 dx = graph_mouse[0] - minX、dy = graph_mouse[1] - minY。
function hxdBackdropClipboardCapture(allNodes, selectedNodes, groups) {
  if (!Array.isArray(selectedNodes) || !selectedNodes.length || !Array.isArray(groups) || !groups.length) return null;
  const nodes = [];
  let minX = Infinity, minY = Infinity;
  for (const n of selectedNodes) {
    if (!n || !hasXY(n.pos)) continue;
    nodes.push({ id: String(n.id), pos: [n.pos[0], n.pos[1]] });
    minX = Math.min(minX, n.pos[0]);
    minY = Math.min(minY, n.pos[1]);
  }
  if (!nodes.length || !Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const selected = new Set(nodes.map((m) => m.id));
  const picked = [], pickedIds = new Set();
  for (const g of groups) {
    let hit = false;
    for (const n of (Array.isArray(allNodes) ? allNodes : [])) {
      if (!n || !hasXY(n.pos) || !selected.has(String(n.id))) continue;
      const b = hxdNodeBounds(n);
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      if (cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h) { hit = true; break; }
    }
    if (!hit) continue;
    // 命中外层背板时把里面的小背板一并带走（去重：多个节点命中同一棵树）。
    for (const bg of collectBackdropTree(g, groups)) {
      const key = String(bg.id);
      if (pickedIds.has(key)) continue;
      pickedIds.add(key); picked.push(JSON.parse(JSON.stringify(bg)));
    }
  }
  return picked.length ? { nodes, groups: picked, minX, minY } : null;
}

// 单独选中背板时的复制：成员节点写进 ComfyUI 剪贴板（即使没被选中），
// 背板本体（含 MD 文字 / 折叠状态）写进旁路；粘贴后按位置 remap 节点 id 重建。
function hxdBackdropSoloCapture(g, allNodes, allGroups) {
  if (!g) return null;
  const tree = collectBackdropTree(g, allGroups);
  // 成员节点取整棵树：折叠态下外层 foldNodes 未必含子背板的节点，逐个背板合并并按 id 去重。
  const byId = new Map();
  for (const bg of tree) {
    for (const n of groupMemberNodes(bg)) {
      if (n && hasXY(n.pos)) byId.set(String(n.id), n);
    }
  }
  const members = [...byId.values()];
  const minX = members.length ? Math.min(...members.map((n) => n.pos[0])) : g.x;
  const minY = members.length ? Math.min(...members.map((n) => n.pos[1])) : g.y;
  return {
    nodes: members.map((n) => ({ id: String(n.id), pos: [n.pos[0], n.pos[1]] })),
    nodeIds: members.map((n) => String(n.id)),
    groups: tree.map((bg) => JSON.parse(JSON.stringify(bg))),
    minX, minY, solo: true,
  };
}

// 粘贴重建：dx/dy 由 graph_mouse - minPos 得出；只在「粘贴后新增节点」里按目标位置
// (旧 pos + dx/dy) 匹配旧节点 id → 新节点 id，避免 dx=0 时误匹配到原节点。
function hxdBackdropClipboardRestore(payload, dx, dy, beforeIds, allNodes, newId) {
  if (!payload || !Array.isArray(payload.groups) || !payload.groups.length) return [];
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return [];
  const before = beforeIds instanceof Set ? beforeIds : new Set(beforeIds || []);
  const created = (Array.isArray(allNodes) ? allNodes : [])
    .filter((n) => n && !before.has(String(n.id)) && hasXY(n.pos));
  const idMap = new Map();
  for (const m of (Array.isArray(payload.nodes) ? payload.nodes : [])) {
    if (!hasXY(m.pos)) continue;
    const tx = m.pos[0] + dx, ty = m.pos[1] + dy;
    let best = null, bestD = 0.5;
    for (const n of created) {
      const d = Math.abs(n.pos[0] - tx) + Math.abs(n.pos[1] - ty);
      if (d < bestD) { bestD = d; best = n; }
    }
    if (best) idMap.set(String(m.id), best.id);
  }
  const groupIdMap = new Map();
  for (const g of payload.groups) groupIdMap.set(String(g.id), newId());
  return payload.groups.map((g) => {
    const c = JSON.parse(JSON.stringify(g));
    c.id = groupIdMap.get(String(g.id));
    c.x += dx; c.y += dy;
    if (Array.isArray(c.foldNodes)) c.foldNodes = c.foldNodes.map((id) => idMap.get(String(id)) ?? id);
    if (Array.isArray(c.foldGroups)) c.foldGroups = c.foldGroups.map((id) => groupIdMap.get(String(id)) ?? id);
    return c;
  });
}

// 粘贴完成后重建背板（Ctrl+V 与右键菜单 Paste 共用）。
// beforeIds 必须在 ComfyUI 插入节点之前捕获，才能区分新旧节点。
function hxdRestoreBackdropAfterPaste(beforeIds) {
  const raw = localStorage.getItem(CLIP_KEY);
  if (!raw) return;
  try {
    const payload = JSON.parse(raw);
    const mouse = app.canvas?.graph_mouse;
    if (!hasXY(mouse)) return;
    const dx = mouse[0] - payload.minX, dy = mouse[1] - payload.minY;
    const groups = hxdBackdropClipboardRestore(payload, dx, dy, beforeIds, curGraph()?._nodes || [], newId);
    if (groups.length) {
      const gs = ensureGroups();
      for (const g of groups) gs.push(g);
      invalidateHidden(); updateFoldNodeHideCSS(); markChanged();
      console.log(`[HXD Backdrop] 随节点粘贴了 ${groups.length} 个背板`);
    }
  } catch (err) { console.warn("[HXD Backdrop] 粘贴背板旁路失败", err); }
  finally { localStorage.removeItem(CLIP_KEY); }
}

function hxdCopyCapture(e) {
  const t = e?.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  try {
    const all = curGraph()?._nodes || [];
    let payload = hxdBackdropClipboardCapture(all, getSelectedNodes(), ensureGroups());
    let solo = false;
    if (!payload) {
      // 没选节点但选了背板：单独复制背板 + 里面的节点（含 MD 文字）
      const parts = getSelectedGroups().map((g) => hxdBackdropSoloCapture(g, all, ensureGroups())).filter(Boolean);
      if (parts.length) {
        payload = {
          nodes: parts.flatMap((p) => p.nodes),
          nodeIds: parts.flatMap((p) => p.nodeIds),
          groups: parts.flatMap((p) => p.groups),
          minX: Math.min(...parts.map((p) => p.minX)),
          minY: Math.min(...parts.map((p) => p.minY)),
          solo: true,
        };
        solo = true;
      }
    }
    if (payload) {
      // 自己把要复制的节点序列化（写 localStorage）并把 serialized 串存进旁路。
      // paste 时用 canvas._deserializeItems 同步插回，完全不依赖 ComfyUI 的 paste 时序
      // （1.62 的 usePaste 优先读 text/html metadata，而 copyToClipboard 不写它）。
      const byId = new Map(all.map((n) => [String(n.id), n]));
      const ids = payload.nodeIds || (payload.nodes || []).map((m) => m.id);
      const items = ids.map((id) => byId.get(id)).filter(Boolean);
      let serialized = null;
      try { serialized = app.canvas?.copyToClipboard?.(items) || null; }
      catch (err) { console.warn("[HXD Backdrop] 节点入剪贴板失败", err); }
      payload.clipboard = serialized;
      // 阻止 ComfyUI 的 useCopy（bubble）再用 canvas.selectedItems 覆盖 localStorage；
      // 我们的 capture listener 先执行，stopImmediatePropagation 可截断后续 handler。
      e.preventDefault(); e.stopImmediatePropagation();
      localStorage.setItem(CLIP_KEY, JSON.stringify(payload));
    } else localStorage.removeItem(CLIP_KEY);
  } catch (err) { console.warn("[HXD Backdrop] 复制背板旁路失败", err); }
}
function hxdPasteCapture(e) {
  const t = e?.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  const raw = localStorage.getItem(CLIP_KEY);
  if (!raw) return;
  let p = null;
  try { p = JSON.parse(raw); } catch (_e) {}
  if (!p || !clipboardStillMatches(p)) { localStorage.removeItem(CLIP_KEY); return; }
  // 完全接管本次 paste：阻止 ComfyUI 的 usePaste（bubble）再按 text/html metadata
  // 或它自己的 localStorage 快照插一遍节点（那会插错内容或插两次）。
  e.preventDefault(); e.stopImmediatePropagation();
  const before = new Set((curGraph()?._nodes || []).map((n) => String(n.id)));
  // 同步插入我们 copy 时序列化的节点：canvas._deserializeItems → insertItems(canvas, items)
  // 与 ComfyUI 原生粘贴用同一套逻辑（id/连线/子图重映射），但时机由我们掌控。
  if (p.clipboard && typeof app.canvas?._deserializeItems === "function") {
    try {
      const items = JSON.parse(p.clipboard);
      if (items && Array.isArray(items.nodes) && items.nodes.length) app.canvas._deserializeItems(items, {});
    } catch (err) { console.warn("[HXD Backdrop] 同步粘贴节点失败", err); }
  }
  // 节点已就位（或空背板本就无节点），立即重建背板与 MD 文字。
  hxdRestoreBackdropAfterPaste(before);
}

let _clipboardHooked = false;
function installCopyPaste() {
  if (_clipboardHooked) return;
  // 1) Ctrl+C / Ctrl+V：ComfyUI 1.61 的真实入口在 document 事件层（不是 canvas 方法）
  document.addEventListener("copy", hxdCopyCapture, true);
  document.addEventListener("paste", hxdPasteCapture, true);
  // 2) 右键菜单 Paste：canvas.pasteFromClipboard → _pasteFromClipboard（Ctrl+V 不走这里）
  const LC = app.canvas?.constructor || window.LiteGraph?.LGraphCanvas || window.LGraphCanvas;
  const proto = LC?.prototype;
  if (proto && typeof proto._pasteFromClipboard === "function" && !proto._hxdPasteWrapped) {
    const origPaste = proto._pasteFromClipboard;
    proto._pasteFromClipboard = function (...args) {
      const before = new Set((this.graph?._nodes || curGraph()?._nodes || []).map((n) => String(n.id)));
      const result = origPaste.apply(this, args);
      try { hxdRestoreBackdropAfterPaste(before); } catch (err) { console.warn("[HXD Backdrop] 粘贴背板旁路失败", err); }
      return result;
    };
    proto._hxdPasteWrapped = true;
  }
  _clipboardHooked = true;
}

/* ----- 就地 Markdown 编辑：输入框贴合背板文字区，所见即所得 ----- */
// 编辑框铺满背板文字区（Nuke 便签风格）：与绘制/命中共用 noteAreaBox，所见即所得
function noteEditH(g) { return noteAreaBox(g).height; }
// 编辑时背板至少要能完整容纳「标题栏 + 文字区 + 底部留白」，否则编辑框溢出背板 → 看起来脱节
function noteNeedH(g) { return noteAreaBox(g).top + Math.max(180, noteEditH(g)) + NOTE_PAD; }
function notePageRect(g) {
  const pad = NOTE_PAD;
  const nb = noteAreaBox(g);
  // 与 drawOne 的 noteTop 严格对齐：g.y + noteAreaBox().top
  return rectToPage(g.x + pad, g.y + nb.top, Math.max(60, g.w - pad * 2), nb.height);
}
function openMdEditor(g) {
  const prev = document.getElementById("hxd-backdrop-md-editor");
  if (prev) prev.remove();
  // 先撑高背板，保证编辑框完整落在背板内（原来 g.h 可能只有 MIN_H=120，编辑框溢出底部 → 脱节）
  const needH = noteNeedH(g);
  if (g.h < needH) { g.h = needH; markChanged(); }
  const box = notePageRect(g);
  const rgb = hexToRgb(gTitleColor(g)) || [78, 161, 245];
  const fontPx = gFontSize(g);
  // 编辑框是 fixed DOM（屏幕像素），背板文字是 canvas 世界坐标。画布缩放 s 时矩形已乘 s，
  // 字体也必须乘 s 才与渲染态一致——否则缩小画布时 textarea 字号比渲染大 1/s 倍。
  let viewScale = box.scale || 1;
  const screenFontPx = () => Math.max(8, Math.round(gFontSize(g) * viewScale));
  const align = g.align === "center" ? "center" : g.align === "right" ? "right" : "left";
  const original = g.note || "";
  const wrap = document.createElement("div");
  wrap.id = "hxd-backdrop-md-editor";
  wrap.style.cssText = `position:fixed;left:${Math.round(box.left)}px;top:${Math.round(box.top)}px;width:${Math.round(box.width)}px;height:${Math.round(box.height)}px;z-index:2147483000`;
  const bar = document.createElement("div");
  // 控制条放框内顶部（不再 top:-22px 压住背板标题栏）；textarea 顶部留出 24px
  bar.style.cssText = "position:absolute;left:0;top:0;height:24px;display:flex;align-items:center;gap:8px;padding:0 8px;font:11px/1.4 sans-serif;color:#dfe4ec;opacity:.85;white-space:nowrap;cursor:default;z-index:2";
  const fontEl = document.createElement("input");
  fontEl.type = "number"; fontEl.min = "10"; fontEl.max = "64"; fontEl.value = String(fontPx); fontEl.title = "文字字号";
  fontEl.style.cssText = "width:46px;background:rgba(40,44,54,.9);color:#e8eaed;border:1px solid #49505d;border-radius:4px;padding:1px 3px;font:11px sans-serif";
  bar.innerHTML = "<span>✎ 背板文字</span><span style=\"opacity:.6\">Ctrl+S / 点外部完成 · Esc 取消</span><span style=\"opacity:.6\">字号（画布同步）</span>";
  bar.appendChild(fontEl); wrap.appendChild(bar);
  const input = document.createElement("textarea");
  input.id = "hxd-bd-input"; input.spellcheck = false; input.value = original;
  input.placeholder = "直接在这里写 Markdown…";
  input.style.cssText = `position:absolute;left:0;top:24px;width:100%;height:calc(100% - 24px);resize:none;border:1px dashed rgba(${rgb.join(",")},.7);border-radius:4px;background:rgba(12,14,19,.86);color:#f2f4f8;padding:8px 10px;outline:none;font:${screenFontPx()}px/1.42 sans-serif;text-align:${align};box-sizing:border-box`;
  wrap.appendChild(input); document.body.appendChild(wrap);
  let closed = false;
  // 编辑框是 fixed DOM，画布缩放/平移不会自动带动它：每帧按背板世界坐标重算屏幕位置，始终贴合（缩放时不再"留在原地"）
  let rafId = 0, lastBox = "";
  const syncPos = () => {
    if (closed) return;
    try {
      const b = notePageRect(g);
      const sig = `${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.width)},${Math.round(b.height)},${b.scale || 1},${g.font}`;
      if (sig !== lastBox) {
        lastBox = sig;
        viewScale = b.scale || 1;
        wrap.style.left = `${Math.round(b.left)}px`;
        wrap.style.top = `${Math.round(b.top)}px`;
        wrap.style.width = `${Math.round(b.width)}px`;
        wrap.style.height = `${Math.round(b.height)}px`;
        input.style.font = `${screenFontPx()}px/1.42 sans-serif`;
      }
    } catch (_e) {}
    rafId = requestAnimationFrame(syncPos);
  };
  rafId = requestAnimationFrame(syncPos);
  const applyFont = () => {
    const px = Math.max(10, Math.min(64, Number(fontEl.value) || fontPx));
    g.font = px;
    input.style.font = `${Math.max(8, Math.round(px * viewScale))}px/1.42 sans-serif`;
    g.h = Math.max(g.h, noteNeedH(g)); markChanged();
  };
  const renderLive = () => { g.note = input.value.replace(/\r\n/g, "\n"); g.h = Math.max(g.h, noteNeedH(g)); markChanged(); };
  const finish = () => {
    if (closed) return;
    g.note = input.value.replace(/\r\n/g, "\n");
    g.font = Math.max(10, Math.min(64, Number(fontEl.value) || fontPx));
    g.h = Math.max(g.h, noteNeedH(g));
    markChanged(); cleanup();
  };
  const cancel = () => { if (closed) return; g.note = original; markChanged(); cleanup(); };
  const cleanup = () => {
    if (closed) return; closed = true;
    try { cancelAnimationFrame(rafId); } catch (_e) {}
    wrap.remove();
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onOutside, true);
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); cancel(); return; }
    if ((e.ctrlKey || e.metaKey) && (e.key || "").toLowerCase() === "s") { e.preventDefault(); e.stopImmediatePropagation(); finish(); return; }
    e.stopPropagation();
  };
  const onOutside = (e) => { if (!wrap.contains(e.target)) finish(); };
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", onOutside, true);
  input.addEventListener("input", renderLive);
  fontEl.addEventListener("input", applyFont);
  input.focus();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch (_e) {}
}
/* ----- 就地标题编辑：双击 header 标题 / 右键「编辑背板标题」 ----- */
const TITLE_EDITOR_ID = "hxd-backdrop-title-editor";
function titleRectOf(g) {
  const layout = headerButtons(g, true);
  const hH = headerH(g);
  return { x: g.x + 12, y: g.y + 4, w: Math.max(80, layout.titleClipW), h: Math.max(20, hH - 8) };
}
function openTitleEditor(g) {
  const prev = document.getElementById(TITLE_EDITOR_ID);
  if (prev) prev.remove();
  const tr = titleRectOf(g);
  const box = rectToPage(tr.x, tr.y, tr.w, tr.h);
  const fontPx = () => Math.max(10, Math.round(gFontSize(g) * (box.scale || 1)));
  const input = document.createElement("input");
  input.id = TITLE_EDITOR_ID;
  input.type = "text";
  input.value = g.title || "";
  input.placeholder = "H_Backdrop";
  input.title = "背板标题：Enter / Ctrl+S 完成 · Esc 取消";
  input.style.cssText = `position:fixed;left:${Math.round(box.left)}px;top:${Math.round(box.top)}px;width:${Math.round(box.width)}px;height:${Math.round(box.height)}px;z-index:2147483001;background:rgba(18,20,26,.96);color:#f2f4f8;border:1px solid ${SEL_COLOR};border-radius:4px;padding:0 6px;font:600 ${fontPx()}px 'Segoe UI', system-ui, sans-serif;outline:none;box-sizing:border-box`;
  document.body.appendChild(input);
  let closed = false, rafId = 0, lastSig = "", outsideTimer = 0;
  // 与 Markdown 编辑框同一范式：画布平移/缩放时输入框始终贴合 header 标题位置
  const syncPos = () => {
    if (closed) return;
    try {
      const b = rectToPage(tr.x, tr.y, tr.w, tr.h);
      const sig = `${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.width)},${Math.round(b.height)},${b.scale || 1},${g.font}`;
      if (sig !== lastSig) {
        lastSig = sig;
        box.scale = b.scale || 1;
        input.style.left = `${Math.round(b.left)}px`;
        input.style.top = `${Math.round(b.top)}px`;
        input.style.width = `${Math.round(b.width)}px`;
        input.style.height = `${Math.round(b.height)}px`;
        input.style.font = `600 ${fontPx()}px 'Segoe UI', system-ui, sans-serif`;
      }
    } catch (_e) {}
    rafId = requestAnimationFrame(syncPos);
  };
  rafId = requestAnimationFrame(syncPos);
  const finish = (commit) => {
    if (closed) return;
    closed = true;
    if (commit) {
      const next = String(input.value || "").replace(/[\r\n]+/g, " ").trim();
      if (next !== (g.title || "")) { g.title = next; markChanged(); }
    }
    input.remove();
    cancelAnimationFrame(rafId);
    clearTimeout(outsideTimer);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onOutside, true);
    repaint();
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); finish(false); return; }
    if (e.key === "Enter" || ((e.ctrlKey || e.metaKey) && (e.key || "").toLowerCase() === "s")) {
      e.preventDefault(); e.stopImmediatePropagation(); finish(true); return;
    }
    e.stopPropagation();
  };
  const onOutside = (e) => { if (e.target !== input) finish(true); };
  // 本次 pointerdown 尚在 window capture 分发中，延后一拍挂外部点击监听
  outsideTimer = setTimeout(() => {
    if (!closed) window.addEventListener("pointerdown", onOutside, true);
  }, 0);
  document.addEventListener("keydown", onKey, true);
  input.focus(); input.select();
}
function editTitle(g) { openTitleEditor(g); }

/* ----- 颜色设置：header 色块按钮 → 原生色轮（复用 hxd_shared/color_picker.mjs）-----
 * 与 V2 background_color 色块同一机制，工具函数抽在 hxd_shared，不再各写一套。
 * 选一个主题色同时给标题栏与背景，透明度差保留视觉层次；无中间面板。
 */
function openColorEditor(g, ev) {
  openColorPicker({
    current: gBodyColor(g),
    fallback: DEF_BODY,
    pointer: ev,
    onPick: (v) => { g.bodyColor = v; g.titleColor = v; markChanged(); },
    onError: (e) => console.warn("[HXD Backdrop] 色轮打开失败", e),
  });
}
function cycleAlign(g) { const o = ["left", "center", "right"]; g.align = o[(o.indexOf(g.align) + 1) % o.length]; markChanged(); }
function cycleTextStyle(g) { const o = ["plain", "outline", "shaded"]; g.textStyle = o[(o.indexOf(g.textStyle) + 1) % o.length]; markChanged(); }
// 渲染态直接调字号：与编辑框共用同一个 g.font，画布实时重绘（无需进编辑模式）
function adjustFontSize(g, delta) {
  const cur = gFontSize(g);
  const next = Math.max(10, Math.min(64, cur + delta));
  if (next === cur) return;
  g.font = next;
  g.h = Math.max(g.h, noteNeedH(g));
  markChanged();
}
function setFontSize(g, px) {
  const next = Math.max(10, Math.min(64, Math.round(Number(px) || DEF_FONT)));
  g.font = next;
  g.h = Math.max(g.h, noteNeedH(g));
  markChanged();
}
function editBadge(g) { const v = window.prompt?.("徽章符号（如 ⚑ ★ ❶，留空隐藏）", g.badge || ""); if (v != null) { g.badge = String(v).slice(0, 4); markChanged(); } }
function editLabel(g) { const v = window.prompt?.("编号标签（如 STEP 1，留空隐藏）", g.label || ""); if (v != null) { g.label = String(v).slice(0, 30); markChanged(); } }

// header 按钮 Run/Mute/Bypass（复刻 Pixaroma + 我们原有 bypass 能力）
function isOutput(n) {
  const NEVER = window.LiteGraph?.NEVER != null ? window.LiteGraph.NEVER : 2;
  return !!(n && n.mode !== NEVER && n.constructor && n.constructor.nodeData && n.constructor.nodeData.output_node);
}
function applyModeDeep(node, mode) {
  const stack = [node];
  while (stack.length) {
    const n = stack.pop(); if (!n) continue; n.mode = mode;
    let inner = null;
    try { if (typeof n.isSubgraphNode === "function" && n.isSubgraphNode() && n.subgraph) inner = n.subgraph.nodes || n.subgraph._nodes; } catch (_e) {}
    if (inner && inner.length) for (let i = inner.length - 1; i >= 0; i--) stack.push(inner[i]);
  }
}
function toggleMode(g, mode) {
  const ns = groupMemberNodes(g); if (!ns.length) return;
  const target = ns.every((n) => n.mode === mode) ? 0 : mode;
  for (const n of ns) applyModeDeep(n, target); markChanged();
}
function runButtonAction(g, key, ev) {
  if (key === "md") openMdEditor(g);
  else if (key === "color") openColorEditor(g, ev);
  else if (key === "fold") foldGroup(g);
  else if (key === "unfold") unfoldGroup(g);
  else if (key === "mute") toggleMode(g, 2);
  else if (key === "bypass") toggleMode(g, 4);
  else if (key === "run") {
    const outs = groupMemberNodes(g).filter(isOutput);
    if (!outs.length) return;
    try { const r = app.queuePrompt(0, 1, outs.map((n) => String(n.id))); if (r && r.then) r.catch((e) => console.warn("[HXD Backdrop] run 失败", e)); } catch (e) { console.warn("[HXD Backdrop] run 失败", e); }
  }
}
function toast(summary, detail) {
  try { const t = app.extensionManager?.toast; if (t?.add) { t.add({ severity: "warn", summary, detail, life: 5000 }); return; } } catch (_e) {}
  try {
    const el = document.createElement("div");
    el.textContent = detail ? `${summary} - ${detail}` : summary;
    el.style.cssText = "position:fixed;top:56px;left:50%;transform:translateX(-50%);z-index:99999;background:#1d1d1d;color:#fff;border:1px solid " + BRAND + ";border-radius:6px;padding:9px 15px;font:13px sans-serif;max-width:540px;text-align:center;";
    document.body.appendChild(el); setTimeout(() => { try { el.remove(); } catch (_e) {} }, 5000);
  } catch (_e) {}
}

/* ----- 交互：pointerdown/move/up + hover + dblclick + keydown ----- */
let _drag = null;
function startWin() { window.addEventListener("pointermove", onMove, true); window.addEventListener("pointerup", onUp, true); }
function stopWin() { window.removeEventListener("pointermove", onMove, true); window.removeEventListener("pointerup", onUp, true); }
// 画布表面判定：主 canvas 与其上方的透明覆盖层（transform-pane / LinkOverlayCanvas）都算画布，
// 避免某些 Vue 重渲染状态下 e.target 落到透明层导致背板整块选不中。
function isCanvasSurfaceTarget(e) {
  const el = activeCanvas()?.canvas;
  const t = e?.target;
  if (!el || !t) return false;
  if (t === el) return true;
  // 主画布上方的透明连线层：须与主画布完全重合，避免误放行子图浮窗等独立 canvas
  if (t.tagName === "CANVAS" && typeof t.getBoundingClientRect === "function") {
    const a = el.getBoundingClientRect(), b = t.getBoundingClientRect();
    if (a && b && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height) return true;
  }
  if (t.closest?.("[data-node-id]")) return false;
  return !!t.closest?.('[data-testid="transform-pane"]');
}
// 命中节点时跳过被折叠隐藏的节点：它们只是视觉藏起来，坐标仍留在 graph._nodes，
// 若参与「非成员节点占位」判定，会让压在隐藏节点上的折叠条/背板 header 莫名选不中。
function nodeAtPoint(p, includeHidden = false) {
  const ns = curGraph()?._nodes || [];
  const hidden = includeHidden ? null : hiddenMaps().hidden;
  for (let i = ns.length - 1; i >= 0; i--) {
    const n = ns[i];
    if (!n?.pos) continue;
    if (hidden && hidden.has(String(n.id))) continue;
    const b = nodeVisualBounds(n);
    if (p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h) return n;
  }
  return null;
}
function nodeIsMemberOf(g, n) {
  if (!n) return false;
  // 折叠态以 foldNodes 为准：短条比节点矮，中心几何判定会把自己的成员误判成非成员
  if (g.folded && Array.isArray(g.foldNodes) && g.foldNodes.some((id) => String(id) === String(n.id))) return true;
  const b = nodeVisualBounds(n);
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  return cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h;
}
function nonMemberNodeAtHeader(g, p) { const n = nodeAtPoint(p); return !!(n && !nodeIsMemberOf(g, n)); }

function onDown(e) {
  if (e.button !== 0) return;
  if (document.getElementById(TITLE_EDITOR_ID)) return; // 标题编辑中：外部点击由编辑器提交，不触发背板拖拽
  const c = eventCanvas(e); if (!c) return;
  const prev = _canvasOverride;
  _canvasOverride = c;
  try { onDownCore(e, c); } finally { if (!_drag) _canvasOverride = prev; }
}
function onDownCore(e, c) {
  invalidateHidden(); // 每次点击前刷新折叠隐藏映射，避免缓存滞后导致命中/绘制不一致
  if (e.target !== c.canvas && !e.target?.closest?.("[data-node-id]") && !isCanvasSurfaceTarget(e)) return;
  const p = screenToGraph(e.clientX, e.clientY); if (!p) return;
  const gs = orderedGroups();
  for (let i = gs.length - 1; i >= 0; i--) {
    const g = gs[i];
    if (isHiddenGroup(g)) continue;
    if (inHeader(g, p)) {
      const revealed = (g.id === _hoverId) || _selectedIds.has(g.id);
      const zkey = zHit(g, p, revealed);
      if (zkey) {
        selectGroup(g); e.preventDefault(); e.stopImmediatePropagation();
        if (zkey === "zInput") openZOrderEditor(g, headerButtons(g, revealed).z.input);
        else setZOrder(g, gZOrder(g) + (zkey === "zUp" ? 1 : -1));
        repaint(); return;
      }
      const { btns } = headerButtons(g, revealed);
      for (const b of btns) if (p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h) {
        selectGroup(g); e.preventDefault(); e.stopImmediatePropagation(); runButtonAction(g, b.key, e); repaint(); return;
      }
    }
    const corner = cornerAt(g, p);
    if (corner) {
      const ax = corner.includes("l") ? g.x + g.w : g.x;
      const ay = corner.includes("t") ? g.y + g.h : g.y;
      _drag = { mode: "resize", g, corner, ax, ay };
      selectGroup(g); e.preventDefault(); e.stopImmediatePropagation(); startWin(); repaint(); return;
    }
    if (inHeader(g, p)) {
      if (nonMemberNodeAtHeader(g, p)) break;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.shiftKey || e.ctrlKey || e.metaKey) { toggleSelectGroup(g); repaint(); return; }
      if (!_selectedIds.has(g.id)) selectGroup(g);
      if (g.pinned) { repaint(); return; }
      // 拖所有选中 group + 成员节点 + 嵌套 group（含嵌套 group 的成员，按 id 去重）
      const movedGroups = new Set(), movedNodes = new Map();
      const collectGroup = (sg) => {
        if (movedGroups.has(sg)) return;
        movedGroups.add(sg);
        for (const n of groupMemberNodes(sg)) movedNodes.set(String(n.id), n);
        for (const ng of containedGroups(sg)) collectGroup(ng);
      };
      for (const sg of getSelectedGroups()) collectGroup(sg);
      const groupStarts = [...movedGroups].map((gr) => ({ gr, x: gr.x, y: gr.y }));
      const nodeStarts = [...movedNodes.values()].map((n) => ({ n, x: n.pos[0], y: n.pos[1] }));
      _drag = { mode: "move", ox: p[0], oy: p[1], groupStarts, nodeStarts };
      startWin(); repaint(); return;
    }
    // 文字区：普通单击命中 Markdown 链接 → 打开浏览器；Ctrl/Alt/Cmd + 点击进就地编辑。
    // 链接优先于编辑，但修饰键强制进编辑（方便改链接文字）；有节点压在文字区上时让位给节点交互。
    if (inNoteArea(g, p)) {
      if (!nodeAtPoint(p) && !(e.ctrlKey || e.altKey || e.metaKey)) {
        try {
          const href = linkAt(_drawCtx || c?.canvas?.getContext("2d"), g, p);
          if (href && openBackdropLink(href)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
        } catch (_err) { /* 取不到 ctx 时退化为普通点击，不影响编辑 */ }
      }
      if (nodeAtPoint(p) || !(e.ctrlKey || e.altKey || e.metaKey)) break;
      e.preventDefault(); e.stopImmediatePropagation();
      openMdEditor(g); repaint(); return;
    }
  }
  // 点空白 / 节点 → 取消我们的背板选中（不影响 ComfyUI 节点交互）。
  // 若点节点时残留背板选中，按 Delete 会先触发我们的删除并截断官方删除，表现为「删节点先删背板」。
  if (_selectedIds.size) { _selectedIds.clear(); _selectedId = null; repaint(); }
}
function onMove(e) {
  if (!_drag) return;
  const p = screenToGraph(e.clientX, e.clientY); if (!p) return;
  if (_drag.mode === "move") {
    let dx = p[0] - _drag.ox, dy = p[1] - _drag.oy;
    const starts = _drag.groupStarts;
    if (gridSnapOn() && starts.length) { const a = starts[0]; dx = gridSnap(a.x + dx) - a.x; dy = gridSnap(a.y + dy) - a.y; }
    for (const s of starts) { s.gr.x = s.x + dx; s.gr.y = s.y + dy; }
    for (const s of _drag.nodeStarts) { s.n.pos[0] = s.x + dx; s.n.pos[1] = s.y + dy; if ("x" in s.n.pos) { s.n.pos.x = s.x + dx; s.n.pos.y = s.y + dy; } }
  } else {
    const g = _drag.g, c = _drag.corner, ax = _drag.ax, ay = _drag.ay;
    let cx = p[0], cy = p[1];
    if (gridSnapOn()) { cx = gridSnap(cx); cy = gridSnap(cy); }
    const w = Math.max(MIN_W, c.includes("l") ? ax - cx : cx - ax);
    const h = Math.max(MIN_H, c.includes("t") ? ay - cy : cy - ay);
    g.w = w; g.h = h; g.x = c.includes("l") ? ax - w : ax; g.y = c.includes("t") ? ay - h : ay;
  }
  e.preventDefault(); e.stopPropagation(); repaint();
}
function onUp(e) {
  if (!_drag) return;
  _drag = null;
  stopWin();
  markChanged();       // 此时 _canvasOverride 仍指向拖拽所属画布
  _canvasOverride = null;
}

function onHover(e) {
  if (_drag) return;
  const c = eventCanvas(e), el = c?.canvas; if (!el) return;
  const prev = _canvasOverride;
  _canvasOverride = c;
  try { onHoverCore(e, c, el); } finally { _canvasOverride = prev; }
}
function onHoverCore(e, c, el) {
  if (!ensureGroups().length) {
    if (_cursorOverride) { el.style.cursor = ""; _cursorOverride = false; }
    if (_hoverId !== null || _hotBtn !== null) { _hoverId = null; _hotBtn = null; repaint(); }
    return;
  }
  if (!isCanvasSurfaceTarget(e)) {
    if (_cursorOverride) { el.style.cursor = ""; _cursorOverride = false; }
    if (_hoverId !== null || _hotBtn !== null) { _hoverId = null; _hotBtn = null; repaint(); }
    return;
  }
  const p = screenToGraph(e.clientX, e.clientY); if (!p) return;
  let cur = null, hoverId = null, hotBtn = null;
  const gs = orderedGroups();
  for (let i = gs.length - 1; i >= 0; i--) {
    const g = gs[i];
    if (isHiddenGroup(g) || !inRect(g, p)) continue;
    hoverId = g.id;
    if (inHeader(g, p)) {
      const zkey = zHit(g, p, true);
      if (zkey) hotBtn = { gid: g.id, key: zkey };
      else {
        const { btns } = headerButtons(g, true);
        for (const b of btns) if (p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h) { hotBtn = { gid: g.id, key: b.key }; break; }
      }
    }
    const corner = cornerAt(g, p);
    if (hotBtn) cur = "pointer";
    else if (corner) cur = cornerCursor(corner);
    else if (!g.pinned && inHeader(g, p) && !nonMemberNodeAtHeader(g, p)) cur = "move";
    else if (inNoteArea(g, p)) {
      let onLink = false;
      try { onLink = !!linkAt(_drawCtx || el.getContext("2d"), g, p); } catch (_err) {}
      cur = onLink ? "pointer" : "text";
    }
    break;
  }
  if (cur) { el.style.cursor = cur; _cursorOverride = true; }
  else if (_cursorOverride) { el.style.cursor = ""; _cursorOverride = false; }
  if (hoverId !== _hoverId || (hotBtn?.key || null) !== (_hotBtn?.key || null) || (hotBtn?.gid || null) !== (_hotBtn?.gid || null)) { _hoverId = hoverId; _hotBtn = hotBtn; repaint(); }
}
let _cursorOverride = false;
function onDblClick(e) {
  const c = eventCanvas(e); if (!c || !isCanvasSurfaceTarget(e)) return;
  const prev = _canvasOverride;
  _canvasOverride = c;
  try { onDblClickCore(e, c); } finally { _canvasOverride = prev; }
}
function onDblClickCore(e, c) {
  const p = screenToGraph(e.clientX, e.clientY); if (!p) return;
  const gs = orderedGroups();
  for (let i = gs.length - 1; i >= 0; i--) {
    const g = gs[i];
    if (isHiddenGroup(g)) continue;
    // 双击 header 标题文字 → 就地改标题；双击 header 其余空白 → MD 编辑（按钮上不打开）
    if (inHeader(g, p) && !g.folded) {
      if (zHit(g, p, true)) return;
      const layout = headerButtons(g, true);
      for (const b of layout.btns) if (p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h) return;
      const inTitle = p[0] >= g.x + 12 && p[0] <= g.x + 12 + layout.titleClipW;
      e.preventDefault(); e.stopImmediatePropagation();
      if (inTitle) openTitleEditor(g); else openMdEditor(g);
      return;
    }
    if (inNoteArea(g, p) || (g.folded && inRect(g, p))) {
      if (g.folded && zHit(g, p, true)) return;
      e.preventDefault(); e.stopImmediatePropagation(); openMdEditor(g); return;
    }
    if (inRect(g, p)) break;
  }
}
// 参照官方 Note 的双击逻辑：双击命中节点/背板正文时不弹「节点搜索框」。
// 官方 MarkdownNote 是 LGraphNode，双击走 node-double-click，前端不会对它弹搜索；
// 我们的背板正文区在 litegraph 眼里可能是 empty-double-click / group-double-click，
// Vue 的 canvasEventHandler 收到这两种 subType 会调用 showSearchBox。
// 这里在 document 的 capture 阶段（早于 Vue 的 document 冒泡监听器）识别落点：
// 只要命中我们自绘的背板，就截断事件，让 Vue 收不到、不弹搜索；双击交给 onDblClick 打开 MD 编辑器。
// 落在真实节点上时 litegraph 发的是 node-double-click，不在处理范围，天然不弹搜索、也不误伤节点。
function onLitegraphDoubleClick(e) {
  const sub = e?.detail?.subType;
  if (sub !== "empty-double-click" && sub !== "group-double-click") return;
  const oe = e.detail.originalEvent;
  const clientX = oe?.clientX, clientY = oe?.clientY;
  if (typeof clientX !== "number" || typeof clientY !== "number") return;
  if (e.target !== activeCanvas()?.canvas) return;
  withEventCanvas(oe, () => {
    const p = screenToGraph(clientX, clientY); if (!p) return;
    for (const g of orderedGroups()) {
      if (isHiddenGroup(g)) continue;
      if (!inRect(g, p)) continue;
      // 命中背板正文/标题：截断，阻止 Vue 弹搜索框。
      e.stopImmediatePropagation();
      e.preventDefault();
      return;
    }
  });
}
function onKeyDown(e) {
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  if (e.key === "Delete" || e.key === "Backspace") {
    if (document.getElementById("hxd-backdrop-md-editor")) return;
    const sel = getSelectedGroups(); if (!sel.length) return;
    // 官方选中了真实节点时，背板一并删除但不截断 Delete，让节点照常被删
    if (getSelectedNodes().length) {
      for (const g of sel) deleteGroup(g);
      return;
    }
    e.preventDefault(); e.stopImmediatePropagation(); for (const g of sel) deleteGroup(g);
  }
}

/* ----- 选中节点（官方同款，兼容 Vector2）----- */
function toNodeArray(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.slice();
  if (typeof v[Symbol.iterator] === "function") return Array.from(v);
  if (typeof v.values === "function") return Array.from(v.values());
  if (typeof v === "object") return Object.values(v);
  return [];
}
function isLGraphNode(n) {
  if (!n || typeof n !== "object") return false;
  try { const L = window.LiteGraph || {}; if (L.LGraphNode && n instanceof L.LGraphNode) return true; } catch (_e) {}
  return n.id != null && hasXY(n.pos) && typeof n.type === "string";
}
function getSelectedNodes() {
  const c = activeCanvas();
  let active = null; try { active = window.LiteGraph?.LGraphCanvas?.active_canvas; } catch (_e) {}
  const canvases = [c, active].filter(Boolean), seen = new Set(), out = [];
  for (const cv of canvases) {
    const containers = [cv?.selectedItems, cv?.selectionView?.items, cv?.selectionView?.selectedNodes, cv?.selectedNodes, cv?.selected_nodes];
    for (const cont of containers) {
      let arr = []; try { arr = toNodeArray(cont); } catch (_e) {}
      for (const raw of arr) {
        const n = raw?.node && isLGraphNode(raw.node) ? raw.node : raw;
        if (!isLGraphNode(n) || n.flags?.removed || seen.has(n.id)) continue;
        seen.add(n.id); out.push(n);
      }
    }
  }
  return out;
}

/* ----- 运行指示监听 ----- */
let _execInstalled = false;
function installExecListeners() {
  if (_execInstalled || !api?.addEventListener) return;
  const clear = () => { _runningNodeId = null; _progress = null; repaint(); };
  api.addEventListener("executing", (e) => {
    const d = e?.detail;
    _runningNodeId = d && typeof d === "object" ? d.node : d;
    if (_runningNodeId == null) _progress = null;
    foldTimerOnExecuting(_runningNodeId, performance.now());
    repaint();
  });
  api.addEventListener("progress", (e) => { const d = (e?.detail) || {}; _progress = { value: Number(d.value) || 0, max: Number(d.max) || 0 }; repaint(); });
  api.addEventListener("execution_start", () => { clear(); foldTimerStopAll(performance.now()); });
  ["execution_success", "execution_error", "execution_interrupted"].forEach((ev) => api.addEventListener(ev, () => {
    clear(); foldTimerStopAll(performance.now());
  }));
  // 100ms 心跳刷新折叠栏时钟，仅跑表时标脏重绘，空闲零开销
  setInterval(foldTimerTick, FOLD_CLOCK_TICK_MS);
  _execInstalled = true;
}
function isVueNodes() { try { return !!document.querySelector("[data-node-id]"); } catch (_e) { return false; } }
window.__hxdIsVue = isVueNodes;

/* ----- 右键菜单项 ----- */
function groupMenuItems(over, canvas) {
  if (!over) return [];
  return [
    { content: `🔤 字号增大（当前 ${gFontSize(over)}）`, callback: () => adjustFontSize(over, +2) },
    { content: `🔤 字号减小（当前 ${gFontSize(over)}）`, callback: () => adjustFontSize(over, -2) },
    { content: "✎ 编辑背板 Markdown（双击同效）", callback: () => openMdEditor(over) },
    { content: "✎ 编辑背板标题", callback: () => editTitle(over) },
    { content: "文字对齐（左/中/右切换）", callback: () => cycleAlign(over) },
    { content: "文字样式（普通/描边/底色）", callback: () => cycleTextStyle(over) },
    { content: "编辑徽章 / 编号标签", callback: () => { editBadge(over); editLabel(over); } },
    null,
    { content: over.folded ? "展开背板" : "折叠背板", callback: () => toggleFold(over) },
    { content: over.showLinks === false ? "折叠时显示连线" : "折叠时隐藏连线", callback: () => { over.showLinks = (over.showLinks === false); invalidateHidden(); markChanged(); } },
    { content: "框内节点 Bypass", callback: () => toggleMode(over, 4) },
    { content: "框内节点 Mute", callback: () => toggleMode(over, 2) },
    { content: "选中框内节点", callback: () => { const ns = groupMemberNodes(over); if (ns.length) app.canvas?.selectNodes?.(ns); } },
    null,
    { content: over.pinned ? "解锁背板" : "锁定背板", callback: () => { if (over.pinned) delete over.pinned; else over.pinned = true; markChanged(); } },
    { content: "复制背板", callback: () => { const c = JSON.parse(JSON.stringify(over)); c.id = newId(); c.x += 40; c.y += 40; delete c.foldNodes; delete c.foldGroups; c.folded = false; ensureGroups().push(c); selectGroup(c); markChanged(); } },
    { content: "删除背板", callback: () => deleteGroup(over) },
  ];
}

/* ----- 扩展注册 ----- */
app.registerExtension({
  name: "HXD.Backdrop",
  // Ctrl+G：走 ComfyUI 命令 + 快捷键注册（可在设置里重绑、冲突可见），同时保留
  // window capture 兜底抢占（防止落到官方 Group selected nodes）。
  // 不注册 keybindings：Pixaroma 与官方都占用 g，注册会报 "Keybinding on g already exists"。
  // Ctrl+G 完全由下面的 window capture 兜底抢占（已验证可靠）。
  commands: [{
    id: "HXD.Backdrop.GroupSelected",
    label: "HXD Backdrop: 框选节点生成背板",
    function: () => { const sel = getSelectedNodes(); if (sel.length) addGroup(null, sel); else addGroup(viewportCenterWorld(), null); },
  }],
  getNodeMenuItems() { return [null, { content: "🗂️ 添加 H_Backdrop (G)", callback: () => addGroup(null, getSelectedNodes()) }]; },
  getCanvasMenuItems(canvas) {
    const gm = canvas?.graph_mouse || app.canvas?.graph_mouse;
    const p = gm ? [gm[0], gm[1]] : null;
    const over = p ? groupAt(p) : null;
    const items = [null, { content: "🗂️ 添加 H_Backdrop", callback: () => addGroup(p, getSelectedNodes()) }];
    if (over) items.push(...groupMenuItems(over, canvas));
    return items;
  },
  // 工厂节点：拖出来后建一个背板 Group（在节点位置/框住当前选中），随即自删。
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (!NODE_NAMES.includes(nodeData.name)) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      const node = this;
      const selected = getSelectedNodes();
      setTimeout(() => {
        let pos = [80, 80];
        try { if (hasXY(node.pos)) pos = [node.pos[0], node.pos[1]]; } catch (_e) {}
        try { addGroup(pos, selected.length ? selected : null); console.log("[HXD Backdrop] 工厂已生成背板"); }
        catch (err) { console.warn("[HXD Backdrop] 工厂生成背板失败", err); }
        finally { try { app.graph?.remove?.(node); } catch (err) { console.warn("[HXD Backdrop] 工厂节点删除失败", err); } }
      }, 0);
      return result;
    };
  },
});

/* ----- Ctrl+G 兜底：capture 无条件抢占（命令注册表之外的保险）----- */
function onBackdropKey(e) {
  try {
    if (!(e.ctrlKey || e.metaKey) || (e.key || "").toLowerCase() !== "g") return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const sel = getSelectedNodes();
    addGroup(sel.length ? null : viewportCenterWorld(), sel.length ? sel : null);
  } catch (err) { console.warn("[HXD Backdrop] Ctrl+G 失败", err); }
}
function installKeyHook() {
  if (window._hxdBackdropKeyHooked) return;
  window._hxdBackdropKeyHooked = true;
  window.addEventListener("keydown", onBackdropKey, true);
  document.addEventListener("keydown", onBackdropKey, true);
}
installKeyHook();

/* ----- 与 Line up / Snap into line 对齐工具的桥接 ----- */
function moveGroupTo(g, x, y) {
  if (!g || g.pinned) return false;
  const dx = x - g.x, dy = y - g.y;
  if (!dx && !dy) return false;
  // 先按旧位置快照成员与子背板，再平移；否则先改 g.x/g.y 会让左/上边缘的成员漏判
  const members = new Map(), subs = new Set();
  const selected = backdropBridge.selected();
  const collect = (g0) => {
    for (const n of groupMemberNodes(g0)) members.set(String(n.id), n);
    for (const ng of containedGroups(g0)) {
      if (subs.has(ng)) continue;
      subs.add(ng);
      if (!selected.includes(ng)) collect(ng);
    }
  };
  collect(g);
  g.x = x; g.y = y;
  for (const n of members.values()) {
    n.pos[0] += dx; n.pos[1] += dy;
    if ("x" in n.pos) { n.pos.x += dx; n.pos.y += dy; }
  }
  // 同时被显式选中的嵌套背板自己也是对齐单元，不再带动以免重复平移
  for (const ng of subs) if (!selected.includes(ng)) { ng.x += dx; ng.y += dy; }
  repaint();
  return true;
}
function resizeGroupTo(g, w, h) {
  if (!g || g.pinned) return false;
  const nw = Math.max(MIN_W, w), nh = Math.max(g.folded ? headerH(g) : MIN_H, h);
  if (nw === g.w && nh === g.h) return false;
  g.w = nw; g.h = nh;
  repaint();
  return true;
}
function applyGroupResize(g, rect) {
  if (!g || g.pinned || !rect) return false;
  const x = rect.x, y = rect.y;
  const w = Math.max(MIN_W, rect.w), h = Math.max(g.folded ? headerH(g) : MIN_H, rect.h);
  if (x === g.x && y === g.y && w === g.w && h === g.h) return false;
  g.x = x; g.y = y; g.w = w; g.h = h;
  repaint();
  return true;
}
function installAlignBridge() {
  backdropBridge.install({
    isBackdrop: (item) => ensureGroups().includes(item),
    all: () => orderedGroups(),
    selected: () => getSelectedGroups(),
    rectOf: (g) => (g ? { x: g.x, y: g.y, w: g.w, h: g.h } : null),
    membersOf: (g) => groupMemberNodes(g),
    childrenOf: (g) => containedGroups(g),
    isPinned: (g) => !!g?.pinned,
    minSize: (g) => ({ w: MIN_W, h: g?.folded ? headerH(g) : MIN_H }),
    moveTo: moveGroupTo,
    resizeTo: resizeGroupTo,
    applyResize: applyGroupResize,
    activeResize: () => (_drag && _drag.mode === "resize" ? { g: _drag.g, corner: _drag.corner } : null),
    markChanged,
  });
}

/* ----- boot：模块加载即执行（不依赖 setup）----- */
function bootBackdrop() {
  console.log("[HXD Backdrop] READY");
  installDraw(); installPersistence(); installCopyPaste(); installFoldHooks(); installExecListeners(); installAlignBridge();
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("pointermove", onHover, false);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onUp, true);
  window.addEventListener("dblclick", onDblClick, true);
  // capture 阶段拦截 litegraph:canvas 的双击子事件，早于 Vue 的 document 冒泡监听器，避免弹节点搜索框。
  document.addEventListener("litegraph:canvas", onLitegraphDoubleClick, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", () => { if (_drag) { _drag = null; stopWin(); } });
  // 兜底：残留的工厂节点自动转成背板
  setTimeout(() => {
    try {
      const leftovers = (app.graph?._nodes || []).filter((n) => NODE_NAMES.includes(n?.type) && hasXY(n?.pos));
      for (const n of leftovers) {
        let state = null;
        try { const raw = (n.widgets_values || []).find((v) => typeof v === "string" && v.trim().startsWith("{")); if (raw) state = JSON.parse(raw); } catch (_e) {}
        try { const g = addGroup([n.pos[0], n.pos[1]], null); if (state) Object.assign(g, state); } catch (err) { console.warn("[HXD Backdrop] 残留转换失败", err); }
        try { app.graph?.remove?.(n); } catch (_e) {}
      }
      if (leftovers.length) console.log(`[HXD Backdrop] 已自动转换 ${leftovers.length} 个残留工厂节点`);
    } catch (_e) {}
  }, 400);
  // 周期自愈：canvas 被重建 / 节点迟到挂载时重装修复
  setInterval(() => { try { installDraw(); updateFoldNodeHideCSS(); } catch (_e) {} }, 700);
}
if (app?.graph) bootBackdrop();
else { let n = 0; const t = setInterval(() => { if (app?.graph || ++n > 100) { clearInterval(t); if (app?.graph) bootBackdrop(); } }, 50); }
