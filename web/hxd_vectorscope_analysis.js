// H_VectorscopeAnalysis 前端：节点内嵌 Rec.709 矢量示波器，后端 JSON 优先，被动图源，实时刷新置顶。
// 架构与 hxd_histogram_analysis.js 同构：未执行时从输入图真实渲染，执行后由后端密度网格覆盖。
import { app } from "../../scripts/app.js";
import { blitPixels, drawScopeGraticule, vectorscopePixels, vectorscopeFromRgba } from "./hxd_shared/scope_canvas.mjs";
import { pixelsFromUrl } from "./hxd_shared/histogram.mjs";
import { resolvePanelSource, watchPanelSource } from "./hxd_shared/panel_source.mjs?v=20261224c";
import { attachLiveRefresh } from "./hxd_shared/live_refresh.mjs?v=20261224d";

const NODE_TYPE = "H_VectorscopeAnalysis";
const PANEL_WIDGET = "hxd_vs_panel";
const BASE_H = 96;
const LIVE_EXTRA_H = 54;

console.log("[HXD.VectorScopeAnalysis] v3 no-height-cap loaded");

const CSS = `
.hxd-vs{font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:4px 6px 6px;}
.hxd-vs-head{display:flex;align-items:center;gap:5px;margin-bottom:3px;}
.hxd-vs-title{font-weight:600;color:var(--primary,#0b8ce9);}
.hxd-vs-stats{margin-left:auto;opacity:.7;font-size:10px;}
.hxd-vs-canvas{display:block;width:100%;aspect-ratio:1/1;border:1px solid var(--primary,#0b8ce9);border-radius:3px;background:#181a1f;touch-action:none;}
`;
let cssInjected = false;
function ensureCSS() {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const s = document.createElement("style");
  s.id = "hxd-vectorscope-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

function initNode(node) {
  ensureCSS();
  const root = document.createElement("div");
  root.className = "hxd-vs";
  const head = document.createElement("div");
  head.className = "hxd-vs-head";
  const title = document.createElement("span");
  title.className = "hxd-vs-title";
  title.textContent = "矢量图 · Rec.709";
  const stats = document.createElement("span");
  stats.className = "hxd-vs-stats";
  stats.textContent = "等待图像…";
  head.append(title, stats);
  const canvas = document.createElement("canvas");
  canvas.className = "hxd-vs-canvas";
  canvas.width = 300; canvas.height = 300;
  root.append(head, canvas);

  let data = null;
  let backendData = false;
  const ctx = canvas.getContext("2d");
  function resize() {
    if (!canvas.clientWidth) return false;
    // 画布是正方形，用未缩放布局宽度，避免画布 zoom 影响节点高度。
    const w = Math.max(1, Math.round(canvas.clientWidth || canvas.width));
    if (canvas.width === w && canvas.height === w) { canvas.width = w; canvas.height = w; return false; }
    canvas.width = w; canvas.height = w;
    return true;
  }
  function paint() {
    resize();
    if (!ctx) return;
    const S = canvas.width;
    ctx.clearRect(0, 0, S, S);
    ctx.fillStyle = "#181a1f";
    ctx.fillRect(0, 0, S, S);
    const box = { x: 0, y: 0, w: S, h: S };
    if (data) {
      const px = vectorscopePixels(data);
      if (px) blitPixels(ctx, px, box);
    }
    drawScopeGraticule(ctx, box);
  }

  let widget = null;
  let live = null;
  const panelH = () => (widget?.hidden ? 0 : Math.max(BASE_H, Math.ceil(root.offsetHeight || 0)));
  const targetH = () => BASE_H + panelH() + LIVE_EXTRA_H;
  widget = node.addDOMWidget(PANEL_WIDGET, PANEL_WIDGET, root, {
    serialize: false,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    getMinHeight: () => panelH(),
    getMaxHeight: () => (widget?.hidden ? 0 : panelH() + 40),
  });
  widget.computeSize = () => [Math.max(1, Number(widget.width) || 360), panelH()];

  const reflow = () => {
    try {
      if (!Array.isArray(node.size)) return;
      const w = Math.max(1, Number(node.size[0]) || 360);
      const h = targetH();
      if (Math.abs(Number(node.size[1]) - h) > 1) node.setSize?.([w, h]);
    } catch (_) {}
  };
  node.computeSize = () => [Math.max(1, Number(node.size?.[0]) || 360), targetH()];
  let ro = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => { paint(); reflow(); });
    ro.observe(root); ro.observe(canvas);
  }
  const origArrange = node.arrange?.bind(node);
  if (origArrange) node.arrange = function () { const r = origArrange(); reflow(); return r; };
  const origDraw = node.onDraw?.bind(node);
  node.onDraw = function (...a) { reflow(); return origDraw?.(...a); };

  const setData = (d) => {
    data = d;
    if (d) {
      stats.textContent = `像素 ${d.pixels ?? "-"} · 色域外 ${d.beyond ?? 0} · 肤色 ${d.skin ?? "-"}`;
    }
    paint();
  };

  // 后端回传的矢量 JSON（含密度网格/统计）：设门控，被动刷新不得用空值覆盖。
  const origExecuted = node.onExecuted?.bind(node);
  node.onExecuted = function (message) {
    const r = origExecuted?.(message);
    try {
      const text = message?.vectorscope?.[0];
      if (typeof text === "string") {
        const parsed = JSON.parse(text);
        if (parsed && parsed.density && parsed.size) { backendData = true; setData(parsed); return r; }
      }
    } catch (_) {}
    return r;
  };

  // 未执行时从输入图真实计算 Cb/Cr 矢量并画在节点内（与直方图节点同构，有后端数据即让位）。
  const sizeVal = () => {
    const w = (node.widgets || []).find((x) => x.name === "size");
    const n = Number(w?.value);
    return Number.isFinite(n) ? n : 256;
  };
  const renderFromUrl = async (url) => {
    if (!url || backendData) return;
    try {
      const px = await pixelsFromUrl(url, 256);
      if (!px || backendData) return;
      const d = vectorscopeFromRgba(px.rgba, px.width, px.height, sizeVal());
      if (d && !backendData) setData(d);
    } catch (_) {}
  };
  const refresh = async () => {
    if (backendData) return;
    try { await renderFromUrl(await resolvePanelSource(node, async () => null, ["image"])); }
    catch (_) {}
  };
  const unwatch = watchPanelSource(node, (url) => { void renderFromUrl(url); }, refresh, ["image"]);

  const runButton = node.addWidget("button", "▶ 运行", null, () => { void live?.runNow?.(); });
  runButton.serialize = false;
  live = attachLiveRefresh(node, { prop: "hxd_vs_live", watch: ["size", "mask"] });
  node._hxdVSLive = live;

  const origOnRemove = node.onRemove?.bind(node);
  node.onRemove = function (...a) {
    unwatch?.(); live?.dispose?.(); ro?.disconnect();
    return origOnRemove?.(...a);
  };

  void refresh();
  reflow();
}

app.registerExtension({
  name: "HXD.VectorScopeAnalysisUI",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try { initNode(this); }
      catch (err) { console.error("[HXD.VectorScopeAnalysis] 初始化失败", err); }
      return r;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (...args) {
      const r = configured?.apply(this, args);
      this._hxdVSLive?.refresh?.();
      return r;
    };
  },
});
