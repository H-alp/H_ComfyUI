// HXD 节点插入 / 抖动断连 —— 移植自 ComfyUI-KJNodes 的两个前端交互扩展：
//   web/js/node_insert.js        (Node Insert：按住激活键把节点拖到连线上插入)
//   web/js/shake_to_disconnect.js (Shake to Disconnect：抖动节点断开其连线，含直通旁路)
// Copyright (C) kijai / ComfyUI-KJNodes contributors。GPL-3.0 衍生作品，
// 许可证全文见 licenses/ComfyUI-KJNodes-LICENSE.txt。
//
// HXD 改动（相对原作）：
//   - 合并为单文件，共用 pointer 状态与内联 utility（不引 KJNodes 的 utility.js / window.comfyAPI）；
//   - 直接 import ../../scripts/app.js；
//   - 扩展名/设置 id/命令 id/快捷键命令全部加 HXD. 前缀，避免与将来安装的 KJNodes 冲突；
//   - 激活键改为可配置修饰键（默认 Ctrl，兼容 Mac Command），不再占用 ComfyUI 键位绑定，
//     避免与用户把 D 绑给 bypass 等自定义键位冲突；开发者原作默认 D，此处按需求调整；
//   - 默认值：Node Insert = hotkey（按住 Ctrl），Shake = 关闭（需设置开启）。
import { app } from "../../scripts/app.js";

// ——— 内联 utility（来自 KJNodes web/js/utility.js，仅取本文件用到的 5 个）———
function chainCallback(object, property, callback) {
  if (object == undefined) return;
  if (property in object) {
    const orig = object[property];
    object[property] = function () {
      const r = orig.apply(this, arguments);
      callback.apply(this, arguments);
      return r;
    };
  } else {
    object[property] = callback;
  }
}
function clientToCanvas(lgCanvas, clientX, clientY) {
  const rect = lgCanvas.canvas.getBoundingClientRect();
  return [
    (clientX - rect.left) / lgCanvas.ds.scale - lgCanvas.ds.offset[0],
    (clientY - rect.top) / lgCanvas.ds.scale - lgCanvas.ds.offset[1],
  ];
}
function getNodeAtPoint(graph, cx, cy) {
  for (let i = graph._nodes.length - 1; i >= 0; i--) {
    if (graph._nodes[i].isPointInside(cx, cy)) return graph._nodes[i];
  }
  return null;
}
export function typesCompatible(a, b) {
  if (a === "*" || b === "*") return true;
  if (a === b) return true;
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.toUpperCase() === b.toUpperCase()) return true;
  if (a.includes(",") || b.includes(",")) {
    const at = a.toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
    const bt = b.toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
    if (at.includes("*") || bt.includes("*")) return true;
    return at.some((t) => bt.includes(t));
  }
  return false;
}
function getSlotPos(node, isInput, slotIdx) {
  if (isInput && node.getInputPos) return node.getInputPos(slotIdx);
  if (!isInput && node.getOutputPos) return node.getOutputPos(slotIdx);
  const out = [0, 0];
  node.getConnectionPos(isInput, slotIdx, out);
  return out;
}

// ——— Node Insert ———
const insertState = {
  pointerDown: false, hasMoved: false, insertKeyDown: false,
  draggedNode: null, startPos: null, insertTargetLink: null, insertSlots: null,
  insertOriginNode: null, insertDestNode: null, lastScanTime: 0, animating: false,
};

function bezierAt(p0, p1, p2, p3, t) {
  const u = 1 - t, uu = u * u, uuu = uu * u, tt = t * t, ttt = tt * t;
  return [
    uuu * p0[0] + 3 * uu * t * p1[0] + 3 * u * tt * p2[0] + ttt * p3[0],
    uuu * p0[1] + 3 * uu * t * p1[1] + 3 * u * tt * p2[1] + ttt * p3[1],
  ];
}
const bezierOffsetX = (from, to) => Math.max(Math.abs(to[0] - from[0]) * 0.5, 50);

/** 纯函数：贝塞尔采样命中检测的核心距离判据可离线验证；此处给节点中心距离比较。 */
export function findLinkUnderNode(graph, draggedNode) {
  const bounds = draggedNode.getBounding?.();
  const nodeX = bounds ? bounds[0] : draggedNode.pos[0];
  const nodeY = bounds ? bounds[1] : draggedNode.pos[1];
  const nodeW = bounds ? bounds[2] : (draggedNode.size[0] || 100);
  const nodeH = bounds ? bounds[3] : (draggedNode.size[1] || 60);
  const nodeCx = nodeX + nodeW / 2, nodeCy = nodeY + nodeH / 2;
  let bestLink = null, bestDist = Infinity;
  const links = graph.links;
  if (!links) return null;
  for (const link of links.values()) {
    if (!link) continue;
    if (link.origin_id === draggedNode.id || link.target_id === draggedNode.id) continue;
    const originNode = graph.getNodeById(link.origin_id);
    const targetNode = graph.getNodeById(link.target_id);
    if (!originNode || !targetNode) continue;
    const oW = originNode.size?.[0] || 100, oH = originNode.size?.[1] || 60;
    const tW = targetNode.size?.[0] || 100, tH = targetNode.size?.[1] || 60;
    const cMinX = Math.min(originNode.pos[0], targetNode.pos[0]);
    const cMaxX = Math.max(originNode.pos[0] + oW, targetNode.pos[0] + tW);
    const cMinY = Math.min(originNode.pos[1], targetNode.pos[1]) - 50;
    const cMaxY = Math.max(originNode.pos[1] + oH, targetNode.pos[1] + tH) + 50;
    if (cMaxX < nodeX || cMinX > nodeX + nodeW || cMaxY < nodeY || cMinY > nodeY + nodeH) continue;
    const outPos = getSlotPos(originNode, false, link.origin_slot);
    const inPos = getSlotPos(targetNode, true, link.target_slot);
    const lMinX = Math.min(outPos[0], inPos[0]), lMaxX = Math.max(outPos[0], inPos[0]);
    const lMinY = Math.min(outPos[1], inPos[1]) - 50, lMaxY = Math.max(outPos[1], inPos[1]) + 50;
    if (lMaxX < nodeX || lMinX > nodeX + nodeW || lMaxY < nodeY || lMinY > nodeY + nodeH) continue;
    const offsetX = bezierOffsetX(outPos, inPos);
    const p0 = outPos, p1 = [outPos[0] + offsetX, outPos[1]];
    const p2 = [inPos[0] - offsetX, inPos[1]], p3 = inPos;
    for (let i = 0; i <= 20; i++) {
      const pt = bezierAt(p0, p1, p2, p3, i / 20);
      if (pt[0] >= nodeX && pt[0] <= nodeX + nodeW && pt[1] >= nodeY && pt[1] <= nodeY + nodeH) {
        const d = Math.hypot(pt[0] - nodeCx, pt[1] - nodeCy);
        if (d < bestDist) { bestDist = d; bestLink = link; }
        break;
      }
    }
  }
  return bestLink;
}
export function findInsertSlots(node, linkType) {
  const inputSlot = node.inputs?.findIndex((i) => i.link == null && typesCompatible(linkType, i.type)) ?? -1;
  const outputSlot = node.outputs?.findIndex((o) => typesCompatible(linkType, o.type)) ?? -1;
  if (inputSlot === -1 || outputSlot === -1) return null;
  return { inputSlot, outputSlot };
}
function executeNodeInsert(canvas, node, link) {
  const graph = canvas.graph || app.graph;
  const originNode = graph.getNodeById(link.origin_id);
  const targetNode = graph.getNodeById(link.target_id);
  if (!originNode || !targetNode) return;
  const slots = findInsertSlots(node, link.type);
  if (!slots) return;
  const originSlot = link.origin_slot, targetSlot = link.target_slot;
  targetNode.disconnectInput(targetSlot);
  originNode.connect(originSlot, node, slots.inputSlot);
  node.connect(slots.outputSlot, targetNode, targetSlot);
  graph.change();
  canvas.setDirty(true, true);
}
function setInsertTarget(link, graph, slots = null) {
  if (link === insertState.insertTargetLink) return;
  if (insertState.insertTargetLink) delete insertState.insertTargetLink._dragging;
  if (link) {
    link._dragging = true;
    insertState.insertSlots = slots ?? findInsertSlots(insertState.draggedNode, link.type);
    insertState.insertOriginNode = graph.getNodeById(link.origin_id);
    insertState.insertDestNode = graph.getNodeById(link.target_id);
  } else {
    insertState.insertSlots = null;
    insertState.insertOriginNode = null;
    insertState.insertDestNode = null;
  }
  insertState.insertTargetLink = link;
}
function getTypeColor(lgCanvas, slotType) {
  if (slotType && LGraphCanvas.link_type_colors && LGraphCanvas.link_type_colors[slotType]) {
    return LGraphCanvas.link_type_colors[slotType];
  }
  return lgCanvas.default_link_color || "#AAA";
}
function drawGhostLink(ctx, from, to, color, alpha, drawTime) {
  const offsetX = bezierOffsetX(from, to);
  ctx.beginPath();
  ctx.moveTo(from[0], from[1]);
  ctx.bezierCurveTo(from[0] + offsetX, from[1], to[0] - offsetX, to[1], to[0], to[1]);
  ctx.strokeStyle = color; ctx.globalAlpha = alpha; ctx.lineWidth = 2.5;
  ctx.setLineDash([8, 4]); ctx.lineDashOffset = -(drawTime ?? performance.now()) / 50;
  ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
}
function drawSlotHighlight(ctx, pos, color, alpha) {
  ctx.beginPath(); ctx.arc(pos[0], pos[1], 6, 0, Math.PI * 2);
  ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = 1;
}
function drawGhostSegment(ctx, from, to, color, now) {
  drawGhostLink(ctx, from, to, color, 0.8, now);
  drawSlotHighlight(ctx, from, color, 0.6);
  drawSlotHighlight(ctx, to, color, 0.6);
}
function drawInsertPreview(ctx, lgCanvas) {
  const { insertTargetLink: link, insertSlots: slots, insertOriginNode, insertDestNode, draggedNode } = insertState;
  if (!link || !slots || !insertOriginNode || !insertDestNode || !draggedNode) return;
  const now = performance.now();
  const color = getTypeColor(lgCanvas, link.type);
  drawGhostSegment(ctx, getSlotPos(insertOriginNode, false, link.origin_slot), getSlotPos(draggedNode, true, slots.inputSlot), color, now);
  drawGhostSegment(ctx, getSlotPos(draggedNode, false, slots.outputSlot), getSlotPos(insertDestNode, true, link.target_slot), color, now);
}
function startAnimLoop(lgCanvas) {
  if (insertState.animating) return;
  insertState.animating = true;
  function tick() {
    if (!insertState.insertTargetLink) { insertState.animating = false; lgCanvas.setDirty(true, true); return; }
    const graph = lgCanvas.graph || app.graph;
    const stored = graph?.links?.get(insertState.insertTargetLink.id);
    if (stored !== insertState.insertTargetLink) {
      setInsertTarget(null); insertState.animating = false; lgCanvas.setDirty(true, true); return;
    }
    lgCanvas.setDirty(true, false);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}
function clearInsertState() {
  setInsertTarget(null);
  insertState.pointerDown = false; insertState.hasMoved = false;
  insertState.draggedNode = null; insertState.startPos = null;
}

// ——— Shake to Disconnect ———
const shakeState = {
  pointerDown: false, lastDelta: [0, 0], lastPos: null, reversalTimes: [], lastScanTime: 0, triggered: false,
};
const shakeSettings = { enabled: false, reversalsNeeded: 3 }; // 原作 enabled 默认 false
function getNodeAnchor(node) { return [node.pos[0], node.pos[1]]; }
function getDraggedNodes(lgCanvas) {
  const items = lgCanvas.selectedItems;
  if (!items || items.size === 0) return [];
  return [...items].filter((n) => n.inputs || n.outputs);
}
function nodeHasLinks(node) {
  if (node.inputs?.some((i) => i.link != null)) return true;
  if (node.outputs?.some((o) => o.links?.length > 0)) return true;
  return false;
}
function executeShakeBreak(draggedNodes, graph, lgCanvas) {
  if (draggedNodes.length === 0) return;
  const selectedIds = new Set(draggedNodes.map((n) => n.id));
  lgCanvas.emitBeforeChange?.(); graph.beforeChange?.();
  try {
    for (const node of draggedNodes) shakeBypassExternal(node, selectedIds, graph);
    for (const node of draggedNodes) shakeDisconnectExternal(node, selectedIds, graph);
  } finally {
    graph.afterChange?.(); lgCanvas.emitAfterChange?.();
  }
  lgCanvas.setDirty(true, true);
  shakeState.triggered = true; shakeState.reversalTimes = [];
}
function shakeBypassExternal(node, selectedIds, graph) {
  const inputs = node.inputs || [];
  for (let i = 0; i < inputs.length; i++) {
    if (inputs[i].link == null) continue;
    const inLink = graph.getLink(inputs[i].link);
    if (!inLink || selectedIds.has(inLink.origin_id)) continue;
    const inNode = graph.getNodeById(inLink.origin_id);
    if (!inNode) continue;
    traceAndBypass(node, i, inNode, inLink, selectedIds, graph, new Set());
  }
}
function traceAndBypass(currentNode, slot, inNode, inLink, selectedIds, graph, visited) {
  const key = `${currentNode.id}:${slot}`;
  if (visited.has(key)) return;
  visited.add(key);
  const output = currentNode.outputs?.[slot];
  if (!output?.links?.length) return;
  for (const outLinkId of [...output.links]) {
    const outLink = graph.getLink(outLinkId);
    if (!outLink) continue;
    if (selectedIds.has(outLink.target_id)) {
      const nextNode = graph.getNodeById(outLink.target_id);
      if (nextNode) traceAndBypass(nextNode, outLink.target_slot, inNode, inLink, selectedIds, graph, visited);
    } else {
      const outNode = graph.getNodeById(outLink.target_id);
      if (outNode) inNode.connect(inLink.origin_slot, outNode, outLink.target_slot, inLink.parentId);
    }
  }
}
function shakeDisconnectExternal(node, selectedIds, graph) {
  if (node.inputs) {
    for (let i = 0; i < node.inputs.length; i++) {
      const linkId = node.inputs[i].link;
      if (linkId == null) continue;
      const link = graph.getLink(linkId);
      if (!link || selectedIds.has(link.origin_id)) continue;
      node.disconnectInput(i, true);
    }
  }
  if (node.outputs) {
    for (let o = 0; o < node.outputs.length; o++) {
      const links = node.outputs[o].links;
      if (!links?.length) continue;
      for (const linkId of [...links]) {
        const link = graph.getLink(linkId);
        if (!link || selectedIds.has(link.target_id)) continue;
        const targetNode = graph.getNodeById(link.target_id);
        if (targetNode) targetNode.disconnectInput(link.target_slot, true);
        else if (link.target_id === graph.outputNode?.id) graph.outputNode.slots[link.target_slot]?.disconnect();
      }
    }
  }
}
function clearShakeState() {
  shakeState.pointerDown = false; shakeState.lastDelta = [0, 0];
  shakeState.lastPos = null; shakeState.reversalTimes = [];
  shakeState.lastScanTime = 0; shakeState.triggered = false;
}

// ——— 激活键：可配置修饰键（默认 Ctrl，Mac 上 Command 同效）———
// 不再占用 ComfyUI 键位绑定系统：用户常把 D 等字母键绑给 bypass 等操作，
// 走键位绑定会冲突。这里直接监听原生 keydown/keyup 的修饰键状态。
function activationChoice() {
  return app.ui.settings?.getSettingValue?.("HXD.nodeInsertKey") ?? "ctrl";
}
function activationHeld(e) {
  const choice = activationChoice();
  if (choice === "alt") return !!e.altKey;
  if (choice === "shift") return !!e.shiftKey;
  return !!(e.ctrlKey || e.metaKey); // ctrl：Windows=Ctrl，Mac=Command
}
function activationKeyReleased(e) {
  const choice = activationChoice();
  const key = e.key?.toLowerCase();
  if (choice === "alt") return key === "alt";
  if (choice === "shift") return key === "shift";
  return key === "control" || key === "meta";
}
function activateInsert(lgCanvas) {
  if (!insertState.draggedNode) return;
  const graph = lgCanvas?.graph || app.graph;
  if (!graph) return;
  const link = findLinkUnderNode(graph, insertState.draggedNode);
  if (link && findInsertSlots(insertState.draggedNode, link.type)) {
    setInsertTarget(link, graph);
    startAnimLoop(lgCanvas || app.canvas);
  }
}

// ——— 注册：Node Insert ———
app.registerExtension({
  name: "HXD.NodeInsert",
  settings: [
    {
      id: "HXD.nodeInsertMode",
      name: "节点插入：激活方式",
      category: ["HXD", "节点插入 / 抖动断连", "节点插入激活方式"],
      tooltip: "Always：把兼容节点拖到连线上即预览插入。Hotkey：仅按住下方「激活键」时激活。Disabled：关闭。",
      type: "combo", defaultValue: "hotkey", options: ["always", "hotkey", "disabled"],
    },
    {
      id: "HXD.nodeInsertKey",
      name: "节点插入：激活键",
      category: ["HXD", "节点插入 / 抖动断连", "节点插入激活键"],
      tooltip: "按住哪个键再拖动节点即可插入连线。Ctrl 在 Mac 上等同 Command。注意 Ctrl 也用于多选与「Ctrl+左键恢复默认值」，若冲突可改选 Alt 或 Shift。",
      type: "combo", defaultValue: "ctrl", options: ["ctrl", "alt", "shift"],
    },
  ],
  commands: [
    {
      id: "HXD.NodeInsertMode",
      label: "节点插入模式（按住激活，可在设置改激活键）",
      active: () => insertState.insertKeyDown,
      function: () => { activateInsert(app.canvas); },
    },
  ],
  setup() {
    const lgCanvas = app.canvas;
    const canvasEl = lgCanvas.canvas;
    document.addEventListener("keydown", (e) => {
      if (e.repeat) return;
      if (!activationHeld(e)) return;
      if (insertState.insertKeyDown) return;
      insertState.insertKeyDown = true;
      activateInsert(lgCanvas);
    }, true);
    document.addEventListener("keyup", (e) => {
      if (!insertState.insertKeyDown) return;
      if (!activationKeyReleased(e)) return;
      insertState.insertKeyDown = false;
      if (insertState.insertTargetLink) { setInsertTarget(null); lgCanvas.setDirty(false, true); }
    });
    const dropTransient = () => {
      insertState.insertKeyDown = false;
      clearInsertState(); lgCanvas.setDirty(false, true);
    };
    window.addEventListener("blur", dropTransient);
    document.addEventListener("visibilitychange", () => { if (document.hidden) dropTransient(); });
    document.addEventListener("pointercancel", dropTransient, true);

    const graphRoot = canvasEl.parentElement;
    document.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const onCanvas = e.target === canvasEl;
      const vueNodeEl = graphRoot?.contains(e.target) ? e.target?.closest?.("[data-node-id]") : null;
      if (!onCanvas && !vueNodeEl) return;
      insertState.pointerDown = true; insertState.hasMoved = false;
      const graph = lgCanvas.graph || app.graph;
      if (graph) {
        let node = null;
        if (vueNodeEl) {
          const nodeId = parseInt(vueNodeEl.getAttribute("data-node-id"));
          if (Number.isFinite(nodeId)) node = graph.getNodeById(nodeId);
        } else {
          const [cx, cy] = clientToCanvas(lgCanvas, e.clientX, e.clientY);
          node = getNodeAtPoint(graph, cx, cy);
        }
        if (node && (node.inputs || node.outputs)) {
          insertState.draggedNode = node;
          insertState.startPos = node.pos ? [node.pos[0], node.pos[1]] : null;
        }
      }
    }, true);
    document.addEventListener("pointermove", () => {
      if (!insertState.pointerDown) return;
      if (lgCanvas.connecting_links?.length) return;
      if (lgCanvas.resizing_node) return;
      if (lgCanvas.node_widget) return;
      const mode = app.ui.settings.getSettingValue("HXD.nodeInsertMode") ?? "always";
      if (mode === "disabled") return;
      insertState.hasMoved = true;
      const active = mode === "always" || insertState.insertKeyDown;
      if (!active) { setInsertTarget(null); return; }
      if (!insertState.draggedNode) return;
      const selected = lgCanvas.selected_nodes;
      if (selected) {
        const count = selected instanceof Map ? selected.size : Object.keys(selected).length;
        if (count > 1) { setInsertTarget(null); return; }
      }
      const np = insertState.draggedNode.pos;
      if (!np || !insertState.startPos || (np[0] === insertState.startPos[0] && np[1] === insertState.startPos[1])) {
        setInsertTarget(null); return;
      }
      const graph = lgCanvas.graph || app.graph;
      if (!graph) return;
      const now = performance.now();
      const nodeCount = graph._nodes?.length ?? 0;
      const throttle = nodeCount > 200 ? 50 : nodeCount > 100 ? 32 : 16;
      if (now - insertState.lastScanTime < throttle) return;
      insertState.lastScanTime = now;
      const link = findLinkUnderNode(graph, insertState.draggedNode);
      const slots = link ? findInsertSlots(insertState.draggedNode, link.type) : null;
      const wasIdle = !insertState.insertTargetLink;
      if (link && slots) {
        setInsertTarget(link, graph, slots);
        if (wasIdle) startAnimLoop(lgCanvas);
      } else {
        setInsertTarget(null);
      }
    }, true);
    document.addEventListener("pointerup", (e) => {
      if (e.button !== 0) return;
      if (!insertState.pointerDown) return;
      if (insertState.insertTargetLink && insertState.draggedNode && insertState.hasMoved && !insertState.draggedNode.flags?.pinned) {
        delete insertState.insertTargetLink._dragging;
        executeNodeInsert(lgCanvas, insertState.draggedNode, insertState.insertTargetLink);
      }
      clearInsertState();
    }, true);
    chainCallback(lgCanvas, "onDrawForeground", function (ctx) {
      if (insertState.insertTargetLink) drawInsertPreview(ctx, lgCanvas);
    });
  },
});

// ——— 注册：Shake to Disconnect ———
app.registerExtension({
  name: "HXD.ShakeToDisconnect",
  settings: [
    {
      id: "HXD.shakeToDisconnect",
      name: "启用抖动断连",
      category: ["HXD", "节点插入 / 抖动断连", "启用抖动断连"],
      tooltip: "快速来回抖动选中的节点即可断开其连线。会做直通旁路（同删除节点效果）；多选时保留彼此之间的连线并沿链传递。",
      type: "boolean", defaultValue: false,
      onChange: (v) => { shakeSettings.enabled = !!v; },
    },
    {
      id: "HXD.shakeReversals",
      name: "所需往返次数",
      category: ["HXD", "节点插入 / 抖动断连", "所需往返次数"],
      tooltip: "触发断连所需的方向反转次数。越小越灵敏（轻微晃动即触发），越大越需要明显抖动。",
      type: "slider", defaultValue: 3, attrs: { min: 2, max: 6, step: 1 },
      onChange: (v) => { shakeSettings.reversalsNeeded = Number(v) || 3; },
    },
  ],
  setup() {
    const lgCanvas = app.canvas;
    const canvasEl = lgCanvas.canvas;
    document.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const onCanvas = e.target === canvasEl;
      const onVueNode = e.target?.closest?.("[data-node-id]");
      if (!onCanvas && !onVueNode) return;
      shakeState.pointerDown = true; shakeState.lastDelta = [0, 0];
      shakeState.lastPos = null; shakeState.reversalTimes = []; shakeState.triggered = false;
    }, true);
    document.addEventListener("pointermove", () => {
      if (!shakeState.pointerDown) return;
      if (shakeState.triggered) return;
      if (lgCanvas.connecting_links?.length) return;
      if (lgCanvas.resizing_node) return;
      if (lgCanvas.node_widget) return;
      if (!shakeSettings.enabled) return;
      const graph = lgCanvas.graph || app.graph;
      if (!graph) return;
      const now = performance.now();
      const nodeCount = graph._nodes?.length ?? 0;
      const throttle = nodeCount > 200 ? 50 : nodeCount > 100 ? 32 : 16;
      if (now - shakeState.lastScanTime < throttle) return;
      shakeState.lastScanTime = now;
      const draggedNodes = getDraggedNodes(lgCanvas);
      if (draggedNodes.length === 0) return;
      const curPos = getNodeAnchor(draggedNodes[0]);
      if (shakeState.lastPos) {
        const scale = lgCanvas.ds?.scale ?? 1;
        const sdx = (curPos[0] - shakeState.lastPos[0]) * scale;
        const sdy = (curPos[1] - shakeState.lastPos[1]) * scale;
        const dot = sdx * shakeState.lastDelta[0] + sdy * shakeState.lastDelta[1];
        const magnitude = Math.sqrt(sdx * sdx + sdy * sdy);
        if (dot < 0 && magnitude > 5) shakeState.reversalTimes.push(now);
        if (magnitude > 2) shakeState.lastDelta = [sdx, sdy];
      }
      shakeState.lastPos = curPos;
      const cutoff = now - 600;
      while (shakeState.reversalTimes.length && shakeState.reversalTimes[0] < cutoff) shakeState.reversalTimes.shift();
      if (shakeState.reversalTimes.length >= shakeSettings.reversalsNeeded && draggedNodes.some(nodeHasLinks)) {
        executeShakeBreak(draggedNodes, graph, lgCanvas);
      }
    }, true);
    document.addEventListener("pointerup", (e) => {
      if (e.button !== 0) return;
      clearShakeState();
    }, true);
  },
});

console.info(`[HXD.NodeInsert/Shake] 节点插入(按住Ctrl，可在设置改为Alt/Shift) 与 抖动断连(默认关闭) 已加载`);
