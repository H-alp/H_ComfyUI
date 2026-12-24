// H_WaveformAnalysis 前端：节点内嵌波形图画布，后端 JSON 优先，被动图源，实时刷新置顶。
// 架构与 hxd_histogram_analysis.js 同构：未执行时从输入图预览，执行后由后端 256 级数据覆盖。
import { app } from "../../scripts/app.js";
import { blitPixels, drawWaveGrid, waveformPixels, waveformFromRgba } from "./hxd_shared/scope_canvas.mjs";
import { pixelsFromUrl } from "./hxd_shared/histogram.mjs";
import { resolvePanelSource, watchPanelSource } from "./hxd_shared/panel_source.mjs?v=20261224c";
import { attachLiveRefresh } from "./hxd_shared/live_refresh.mjs?v=20261224d";

const NODE_TYPE = "H_WaveformAnalysis";
const PANEL_WIDGET = "hxd_wave_panel";
const BASE_H = 96;
const LIVE_EXTRA_H = 54; // ▶运行 + 实时刷新 + 状态栏
const CHANNELS = [
  { key: "rgb", label: "RGB" },
  { key: "r", label: "R" },
  { key: "g", label: "G" },
  { key: "b", label: "B" },
];

console.log("[HXD.WaveformAnalysis] v2 live-preview loaded");

const CSS = `
.hxd-wave{font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:4px 6px 6px;}
.hxd-wave-head{display:flex;align-items:center;gap:5px;margin-bottom:3px;}
.hxd-wave-title{font-weight:600;color:var(--primary,#0b8ce9);}
.hxd-wave-stats{margin-left:auto;opacity:.7;font-size:10px;}
.hxd-wave-ch{display:flex;gap:3px;margin-bottom:3px;}
.hxd-wave-btn{border:1px solid #444;background:#222;color:#ddd;border-radius:3px;padding:1px 7px;font-size:10px;cursor:pointer;}
.hxd-wave-btn.on{border-color:#fff;color:#fff;font-weight:600;}
.hxd-wave-canvas{display:block;width:100%;aspect-ratio:2/1;border:1px solid var(--primary,#0b8ce9);border-radius:3px;background:#181a1f;touch-action:none;}
`;
let cssInjected = false;
function ensureCSS() {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const s = document.createElement("style");
  s.id = "hxd-waveform-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

function initNode(node) {
  ensureCSS();
  const root = document.createElement("div");
  root.className = "hxd-wave";
  const head = document.createElement("div");
  head.className = "hxd-wave-head";
  const title = document.createElement("span");
  title.className = "hxd-wave-title";
  title.textContent = "波形图";
  const stats = document.createElement("span");
  stats.className = "hxd-wave-stats";
  stats.textContent = "等待图像…";
  head.append(title, stats);
  const bar = document.createElement("div");
  bar.className = "hxd-wave-ch";
  const canvas = document.createElement("canvas");
  canvas.className = "hxd-wave-canvas";
  canvas.width = 480; canvas.height = 240;
  root.append(head, bar, canvas);

  let active = "rgb";
  let data = null;
  let backendData = false;
  const buttons = CHANNELS.map((c) => {
    const b = document.createElement("button");
    b.className = "hxd-wave-btn" + (c.key === active ? " on" : "");
    b.textContent = c.label;
    b.addEventListener("click", () => {
      active = c.key;
      buttons.forEach((x, i) => x.classList.toggle("on", CHANNELS[i].key === active));
      paint();
    });
    bar.appendChild(b);
    return b;
  });

  const ctx = canvas.getContext("2d");
  function resize() {
    if (!canvas.clientWidth) return false;
    const w = Math.max(1, Math.round(canvas.clientWidth || canvas.width));
    const h = Math.max(1, Math.round(canvas.clientHeight || canvas.height));
    if (canvas.width === w && canvas.height === h) return false;
    canvas.width = w; canvas.height = h;
    return true;
  }
  function paint() {
    resize();
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#181a1f";
    ctx.fillRect(0, 0, W, H);
    const box = { x: 0, y: 0, w: W, h: H };
    if (data) {
      const px = waveformPixels(data, active);
      if (px) blitPixels(ctx, px, box);
    }
    drawWaveGrid(ctx, box);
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
      const s = d.stats || {};
      const one = s.r || {};
      stats.textContent = `峰值 ${d.r_peak ?? "-"} · R mean ${one.mean ?? "-"} · 削波 ${d.clipped ?? 0}`;
    }
    paint();
  };

  // 后端回传的波形 JSON（精度高、含统计）：设门控，输入图预览不得覆盖。
  const origExecuted = node.onExecuted?.bind(node);
  node.onExecuted = function (message) {
    const r = origExecuted?.(message);
    try {
      const text = message?.waveform?.[0];
      if (typeof text === "string") {
        const parsed = JSON.parse(text);
        if (parsed && parsed.r && parsed.cols) { backendData = true; setData(parsed); return r; }
      }
    } catch (_) {}
    return r;
  };

  // 未执行时从输入图真实计算波形并画在节点内（与直方图节点同构，精度低于后端，有后端数据即让位）。
  const widgetVal = (name, def) => {
    const w = (node.widgets || []).find((x) => x.name === name);
    const n = Number(w?.value);
    return Number.isFinite(n) ? n : def;
  };
  const renderFromUrl = async (url) => {
    if (!url || backendData) return;
    try {
      const px = await pixelsFromUrl(url, 256);
      if (!px || backendData) return;
      const d = waveformFromRgba(px.rgba, px.width, px.height,
        widgetVal("cols", 256), widgetVal("levels", 128));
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
  live = attachLiveRefresh(node, { prop: "hxd_wave_live", watch: ["cols", "levels", "mask"] });
  node._hxdWaveLive = live;

  const origOnRemove = node.onRemove?.bind(node);
  node.onRemove = function (...a) {
    unwatch?.(); live?.dispose?.(); ro?.disconnect();
    return origOnRemove?.(...a);
  };

  void refresh();
  reflow();
}

app.registerExtension({
  name: "HXD.WaveformAnalysisUI",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try { initNode(this); }
      catch (err) { console.error("[HXD.WaveformAnalysis] 初始化失败", err); }
      return r;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (...args) {
      const r = configured?.apply(this, args);
      this._hxdWaveLive?.refresh?.();
      return r;
    };
  },
});
