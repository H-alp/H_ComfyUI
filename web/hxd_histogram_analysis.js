// H_HistogramAnalysis 前端：节点内嵌画布显示 RGB 直方图，被动跟随输入图源刷新。
// 数据源优先级：本节点 executed 回传的 histogram JSON（后端 256 bin） > 输入图预览（前端 128 bin）。
import { app } from "../../scripts/app.js";
import { drawHistogram, histogramFromUrl, normalizeHistogram } from "./hxd_shared/histogram.mjs";
import { resolvePanelSource, watchPanelSource } from "./hxd_shared/panel_source.mjs?v=20261224c";
import { attachLiveRefresh } from "./hxd_shared/live_refresh.mjs?v=20261224d";

const NODE_TYPE = "H_HistogramAnalysis";
const PANEL_WIDGET = "hxd_hist_panel";
const BASE_H = 96;
const LIVE_EXTRA_H = 54; // ▶运行 18 + 实时刷新按钮 18 + 状态栏 18
const CHANNELS = [
  { key: "rgb", label: "RGB", draw: ["r", "g", "b"] },
  { key: "r", label: "R", draw: ["r"] },
  { key: "g", label: "G", draw: ["g"] },
  { key: "b", label: "B", draw: ["b"] },
  { key: "y", label: "Y", draw: ["y"] },
];

console.log("[HXD.HistogramAnalysis] v6 y-luma loaded");

const CSS = `
.hxd-hist{font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:4px 6px 6px;}
.hxd-hist-head{display:flex;align-items:center;gap:5px;margin-bottom:3px;}
.hxd-hist-title{font-weight:600;color:var(--primary,#0b8ce9);}
.hxd-hist-stats{margin-left:auto;opacity:.7;font-size:10px;}
.hxd-hist-ch{display:flex;gap:3px;margin-bottom:3px;}
.hxd-hist-btn{border:1px solid #444;background:#222;color:#ddd;border-radius:3px;padding:1px 7px;font-size:10px;cursor:pointer;}
.hxd-hist-btn.on{border-color:#fff;color:#fff;font-weight:600;}
.hxd-hist-canvas{display:block;width:100%;aspect-ratio:2/1;border:1px solid var(--primary,#0b8ce9);border-radius:3px;background:#181a1f;touch-action:none;}
`;
let cssInjected = false;
function ensureCSS() {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const s = document.createElement("style");
  s.id = "hxd-histogram-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

function initNode(node) {
  ensureCSS();
  const root = document.createElement("div");
  root.className = "hxd-hist";
  const head = document.createElement("div");
  head.className = "hxd-hist-head";
  const title = document.createElement("span");
  title.className = "hxd-hist-title";
  title.textContent = "直方图";
  const stats = document.createElement("span");
  stats.className = "hxd-hist-stats";
  stats.textContent = "等待图像…";
  head.append(title, stats);
  const bar = document.createElement("div");
  bar.className = "hxd-hist-ch";
  const canvas = document.createElement("canvas");
  canvas.className = "hxd-hist-canvas";
  canvas.width = 480; canvas.height = 240;
  root.append(head, bar, canvas);

  let active = "rgb";
  let data = null;
  // 执行后 onExecuted 写入的后端直方图为权威数据；未执行时只用输入图预览。
  // 关键：watchPanelSource 的 executed/execution_success 回调会晚于 onExecuted 到达，
  // 若不设门控，输入图 128-bin 预览会覆盖后端 256-bin 数据，统计信息"退回"消失。
  let backendData = false;
  const buttons = CHANNELS.map((c) => {
    const b = document.createElement("button");
    b.className = "hxd-hist-btn" + (c.key === active ? " on" : "");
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
    // 用未缩放的布局尺寸：getBoundingClientRect 会带上画布 zoom，中键缩放时会把
    // 面板高度误报成缩放后的值，节点被压小后画布会盖住上方参数。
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
    ctx.strokeStyle = "rgba(255,255,255,.10)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const x = (W * i) / 4;
      const y = (H * i) / 4;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    const ch = CHANNELS.find((c) => c.key === active) || CHANNELS[0];
    if (data) drawHistogram(ctx, data, { x: 0, y: 0, w: W, h: H }, ch.draw);
  }

  let widget = null;
  let live = null;
  // 实测未缩放高度：画布按 2:1 等比跟随节点宽度，中键缩放画布时不能按缩放后的 rect 压节点。
  const panelH = () => (widget?.hidden ? 0
    : Math.max(BASE_H, Math.ceil(root.offsetHeight || 0)));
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
    ro.observe(root);
    ro.observe(canvas);
  }
  const origArrange = node.arrange?.bind(node);
  if (origArrange) node.arrange = function () { const r = origArrange(); reflow(); return r; };
  const origDraw = node.onDraw?.bind(node);
  node.onDraw = function (...a) { reflow(); return origDraw?.(...a); };

  const setData = (d) => {
    data = d;
    if (d) {
      const extra = d.mean !== undefined
        ? `均值 ${Number(d.mean).toFixed(3)} · 中位 ${Number(d.median).toFixed(3)} · ${d.pixels ?? "-"} px`
        : "输入图直方图";
      stats.textContent = extra;
    }
    paint();
  };

  // executed 回传的后端 JSON（精度高、含统计）
  const origExecuted = node.onExecuted?.bind(node);
  node.onExecuted = function (message) {
    const r = origExecuted?.(message);
    try {
      const text = message?.histogram?.[0];
      if (typeof text === "string") {
        const parsed = normalizeHistogram(JSON.parse(text));
        if (parsed) { backendData = true; setData(parsed); return r; }
      }
      const mean = message?.mean?.[0];
      const median = message?.median?.[0];
      if (mean !== undefined && data) {
        stats.textContent = `均值 ${Number(mean).toFixed(3)} · 中位 ${Number(median).toFixed(3)}`;
      }
    } catch (_) {}
    return r;
  };

  // 未执行时从输入图预览被动取直方图（零 POST）；已有后端权威数据时不再覆盖。
  const refresh = async () => {
    if (backendData) return;
    try { setData(await histogramFromUrl(await resolvePanelSource(node, async () => null, ["image"]))); }
    catch (_) {}
  };
  const unwatch = watchPanelSource(node, (url) => {
    if (backendData) return;
    histogramFromUrl(url).then((d) => { if (d && !backendData) setData(d); });
  }, refresh, ["image"]);

  // ▶运行：本节点是 OUTPUT_NODE，可直接局部执行，不依赖连 PreviewImage。
  const runButton = node.addWidget("button", "▶ 运行", null, () => { void live?.runNow?.(); });
  runButton.serialize = false; // 纯 UI 按钮，不进 widgets_values

  // 实时刷新：bins / mask 改动后防抖局部重跑，默认关；不订阅执行事件防自激。
  live = attachLiveRefresh(node, { prop: "hxd_hist_live", watch: ["bins", "mask"] });
  node._hxdHistLive = live;

  const origOnRemove = node.onRemove?.bind(node);
  node.onRemove = function (...a) {
    unwatch?.(); live?.dispose?.(); ro?.disconnect();
    return origOnRemove?.(...a);
  };

  refresh();
  reflow();
}

app.registerExtension({
  name: "HXD.HistogramAnalysisUI",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try { initNode(this); }
      catch (err) { console.error("[HXD.HistogramAnalysis] 初始化失败", err); }
      return r;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (...args) {
      const r = configured?.apply(this, args);
      this._hxdHistLive?.refresh?.();
      return r;
    };
  },
});
