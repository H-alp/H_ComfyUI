// HXD Subgraph Float —— 子图节点右下角「+」号，点击弹出叠在主画布之上的浮动编辑面板
//
// 【设计】主画布完全不动，底下继续显示正式工作流与原有 Vue 节点外观；浮窗是叠层，
// 内部用第二个 LGraphCanvas 实例（直接复用 app.canvas.constructor）加载 node.subgraph。
// Vue 节点模式下 LiteGraph 会跳过 canvas 节点绘制与指针交互，因此只对这一个浮窗
// 实例的绘制与事件处理做同步作用域的 vueNodesMode=false 包裹（调用完立即还原），
// 主画布与 Vue DOM 层全程不受影响；浮窗内是完整可编辑的经典节点流（拖节点、
// 连/改连线、改参数 widget、滚轮缩放），改动直接写进子图定义随工作流保存。
// 浮窗按子图节点位置摆放，并随节点拖动 / 画布平移缩放严格 1:1 跟随。
// 经典 Canvas 渲染器下退化为标题栏「+」按钮；Vue 节点模式为右下角角标。
import { app } from "../../scripts/app.js";

const STYLE_ID = "hxd-subgraph-float-style";
const BTN_CLASS = "hxd-sf-plus";
const SHELL_ID = "hxd-sf-shell";
const HEADER_H = 34;
const DEF_W = 960, DEF_H = 620, MIN_W = 420, MIN_H = 300;
const GAP = 18;

let _state = null;   // 当前浮窗状态

// 强调色与 RunTimer 一致：取 ComfyUI 系统默认蓝 var(--primary)，解析失败兜底 #0b8ce9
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

function injectCSS() {
  if (document.getElementById(STYLE_ID)) return;
  const blue = systemAccent();
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
:root{--hxd-sf-blue:${blue};}
/* 隐藏官方底部进入按钮，由右下角 + 号接管；官方 footer 容器一并收起 */
.lg-node > .isolate:has(> [data-testid="subgraph-enter-button"]){display:none !important;}
.lg-node [data-testid="subgraph-enter-button"]{display:none !important;}
.lg-node .${BTN_CLASS}{
  position:absolute !important;
  right:-10px !important;
  bottom:-10px !important;
  width:24px !important;
  height:24px !important;
  padding:0 !important;
  margin:0 !important;
  border:1px solid var(--hxd-sf-blue) !important;
  border-radius:6px !important;
  background:var(--hxd-sf-blue) !important;
  color:#fff !important;
  font:700 17px/22px 'Segoe UI', system-ui, sans-serif !important;
  text-align:center !important;
  cursor:pointer !important;
  box-shadow:0 2px 6px rgba(0,0,0,.45) !important;
  z-index:35 !important;
  user-select:none !important;
}
.lg-node .${BTN_CLASS}:hover{filter:brightness(1.14) !important;}
.lg-node .${BTN_CLASS}.hxd-sf-plus-active{
  background:var(--hxd-sf-blue) !important;
  color:#fff !important;
  box-shadow:0 0 0 2px rgba(255,255,255,.28),0 2px 8px rgba(0,0,0,.5) !important;
}
#${SHELL_ID}{
  position:fixed;
  z-index:60;
  display:flex;flex-direction:column;
  background:#1e1e22;
  border:1px solid var(--hxd-sf-blue);
  border-radius:8px;
  box-shadow:0 14px 44px rgba(0,0,0,.68);
  overflow:hidden;
}
#${SHELL_ID} .hxd-sf-head{
  flex:0 0 ${HEADER_H}px;height:${HEADER_H}px;
  display:flex;align-items:center;gap:8px;
  padding:0 10px;box-sizing:border-box;
  background:#23252a;border-bottom:1px solid rgba(255,255,255,.1);
  color:#e8ecf2;font:600 12px 'Segoe UI', system-ui, sans-serif;
  cursor:move;user-select:none;
}
#${SHELL_ID} .hxd-sf-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;}
#${SHELL_ID} .hxd-sf-btn{
  border:1px solid rgba(255,255,255,.22);border-radius:4px;
  background:rgba(255,255,255,.08);color:#e8ecf2;
  font:500 11px 'Segoe UI', system-ui, sans-serif;
  padding:3px 8px;cursor:pointer;
}
#${SHELL_ID} .hxd-sf-btn:hover{background:rgba(255,255,255,.18);}
#${SHELL_ID} .hxd-sf-canvas-wrap{position:relative;flex:1;min-height:0;}
#${SHELL_ID} .hxd-sf-canvas{display:block;width:100%;height:100%;}
#${SHELL_ID} .hxd-sf-grip{
  position:absolute;right:0;bottom:0;width:18px;height:18px;
  z-index:2;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,var(--hxd-sf-blue) 50%,var(--hxd-sf-blue) 62%,transparent 62%,transparent 74%,var(--hxd-sf-blue) 74%,var(--hxd-sf-blue) 86%,transparent 86%);
}
`;
  document.head.appendChild(style);
}

// Vue 节点 data-node-id 是 locatorId（如 root:12），取末段匹配当前画布节点 id
function findNodeByDomId(domId) {
  const graph = app.canvas?.graph;
  const nodes = graph?._nodes || [];
  const tail = String(domId || "").split(":").pop();
  return nodes.find((n) => String(n.id) === tail) || null;
}

// 同步作用域内临时关闭 Vue 节点模式：只影响当前浮窗的一次绘制/一次事件处理，
// JS 单线程保证主画布 rAF 与 Vue DOM 层全程看不到 false，主画布外观完全不变。
function withClassic(fn) {
  const lg = globalThis.__COMFY_LITEGRAPH_INSTANCE__;
  if (!lg || !lg.vueNodesMode) return fn();
  lg.vueNodesMode = false;
  try { return fn(); } finally { lg.vueNodesMode = true; }
}

// 给浮窗画布实例局部打补丁：绘制与指针/键盘事件走经典渲染，再重绑事件使回调指向包装方法
function patchFloatCanvas(c) {
  const methods = [
    "draw", "drawFrontCanvas", "drawBackCanvas",
    "processMouseDown", "processMouseMove", "processMouseUp",
    "processMouseOut", "processMouseCancel", "processMouseWheel",
    "processDoubleClick", "processKey",
  ];
  for (const k of methods) {
    if (typeof c[k] !== "function") continue;
    const orig = c[k].bind(c);
    c[k] = (...args) => withClassic(() => orig(...args));
  }
  try { c.unbindEvents?.(); } catch (_e) {}
  try { c.bindEvents?.(); } catch (_e) {}
}

// 子图节点在主画布上的屏幕矩形
// 严格对齐官方 DragAndScale.toCanvasContext / Vue TransformPane：screen = (canvas + offset) * scale
function anchorRect(node, domDelta) {
  const ds = app.canvas?.ds;
  if (!node || !node.pos || !ds) return null;
  const sc = ds.scale || 1;
  const ox = ds.offset?.[0] || 0, oy = ds.offset?.[1] || 0;
  const cr = app.canvas?.canvas?.getBoundingClientRect?.();
  const bx = cr?.left || 0, by = cr?.top || 0;
  const w = node.size?.[0] ?? 220, h = node.size?.[1] ?? 100;
  const r = {
    left: (node.pos[0] + ox) * sc + bx,
    top: (node.pos[1] + oy) * sc + by,
    right: (node.pos[0] + w + ox) * sc + bx,
    bottom: (node.pos[1] + h + oy) * sc + by,
  };
  if (domDelta) {
    // domDelta 是打开瞬间量得的屏幕像素差，随当前缩放比例等比缩放
    const k = sc / (domDelta.scale || 1);
    r.left += domDelta.dx * k; r.right += (domDelta.dx + domDelta.dw) * k;
    r.top += domDelta.dy * k; r.bottom += (domDelta.dy + domDelta.dh) * k;
  }
  return r;
}

// 浮窗默认放在子图节点右侧，右侧明显不足且左侧更宽时才翻到左侧；侧别打开时定下，不随平移跳变
function followBase(s) {
  const r = anchorRect(s.node, s.domDelta);
  if (!r) return null;
  return {
    x: s.follow.side === "right" ? r.right + GAP : r.left - s.w - GAP,
    y: r.top,
    r,
  };
}

function chooseSide(r, w) {
  const rightSpace = window.innerWidth - (r.right + GAP) - 8;
  const leftSpace = r.left - GAP - 8;
  if (rightSpace >= w) return "right";
  if (leftSpace >= w) return "left";
  return rightSpace >= leftSpace ? "right" : "left";
}

function placeBeside() {
  const s = _state;
  if (!s) return;
  const b = followBase(s);
  if (!b) return;
  // 只做软约束：保证浮窗至少露出 100px 宽和标题栏，其余位置完全由子图节点锚定
  const x = Math.max(100 - s.w, Math.min(window.innerWidth - 100, b.x + s.follow.dx));
  const y = Math.max(8, Math.min(window.innerHeight - HEADER_H - 8, b.y + s.follow.dy));
  const changed = x !== s.x || y !== s.y;
  s.x = x; s.y = y;
  if (changed) layoutFloat();
}

// 切换工作流 / 进出子图后，浮窗锚定的节点已不属于当前图，必须立即收起
function inGraph(g, node) {
  if (!g) return false;
  if (node.graph && node.graph !== g) return false;
  return (g._nodes || []).includes(node);
}
function isNodeInCurrentGraph(node) {
  if (!node) return false;
  return inGraph(app.graph, node) && inGraph(app.canvas?.graph, node);
}
function closeIfStale() {
  if (_state && !isNodeInCurrentGraph(_state.node)) closeFloat();
}

function startFollow() {
  const tick = () => {
    if (!_state) return;
    closeIfStale();
    if (!_state) return;
    placeBeside();
    if (_state) _state.followRaf = requestAnimationFrame(tick);
  };
  _state.followRaf = requestAnimationFrame(tick);
}

// 首次打开时把子图内部节点缩放居中到浮窗可视区
function fitSubgraph(canvasEl, floatCanvas, subgraph) {
  const nodes = subgraph?.nodes || [];
  if (!nodes.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const x = n.pos?.[0] ?? 0, y = n.pos?.[1] ?? 0;
    const w = n.size?.[0] ?? 160, h = n.size?.[1] ?? 80;
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
  }
  const vw = canvasEl.clientWidth || 800, vh = canvasEl.clientHeight || 500;
  const pad = 40, bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const scale = Math.max(0.15, Math.min(1, (vw - pad * 2) / bw, (vh - pad * 2) / bh));
  floatCanvas.ds.scale = scale;
  floatCanvas.ds.offset[0] = (vw - bw * scale) / 2 - minX * scale;
  floatCanvas.ds.offset[1] = (vh - bh * scale) / 2 - minY * scale;
  floatCanvas.setDirty(true, true);
}

// 角标开关状态：打开时 +→−，关闭时还原 +
function setPlusState(domEl, active) {
  const btn = domEl?.querySelector?.(`.${BTN_CLASS}`);
  if (!btn) return;
  btn.textContent = active ? "−" : "+";
  btn.title = active ? "关闭子图浮窗" : "浮动打开子图（可编辑连线与参数）";
  btn.classList.toggle("hxd-sf-plus-active", !!active);
}

function attachPlusButtons() {
  if (_state) return; // 浮窗打开期间不重复挂
  const nodes = document.querySelectorAll(".lg-node");
  for (const el of nodes) {
    if (!el.querySelector('[data-testid="subgraph-enter-button"]')) continue;
    if (!el.dataset.nodeId || el.querySelector(`.${BTN_CLASS}`)) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = BTN_CLASS;
    btn.textContent = "+";
    btn.title = "浮动打开子图（可编辑连线与参数）";
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      const node = findNodeByDomId(el.dataset.nodeId);
      if (!node?.subgraph) return;
      if (_state?.node === node) closeFloat(); // 点 − 关闭当前浮窗
      else openFloat(node, el);
    });
    el.appendChild(btn);
  }
}

function layoutFloat() {
  if (!_state) return;
  const { shell, x, y, w, h } = _state;
  if (shell.style.left !== `${x}px`) shell.style.left = `${x}px`;
  if (shell.style.top !== `${y}px`) shell.style.top = `${y}px`;
  if (shell.style.width !== `${w}px`) shell.style.width = `${w}px`;
  if (shell.style.height !== `${h}px`) shell.style.height = `${h}px`;
}

function startDrag(e, mode) {
  if (!_state || e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const s = _state;
  const ox = e.clientX, oy = e.clientY;
  const sx = s.x, sy = s.y, sw = s.w, sh = s.h;
  const onMove = (ev) => {
    if (!_state) return;
    if (mode === "move") {
      const nx = sx + ev.clientX - ox;
      const ny = sy + ev.clientY - oy;
      const b = followBase(s);
      if (b) {
        s.follow.dx = nx - b.x;
        s.follow.dy = ny - b.y;
        placeBeside();
      } else {
        s.x = Math.max(0, Math.min(window.innerWidth - 80, nx));
        s.y = Math.max(0, Math.min(window.innerHeight - HEADER_H - 20, ny));
        layoutFloat();
      }
    } else {
      s.w = Math.max(MIN_W, Math.min(window.innerWidth - s.x, sw + ev.clientX - ox));
      s.h = Math.max(MIN_H, Math.min(window.innerHeight - s.y, sh + ev.clientY - oy));
      layoutFloat();
      placeBeside();
    }
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
  };
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
}

function closeFloat() {
  if (!_state) return;
  const s = _state;
  _state = null;
  try { if (s.followRaf) cancelAnimationFrame(s.followRaf); } catch (_e) {}
  try { s.resizeObserver?.disconnect(); } catch (_e) {}
  try { s.floatCanvas?.stopRendering(); } catch (_e) {}
  try { s.floatCanvas?.unbindEvents?.(); } catch (_e) {}
  try {
    if (s.floatCanvas && s.subgraph.detachCanvas) s.subgraph.detachCanvas(s.floatCanvas);
    if ("primaryCanvas" in s.subgraph) s.subgraph.primaryCanvas = s.prevPrimary;
  } catch (err) { console.warn("[HXD SubgraphFloat] 解绑子图画布失败", err); }
  setPlusState(s.domEl, false);
  s.shell.remove();
}

function openFloat(node, domEl) {
  const subgraph = node?.subgraph;
  const CanvasCtor = app.canvas?.constructor;
  if (!subgraph || typeof CanvasCtor !== "function") {
    console.warn("[HXD SubgraphFloat] 缺少子图定义或画布类");
    return;
  }
  if (_state) closeFloat();

  // 隐藏 Vue DOM 层前先量一次真实节点框，与 ds 换算结果作差，之后跟随仍以真实框为准
  let domDelta = null;
  const dsRect = anchorRect(node);
  if (domEl?.isConnected && dsRect && typeof domEl.getBoundingClientRect === "function") {
    const dr = domEl.getBoundingClientRect();
    domDelta = {
      dx: dr.left - dsRect.left,
      dy: dr.top - dsRect.top,
      dw: (dr.right - dr.left) - (dsRect.right - dsRect.left),
      dh: (dr.bottom - dr.top) - (dsRect.bottom - dsRect.top),
      scale: app.canvas?.ds?.scale || 1,
    };
  }
  const r0 = anchorRect(node, domDelta);
  const side = r0 ? chooseSide(r0, DEF_W) : "right";
  const availW = r0
    ? (side === "right" ? window.innerWidth - (r0.right + GAP) - 8 : r0.left - GAP - 8)
    : window.innerWidth - 80;
  const availH = r0 ? window.innerHeight - r0.top - 8 : window.innerHeight - 80;
  const w = Math.min(DEF_W, Math.max(MIN_W, Math.min(window.innerWidth - 80, availW)));
  const h = Math.min(DEF_H, Math.max(MIN_H, Math.min(window.innerHeight - 80, availH)));
  const follow = { side, dx: 0, dy: 0 };

  const shell = document.createElement("div");
  shell.id = SHELL_ID;
  const head = document.createElement("div");
  head.className = "hxd-sf-head";
  const title = document.createElement("span");
  title.className = "hxd-sf-title";
  title.textContent = `子图 · ${node.title || subgraph.name || "Subgraph"}`;
  const fullBtn = document.createElement("button");
  fullBtn.type = "button";
  fullBtn.className = "hxd-sf-btn";
  fullBtn.textContent = "全画布编辑";
  fullBtn.title = "进入官方子图编辑模式，使用完整画布";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "hxd-sf-btn";
  closeBtn.textContent = "×";
  closeBtn.title = "关闭浮窗";
  head.append(title, fullBtn, closeBtn);
  const wrap = document.createElement("div");
  wrap.className = "hxd-sf-canvas-wrap";
  const canvasEl = document.createElement("canvas");
  canvasEl.className = "hxd-sf-canvas";
  wrap.appendChild(canvasEl);
  const grip = document.createElement("div");
  grip.className = "hxd-sf-grip";
  shell.append(head, wrap, grip);
  document.body.appendChild(shell);

  _state = {
    node, domEl, domDelta, subgraph, shell, x: 0, y: 0, w, h, follow,
    canvasEl, floatCanvas: null, resizeObserver: null, followRaf: 0,
  };
  placeBeside();
  setPlusState(domEl, true);
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".hxd-sf-btn")) return;
    startDrag(e, "move");
  });
  grip.addEventListener("pointerdown", (e) => startDrag(e, "resize"));
  fullBtn.addEventListener("click", () => {
    const sg = _state?.subgraph, nd = _state?.node;
    closeFloat();
    if (sg && app.canvas?.openSubgraph) app.canvas.openSubgraph(sg, nd);
  });
  closeBtn.addEventListener("click", () => closeFloat());

  // 第二画布实例：自带事件绑定与 rAF 渲染，直接编辑子图定义，主画布保持显示正式工作流
  const prevPrimary = subgraph.primaryCanvas;
  let floatCanvas;
  try {
    floatCanvas = new CanvasCtor(canvasEl, subgraph, {});
  } catch (err) {
    console.warn("[HXD SubgraphFloat] 创建子图画布失败", err);
    closeFloat();
    return;
  }
  _state.floatCanvas = floatCanvas;
  _state.prevPrimary = prevPrimary;
  patchFloatCanvas(floatCanvas);
  floatCanvas.resize();
  floatCanvas.draw?.(true, true); // 让节点先 arrange 出真实尺寸再 fit
  fitSubgraph(canvasEl, floatCanvas, subgraph);
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      try { floatCanvas.resize(); floatCanvas.setDirty(true, true); } catch (_e) {}
    });
    ro.observe(wrap);
    _state.resizeObserver = ro;
  }
  startFollow();
}

app.registerExtension({
  name: "HXD.SubgraphFloat",
  // 打开其他工作流 / 新建空白图前先收起浮窗，避免旧图的浮窗残留到新工作流上
  beforeLoadGraph() { closeFloat(); },
  async setup() {
    injectCSS();
    app.api?.addEventListener?.("graphChanged", closeIfStale);
    if (!window.__hxdSubgraphFloatTimer) {
      window.__hxdSubgraphFloatTimer = setInterval(() => {
        try { attachPlusButtons(); } catch (err) { console.warn("[HXD SubgraphFloat] 挂载 + 号失败", err); }
      }, 400);
    }
  },
  // 经典 Canvas 渲染器兜底：无 DOM 节点可挂角标，退化为标题栏「+」按钮
  nodeCreated(node) {
    if (!node?.isSubgraphNode?.() || typeof node.addTitleButton !== "function") return;
    node.addTitleButton({ name: "hxd_float_subgraph", text: "+", xOffset: -10, fontSize: 16 });
    const prev = node.onTitleButtonClick?.bind(node);
    node.onTitleButtonClick = (button, canvas) => {
      if (button?.name === "hxd_float_subgraph") {
        if (_state?.node === node) closeFloat();
        else openFloat(node);
        return;
      }
      if (prev) return prev(button, canvas);
    };
  },
});
