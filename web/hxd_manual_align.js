// H_ManualAlign —— 逐图翻页手动打点，两两配对建 view graph（十字准星 + 放大镜）。
// 图源只被动接收：image_1..image_50 逐图输入由后端逐帧存成固定名 temp 图，画板翻页读取，
// 绝不 POST /prompt 去重跑上游链。
// 打点状态存 node.properties，hidden PointsState 在 graphToPrompt 时注入。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
  watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261227a";
import {
  CLASS, HIDDEN_INPUT, MAX_PAIRS,
  readStack, writeStack, injectedStackState, ensureEdgeWithPair,
  fitScale, imageToScreen, screenToImage, zoomAt, resetView, clientToCanvas,
  hitTestPoint, nudgePoint, lensPlacement, lensFocus,
} from "./hxd_shared/manual_align.mjs";

const W = "hxdManualAlignState";
const REF_COLOR = "#489cff";
const TGT_COLOR = "#48dcb4";
const CLICK_PX = 4;
const NUDGE = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
// 只让最近交互的画板响应方向键，避免多个 ManualAlign 节点互相抢按键。
// 注意：不要在任意画板外的 pointerdown 就清空 activeEditor —— 打完点后用户常会
// 点一下别处（平移视图/看列表），一旦清空方向键就全部失效。清空时机收敛到本
// 模块焦点真正转移时（见 isActive 与生效按键后的主动认领）。
let activeEditor = null;

/** 判断该编辑器当前是否应响应方向键：显式认领优先，其次光标悬停在本画板内。 */
function isActive(state) {
  if (state.disposed || state.sel < 0) return false;
  if (activeEditor === state) return true;
  // 光标悬停在任一画板内即视为活跃：打点后手指常停在图上，按方向键微调最自然。
  if (state.panes.some((p) => p.hoverInside)) {
    activeEditor = state;
    return true;
  }
  return false;
}

let cssInjected = false;
function injectCSS() {
  if (cssInjected) return;
  cssInjected = true;
  const el = document.createElement("style");
  el.textContent = `
.hxd-ma{display:flex;flex-direction:column;gap:6px;font:12px system-ui,sans-serif;color:#d6d6dc;min-height:400px}
.hxd-ma-bar{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.hxd-ma-bar button{background:#2b2d34;color:#dedee6;border:1px solid #444852;border-radius:5px;padding:3px 8px;cursor:pointer;font:11px system-ui,sans-serif}
.hxd-ma-bar button:hover{background:#3a3d47}
.hxd-ma-bar .hxd-ma-status{margin-left:auto;color:#9aa0ad;font-size:11px}
.hxd-ma-panes{display:flex;gap:8px;flex:1;min-height:280px}
.hxd-ma-pane{flex:1;display:flex;flex-direction:column;min-width:0;border:1px solid #3a3d46;border-radius:6px;overflow:hidden;background:#1d1f24}
.hxd-ma-pane.ref{border-color:#315b8c}
.hxd-ma-pane.tgt{border-color:#2b6f60}
.hxd-ma-label{padding:3px 7px;font-size:11px;background:#24262d;color:#c8ccd6}
.hxd-ma-viewport{position:relative;flex:1 1 0px;width:100%;min-height:220px;box-sizing:border-box;overflow:hidden}
.hxd-ma-viewport canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:crosshair}
.hxd-ma-hint{padding:2px 7px;font-size:10px;color:#888e9b;background:#24262d}
.hxd-ma-list{max-height:104px;overflow:auto;border:1px solid #3a3d46;border-radius:5px;background:#202228}
.hxd-ma-row{display:flex;align-items:center;gap:6px;padding:2px 6px;border-bottom:1px solid #2c2f37;font-size:11px}
.hxd-ma-row:last-child{border-bottom:0}
.hxd-ma-row .hxd-ma-n{width:18px;text-align:center;color:#f0c674}
.hxd-ma-row .hxd-ma-xy{color:#aeb4c0;font-variant-numeric:tabular-nums}
.hxd-ma-row.suspect{background:#3a2024}
.hxd-ma-row.suspect .hxd-ma-n,.hxd-ma-row.suspect .hxd-ma-xy{color:#ff6b6b;font-weight:600}
.hxd-ma-row.auto .hxd-ma-n,.hxd-ma-row.auto .hxd-ma-xy{color:#b98cff}
.hxd-ma-row button{margin-left:auto;background:#333640;color:#ddd;border:0;border-radius:4px;cursor:pointer;font-size:10px;padding:1px 6px}
.hxd-ma-empty{padding:6px;color:#7f8592;font-size:11px}
.hxd-ma-framebar{display:flex;align-items:center;gap:4px;padding:3px 7px;background:#20232a;border-bottom:1px solid #343842;font-size:11px}
.hxd-ma-framebar .hxd-ma-fbtn{width:22px;height:20px;line-height:18px;text-align:center;padding:0}
.hxd-ma-framebar .hxd-ma-fnum{min-width:52px;text-align:center;color:#f0c674;font-variant-numeric:tabular-nums}
.hxd-ma-framebar .hxd-ma-ftotal{color:#8a909c}
.hxd-ma-edgelist{max-height:96px;overflow:auto;border:1px solid #3a3d46;border-radius:5px;background:#202228}
.hxd-ma-edge{display:flex;align-items:center;gap:6px;padding:2px 6px;border-bottom:1px solid #2c2f37;font-size:11px;cursor:pointer}
.hxd-ma-edge:last-child{border-bottom:0}
.hxd-ma-edge.sel{background:#2a3a4d}
.hxd-ma-edge .hxd-ma-elabel{color:#48dcb4}
.hxd-ma-edge .hxd-ma-ecount{color:#8a909c}
.hxd-ma-edge button{margin-left:auto;background:#333640;color:#ddd;border:0;border-radius:4px;cursor:pointer;font-size:10px;padding:1px 6px}
`;
  document.head.appendChild(el);
}

function button(label, title) {
  const b = document.createElement("button");
  b.textContent = label;
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("pointerdown", (e) => e.stopPropagation());
  return b;
}

function createEditor(node) {
  if (node[W] && !node[W].disposed) return node[W];
  const root = document.createElement("div");
  root.className = "hxd-ma";
  const bar = document.createElement("div");
  bar.className = "hxd-ma-bar";
  const undoBtn = button("撤销", "撤销上一对（或取消待配对的点）");
  const delBtn = button("删除选中", "删除列表里选中的点对/边");
  const clearBtn = button("清空", "清空全部点对/边");
  const fitBtn = button("适应", "两块画板缩放和平移复位");
  const autoBtn = button("自动补点", "用 SIFT 自动匹配补点：以当前边已打的手打点为硬约束，RANSAC 剔除错配");
  const reloadBtn = button("重新加载", "局部重跑本链，刷新上游图像");
  const status = document.createElement("span");
  status.className = "hxd-ma-status";
  bar.append(undoBtn, delBtn, clearBtn, fitBtn, autoBtn, reloadBtn, status);

  const panesWrap = document.createElement("div");
  panesWrap.className = "hxd-ma-panes";
  const panes = [];
  for (const side of ["ref", "tgt"]) {
    const box = document.createElement("div");
    box.className = `hxd-ma-pane ${side}`;
    const label = document.createElement("div");
    label.className = "hxd-ma-label";
    label.textContent = side === "ref" ? "参考图" : "待对齐图";
    const framebar = document.createElement("div");
    framebar.className = "hxd-ma-framebar";
    const prev = button("◀", "上一帧");
    prev.className = "hxd-ma-fbtn";
    const fnum = document.createElement("span");
    fnum.className = "hxd-ma-fnum";
    fnum.textContent = "帧 1";
    const next = button("▶", "下一帧");
    next.className = "hxd-ma-fbtn";
    const ftotal = document.createElement("span");
    ftotal.className = "hxd-ma-ftotal";
    ftotal.textContent = "/ 1";
    framebar.append(prev, fnum, next, ftotal);
    framebar.style.display = "none";
    const viewport = document.createElement("div");
    viewport.className = "hxd-ma-viewport";
    const canvas = document.createElement("canvas");
    viewport.appendChild(canvas);
    const hint = document.createElement("div");
    hint.className = "hxd-ma-hint";
    hint.textContent = "滚轮放大 · 拖动平移 · 左键打点 · 方向键微调选中点(Shift×10)";
    box.append(label, framebar, viewport, hint);
    panesWrap.appendChild(box);
    panes.push({
      side, canvas, viewport, ctx: canvas.getContext("2d"), label,
      framebar, prev, next, fnum, ftotal, frame: 1,
      img: null, iw: 0, ih: 0, zoom: 1, panX: 0, panY: 0,
      mouse: null, drag: null, hoverInside: false,
    });
  }
  const list = document.createElement("div");
  list.className = "hxd-ma-list";
  const edgeList = document.createElement("div");
  edgeList.className = "hxd-ma-edgelist";
  edgeList.style.display = "none";
  root.append(bar, panesWrap, list, edgeList);

  // 1.61 addDOMWidget 必须是 4 参 (name, type, element, options)；少传 type 会把
  // options 当 DOM 元素，创建时抛异常导致 onNodeCreated 崩溃、节点点不出来。
  const domWidget = node.addDOMWidget("manualAlign", "hxd_manual_align", root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 400,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
  });
  domWidget.serialize = false;
  domWidget.computeLayoutSize = () => ({ minHeight: 400, minWidth: 1 });
  try {
    Object.defineProperty(domWidget.options, "canvasOnly", {
      configurable: true, enumerable: true,
      get() { return !window.LiteGraph?.vueNodesMode; },
    });
  } catch (_) { domWidget.options.canvasOnly = !window.LiteGraph?.vueNodesMode; }
  try {
    Object.defineProperty(domWidget, "computedDisabled", {
      configurable: true, enumerable: false, get() { return false; }, set() {},
    });
  } catch (_) { domWidget.computedDisabled = false; }

  const state = {
    node, root, widget: domWidget, panes, list, edgeList, status,
    pending: null, sel: -1, moveSide: "tgt", disposed: false, refreshSeq: 0,
    activeEdge: -1, frameImgs: [], suspects: {},
  };
  node[W] = state;
  const setStatus = (msg) => { if (!state.disposed) status.textContent = msg; };

  // stack 模式：当前活动的边（打点时由 ensureEdgeWithPair 按帧号原子建立/复用）。
  function activePairs() {
    const edges = readStack(node).edges;
    const e = edges[state.activeEdge];
    return e ? e.pairs : null;
  }

  // stack 模式帧图：后端把 batch 逐帧存成 hxd_panel_frame_<id>_<idx>.png，
  // 前端按固定名拼 URL。帧数从本节点 executed 的 hxd_manual_align_frames 读取。
  function frameUrl(idx) {
    const id = String(node?.id ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64).replace(/^_+|_+$/g, "") || "0";
    return api.apiURL(`/view?filename=${encodeURIComponent("hxd_panel_frame_" + id + "_" + idx + ".png")}&type=temp&subfolder=&rand=${Date.now()}`);
  }
  function loadFrameInto(pane, idx) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        if (!state.disposed) { pane.img = img; pane.iw = img.naturalWidth; pane.ih = img.naturalHeight; }
        resolve(true);
      };
      img.onerror = () => resolve(false);
      img.src = frameUrl(idx);
    });
  }
  function updateFrameLabels() {
    const total = Math.max(1, state.frameImgs.length);
    panes.forEach((p) => {
      p.framebar.style.display = "flex";
      p.fnum.textContent = `帧 ${p.frame}`;
      p.ftotal.textContent = `/ ${total}`;
    });
  }
  async function refreshFrameImages() {
    if (!state.frameImgs.length) return;
    const total = state.frameImgs.length;
    panes.forEach((p) => { p.frame = Math.max(1, Math.min(p.frame, total)); });
    await Promise.all(panes.map((p) => loadFrameInto(p, p.frame - 1)));
    updateFrameLabels();
    fitCanvas();
  }
  function onFrameBar(pane, delta) {
    const total = Math.max(1, state.frameImgs.length);
    const next = Math.max(1, Math.min(total, pane.frame + delta));
    if (next === pane.frame) { setStatus("已是最后一帧/第一帧"); return; }
    pane.frame = next;
    updateFrameLabels();
    // 翻页后按新的左右帧对切换活动边：有这条边就显示它的点，没有就清空，
    // 绝不能留着上一条边的点（否则"切到别帧还画着上一帧的点"）。
    syncEdgeToFrames();
    loadFrameInto(pane, next - 1).then((ok) => {
      drawAll();
      setStatus(ok ? `${pane.side === "ref" ? "左" : "右"}图画板 → 帧 ${next}${state.activeEdge >= 0 ? " · 已切到对应边" : ""}` : "该帧图未就绪，请先运行工作流");
    });
  }

  /**
   * 翻页/手动改帧号后，让"当前编辑的边"跟随左右画板的帧对。
   * 命中已存边 (a,b) 就切过去并高亮列表；没有就把 activeEdge 置 -1、
   * 清空 pending/sel，让画板不显示任何不属于当前帧对的点。
   */
  function syncEdgeToFrames() {
    const edges = readStack(node).edges;
    const a = panes[0].frame, b = panes[1].frame;
    const cur = edges[state.activeEdge];
    if (cur && cur.a === a && cur.b === b) return; // 已是这条边，保持选中态不动
    const idx = edges.findIndex((e) => e.a === a && e.b === b);
    state.activeEdge = idx; // -1 = 当前帧对还没有边
    state.sel = -1;
    state.pending = null;
    renderEdgeList(); renderList(); drawAll();
  }
  // 只认本节点的 executed，读后端回传的帧数（不动共享模块，零扩散）。
  const frameEventHandler = (event) => {
    if (state.disposed || String(event.detail?.node ?? "") !== String(node?.id ?? "")) return;
    // 后端逐边留一法诊断出的可疑点：{"1-3":[5],"3-5":[2]}，序号 1-based。
    // 画板据此把对应点标红；与 H_ImageAlign 诊断 JSON 共用同一套判定。
    const out = event.detail?.output || {};
    const susRaw = (out.hxd_manual_align_suspects || [])[0];
    if (typeof susRaw === "string") {
      try { state.suspects = JSON.parse(susRaw) || {}; } catch (_) { state.suspects = {}; }
    }
    const n = Number((out.hxd_manual_align_frames || [])[0] || 0);
    if (n > 0) {
      state.frameImgs = Array.from({ length: n }, (_, i) => i);
      refreshFrameImages();
    }
    renderList(); drawAll();
  };
  api.addEventListener("executed", frameEventHandler);
  state.offFrames = () => api.removeEventListener("executed", frameEventHandler);

  /** 当前编辑的点对数组：读活动边。 */
  function currentPairs() {
    return activePairs() || [];
  }
  /** 当前活动边的可疑点序号集合（1-based，与列表编号一致）。 */
  function suspectSet() {
    const e = readStack(node).edges[state.activeEdge];
    const key = e ? `${e.a}-${e.b}` : "";
    return new Set(state.suspects?.[key] || []);
  }
  /** 写回当前点对数组。 */
  function commitPairs(next) {
    const edges = readStack(node).edges;
    if (edges[state.activeEdge]) {
      edges[state.activeEdge].pairs = next;
      writeStack(node, edges);
      renderEdgeList();
    }
  }

  /**
   * 恢复"当前编辑的边"。点数据是持久化的（node.properties.manualAlignStack），
   * 但 activeEdge 只是内存态，载入/刷新后回到 -1，currentPairs() 便永远读到空，
   * 表现为"旧点看不见，必须重新左右各加一点才出现"。这里优先按当前两帧号匹配
   * 已存边，匹配不到就取最后编辑的一条，并把左右画板翻到该边对应的帧。
   */
  function restoreActiveEdge() {
    const edges = readStack(node).edges;
    if (!edges.length) { state.activeEdge = -1; return null; }
    if (state.activeEdge >= 0 && state.activeEdge < edges.length) return null;
    let idx = edges.findIndex((e) => e.a === panes[0].frame && e.b === panes[1].frame);
    if (idx < 0) idx = edges.length - 1;
    state.activeEdge = idx;
    const e = edges[idx];
    panes[0].frame = e.a;
    panes[1].frame = e.b;
    return e;
  }

  function viewOf(pane) {
    return { iw: pane.iw, ih: pane.ih, zoom: pane.zoom, panX: pane.panX, panY: pane.panY };
  }

  function drawPane(pane) {
    if (state.disposed) return;
    const { ctx, canvas } = pane;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    if (!pane.img) {
      ctx.fillStyle = "#24262d"; ctx.fillRect(0, 0, cw, ch);
      ctx.fillStyle = "#747a87"; ctx.font = "12px system-ui";
      ctx.textAlign = "center";
      ctx.fillText("运行工作流或连线 Load Image 以载入图像", cw / 2, ch / 2);
      ctx.textAlign = "left";
      return;
    }
    const v = viewOf(pane);
    const [x, y] = imageToScreen(v, cw, ch, 0, 0);
    const [x1, y1] = imageToScreen(v, cw, ch, pane.iw, pane.ih);
    ctx.imageSmoothingEnabled = pane.zoom < 3;
    ctx.drawImage(pane.img, x, y, x1 - x, y1 - y);
    const color = pane.side === "ref" ? REF_COLOR : TGT_COLOR;
    const pairs = currentPairs();
    ctx.save();
    ctx.beginPath(); ctx.rect(Math.max(0, x), Math.max(0, y),
      Math.min(cw, x1) - Math.max(0, x), Math.min(ch, y1) - Math.max(0, y));
    ctx.clip();
    const suspects = suspectSet();
    pairs.forEach((p, i) => {
      const src = pane.side === "ref" ? p.ref : p.tgt;
      const [px, py] = imageToScreen(v, cw, ch, src[0], src[1]);
      const hot = i === state.sel;
      // 自动补点用紫色区分手打点；坏点仍以红色警告覆盖。
      const isAuto = p.auto === true;
      const bad = suspects.has(i + 1);
      const mark = bad ? "#ff5555" : (isAuto ? "#c08bff" : color);
      ctx.strokeStyle = mark; ctx.fillStyle = mark; ctx.lineWidth = bad ? 2.2 : (hot ? 2 : 1.2);
      ctx.beginPath(); ctx.moveTo(px - 9, py); ctx.lineTo(px + 9, py);
      ctx.moveTo(px, py - 9); ctx.lineTo(px, py + 9); ctx.stroke();
      ctx.beginPath(); ctx.arc(px, py, hot ? 10 : 8, 0, Math.PI * 2); ctx.stroke();
      if (bad) {
        ctx.beginPath(); ctx.arc(px, py, 13, 0, Math.PI * 2);
        ctx.setLineDash([2, 2]); ctx.stroke(); ctx.setLineDash([]);
      }
      ctx.font = "11px system-ui";
      ctx.fillText(`${i + 1}${bad ? " ⚠" : ""}${p.auto ? " A" : ""}`, px + 11, py - 7);
    });
    if (pane.side === "ref" && state.pending) {
      const [px, py] = imageToScreen(v, cw, ch, state.pending[0], state.pending[1]);
      ctx.strokeStyle = "#f0c674"; ctx.setLineDash([3, 2]); ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(px, py, 10, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = "#f0c674"; ctx.font = "11px system-ui";
      ctx.fillText("?", px + 11, py - 7);
    }
    ctx.restore();

    if (pane.mouse && pane.hoverInside) {
      const [mx, my] = pane.mouse;
      ctx.save();
      ctx.strokeStyle = color; ctx.lineWidth = 0.7; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(mx, 0); ctx.lineTo(mx, ch);
      ctx.moveTo(0, my); ctx.lineTo(cw, my); ctx.stroke(); ctx.restore();
      // 合并放大镜：一个窗口左右并排显示「参考图 | 待对齐图」在同一特征附近
      // 的 patch，方便直接对比。选中点时两侧对准各自的同名点；未选中时按
      // 归一化光标位置联动，找对应特征时也能两边一起看。
      const other = panes.find((p) => p.side !== pane.side);
      const half = Math.max(56, Math.min(132, Math.floor((cw - 20) / 2)));
      const bw = half * 2, bh = 104, barH = 15, imgH = bh - barH;
      const [bx, by] = lensPlacement(cw, ch, mx, my, bw, bh);
      const pairs = currentPairs();
      const locked = state.sel >= 0 && !!pairs[state.sel];
      const cursorImg = screenToImage(v, cw, ch, mx, my);
      // 保留 lensFocus 语义：选中点优先、未选中退回光标，当前侧即以此为焦点。
      const [ix, iy] = lensFocus(pane.side, pairs, state.sel, cursorImg);
      let ixRef, iyRef, ixTgt, iyTgt;
      if (locked) {
        [ixRef, iyRef] = pairs[state.sel].ref;
        [ixTgt, iyTgt] = pairs[state.sel].tgt;
      } else if (other && pane.iw > 0 && pane.ih > 0) {
        const nx = ix / pane.iw, ny = iy / pane.ih;
        if (pane.side === "ref") {
          [ixRef, iyRef] = [ix, iy];
          [ixTgt, iyTgt] = [nx * other.iw, ny * other.ih];
        } else {
          [ixTgt, iyTgt] = [ix, iy];
          [ixRef, iyRef] = [nx * other.iw, ny * other.ih];
        }
      } else {
        [ixRef, iyRef] = [ix, iy];
        [ixTgt, iyTgt] = [ix, iy];
      }
      const refPane = panes.find((p) => p.side === "ref");
      const tgtPane = panes.find((p) => p.side === "tgt");
      const r = 14;
      ctx.save();
      ctx.fillStyle = "#15171b"; ctx.fillRect(bx, by, bw, imgH);
      ctx.beginPath(); ctx.rect(bx, by, bw, imgH); ctx.clip();
      const drawHalf = (p, cx, cy, x0) => {
        if (!p?.img) return;
        try {
          ctx.drawImage(p.img, cx - r, cy - r, r * 2, r * 2, x0, by, half, imgH);
        } catch (_) { /* 边界处 drawImage 可能抛，忽略放大镜采样即可 */ }
      };
      drawHalf(refPane, ixRef, iyRef, bx);
      drawHalf(tgtPane, ixTgt, iyTgt, bx + half);
      ctx.restore();
      // 左右分界 + 每半中心十字：颜色与两侧画板一致，选中点时统一高亮。
      const midX = bx + half / 2, midY = by + imgH / 2, midX2 = bx + half + half / 2;
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(bx + half, by); ctx.lineTo(bx + half, by + imgH); ctx.stroke();
      ctx.strokeStyle = locked ? "#ff6b6b" : REF_COLOR; ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(midX - 9, midY); ctx.lineTo(midX + 9, midY);
      ctx.moveTo(midX, midY - 9); ctx.lineTo(midX, midY + 9); ctx.stroke();
      ctx.beginPath(); ctx.arc(midX, midY, 3.5, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = locked ? "#ff6b6b" : TGT_COLOR;
      ctx.beginPath();
      ctx.moveTo(midX2 - 9, midY); ctx.lineTo(midX2 + 9, midY);
      ctx.moveTo(midX2, midY - 9); ctx.lineTo(midX2, midY + 9); ctx.stroke();
      ctx.beginPath(); ctx.arc(midX2, midY, 3.5, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,0.55)"; ctx.lineWidth = 1;
      ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
      ctx.fillStyle = "rgba(0,0,0,0.65)"; ctx.fillRect(bx, by + imgH, bw, barH);
      ctx.fillStyle = locked ? "#ffb3b3" : "#e6e8ee"; ctx.font = "10px system-ui";
      ctx.fillText(`${locked ? "选中点 " : ""}R ${Math.round(ixRef)},${Math.round(iyRef)} | T ${Math.round(ixTgt)},${Math.round(iyTgt)}`,
                   bx + 4, by + bh - 4);
      ctx.restore();
    }
  }
  function drawAll() { panes.forEach(drawPane); }

  function renderList() {
    if (state.disposed) return;
    const pairs = currentPairs();
    list.textContent = "";
    if (!pairs.length) {
      const empty = document.createElement("div");
      empty.className = "hxd-ma-empty";
      empty.textContent = "当前边还没有点对。先翻页选好两帧，再在左图点特征、右图点同一特征。";
      list.appendChild(empty);
    }
    const suspects = suspectSet();
    pairs.forEach((p, i) => {
      const row = document.createElement("div");
      const bad = suspects.has(i + 1);
      row.className = "hxd-ma-row" + (bad ? " suspect" : "");
      const n = document.createElement("span"); n.className = "hxd-ma-n"; n.textContent = p.auto ? "A" : String(i + 1);
      const xy = document.createElement("span"); xy.className = "hxd-ma-xy";
      const tag = p.auto ? "  🤖自动" : "";
      xy.textContent = `ref ${Math.round(p.ref[0])},${Math.round(p.ref[1])}  ↔  tgt ${Math.round(p.tgt[0])},${Math.round(p.tgt[1])}${tag}${bad ? "  ⚠ 可疑，优先重打" : ""}`;
      const del = button("×", "删除这一对");
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        const all = currentPairs().slice();
        all.splice(i, 1);
        commitPairs(all);
        state.sel = -1; renderList(); drawAll(); markChanged();
      });
      row.append(n, xy, del);
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        state.sel = i; state.moveSide = "tgt"; activeEditor = state;
        setStatus(`选中第 ${i + 1} 对 · 方向键微调待对齐点，点画板上的点可切换侧`);
        renderList(); drawAll();
      });
      list.appendChild(row);
    });
  }

  /** 渲染边列表，点一条切换当前编辑的边。 */
  function renderEdgeList() {
    if (state.disposed) return;
    edgeList.textContent = "";
    const edges = readStack(node).edges;
    // 注意：这里只做越界钳制，绝不能自动恢复 activeEdge。翻页到"还没有边"的帧对时
    // 我们把 activeEdge 置 -1 表示当前帧对无点；若在这里自动恢复又会把旧边的点显示出来，
    // 造成"切到别帧却还画着上一帧的点"。载入恢复由 initUI / onConfigure / refresh 显式调用。
    if (state.activeEdge >= edges.length) state.activeEdge = edges.length - 1;
    if (!edges.length) {
      const empty = document.createElement("div");
      empty.className = "hxd-ma-empty";
      empty.textContent = "还没有边。翻页选两帧打点后自动生成（如 帧1↔帧2）。";
      edgeList.appendChild(empty);
      return;
    }
    edges.forEach((e, i) => {
      const row = document.createElement("div");
      row.className = "hxd-ma-edge" + (i === state.activeEdge ? " sel" : "");
      const lab = document.createElement("span"); lab.className = "hxd-ma-elabel";
      lab.textContent = `帧 ${e.a} ↔ 帧 ${e.b}`;
      const cnt = document.createElement("span"); cnt.className = "hxd-ma-ecount";
      cnt.textContent = `${e.pairs.length} 对`;
      const del = button("×", "删除这条边");
      del.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const all = readStack(node).edges;
        all.splice(i, 1);
        writeStack(node, all);
        if (state.activeEdge >= all.length) state.activeEdge = all.length - 1;
        renderEdgeList(); renderList(); drawAll(); markChanged();
      });
      row.append(lab, cnt, del);
      row.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.activeEdge = i; state.sel = -1; state.pending = null;
        panes[0].frame = e.a; panes[1].frame = e.b;
        updateFrameLabels(); refreshFrameImages();
        renderEdgeList(); renderList(); drawAll();
        setStatus(`编辑边 帧${e.a}↔帧${e.b}`);
      });
      edgeList.appendChild(row);
    });
  }

  /** 初始化翻页画板 UI（本节点只有整叠 stack 一种模式）。 */
  function initUI() {
    if (state.disposed) return;
    if (!state.frameImgs.length) setStatus("请接 image_1（接入后自动出现 image_2…）并运行一次");
    panes.forEach((p) => {
      p.frame = Math.min(p.side === "ref" ? 1 : 2, Math.max(1, state.frameImgs.length || 2));
    });
    updateFrameLabels();
    // 载入恢复：把 activeEdge 从 -1 指向已存边，否则下面 currentPairs() 读到空。
    const restored = restoreActiveEdge();
    if (restored) refreshFrameImages();
    renderEdgeList();
    state.sel = -1; state.pending = null;
    renderList(); drawAll();
    if (restored) setStatus(`已恢复帧${restored.a}↔帧${restored.b}的 ${restored.pairs.length} 对点`);
  }

  function markChanged() {
    setStatus(`${currentPairs().length}/${MAX_PAIRS} 对${state.pending ? " · 待配对" : ""}`);
    try { app.graph?.change?.(); } catch (_) {}
  }

  function placePoint(pane, sx, sy) {
    const [ix, iy] = screenToImage(viewOf(pane), pane.canvas.width, pane.canvas.height, sx, sy);
    activeEditor = state;
    if (pane.side === "ref") {
      state.pending = [ix, iy];
      setStatus("已记下参考点，请在待对齐图上点同一个特征");
    } else {
      if (!state.pending) { setStatus("请先在参考图上点一个点"); return; }
      // 按当前两帧号找/建边并一次写入首对点。绝不能"先建空边落盘再补点"：
      // writeStack 会过滤 pairs 为空的边，导致点对丢失、只剩 pending 被清空
      const a = panes[0].frame, b = panes[1].frame;
      if (a === b) { setStatus("两侧帧号相同，请翻页选不同的两帧再打点"); return; }
      const made = ensureEdgeWithPair(readStack(node).edges, a, b,
                                      { ref: state.pending, tgt: [ix, iy] });
      const edge = made.edges[made.index];
      if (edge.pairs.length > MAX_PAIRS) {
        setStatus(`最多 ${MAX_PAIRS} 对，请先删除一些`); return;
      }
      writeStack(node, made.edges);
      state.activeEdge = made.index;
      state.pending = null;
      state.sel = edge.pairs.length - 1;
      state.moveSide = "tgt";
      setStatus(`帧${a}↔帧${b} 已打第 ${edge.pairs.length} 对 · 可拖动或按方向键微调`);
      renderEdgeList(); renderList(); markChanged();
    }
    drawAll();
  }

  function bindPane(pane) {
    const cv = pane.canvas;
    const local = (e) => {
      // canvas 内部像素与 CSS 像素可能不同（缩放/DPR/布局），统一归一化，
      // 否则十字、放大镜、落点全都与鼠标错位（稳定画板统一范式）。
      return clientToCanvas(cv.getBoundingClientRect(), e.clientX, e.clientY, cv.width, cv.height);
    };
    cv.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || panes.some((p) => p.drag)) return;
      e.stopPropagation(); e.preventDefault();
      const [sx, sy] = local(e);
      activeEditor = state;
      // 命中已有点则拖动该点，否则平移画布。命中半径按 DPR 换算回 CSS 像素手感。
      const rect = cv.getBoundingClientRect();
      const radius = 12 * (rect.width > 0 ? cv.width / rect.width : 1);
      const hit = hitTestPoint(viewOf(pane), cv.width, cv.height,
                               currentPairs(), pane.side, sx, sy, radius);
      if (hit >= 0) {
        state.sel = hit; state.moveSide = pane.side;
        pane.drag = { kind: "point", index: hit, side: pane.side,
                      sx, sy, moved: false, pointerId: e.pointerId };
        setStatus(`选中第 ${hit + 1} 对 ${pane.side === "ref" ? "参考" : "待对齐"}点 · 可拖动或方向键微调`);
        renderList(); drawAll();
      } else {
        pane.drag = { kind: "pan", sx, sy, panX: pane.panX, panY: pane.panY,
                      moved: false, pointerId: e.pointerId };
      }
      try { cv.setPointerCapture(e.pointerId); } catch (_) {}
    });
    cv.addEventListener("pointermove", (e) => {
      const [sx, sy] = local(e);
      pane.mouse = [sx, sy]; pane.hoverInside = true;
      const d = pane.drag;
      if (d && e.pointerId === d.pointerId) {
        // pointerup 偶尔被 DOM widget / Vue 层吞掉，drag 残留会让画面随鼠标漂移；
        // 没有按住左键时立即解除拖动（"画面慢慢跑没了"的防护）。
        if (e.buttons === 0) pane.drag = null;
        else if (Math.hypot(sx - d.sx, sy - d.sy) > CLICK_PX) {
          d.moved = true;
          if (d.kind === "point") {
            const [ix, iy] = screenToImage(viewOf(pane), cv.width, cv.height, sx, sy);
            const pairs = currentPairs();
            if (pairs[d.index]) {
              const next = pairs.map((p, i) => i === d.index
                ? { ...p, [d.side]: [ix, iy] } : p);
              commitPairs(next);
              drawAll();
            }
          } else {
            pane.panX = d.panX + (sx - d.sx);
            pane.panY = d.panY + (sy - d.sy);
          }
        }
      }
      drawPane(pane);
    });
    const end = (e) => {
      const d = pane.drag;
      if (!d || e.pointerId !== d.pointerId) return;
      pane.drag = null;
      try { cv.releasePointerCapture(e.pointerId); } catch (_) {}
      if (d.kind === "point") {
        if (d.moved) { renderList(); markChanged(); }
      } else if (!d.moved && pane.img) {
        placePoint(pane, d.sx, d.sy);
      }
      drawAll();
    };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", (e) => { pane.drag = null; drawPane(pane); });
    cv.addEventListener("pointerleave", () => {
      pane.hoverInside = false; pane.mouse = null;
      if (!pane.drag) drawPane(pane);
    });
    cv.addEventListener("wheel", (e) => {
      e.preventDefault(); e.stopPropagation();
      const [sx, sy] = local(e);
      pane.mouse = [sx, sy]; pane.hoverInside = true;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const next = zoomAt(viewOf(pane), cv.width, cv.height, sx, sy, factor);
      pane.zoom = next.zoom; pane.panX = next.panX; pane.panY = next.panY;
      drawPane(pane);
    }, { passive: false });
    cv.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
  }
  panes.forEach(bindPane);

  // 方向键逐像素微调选中的点：Shift 加速到 10 像素。只响应最近交互的画板，
  // 且不在输入框里抢键，避免干扰 ComfyUI 全局快捷键。
  state.onKey = (e) => {
    if (!NUDGE[e.key] || !isActive(state)) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" ||
              t.tagName === "SELECT" || t.isContentEditable)) return;
    e.preventDefault(); e.stopPropagation();
    const [ux, uy] = NUDGE[e.key];
    const step = e.shiftKey ? 10 : 1;
    const pairs = currentPairs();
    if (!pairs[state.sel]) return;
    commitPairs(nudgePoint(pairs, state.sel, state.moveSide, ux * step, uy * step));
    renderList(); drawAll(); markChanged();
    setStatus(`微调 ${state.moveSide === "ref" ? "参考" : "待对齐"}点 (${ux * step},${uy * step})`);
  };
  window.addEventListener("keydown", state.onKey, true);

  undoBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.pending) { state.pending = null; setStatus("已取消待配对的点"); }
    else {
      const all = currentPairs().slice();
      if (all.length) { all.pop(); commitPairs(all); markChanged(); }
    }
    state.sel = -1; renderList(); drawAll();
  });
  delBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const all = currentPairs().slice();
    if (state.sel < 0 || state.sel >= all.length) { setStatus("请先在列表里选中一对"); return; }
    all.splice(state.sel, 1); commitPairs(all);
    state.sel = -1; renderList(); drawAll(); markChanged();
  });
  clearBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    writeStack(node, []); state.activeEdge = -1;
    renderEdgeList();
    state.pending = null; state.sel = -1;
    renderList(); drawAll(); markChanged();
  });
  fitBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    panes.forEach((p) => {
      const next = resetView(viewOf(p));
      p.zoom = next.zoom; p.panX = next.panX; p.panY = next.panY;
    });
    drawAll(); setStatus("缩放已复位");
  });
  autoBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const edges = readStack(node).edges;
    const edge = edges[state.activeEdge];
    if (!edge) { setStatus("请先打一条边的点，再自动补点"); return; }
    const a = panes[0].frame, b = panes[1].frame;
    if (a !== edge.a || b !== edge.b) {
      setStatus("左右画板须停在这条边的帧号（翻页会自动切换）"); return;
    }
    // 手打点（非 auto）作硬约束；已补的自动点先剔除，避免重复累积。
    const manual = edge.pairs.filter((p) => !p.auto).map((p) => [p.ref, p.tgt]);
    if (manual.length < 4) { setStatus("当前边至少手打 4 对点才能作为约束基准"); return; }
    setStatus("自动匹配中…");
    autoBtn.disabled = true;
    try {
      const resp = await api.fetchApi("/hxd/api/manual_align/auto_points", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: node.id, a, b, manual, reproj: 5.0, ratio: 0.75, max_points: 120 }),
      });
      const data = await resp.json();
      if (!data.ok) { setStatus(data.message || "自动补点失败"); return; }
      const autoPairs = (data.pairs || []).map(([ref, tgt]) => ({ ref, tgt, auto: true }));
      if (!autoPairs.length) { setStatus("没有可用的自动点"); return; }
      // 去掉旧的 auto 点，追加新的；手打点保持在前面（硬约束优先）。
      const kept = edges.map((ed, idx) => idx === state.activeEdge
        ? { a: ed.a, b: ed.b, pairs: [...ed.pairs.filter((p) => !p.auto), ...autoPairs] }
        : ed);
      writeStack(node, kept);
      state.sel = -1; state.pending = null;
      renderEdgeList(); renderList(); drawAll(); markChanged();
      setStatus(`自动补点 +${autoPairs.length}（候选 ${data.auto_total}，剔除 ${Math.round((data.reject_rate || 0) * 100)}%）· 紫色为自动点`);
    } catch (err) {
      setStatus("自动补点请求失败：" + (err?.message || err));
    } finally {
      autoBtn.disabled = false;
    }
  });
  reloadBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    runWorkflowOnce(state, { node, status: setStatus, afterRun: () => state.refresh() });
  });
  panes.forEach((p) => {
    p.prev.addEventListener("click", (e) => { e.stopPropagation(); onFrameBar(p, -1); });
    p.next.addEventListener("click", (e) => { e.stopPropagation(); onFrameBar(p, 1); });
  });
  function fitCanvas() {
    if (state.disposed) return;
    panes.forEach((p) => {
      // 尺寸必须量 viewport：canvas 绝对定位在 viewport 内，改它的属性尺寸
      // 不会再改变布局，从而切断 ResizeObserver → fitCanvas → 改尺寸 → RO 的反馈循环。
      const w = Math.max(1, p.viewport.clientWidth || 320);
      const h = Math.max(1, p.viewport.clientHeight || 240);
      if (p.canvas.width !== w || p.canvas.height !== h) {
        p.canvas.width = w; p.canvas.height = h;
      }
    });
    drawAll();
  }

  state.refresh = async () => {
    if (state.disposed) return;
    // 兜底：某些载入路径（如 createEditor 早于 properties 填充）onConfigure 未覆盖到，
    // 这里再尝试恢复一次活动边，确保已存点总能重现。
    if (restoreActiveEdge()) {
      updateFrameLabels();
      renderEdgeList(); renderList(); drawAll();
    }
    // 帧图由 frameEventHandler / refreshFrameImages 管理，
    // 这里只补一次探测（载入工作流后尚未执行时也能显示已存的帧图）。
    if (!state.frameImgs.length) {
      const found = [];
      for (let i = 0; i < 64; i++) {
        const ok = await loadFrameInto(panes[0], i);
        if (!ok) break;
        found.push(i);
      }
      if (found.length) { state.frameImgs = found; refreshFrameImages(); }
    } else {
      refreshFrameImages();
    }
  };
  state.renderList = renderList;
  state.renderEdgeList = renderEdgeList;
  state.restoreActiveEdge = () => {
    const e = restoreActiveEdge();
    if (e) {
      updateFrameLabels();
      renderEdgeList(); renderList(); drawAll(); refreshFrameImages();
      setStatus(`已恢复帧${e.a}↔帧${e.b}的 ${e.pairs.length} 对点`);
    }
    return e;
  };
  state.fitCanvas = fitCanvas;

  // Autogrow 子槽前端名为 images.image_1..image_50，逐槽匹配上游执行完成。
  const autoImageSlots = Array.from({ length: 50 }, (_, i) => `images.image_${i + 1}`);
  state.unwatch = watchPanelSource(node, () => {}, () => {
    scheduleRefresh(state, () => state.refresh());
  }, autoImageSlots);
  paneObserve(panes, fitCanvas, state);
  initUI();
  scheduleRefresh(state, () => state.refresh(), 60);
  return state;
}

function paneObserve(panes, fitCanvas, state) {
  try {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fitCanvas());
    panes.forEach((p) => ro.observe(p.viewport));
    if (state) state.ro = ro;
  } catch (_) { /* 老浏览器用 window resize 兜底 */ }
  try { window.addEventListener("resize", fitCanvas); } catch (_) {}
}

/* ---- 注册 ---- */
app.registerExtension({
  name: "HXD.ManualAlign",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== CLASS) return;
    injectCSS();
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      const st = createEditor(this);
      if (st) st.panes.forEach((p) => { p.nodeRef = this; });
      this.setSize?.([840, 520]);
      return result;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = configured?.apply(this, arguments);
      if (!this[W]) {
        const st = createEditor(this);
        if (st) st.panes.forEach((p) => { p.nodeRef = this; });
        this.setSize?.([840, 520]);
      }
      const st = this[W];
      if (st && !st.disposed) queueMicrotask(() => {
        if (st.disposed) return;
        // 先显式恢复 activeEdge（renderEdgeList 已故意不再自动恢复，避免翻页串点），
        // 否则 renderList 读到的永远是空点对，刷新后已存的点就"消失"。
        st.restoreActiveEdge?.(); st.renderEdgeList?.(); st.renderList?.(); st.refresh?.();
      });
      return result;
    };
    const removed = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      const st = this[W];
      if (st) {
        st.disposed = true;
        try { st.unwatch?.(); } catch (_) {}
        try { st.offFrames?.(); } catch (_) {}
        try { st.ro?.disconnect?.(); } catch (_) {}
        try { window.removeEventListener("keydown", st.onKey, true); } catch (_) {}
        if (activeEditor === st) activeEditor = null;
      }
      return removed?.apply(this, arguments);
    };
  },
  setup() {
    const repair = () => {
      let count = 0;
      const walk = (graph) => {
        if (!graph) return;
        for (const n of graph._nodes || graph.nodes || []) {
          if (!n) continue;
          if ((n.comfyClass === CLASS || n.type === CLASS) && !n[W] && !n.disposed) {
            try {
              const st = createEditor(n);
              if (st) st.panes.forEach((p) => { p.nodeRef = n; });
              count++;
            } catch (e) { console.warn("[HXD.ManualAlign] 补建画板失败", e); }
          }
          const inner = n.subgraph || n._graph;
          if (inner && inner !== graph) walk(inner);
        }
      };
      walk(app.graph);
      if (count) console.log("[HXD.ManualAlign] 补建画板", count);
    };
    queueMicrotask(repair);
    setTimeout(repair, 400);
  },
});

/* ---- hidden PointsState 注入（与 H_layoutBBox 同范式）---- */
const _origGraphToPrompt = app.graphToPrompt;
app.graphToPrompt = async function (...args) {
  const result = await _origGraphToPrompt.apply(this, args);
  try {
    const out = result?.output;
    if (!out) return result;
    const index = new Map();
    const walk = (graph) => {
      for (const n of graph?._nodes || graph?.nodes || []) {
        if (n) index.set(String(n.id), n);
        const inner = n?.subgraph || n?._graph;
        if (inner && inner !== graph) walk(inner);
      }
    };
    walk(app.graph);
    for (const id in out) {
      const entry = out[id];
      if (!entry || entry.class_type !== CLASS) continue;
      const node = index.get(String(id));
      if (!node) continue;
      entry.inputs = entry.inputs || {};
      const st = node[W];
      entry.inputs[HIDDEN_INPUT] = JSON.stringify(injectedStackState(node));
    }
  } catch (e) {
    console.error("[HXD.ManualAlign] could not add points to the prompt", e);
  }
  return result;
};
