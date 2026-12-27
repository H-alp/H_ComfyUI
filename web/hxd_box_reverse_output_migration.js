// HXD 节点顺序迁移：
// 1) H_Box Reverse Prompt (Qwen-VL) 输出口重排：旧工作流按整数 origin_slot 保存连线，
//    输出口顺序调整为 json / moss_json / flux3_json / ideogram_json / raw_output /
//    summary / caption / width / height 后，加载前按出口名把旧连线重映射到新下标。
// 2) H_Layout Prompt 的 target_format 从末尾移到最上：把旧 widgets_values 末尾的
//    格式值移到第一位，避免其余控件错位。
// 仅改已确认是旧顺序的节点，重复加载幂等。
import { app } from "../../scripts/app.js";

const NODE_TYPE = "HBoxReversePromptFromQwenVL";
const LAYOUT_NODE_TYPE = "HLayoutPrompt";
const TARGET_FORMATS = new Set(["MOSS-Image", "Ideogram 4.6", "FLUX 3 Klein Layout"]);
export const OLD_OUTPUTS = [
  "json", "moss_json", "raw_output", "summary", "caption",
  "width", "height", "ideogram_json", "flux_json",
];
export const NEW_OUTPUTS = [
  "json", "moss_json", "flux3_json", "ideogram_json",
  "raw_output", "summary", "caption", "width", "height",
];
// 旧下标 -> 新下标：[0,1,4,5,6,7,8,3,2]
export const OLD_TO_NEW = OLD_OUTPUTS.map((name) =>
  NEW_OUTPUTS.indexOf(name === "flux_json" ? "flux3_json" : name));

function isOldLayout(node) {
  const outs = node?.outputs;
  if (!Array.isArray(outs)) return false;
  const oldHit = (outs[2]?.name === "raw_output") ||
    (outs[7]?.name === "ideogram_json") ||
    (outs[8]?.name === "flux_json");
  const newHit = (outs[2]?.name === "flux3_json") ||
    (outs[7]?.name === "width");
  return oldHit && !newHit;
}

function migrateNodeOutputs(node) {
  const old = Array.isArray(node.outputs) ? node.outputs : [];
  const byName = new Map();
  for (let i = 0; i < old.length; i++) {
    const slot = old[i];
    if (!slot) continue;
    byName.set(slot.name || OLD_OUTPUTS[i] || "", slot);
  }
  node.outputs = NEW_OUTPUTS.map((name) => {
    const slot = byName.get(name) || (name === "flux3_json" ? byName.get("flux_json") : null);
    if (slot) {
      if (slot.name !== name) slot.name = name;
      return slot;
    }
    return { name, type: name === "width" || name === "height" ? "INT" : "STRING", links: [] };
  });
}

function migrateLinks(links, ids) {
  if (!Array.isArray(links) || !ids.size) return false;
  let changed = false;
  for (const link of links) {
    const originId = Array.isArray(link) ? link[1] : link?.origin_id;
    if (originId == null || !ids.has(String(originId))) continue;
    const oldSlot = Array.isArray(link) ? Number(link[2]) : Number(link?.origin_slot);
    if (!Number.isInteger(oldSlot) || oldSlot < 0 || oldSlot >= OLD_TO_NEW.length) continue;
    const newSlot = OLD_TO_NEW[oldSlot];
    if (newSlot === oldSlot) continue;
    if (Array.isArray(link)) link[2] = newSlot;
    else link.origin_slot = newSlot;
    changed = true;
  }
  return changed;
}

/** 把一份工作流 JSON（含子图 definitions）中的旧输出口连线迁移到新下标。返回是否改动。 */
export function migrateBoxReverseOutputs(data) {
  let changed = false;
  const visit = (nodes, links) => {
    if (!Array.isArray(nodes)) return;
    const ids = new Set();
    for (const node of nodes) {
      if (node?.type !== NODE_TYPE || !isOldLayout(node)) continue;
      ids.add(String(node.id));
      migrateNodeOutputs(node);
      changed = true;
    }
    if (migrateLinks(links, ids)) changed = true;
  };
  visit(data?.nodes, data?.links);
  const subgraphs = data?.definitions?.subgraphs;
  if (Array.isArray(subgraphs)) {
    for (const sub of subgraphs) visit(sub?.nodes, sub?.links);
  }
  return changed;
}

function migrateLayoutWidgets(nodes) {
  if (!Array.isArray(nodes)) return false;
  let changed = false;
  for (const node of nodes) {
    if (node?.type !== LAYOUT_NODE_TYPE) continue;
    const values = node.widgets_values;
    if (!Array.isArray(values) || values.length < 2) continue;
    if (TARGET_FORMATS.has(values[0]) || !TARGET_FORMATS.has(values[values.length - 1])) continue;
    values.unshift(values.pop());
    changed = true;
  }
  return changed;
}

/** 把 H_Layout Prompt 旧工作流 widgets_values 末尾的 target_format 移到第一位。 */
export function migrateLayoutPromptWidgetOrder(data) {
  let changed = migrateLayoutWidgets(data?.nodes);
  const subgraphs = data?.definitions?.subgraphs;
  if (Array.isArray(subgraphs)) {
    for (const sub of subgraphs) {
      if (migrateLayoutWidgets(sub?.nodes)) changed = true;
    }
  }
  return changed;
}

function installLoadGraphHook() {
  if (typeof app?.loadGraphData !== "function" || app.loadGraphData.__hxdBoxReverseOutputMigrate) return;
  const orig = app.loadGraphData;
  const wrapped = function (...args) {
    if (args[0] && typeof args[0] === "object") {
      try {
        migrateBoxReverseOutputs(args[0]);
        migrateLayoutPromptWidgetOrder(args[0]);
      } catch (err) {
        console.warn("[HXD] 节点顺序迁移跳过：", err);
      }
    }
    return orig.apply(this, args);
  };
  wrapped.__hxdBoxReverseOutputMigrate = true;
  app.loadGraphData = wrapped;
}

installLoadGraphHook();

app.registerExtension({
  name: "HXD.BoxReverseOutputMigration",
  init() {
    installLoadGraphHook();
  },
});
