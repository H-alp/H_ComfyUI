// H_SigmaResample 前端：节点内可视化官方输入与重采样输出折线，点上标注 sigma 数值。
// 图表高度按未缩放布局尺寸锁定，避免中键缩放时面板盖住上方参数。
import { app } from "../../scripts/app.js";
import { createSigmaChart } from "./hxd_shared/sigma_chart.mjs?v=20261223e";

const NODE_TYPE = "H_SigmaResample";
const CHART_WIDGET = "hxd_sigma_chart";

function initNode(node) {
  const baseH = Math.max(140, Number(node.computeSize?.()?.[1]) || 140);
  const chart = createSigmaChart({ node });
  let widget = null;
  const chartH = () => (widget?.hidden ? 0 : Math.max(1, Math.ceil(chart.getHeight?.() || 216)));
  const targetH = () => baseH + chartH();

  widget = node.addDOMWidget(CHART_WIDGET, CHART_WIDGET, chart.root, {
    serialize: false,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    getMinHeight: () => chartH(),
    getMaxHeight: () => (widget?.hidden ? 0 : chartH() + 40),
  });
  widget.computeSize = () => [Math.max(1, Number(widget.width) || 360), chartH()];

  const reflow = () => {
    try {
      if (!Array.isArray(node.size)) return;
      const w = Math.max(1, Number(node.size[0]) || 360);
      const h = targetH();
      if (Math.abs(Number(node.size[1]) - h) > 1) node.setSize?.([w, h]);
    } catch (_) {}
  };
  node.computeSize = () => [Math.max(1, Number(node.size?.[0]) || 360), targetH()];
  chart.onResize?.(reflow);

  const origArrange = node.arrange?.bind(node);
  if (origArrange) node.arrange = function () { const r = origArrange(); reflow(); return r; };
  const origDraw = node.onDraw?.bind(node);
  node.onDraw = function (...a) { reflow(); return origDraw?.(...a); };

  const origOnConfigure = node.onConfigure?.bind(node);
  node.onConfigure = function (...args) {
    const r = origOnConfigure?.(...args);
    chart.sync?.();
    reflow();
    return r;
  };
  const origOnRemove = node.onRemove?.bind(node);
  node.onRemove = function (...args) {
    chart.dispose?.();
    return origOnRemove?.(...args);
  };

  chart.syncSteps?.();
  reflow();
}

app.registerExtension({
  name: "HXD.SigmaResampleUI",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try { initNode(this); }
      catch (err) { console.error("[HXD.SigmaResample] 初始化失败", err); }
      return r;
    };
  },
});
