// HXD 路由阻断（Route Blocker）—— 动态多路 N 入 N 出 / 每路独立类型跟随。
// 初始 1 路 any 入 + any 出；接上一路自动补出下一路空槽，各路可接不同性质的链路
// （图像 / 遮罩 / 条件 / 字符串 / Latent / 模型等），插槽类型与颜色自动跟随上游。
// 开关 block / block_mode 沿用后端定义，所有路共用；每路快照在后端独立保存。
//
// 与 hxd_any_switch.js / hxd_any_exists.js 同属本项目的动态 Any 插槽体系：
//   - 输入 name 固定为 any / any_2 / any_3 ...（后端按此键接收），只改 type 与 label；
//   - 输出 name 与对应输入同名，保证第 i 路入只从第 i 路出。
//
// 兼容两种渲染器：
//   - 经典画布：node.inputs 只有 any* 路由槽，block/block_mode 在 node.widgets 中；
//   - Vue Nodes 2.0：required widget 也会被加入 node.inputs（slot.widget 非空），
//     因此必须跳过这些 widget 输入，否则会改坏 block/block_mode 标签并让左右槽数错位。

import { app } from "../../scripts/app.js";

// 后端 RouteBlocker.RETURN_TYPES 定长 16 路，前端动态口不得超过该上限，
// 否则连线保存的 origin_slot 会在核心校验时越界。
const MAX_ROUTES = 16;

const LABELS = {
  IMAGE: "图像", MASK: "遮罩", AUDIO: "音频", VIDEO: "视频",
  MODEL: "模型", CLIP: "CLIP", VAE: "VAE", STRING: "字符串",
  CONDITIONING: "条件", LATENT: "Latent", INT: "整数", FLOAT: "浮点",
  BOOLEAN: "布尔", ANY: "any",
};

const _timers = new WeakMap();
function debounce(fn, ms = 64) {
  clearTimeout(_timers.get(fn));
  _timers.set(fn, setTimeout(() => {
    _timers.delete(fn);
    try { fn(); } catch (e) { console.warn("[HXD RouteBlocker] stabilize failed", e); }
  }, ms));
}

function slotName(index) {
  return index === 0 ? "any" : `any_${index + 1}`;
}

// Vue Nodes 2.0 把 widget 对应的输入也放进了 node.inputs（带 widget 标记），
// 这些不是路由槽，不能计数、不能增删、也不能改 type/label。
function isWidgetInput(slot) {
  return !!(slot && (slot.widget || slot.widgetId));
}

function routeInputs(node) {
  return (node.inputs || []).filter((s) => !isWidgetInput(s));
}

function lastRouteInputIndex(node) {
  for (let i = node.inputs.length - 1; i >= 0; i--) {
    if (!isWidgetInput(node.inputs[i])) return i;
  }
  return -1;
}

function allGraphLinks() {
  const raw = app.graph?.links;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : Object.values(raw);
}

// 新版前端把 output.links 标为 deprecated，连接存于 graph.links；
// 同时兼容经典画布的 slot.link / slot.links 与 isOutputConnected。
function getLinksAt(node, isInput, slotIndex) {
  const slot = isInput ? node.inputs?.[slotIndex] : node.outputs?.[slotIndex];
  const found = new Map();
  const add = (link) => {
    if (link && link.id != null) found.set(link.id, link);
  };
  // 输入槽自带 link/links 视图时以其为准（避免已断开的残留 graph link 被误认）
  const inputOwnView = isInput && slot && ("link" in slot || "links" in slot);
  if (slot?.links?.length) {
    for (const id of slot.links) add(app.graph?.links?.[id]);
  }
  if (slot?.link != null) add(app.graph?.links?.[slot.link]);
  if (inputOwnView) return [...found.values()];
  for (const link of allGraphLinks()) {
    if (!link) continue;
    if (isInput && String(link.target_id) === String(node.id) && link.target_slot === slotIndex) add(link);
    if (!isInput && String(link.origin_id) === String(node.id) && link.origin_slot === slotIndex) add(link);
  }
  return [...found.values()];
}

function isConnected(node, isInput, slotIndex) {
  const slot = isInput ? node.inputs?.[slotIndex] : node.outputs?.[slotIndex];
  if (slot?.link != null || slot?.links?.length) return true;
  if (isInput && slot && ("link" in slot || "links" in slot)) return false;
  if (isInput ? node.isInputConnected?.(slotIndex) : node.isOutputConnected?.(slotIndex)) return true;
  return getLinksAt(node, isInput, slotIndex).length > 0;
}

// 沿数据流方向追踪单个槽的实际类型：
//   isInput=true  往上游回溯（用来确定输入/输出路的类型）
//   isInput=false 往下游前推（输入仍是 * 时的兜底）
// 遇到 Reroute / AnySwitch / RouteBlocker 等 * 槽时继续穿透，最多 8 层。
function resolveSlotType(node, isInput, slotIndex, depth = 0, seen = new Set()) {
  if (!node || depth > 8) return "*";
  const slots = isInput ? node.inputs : node.outputs;
  const slot = slots?.[slotIndex];
  if (!slot) return "*";
  if (slot.type && slot.type !== "*") return String(slot.type);

  const key = `${node.id}:${isInput ? "i" : "o"}:${slotIndex}`;
  if (seen.has(key)) return "*";
  seen.add(key);

  for (const link of getLinksAt(node, isInput, slotIndex)) {
    const otherId = isInput ? link.origin_id : link.target_id;
    const otherSlotNum = isInput ? link.origin_slot : link.target_slot;
    const other = app.graph?.getNodeById?.(otherId);
    if (!other) continue;
    const peerSlots = isInput ? other.outputs : other.inputs;
    const peer = peerSlots?.[otherSlotNum];
    if (peer?.type && peer.type !== "*") return String(peer.type);
    // 对端也是 *：继续沿对端另一侧找具体类型；跳过 widget 输入，避免把 block_mode 当成数据路
    const nextSlots = isInput ? other.inputs : other.outputs;
    for (let k = 0; k < (nextSlots?.length || 0); k++) {
      if (isInput && isWidgetInput(nextSlots[k])) continue;
      const found = resolveSlotType(other, isInput, k, depth + 1, seen);
      if (found !== "*") return found;
    }
  }
  return "*";
}

function scheduleStabilize(node) {
  node._hxdStabilizeBound = node._hxdStabilizeBound || (() => node._hxdStabilize?.());
  // Vue Nodes 2.0 的 widget 输入可能延后几帧才补齐，做有界的多次幂等校准
  requestAnimationFrame(node._hxdStabilizeBound);
  setTimeout(node._hxdStabilizeBound, 150);
  setTimeout(node._hxdStabilizeBound, 500);
}

app.registerExtension({
  name: "HXD.RouteBlocker",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "RouteBlocker") return;

    // 后端为满足核心静态校验声明了 16 路 RETURN_TYPES；画布默认只显示 1 路，
    // 其余按连线动态增删，避免新建节点时闪出一排空输出口。
    // 1.62 注册流程会从 V1 的 output 数组重建 V2 outputs 并据此算初始高度，
    // 因此必须裁 V1 字段，否则新节点会按 16 路撑高、下方留大片空白。
    if (Array.isArray(nodeData.output) && nodeData.output.length > 1) {
      nodeData.output = nodeData.output.slice(0, 1);
      if (Array.isArray(nodeData.output_name)) nodeData.output_name = nodeData.output_name.slice(0, 1);
      if (Array.isArray(nodeData.output_is_list)) nodeData.output_is_list = nodeData.output_is_list.slice(0, 1);
      if (Array.isArray(nodeData.output_tooltips)) nodeData.output_tooltips = nodeData.output_tooltips.slice(0, 1);
    }
    if (Array.isArray(nodeData.outputs) && nodeData.outputs.length > 1) {
      nodeData.outputs = nodeData.outputs.slice(0, 1);
    }

    nodeType.prototype._hxdSlotName = slotName;

    nodeType.prototype._hxdStabilize = function () {
      if (!this.inputs || !this.outputs) return;

      // 1) 只按「非 widget 的路由输入」与输出口计算路数；尾部保留恰好 1 个空槽。
      //    中间断开的槽保持位置不动，避免打乱后续连线。
      let lastUsed = -1;
      const count = Math.max(routeInputs(this).length, this.outputs.length);
      for (let i = count - 1; i >= 0; i--) {
        const ri = routeInputs(this)[i];
        const abs = ri ? this.inputs.indexOf(ri) : -1;
        if ((abs >= 0 && isConnected(this, true, abs)) || isConnected(this, false, i)) {
          lastUsed = i;
          break;
        }
      }
      const target = Math.min(MAX_ROUTES, Math.max(1, lastUsed + 2));

      while (routeInputs(this).length > target) {
        const idx = lastRouteInputIndex(this);
        if (idx < 0) break;
        this.removeInput(idx);
      }
      while (routeInputs(this).length < target) this.addInput(slotName(routeInputs(this).length), "*");
      while (this.outputs.length > target) this.removeOutput(this.outputs.length - 1);
      while (this.outputs.length < target) this.addOutput(slotName(this.outputs.length), "*");

      // 2) 每路独立检测类型；先复位自身槽类型，避免断线后沿用上一次的残留类型。
      //    只改 type / label，name 必须保留 any / any_2 ...；
      //    block / block_mode 的 widget 输入绝不触碰。
      const routes = routeInputs(this);
      for (let i = 0; i < routes.length; i++) {
        const abs = this.inputs.indexOf(routes[i]);
        if (routes[i]) routes[i].type = "*";
        if (this.outputs[i]) this.outputs[i].type = "*";
        let type = resolveSlotType(this, true, abs);
        if (type === "*") type = resolveSlotType(this, false, i);
        const label = type === "*" ? "any" : (LABELS[type.toUpperCase()] || type);
        if (routes[i]) {
          routes[i].type = type;
          routes[i].label = label;
        }
        if (this.outputs[i]) {
          this.outputs[i].type = type;
          this.outputs[i].label = label;
        }
      }

      // 槽数收缩不会自动回收初始按 16 路算出的高度，稳定后主动收掉多余空白。
      // Vue 与经典画布的单行高度不同，分别按各自口径估算；留出 100px 容差，
      // 避免影响用户手动微调的尺寸。
      const fit = this.computeSize?.();
      const fitH = fit && Number.isFinite(fit[1]) ? fit[1] : null;
      if (fitH != null && Array.isArray(this.size) && Number.isFinite(this.size[1])) {
        const isVue = globalThis.LiteGraph?.vueNodesMode === true;
        const rows = Math.max(this.inputs.length, this.outputs.length, 1);
        const targetH = isVue ? Math.max(fitH, 8 + 38 * rows) : fitH;
        if (this.size[1] > targetH + 100) {
          this.setSize?.([Math.max(1, Number(this.size[0]) || fit[0]), targetH]);
        }
      }

      this.setDirtyCanvas?.(true, true);
    };

    const origCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      origCreated?.apply(this, arguments);
      scheduleStabilize(this);
    };

    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      origConfigure?.apply(this, arguments);
      scheduleStabilize(this);
    };

    const origConnections = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function () {
      origConnections?.apply(this, arguments);
      this._hxdStabilizeBound = this._hxdStabilizeBound || (() => this._hxdStabilize?.());
      debounce(this._hxdStabilizeBound);
    };
  },
});
