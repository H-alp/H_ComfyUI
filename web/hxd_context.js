// HXD Context（上下文打包）—— 按类型/名称把 CONTEXT 自动展开接到目标节点，
// 也可把上游节点的输出自动回填到 Context 输入。移植自 rgthree-comfy 的
// web/comfyui/context.js 与 utils.js 中相关函数。
// MIT License · Copyright (c) 2023 Regis Gaughan, III (rgthree)
// 本文件为 rgthree-comfy 的衍生作品，保留原 MIT 许可声明（源插件根目录 LICENSE）。
//
// HXD 改动（相对原作）：
//   - 不继承 RgthreeBaseServerNode，不覆写 LiteGraph.registerNodeType；
//     只在 nodeType.prototype 上挂 connectByType / connectByTypeOutput。
//   - 只移植基础 Context 的自动连线与左右布局；不移植 Context Big/Switch/Merge。
//   - Ctrl 状态自己跟踪，不依赖 rgthree 的 key_events_services。
//   - import 路径 ../../scripts/app.js（web/ 根目录层级）。

import { app } from "../../scripts/app.js";

const CONTEXT_TYPE = "RGTHREE_CONTEXT";
const NODE_NAME = "Context";
const LAYOUT_KEY = "hxd_context_layout";

let hxdContextCtrl = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (event) => {
    if (event.key === "Control") hxdContextCtrl = true;
  });
  window.addEventListener("keyup", (event) => {
    if (event.key === "Control") hxdContextCtrl = false;
  });
  window.addEventListener("blur", () => {
    hxdContextCtrl = false;
  });
}

function normalizedType(slot) {
  const type = slot?.type;
  if (Array.isArray(type)) return "COMBO";
  const value = String(type ?? "");
  return value.includes(",") ? "COMBO" : value;
}

function normalizedName(slot) {
  return String(slot?.name ?? "").toUpperCase().replace("OPT_", "").replace("_NAME", "");
}

// 逐字移植自 context.js 的 findMatchingIndexByTypeOrName。
function findMatchingIndexByTypeOrName(otherNode, otherSlot, ctxSlots) {
  const otherNodeType = String(otherNode?.type ?? "").toUpperCase();
  const otherNodeName = String(otherNode?.title ?? "").toUpperCase();
  const otherSlotType = normalizedType(otherSlot);
  const otherSlotName = normalizedName(otherSlot);
  let index = -1;

  if (["CONDITIONING", "INT", "STRING", "FLOAT", "COMBO"].includes(otherSlotType)) {
    index = ctxSlots.findIndex((ctxSlot) => {
      const ctxSlotName = normalizedName(ctxSlot);
      const ctxSlotType = normalizedType(ctxSlot);
      if (ctxSlotType !== otherSlotType) return false;
      if (
        ctxSlotName === otherSlotName ||
        (ctxSlotName === "SEED" && otherSlotName.includes("SEED")) ||
        (ctxSlotName === "STEP_REFINER" && otherSlotName.includes("AT_STEP")) ||
        (ctxSlotName === "STEP_REFINER" && otherSlotName.includes("REFINER_STEP"))
      ) {
        return true;
      }
      if (
        (otherNodeType.includes("POSITIVE") || otherNodeName.includes("POSITIVE")) &&
        ((ctxSlotName === "POSITIVE" && otherSlotType === "CONDITIONING") ||
          (ctxSlotName === "TEXT_POS_G" && otherSlotName.includes("TEXT_G")) ||
          (ctxSlotName === "TEXT_POS_L" && otherSlotName.includes("TEXT_L")))
      ) {
        return true;
      }
      if (
        (otherNodeType.includes("NEGATIVE") || otherNodeName.includes("NEGATIVE")) &&
        ((ctxSlotName === "NEGATIVE" && otherSlotType === "CONDITIONING") ||
          (ctxSlotName === "TEXT_NEG_G" && otherSlotName.includes("TEXT_G")) ||
          (ctxSlotName === "TEXT_NEG_L" && otherSlotName.includes("TEXT_L")))
      ) {
        return true;
      }
      return false;
    });
  } else {
    index = ctxSlots.map((slot) => normalizedType(slot)).indexOf(otherSlotType);
  }
  return index;
}

function installAutoConnect(nodeType) {
  const originalByType = nodeType.prototype.connectByType;
  nodeType.prototype.connectByType = function (slot, targetNode, targetSlotType, options) {
    let connected = null;
    if (originalByType) {
      try {
        connected = originalByType.apply(this, arguments);
      } catch (error) {
        console.warn("[HXD Context] connectByType failed", error);
      }
    }
    if (connected || slot !== 0 || !targetNode?.inputs) return connected;

    for (let i = 0; i < targetNode.inputs.length; i++) {
      const input = targetNode.inputs[i];
      const occupied = input.link != null || input.linkIds?.length;
      if (occupied && !hxdContextCtrl) continue;
      const outputIndex = findMatchingIndexByTypeOrName(targetNode, input, this.outputs || []);
      if (outputIndex < 0) continue;
      try {
        this.connect(outputIndex, targetNode, i);
      } catch (error) {
        console.warn("[HXD Context] auto connect output failed", error);
      }
    }
    return null;
  };

  const originalByTypeOutput = nodeType.prototype.connectByTypeOutput;
  nodeType.prototype.connectByTypeOutput = function (slot, sourceNode, sourceSlotType, options) {
    let connected = null;
    if (originalByTypeOutput) {
      try {
        connected = originalByTypeOutput.apply(this, arguments);
      } catch (error) {
        console.warn("[HXD Context] connectByTypeOutput failed", error);
      }
    }
    if (connected || slot !== 0 || !sourceNode?.outputs) return connected;

    for (let i = 0; i < sourceNode.outputs.length; i++) {
      const output = sourceNode.outputs[i];
      const occupied = output.links?.length || output.linkIds?.length || output.link != null;
      if (occupied && !hxdContextCtrl) continue;
      const inputIndex = findMatchingIndexByTypeOrName(sourceNode, output, this.inputs || []);
      if (inputIndex < 0) continue;
      try {
        sourceNode.connect(i, this, inputIndex);
      } catch (error) {
        console.warn("[HXD Context] auto connect input failed", error);
      }
    }
    return null;
  };
}

function layoutSide(node) {
  const raw = node.properties?.[LAYOUT_KEY] || node.properties?.connections_layout;
  if (Array.isArray(raw)) return String(raw[0] || "Left");
  return String(raw || "Left");
}

function markSlotDirection(node, isInput, slotIndex, side) {
  const lite = window.LiteGraph;
  if (!lite) return;
  const slot = (isInput ? node.inputs : node.outputs)?.[slotIndex];
  if (!slot) return;
  // 原作布局：Left 时输入在左、输出在右；Right 时反过来。
  const onRight = isInput ? side === "Right" : side === "Left";
  slot.dir = onRight ? lite.RIGHT : lite.LEFT;
}

function installLayout(nodeType) {
  const originalMenu = nodeType.prototype.getExtraMenuOptions;
  nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
    originalMenu?.apply(this, arguments);
    options.unshift(
      {
        content: "HXD: Connections Left → Right (default)",
        callback: () => {
          this.properties = this.properties || {};
          this.properties[LAYOUT_KEY] = "Left";
          this.setDirtyCanvas?.(true, true);
        },
      },
      {
        content: "HXD: Connections Right → Left",
        callback: () => {
          this.properties = this.properties || {};
          this.properties[LAYOUT_KEY] = "Right";
          this.setDirtyCanvas?.(true, true);
        },
      }
    );
  };

  const originalGetConnectionPos = nodeType.prototype.getConnectionPos;
  nodeType.prototype.getConnectionPos = function (isInput, slotIndex, out) {
    const point = originalGetConnectionPos?.apply(this, arguments) || [0, 0];
    const side = layoutSide(this);
    if (side === "Right") {
      point[0] = isInput ? this.pos[0] + this.size[0] : this.pos[0];
    }
    markSlotDirection(this, isInput, slotIndex, side);
    if (out) {
      out[0] = point[0];
      out[1] = point[1];
      return out;
    }
    return point;
  };

  const originalGetInputPos = nodeType.prototype.getInputPos;
  nodeType.prototype.getInputPos = function (slotIndex) {
    const point = originalGetInputPos?.apply(this, arguments) || [0, 0];
    if (layoutSide(this) === "Right") point[0] = this.pos[0] + this.size[0];
    markSlotDirection(this, true, slotIndex, layoutSide(this));
    return point;
  };

  const originalGetOutputPos = nodeType.prototype.getOutputPos;
  nodeType.prototype.getOutputPos = function (slotIndex) {
    const point = originalGetOutputPos?.apply(this, arguments) || [0, 0];
    if (layoutSide(this) === "Right") point[0] = this.pos[0];
    markSlotDirection(this, false, slotIndex, layoutSide(this));
    return point;
  };
}

app.registerExtension({
  name: "HXD.Context",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_NAME) return;
    if (nodeType.prototype._hxdContextHooked) return;
    nodeType.prototype._hxdContextHooked = true;
    installAutoConnect(nodeType);
    installLayout(nodeType);
  },
});

// 原作把 Context 加入 RGTHREE_CONTEXT 的默认下拉节点，方便拖空连线时创建 Context。
setTimeout(() => {
  const lite = window.LiteGraph;
  if (!lite?.slot_types_default_out) return;
  const list = lite.slot_types_default_out[CONTEXT_TYPE] || [];
  if (!list.includes(NODE_NAME)) list.push(NODE_NAME);
  lite.slot_types_default_out[CONTEXT_TYPE] = list;
}, 500);
