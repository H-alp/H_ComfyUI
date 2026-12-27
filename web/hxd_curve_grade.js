// H_CurveGrade 前端：复用共享曲线编辑器，四条独立通道（master 可链接到 R/G/B）+ 直方图背景。
// 曲线面板默认展开；节点高度随面板实测高度与节点宽度等比跟随，收起时归零。
// 输出直方图：先按当前曲线从输入直方图即时预测（拖动即有反馈），执行完成后读后端真实输出图覆盖；
// 异步读取带代次号，防止旧请求晚到覆盖新结果。
import { app } from "../../scripts/app.js";
import { applyCurvesToHistogram, createCurveEditor, parseCurvePoints } from "./hxd_shared/curve_editor.mjs?v=20261224c";
import { histogramFromUrl } from "./hxd_shared/histogram.mjs";
import { panelOutputFilename, panelSourceUrl, refUrl, resolvePanelSource, watchPanelSource } from "./hxd_shared/panel_source.mjs?v=20261227a";
import { attachLiveRefresh } from "./hxd_shared/live_refresh.mjs?v=20261227a";

const NODE_TYPE = "H_CurveGrade";
const CURVE_WIDGET = "hxd_cg_curves";
const BASE_H = 78;
const LIVE_BUTTON_H = 18;

const CURVES = [
  { name: "master_curve", title: "master", color: "#f2f2f2", fallback: [[0, 0], [1, 1]] },
  { name: "red_curve", title: "red", color: "#ff6b6b", fallback: [[0, 0], [1, 1]] },
  { name: "green_curve", title: "green", color: "#6bd97f", fallback: [[0, 0], [1, 1]] },
  { name: "blue_curve", title: "blue", color: "#6b9dff", fallback: [[0, 0], [1, 1]] },
];

console.log("[HXD.CurveGrade] v11 relaxed-exit loaded");

const HIST_SOURCES = [
  { value: "input", label: "直方图:输入", title: "处理前的输入图直方图" },
  { value: "output", label: "直方图:输出", title: "实时刷新执行后的处理结果直方图" },
];

function initNode(node) {
  let histSource = node?.properties?.hxd_cg_hist_src === "output" ? "output" : "input";
  let linkOn = node?.properties?.hxd_cg_link !== false; // 默认开启：master 调整同步到 R/G/B
  let inputHist = null;   // 输入图原始直方图（预测调色后分布的底图）
  let histGen = 0;        // 异步读取代次：旧请求晚到不得覆盖新结果
  let hasHist = false;    // 是否已经成功画过直方图（未成功时延迟补试）
  const histRetries = [];
  let live = null;
  let ed = null;

  // 从 widget 实时读四条曲线，预测「输入直方图经过当前曲线后的分布」。
  const predictOutput = (gen = null) => {
    if (typeof gen === "number" && gen !== histGen) return false;
    if (histSource !== "output" || !inputHist) return false;
    const points = CURVES.map((c) => parseCurvePoints(
      node?.widgets?.find((w) => w.name === c.name)?.value, c.fallback));
    const predicted = applyCurvesToHistogram(inputHist, points);
    if (!predicted) return false;
    hasHist = true;
    ed?.setHistogram(predicted);
    return true;
  };
  ed = createCurveEditor({
    node,
    curves: CURVES,
    title: "曲线调色",
    independent: true,
    legendDotsOnly: true,
    histogramSources: HIST_SOURCES,
    histogramSource: histSource,
    linkEnabled: linkOn,
    onLinkChange: (value) => {
      linkOn = !!value;
      try { node.properties.hxd_cg_link = linkOn; } catch (_) {}
    },
    onCurveChange: predictOutput,
    onHistogramSource: (value) => {
      try { node.properties.hxd_cg_hist_src = value; } catch (_) {}
      node._hxdCGSetSource?.(value);
    },
  });
  node._hxdCGEd = ed;

  let widget = null;
  const curveH = () => (widget?.hidden ? 0 : Math.max(1, Math.ceil(ed.getHeight?.() || 240)));
  // 高度用未缩放的布局高度，scale 变化不再压缩节点（否则曲线面板会盖住上方参数）。
  const targetH = () => BASE_H + curveH() + LIVE_BUTTON_H + (live?.height?.() || 0);

  widget = node.addDOMWidget(CURVE_WIDGET, CURVE_WIDGET, ed.root, {
    serialize: false,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    getMinHeight: () => curveH(),
    getMaxHeight: () => (widget?.hidden ? 0 : curveH() + 40),
  });
  widget.computeSize = () => [Math.max(1, Number(widget.width) || 360), curveH()];

  const reflow = () => {
    try {
      if (!Array.isArray(node.size)) return;
      const w = Math.max(1, Number(node.size[0]) || 360);
      const h = targetH();
      if (Math.abs(Number(node.size[1]) - h) > 1) node.setSize?.([w, h]);
    } catch (_) { /* 渲染器差异下静默跳过 */ }
  };
  node.computeSize = () => [Math.max(1, Number(node.size?.[0]) || 360), targetH()];
  ed.onResize?.(reflow);

  const origArrange = node.arrange?.bind(node);
  if (origArrange) node.arrange = function () { const r = origArrange(); reflow(); return r; };
  const origDraw = node.onDraw?.bind(node);
  node.onDraw = function (...a) { reflow(); return origDraw?.(...a); };

  // 图源被动接收：输入=处理前输入图；输出=本节点执行后保存的输出图（需执行/实时刷新）。
  // 两者都只读 /view URL，零 POST。每次读取带代次号，只有最新一次的回调能写背景，
  // 避免「切到输出 → 旧输入图请求晚到 → 背景退回输入直方图」。
  const loadUrl = async (url, gen, onData) => {
    if (!url) return false;
    const d = await histogramFromUrl(url);
    if (gen !== histGen || !d?.peak) return false;
    hasHist = true;
    onData?.(d);
    return true;
  };
  // 优先直读本节点固定名源图（零 HEAD 探测），失败再沿上游链回溯。
  const loadInputHist = async (gen, onData) => {
    const own = node?.id == null ? null : panelSourceUrl(node.id);
    if (await loadUrl(own, gen, onData)) return true;
    const url = await resolvePanelSource(node, async () => null, ["image"]);
    return await loadUrl(url, gen, onData);
  };
  const loadHistogram = async () => {
    const gen = ++histGen;
    let ok = false;
    try {
      if (histSource === "output") {
        const id = node?.id;
        if (id == null) return;
        let realShown = false;
        // 先按当前曲线即时预测，不等后端执行；随后读真实输出图覆盖。
        ok = predictOutput();
        const real = await loadUrl(refUrl({ filename: panelOutputFilename(id), type: "temp" }), gen,
          (d) => { ed.setHistogram(d); realShown = true; });
        ok = ok || real;
        // 同时取输入图作为预测底图：未执行（无真实输出图）时立即用预测值填上背景，
        // 否则恢复工作流或切到「输出」后会一直空白，直到拖动曲线或执行节点。
        ok = await loadInputHist(gen, (d) => {
          inputHist = d;
          if (!realShown) ok = predictOutput(gen) || ok;
        }) || ok;
      } else {
        ok = await loadInputHist(gen, (d) => { inputHist = d; ed.setHistogram(d); });
      }
    } catch (_) { /* 图源未就绪时保留现有直方图 */ }
    // 空结果不得作废旧的成功请求：回退代次，防止并发空回调把已画好的直方图作废。
    if (!ok && gen === histGen) histGen = gen - 1;
  };
  const unwatch = watchPanelSource(node, () => { void loadHistogram(); }, loadHistogram, ["image"]);
  // 对外暴露：下拉切换与工作流恢复都走同一入口，保证 UI 值与局部源变量一致。
  node._hxdCGSetSource = (value) => {
    histSource = value === "output" ? "output" : "input";
    node._hxdCGEd?.setHistogramSource?.(histSource);
    void loadHistogram();
  };

  // 实时刷新：曲线/混合/mask 写回后防抖局部重跑，默认关；不订阅 executed 防自激。
  live = attachLiveRefresh(node, {
    prop: "hxd_cg_live",
    watch: ["mix", "master_curve", "red_curve", "green_curve", "blue_curve", "mask"],
    // 局部跑完（后端已覆盖输出图）后重取真实输出直方图；失败时保留预测值。
    afterRun: () => { if (histSource === "output") void loadHistogram(); },
  });
  node._hxdCGLive = live;
  ed.root.addEventListener("pointerup", live.requestAutoRun);

  const origOnRemove = node.onRemove?.bind(node);
  node.onRemove = function (...a) {
    histRetries.forEach(clearTimeout);
    unwatch?.(); live?.dispose?.(); ed.dispose?.();
    return origOnRemove?.(...a);
  };

  void loadHistogram();
  // 恢复工作流时连线/id/图源可能晚于 onNodeCreated 就位，未画过直方图时补试。
  histRetries.push(setTimeout(() => { if (!hasHist) void loadHistogram(); }, 700));
  histRetries.push(setTimeout(() => { if (!hasHist) void loadHistogram(); }, 2200));
  reflow();
}

app.registerExtension({
  name: "HXD.CurveGradeUI",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try { initNode(this); }
      catch (err) { console.error("[HXD.CurveGrade] 初始化失败", err); }
      return r;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (...args) {
      const r = configured?.apply(this, args);
      this._hxdCGLive?.refresh?.();
      this._hxdCGEd?.setLinkEnabled?.(this.properties?.hxd_cg_link !== false);
      this._hxdCGSetSource?.(this.properties?.hxd_cg_hist_src === "output" ? "output" : "input");
      return r;
    };
  },
});
