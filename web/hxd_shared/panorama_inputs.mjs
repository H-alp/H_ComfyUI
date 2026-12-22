// H_ImageAlign 动态 image_N 输入槽的纯函数对账逻辑（可在 Node 下单测）。
// 关键约束：image_1 是必填参考、image_batch / edge_json 是各自独立的入口，
// 都不能被算进动态槽数量，也不能在缩减时被误删。
const DYN_RE = /^image_(\d+)$/;

export function clampInputCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 2;
  return Math.max(2, Math.min(100, Math.trunc(n)));
}

/**
 * H_ImageBatchPad 的动态槽：count 是总图数（含 image_1），count=1 时零动态槽。
 * 与 planDynamicSlots 的区别仅在下限（1 而非 2），其余按名对账规则一致。
 */
export function planBatchSlots(inputs, count) {
  const n = Number(count);
  const total = Number.isFinite(n) ? Math.max(1, Math.min(50, Math.trunc(n))) : 1;
  const wanted = [];
  for (let i = 2; i <= total; i++) wanted.push(`image_${i}`);
  const wantedSet = new Set(wanted);
  const present = new Set();
  const remove = [];
  (Array.isArray(inputs) ? inputs : []).forEach((input, idx) => {
    const name = input && typeof input.name === "string" ? input.name : "";
    const m = /^image_(\d+)$/.exec(name);
    if (!m || Number(m[1]) < 2 || String(Number(m[1])) !== m[1]) return;
    present.add(name);
    if (!wantedSet.has(name)) remove.push(idx);
  });
  return { remove: remove.sort((a, b) => b - a), add: wanted.filter((name) => !present.has(name)), wanted };
}

/**
 * 按名字对账动态槽，返回需要删除的 slot 下标（降序）与需要新增的槽名。
 * 保留所有已存在且仍在目标范围内的槽，因此已有连线不会因为重建而丢失。
 * @param {Array<{name?: string}>} inputs 当前 node.inputs
 * @param {number|string} count inputcount（含参考图的总数）
 */
export function planDynamicSlots(inputs, count) {
  const total = clampInputCount(count);
  const wanted = [];
  for (let i = 2; i <= total; i++) wanted.push(`image_${i}`);
  const wantedSet = new Set(wanted);
  const present = new Set();
  const remove = [];
  (Array.isArray(inputs) ? inputs : []).forEach((input, idx) => {
    const name = input && typeof input.name === "string" ? input.name : "";
    const m = DYN_RE.exec(name);
    // 只认规范的 image_N 且 N>=2；image_1/image_batch/edge_json/其他插件槽一律不碰。
    if (!m || m[0] !== name || Number(m[1]) < 2 || String(Number(m[1])) !== m[1]) return;
    present.add(name);
    if (!wantedSet.has(name)) remove.push(idx);
  });
  return {
    remove: remove.sort((a, b) => b - a),
    add: wanted.filter((name) => !present.has(name)),
    wanted,
  };
}
