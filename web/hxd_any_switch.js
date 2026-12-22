// HXD 任意切换（Any Switch）—— 动态 Any 输入槽 / 沿连线自动跟随类型。
// 移植自 rgthree-comfy 的 web/comfyui/any_switch.js 及其依赖的 utils.js /
// utils_inputs_outputs.js / shared_utils.js 中的相关函数。
// MIT License · Copyright (c) 2023 Regis Gaughan, III (rgthree)
// 本文件为 rgthree-comfy 的衍生作品，保留原 MIT 许可声明（源插件根目录 LICENSE）。
//
// HXD 改动（相对原作）：
//   - 注册名 Any Switch (rgthree) -> AnySwitch，扩展名 rgthree.AnySwitch -> HXD.AnySwitch
//   - 独立单文件：内联 debounce / 移除尾部空输入 / 沿连线找类型 / 连接布局切换，
//     不引入 rgthree 的 base_node.js 全局 LiteGraph.registerNodeType 覆写
//   - import 路径 ../../scripts/app.js（web/ 根目录层级）
//   - 节点构造改为 onNodeCreated 补 5 个空输入（不再继承 RgthreeBaseServerNode）
//
import { app } from "../../scripts/app.js";

const MIN_INPUTS = 4;   // 尾部至少保留的空槽（原作 stabilize 的 minNumber）
const INIT_INPUTS = 5;  // 新建节点时的初始空槽（原作 constructor 的 addAnyInput(5)）

// ---- 内联自 rgthree common/shared_utils.js 的 debounce（按 fn 去抖） ----
const _debounceTimers = new WeakMap();
function debounce(fn, ms = 64) {
  clearTimeout(_debounceTimers.get(fn));
  _debounceTimers.set(fn, setTimeout(() => {
    _debounceTimers.delete(fn);
    try { fn(); } catch (e) { console.warn("[HXD AnySwitch] stabilize failed", e); }
  }, ms));
}

// ---- 内联自 utils_inputs_outputs.js ----
function removeUnusedInputsFromEnd(node, minNumber = MIN_INPUTS) {
  if (node.removed) return;
  for (let i = node.inputs.length - 1; i >= minNumber; i--) {
    if (!node.inputs[i]?.link) node.removeInput(i);
    else break;
  }
}

// ---- 内联自 utils.js 的 getSlotLinks / followConnectionUntilType ----
function getSlotLinks(slot) {
  const links = [];
  if (!slot) return links;
  if (slot.links?.length) {
    for (const id of slot.links) {
      const link = app.graph?.links?.[id];
      if (link) links.push(link);
    }
  }
  if (slot.link) {
    const link = app.graph?.links?.[slot.link];
    if (link) links.push(link);
  }
  return links;
}

// 沿连线找到第一个「具体类型」的插槽。skipSelf 只在第 0 层生效（跳过自身 * 槽）。
function followType(node, isInput, depth = 0, skipSelf = false) {
  if (!node || depth > 8) return null;
  const slots = isInput ? node.inputs : node.outputs;
  if (!slots?.length) return null;
  for (const slot of slots) {
    if (!skipSelf && slot.type && slot.type !== "*") return slot;
    for (const link of getSlotLinks(slot)) {
      const otherId = isInput ? link.origin_id : link.target_id;
      const otherSlotNum = isInput ? link.origin_slot : link.target_slot;
      const other = app.graph?.getNodeById?.(otherId);
      const otherSlots = isInput ? other?.outputs : other?.inputs;
      const connected = otherSlots?.[otherSlotNum];
      if (!connected) continue;
      if (connected.type && connected.type !== "*") return connected;
      // 对端也是 *（典型如 Reroute）：继续沿对端同侧找。
      const nested = followType(other, isInput, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

// ---- 连接布局切换（原作 addConnectionLayoutSupport 的精简独立版） ----
function installConnectionLayout(nodeType) {
  const origMenu = nodeType.prototype.getExtraMenuOptions;
  nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
    origMenu?.apply(this, arguments);
    options.unshift({
      content: "HXD: Inputs on Right",
      callback: () => {
        this.properties = this.properties || {};
        this.properties.hxd_layout = "Right";
        this.setDirtyCanvas?.(true, true);
      },
    }, {
      content: "HXD: Inputs on Left (default)",
      callback: () => {
        this.properties = this.properties || {};
        this.properties.hxd_layout = "Left";
        this.setDirtyCanvas?.(true, true);
      },
    });
  };
  const origPos = nodeType.prototype.getConnectionPos;
  nodeType.prototype.getConnectionPos = function (isInput, slotNum, out) {
    const layout = this.properties?.hxd_layout || "Left";
    const swap = (isInput && layout === "Right") || (!isInput && layout === "Left");
    if (!swap) return origPos?.apply(this, arguments) || [0, 0];
    const lite = window.LiteGraph;
    const step = lite?.NODE_SLOT_HEIGHT || 21;
    const titleH = lite?.NODE_TITLE_HEIGHT || 20;
    const slots = isInput ? this.inputs : this.outputs;
    if (!slots?.[slotNum]) return origPos?.apply(this, arguments) || [0, 0];
    const x = this.pos[0] + this.size[0];
    const y = (this.flags?.collapsed)
      ? this.pos[1] - titleH * 0.5
      : this.pos[1] + (slotNum + 0.7) * step + (this.constructor.slot_start_y || 0);
    if (out) { out[0] = x; out[1] = y; return out; }
    return [x, y];
  };
}

app.registerExtension({
  name: "HXD.AnySwitch",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "AnySwitch") return;

    nodeType.prototype._hxdEnsureInputs = function () {
      while ((this.inputs?.length || 0) < INIT_INPUTS) {
        this.addInput(`any_${String(this.inputs.length + 1).padStart(2, "0")}`, "*");
      }
    };

    nodeType.prototype._hxdStabilize = function () {
      if (!this.inputs) return;
      removeUnusedInputsFromEnd(this, MIN_INPUTS);
      this._hxdEnsureInputs();
      // 输入侧优先、输出侧兜底（原作顺序）
      let src = followType(this, true, 0, true) || followType(this, false, 0, true);
      const type = src?.type || "*";
      this._hxdAnyType = type;
      for (const input of this.inputs) input.type = type;
      for (const output of this.outputs || []) {
        output.type = type;
        output.label = type === "*" ? "*" : String(src?.label || type);
      }
      this.setDirtyCanvas?.(true, true);
    };

    const origCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      origCreated?.apply(this, arguments);
      // 去抖按函数引用去重：绑定一次，后续所有连线事件复用同一函数。
      this._hxdStabilizeBound = () => this._hxdStabilize?.();
      this._hxdEnsureInputs();
      requestAnimationFrame(() => this._hxdStabilize?.());
    };

    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      origConfigure?.apply(this, arguments);
      this._hxdStabilizeBound = this._hxdStabilizeBound || (() => this._hxdStabilize?.());
      this._hxdEnsureInputs();
      requestAnimationFrame(() => this._hxdStabilize?.());
    };

    const origConnections = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function () {
      origConnections?.apply(this, arguments);
      this._hxdStabilizeBound = this._hxdStabilizeBound || (() => this._hxdStabilize?.());
      // 内联 debounce 自身即按 fn 引用调度（返回 void），不要再像 lodash 那样追加 ()，
      // 否则 undefined() 抛 TypeError 并中断工作流加载。
      debounce(this._hxdStabilizeBound);
    };

    installConnectionLayout(nodeType);
  },
});
