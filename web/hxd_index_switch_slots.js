// HXD AnyIndexSwitchHXD —— 按需增长的候选输入槽（默认 1 个，接入后显示下一个）。
//
// 自包含移植自 ComfyUI-WAS-Node-Suite 的 web/interface/grow_sockets.mjs
// （MIT License · Copyright (c) 2023 Jordan Thompson / WASasquatch）。
// 许可证全文见 licenses/ComfyUI-WAS-Node-Suite-LICENSE.txt。
// 本文件为衍生作品，保留原算法：capture / fitSide / dedupe / reorder / link 修复 /
// configure 恢复。HXD 改动：
//   - 只服务 AnyIndexSwitchHXD 一个节点（源作按 GROWING 表处理数十种节点）；
//   - minVisible 由源作默认 2 改为 1（未接入时只显示 1 个入口）；
//   - 去掉 node_preview 的折叠预览（只影响菜单拖拽预览，不影响节点本身）；
//   - 不 import 源插件的其它模块，独立可用。
import { app } from "../../scripts/app.js";

const NODE_TYPE = "AnyIndexSwitchHXD";
const SLOT_NAMES = Array.from({ length: 26 }, (_, i) => `input_${String.fromCharCode(97 + i)}`);
const MIN_VISIBLE = 1;

// —— 以下为 grow_sockets.mjs 核心（仅 inputs 侧需要，保留 link 修复）——

function wired(node, slot) {
  if (!node || slot === undefined || slot < 0) return false;
  if (typeof node.isInputConnected === "function") return node.isInputConnected(slot);
  const link = node.inputs?.[slot]?.link;
  return link !== null && link !== undefined;
}

function asGroups(growable) {
  return (growable ?? []).map((entry) => (Array.isArray(entry) ? entry : [entry]));
}

function lastWiredGroup(node, groups) {
  const byName = new Map((node.inputs ?? []).map((socket, slot) => [socket.name, slot]));
  let lastUsed = -1;
  groups.forEach((names, index) => {
    if (names.some((name) => wired(node, byName.get(name) ?? -1))) lastUsed = index;
  });
  return lastUsed;
}

function drawnGroups(count, reading = {}) {
  const minVisible = Number.isFinite(reading.minVisible) ? reading.minVisible : MIN_VISIBLE;
  const lastWired = Number.isFinite(reading.lastWired) ? reading.lastWired : -1;
  const wanted = Math.max(minVisible, Math.min(lastWired + 2, count));
  return (index) => index < wanted;
}

function dedupe(node) {
  const sockets = node.inputs;
  if (!Array.isArray(sockets)) return false;
  const keep = new Map();
  sockets.forEach((socket, slot) => {
    const held = keep.get(socket.name);
    if (held === undefined || (!wired(node, held) && wired(node, slot))) keep.set(socket.name, slot);
  });
  const doomed = [];
  sockets.forEach((socket, slot) => {
    if (keep.get(socket.name) !== slot) doomed.push(slot);
  });
  for (let i = doomed.length - 1; i >= 0; i -= 1) node.removeInput(doomed[i]);
  return doomed.length > 0;
}

function linksEndingAt(graph, node) {
  const links = graph.links instanceof Map ? [...graph.links.values()] : Object.values(graph.links ?? {});
  return links.filter((link) => link && String(link.target_id) === String(node.id));
}

function linksBySocket(graph, node) {
  const held = new Map();
  const hold = (name, link) => {
    if (name === undefined || !link) return;
    if (!held.has(name)) held.set(name, []);
    held.get(name).push(link);
  };
  if (typeof node.getInputLink === "function") {
    node.inputs.forEach((socket, slot) => hold(socket.name, node.getInputLink(slot)));
    return held;
  }
  const names = node.inputs.map((socket) => socket.name);
  for (const link of linksEndingAt(graph, node)) hold(names[link.target_slot], link);
  return held;
}

function moveTargets(moves, resident) {
  const pending = new Map([...moves].filter(([link, slot]) => link.target_slot !== slot));
  while (pending.size > 0) {
    let progressed = false;
    for (const [link, slot] of pending) {
      const taken = [...pending.keys()].some((other) => other !== link && other.target_slot === slot);
      if (taken) continue;
      link.target_slot = slot;
      pending.delete(link);
      progressed = true;
    }
    if (progressed) continue;
    const occupied = new Set([...resident, ...moves.keys()].map((link) => link.target_slot));
    let free = 0;
    while (occupied.has(free)) free += 1;
    const [link] = pending.keys();
    link.target_slot = free;
    if (link.target_slot !== free) break;
  }
  return [...moves].filter(([link, slot]) => link.target_slot !== slot).map(([link]) => link);
}

function reorder(node, order) {
  const sockets = node.inputs;
  if (!Array.isArray(sockets)) return;
  const rank = new Map(order.map((name, index) => [name, index]));
  const place = (socket) => rank.get(socket.name) ?? order.length;
  if (sockets.every((socket, slot) => slot === 0 || place(sockets[slot - 1]) <= place(socket))) return;
  const graph = node.graph;
  const held = graph ? linksBySocket(graph, node) : new Map();
  sockets.sort((a, b) => place(a) - place(b));
  const moves = new Map();
  sockets.forEach((socket, slot) => {
    for (const link of held.get(socket.name) ?? []) moves.set(link, slot);
  });
  const stranded = moveTargets(moves, graph ? linksEndingAt(graph, node) : []);
  if (stranded.length) {
    console.error(`[HXD IndexSwitch] node #${node.id}: links ${stranded.map((l) => l.id).join(", ")} could not be moved with their sockets.`);
  }
}

function fitSide(node, plan, drawn) {
  const sockets = node.inputs;
  if (!Array.isArray(sockets) || plan.types.size === 0) return false;
  const present = new Set(sockets.map((socket) => socket.name));
  let changed = false;
  for (let index = plan.groups.length - 1; index >= 0; index -= 1) {
    if (drawn(index)) continue;
    for (const name of plan.groups[index]) {
      if (!present.has(name)) continue;
      const slot = sockets.findIndex((s) => s.name === name);
      if (slot === -1 || wired(node, slot)) continue;
      node.removeInput(slot);
      present.delete(name);
      changed = true;
    }
  }
  for (let index = 0; index < plan.groups.length; index += 1) {
    if (!drawn(index)) continue;
    for (const name of plan.groups[index]) {
      if (present.has(name)) continue;
      const declared = plan.types.get(name);
      if (!declared) continue;
      node.addInput(name, declared.type, declared.options);
      present.add(name);
      changed = true;
    }
  }
  if (changed) reorder(node, plan.order);
  return changed;
}

function capture(node, groups) {
  const sockets = Array.isArray(node.inputs) ? node.inputs : [];
  const declared = new Set(sockets.map((socket) => socket.name));
  const sideGroups = groups.map((names) => names.filter((name) => declared.has(name)));
  const names = sideGroups.flat();
  const types = new Map();
  for (const socket of sockets) {
    if (!names.includes(socket.name)) continue;
    types.set(socket.name, {
      type: socket.type,
      options: { shape: socket.shape, label: socket.label, localized_name: socket.localized_name },
    });
  }
  return { order: sockets.map((socket) => socket.name), groups: sideGroups, types };
}

function matchSaved(node, plan, saved) {
  const sockets = node.inputs;
  if (!Array.isArray(sockets) || !Array.isArray(saved) || plan.types.size === 0) return;
  const growable = new Set(plan.groups.flat());
  const savedNames = saved.map((socket) => socket?.name);
  for (const name of savedNames) {
    if (!growable.has(name) || sockets.some((socket) => socket.name === name)) continue;
    const declared = plan.types.get(name);
    if (declared) node.addInput(name, declared.type, declared.options);
  }
  const placed = new Set();
  const ordered = [];
  for (const name of savedNames) {
    const socket = sockets.find((candidate) => candidate.name === name && !placed.has(candidate));
    if (!socket) continue;
    placed.add(socket);
    ordered.push(socket);
  }
  for (const socket of sockets) {
    if (placed.has(socket) || growable.has(socket.name)) continue;
    ordered.push(socket);
  }
  sockets.splice(0, sockets.length, ...ordered);
}

function growSockets(node, growable) {
  const groups = asGroups(growable);
  const plan = capture(node, groups);
  const fit = () => {
    try {
      const drawn = drawnGroups(groups.length, { minVisible: MIN_VISIBLE, lastWired: lastWiredGroup(node, groups) });
      const deduped = dedupe(node);
      const changed = fitSide(node, plan, drawn);
      reorder(node, plan.order);
      if (!changed && !deduped) return;
      const computed = node.computeSize?.();
      if (computed) node.setSize?.([node.size[0], computed[1]]);
      node.graph?.setDirtyCanvas?.(true, true);
    } catch (error) {
      console.error(`[HXD IndexSwitch] Failed to fit ${node?.type}'s sockets:`, error);
    }
  };

  let settled = false;
  let configuring = 0;
  let fitQueued = false;
  const queueFit = () => {
    if (fitQueued) return;
    fitQueued = true;
    queueMicrotask(() => {
      fitQueued = false;
      if (configuring > 0) return;
      settled = true;
      fit();
    });
  };
  const refit = () => {
    if (!settled || configuring > 0) queueFit();
    else fit();
  };

  const originalConnections = node.onConnectionsChange;
  node.onConnectionsChange = function (...args) {
    const result = originalConnections?.apply(this, args);
    queueFit();
    return result;
  };

  const originalConfigure = node.configure;
  if (typeof originalConfigure === "function") {
    node.configure = function (...args) {
      configuring += 1;
      try {
        const info = args[0];
        const linked = node.graph && linksEndingAt(node.graph, node).length;
        if (info && (!settled || !linked)) matchSaved(node, plan, info.inputs);
        return originalConfigure.apply(this, args);
      } finally {
        configuring -= 1;
        queueFit();
      }
    };
  }
  const originalOnConfigure = node.onConfigure;
  node.onConfigure = function (...args) {
    const result = originalOnConfigure?.apply(this, args);
    queueFit();
    return result;
  };

  queueFit();
  return refit;
}

app.registerExtension({
  name: "HXD.IndexSwitch.GrowingSockets",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const proto = nodeType.prototype;
    if (proto.__hxdIndexSwitchGrow) return;
    proto.__hxdIndexSwitchGrow = true;
    const orig = proto.onNodeCreated;
    proto.onNodeCreated = function () {
      const result = orig?.apply(this, arguments);
      try {
        growSockets(this, SLOT_NAMES);
      } catch (error) {
        console.error("[HXD IndexSwitch] Failed to grow:", error);
      }
      return result;
    };
  },
});
