// H_ComfyUI · 输出口真实宽高标注（与 H_layoutBBox 同款：1920 width / 1080 height）
// 后端执行时经自定义 ws 事件 hxd_dimensions 下发真实 width/height；
// 前端只改 node.outputs[i].label，不改 name/type，连线与序列化零影响。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const TARGETS = new Set([
  "HBoxReversePromptFromQwenVL",
  "HMossImageLayoutPrompt",
  "HLayoutPrompt",
]);

function syncDimLabels(node, w, h, notify = true) {
  const outs = node?.outputs || [];
  const wOut = outs.find((o) => o.name === "width");
  const hOut = outs.find((o) => o.name === "height");
  const wl = w > 0 ? `${w} width` : "";
  const hl = h > 0 ? `${h} height` : "";
  let changed = false;
  if (wOut && wOut.label !== wl) { wOut.label = wl; changed = true; }
  if (hOut && hOut.label !== hl) { hOut.label = hl; changed = true; }
  if (changed && notify) node.setDirtyCanvas?.(true, true);
}

function findNode(rawId) {
  const id = String(rawId ?? "");
  if (!id) return null;
  const walk = (graph) => {
    if (!graph) return null;
    for (const n of graph._nodes || graph.nodes || []) {
      if (n && String(n.id) === id) return n;
    }
    for (const inner of graph.subgraphs?.values?.() || []) {
      const hit = walk(inner);
      if (hit) return hit;
    }
    return null;
  };
  return walk(app.graph);
}

function applySaved(node) {
  const saved = node?.properties?.hxdOutputSize;
  if (!saved) return;
  syncDimLabels(node, Number(saved.w) || 0, Number(saved.h) || 0, false);
}

api.addEventListener("hxd_dimensions", (event) => {
  const d = event.detail || {};
  const w = Number(d.width) || 0, h = Number(d.height) || 0;
  if (w <= 0 || h <= 0) return;
  const node = findNode(d.node);
  if (!node || !TARGETS.has(node.type)) return;
  node.properties = node.properties || {};
  node.properties.hxdOutputSize = { w, h };
  syncDimLabels(node, w, h);
});

app.registerExtension({
  name: "HXD.PortDimensionLabels",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (!TARGETS.has(nodeData?.name)) return;
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = configured?.apply(this, arguments);
      applySaved(this);
      return result;
    };
  },
  setup() {
    const repair = () => {
      let count = 0;
      const seen = new Set();
      const walk = (graph) => {
        if (!graph || seen.has(graph)) return;
        seen.add(graph);
        for (const n of graph._nodes || graph.nodes || []) {
          if (!n) continue;
          if (TARGETS.has(n.type)) { applySaved(n); count++; }
          if (n.subgraph && n.subgraph !== graph) walk(n.subgraph);
        }
        for (const sg of graph.subgraphs?.values?.() || []) walk(sg);
      };
      walk(app.graph);
      return count;
    };
    repair();
    for (const ms of [300, 1200]) setTimeout(repair, ms);
  },
});
