// ViggleSigmas：官方 5/6/7 步 raw nodes 预设按钮（只改写 nodes 字符串，不改 INPUT_TYPES / widgets_values 槽位）。
// 三套预设均只在高噪声端增删点，保留 0.875, 0.75, 0.5, 0.25，符合 viggle-turbo 官方规则。
import { app } from "../../scripts/app.js";

const NODE_TYPE = "ViggleSigmas";

export const PRESETS = [
  { steps: 5, nodes: "1, 0.875, 0.75, 0.5, 0.25" },
  { steps: 6, nodes: "1.0, 0.9375, 0.875, 0.75, 0.5, 0.25" },
  { steps: 7, nodes: "1, 0.9583, 0.9167, 0.875, 0.75, 0.5, 0.25" },
];

export function normalizeNodes(text) {
  return String(text ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
}

export function matchPreset(text) {
  const vals = normalizeNodes(text);
  if (!vals.length) return null;
  for (const p of PRESETS) {
    const ref = normalizeNodes(p.nodes);
    if (vals.length === ref.length && vals.every((v, i) => Math.abs(v - ref[i]) < 1e-6)) return p.steps;
  }
  return null;
}

function installPresets(node) {
  const nodesWidget = (node.widgets || []).find((w) => w.name === "nodes");
  if (!nodesWidget) return;
  const buttons = [];
  const refresh = () => {
    const active = matchPreset(nodesWidget.value);
    for (const btn of buttons) btn.label = (btn.steps === active ? "✓ " : "") + `${btn.steps} 步`;
    node.setDirtyCanvas?.(true, true);
  };
  for (const p of PRESETS) {
    const btn = node.addWidget("button", `${p.steps} 步`, "", () => {
      nodesWidget.value = p.nodes;
      nodesWidget.callback?.(p.nodes);
      refresh();
    }, { serialize: false });
    btn.steps = p.steps;
    buttons.push(btn);
  }
  node._hxdVigglePresetButtons = buttons;
  const origConfigure = node.onConfigure?.bind(node);
  node.onConfigure = function (...args) {
    const r = origConfigure?.(...args);
    refresh();
    return r;
  };
  refresh();
}

app.registerExtension({
  name: "HXD.ViggleSigmasPresets",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try { installPresets(this); }
      catch (err) { console.error("[HXD.ViggleSigmas] 预设按钮初始化失败", err); }
      return r;
    };
  },
});
