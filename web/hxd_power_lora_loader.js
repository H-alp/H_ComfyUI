// HXD PowerLoraLoader —— 自研精简 LoRA 栈加载节点前端。
// 后端 nodes/power_lora_loader.py：动态解析 loras JSON 并循环调用 ComfyUI 内置 LoraLoader。
// 本文件只负责节点内嵌列表 UI + 按目录缩进折叠的 LoRA 选择器（弹窗）。
// 不依赖 rgthree 的任何模块、不覆写 LiteGraph.registerNodeType。
//
// 1.59 前端约定（项目手册）：
//   · DOM widget: root position:relative;flex:1 1 0;min-height:0 + inner absolute inset:0
//   · computedDisabled getter 恒 false，否则每帧 disabled||connected 会关掉 pointer-events
//   · surfaces:{canvas:'shown',vueNode:'shown',panel:'never'}
//   · setValue(v,{e,node,canvas:app.canvas}) 内部已调 callback，不重复调用
//   · 强调色读 var(--primary) 兜底 #0b8ce9（系统蓝）

import { app } from "../../scripts/app.js";

const NODE_NAME = "PowerLoraLoader";
const EXT_NAME = "HXD.PowerLoraLoader";

function systemAccent() {
  try {
    const cs = getComputedStyle(document.documentElement);
    let v = (cs.getPropertyValue("--primary") || "").trim();
    for (let i = 0; i < 3 && v.startsWith("var("); i++) {
      v = (cs.getPropertyValue(v.slice(4, -1).trim()) || "").trim();
    }
    if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return v;
  } catch (_e) {}
  return "#0b8ce9";
}
const BRAND = systemAccent();

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));
const basename = (p) => String(p ?? "").replace(/\\/g, "/").split("/").pop() || "?";
const folderOf = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/[^/]*$/, "");

let _cssInjected = false;
function injectCSS() {
  if (_cssInjected) return;
  _cssInjected = true;
  const style = document.createElement("style");
  style.id = "hxd-plora-style";
  style.textContent = `
.hxd-plora-root{position:relative;flex:1 1 0;min-height:0;color:#ddd;font:12px system-ui,sans-serif;user-select:none;}
.hxd-plora-inner{position:absolute;inset:0;display:flex;flex-direction:column;min-height:0;}
.hxd-plora-bar{display:flex;flex:0 0 auto;gap:5px;align-items:center;padding:3px 0;border-bottom:1px solid rgba(128,128,128,.25);}
.hxd-plora-root button{cursor:pointer;font:inherit;line-height:normal;box-sizing:border-box;}
.hxd-plora-add{position:relative;flex:1 1 auto;min-width:0;width:100%;background:${BRAND};color:#fff;border:1px solid ${BRAND};border-radius:4px;padding:4px 9px;text-align:center;}
.hxd-plora-add:hover{filter:brightness(1.15);}
.hxd-plora-count{position:absolute;right:8px;top:50%;transform:translateY(-50%);color:rgba(255,255,255,.85);font-size:11px;pointer-events:none;}
.hxd-plora-list{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;padding:3px 0;}
.hxd-plora-row{display:flex;flex-direction:column;align-items:stretch;gap:1px;padding:3px 2px;border-radius:3px;border-top:1px solid transparent;}
.hxd-plora-row:hover{background:rgba(128,128,128,.14);}
.hxd-plora-row.dragover{border-top-color:${BRAND};}
.hxd-plora-row.off{opacity:.45;}
.hxd-plora-main{display:flex;align-items:center;gap:5px;min-width:0;}
.hxd-plora-grip{flex:0 0 auto;color:#8b949e;cursor:grab;padding:0 1px;font-size:13px;line-height:1;}
.hxd-plora-grip:active{cursor:grabbing;}
.hxd-plora-row input[type=checkbox]{accent-color:${BRAND};margin:0;cursor:pointer;flex:0 0 auto;}
.hxd-plora-name{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-plora-name small{display:block;color:#8b949e;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-plora-row input[type=number]{width:52px;flex:0 0 auto;background:#22262d;color:#ddd;border:1px solid #59616d;border-radius:3px;padding:1px 3px;font:inherit;font-size:11px;align-self:flex-start;margin-top:1px;}
.hxd-plora-lbl{color:#8b949e;font-size:10px;flex:0 0 auto;align-self:flex-start;margin-top:4px;}
.hxd-plora-mini{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:3px;padding:1px 6px;flex:0 0 auto;}
.hxd-plora-mini:hover{border-color:${BRAND};color:#f87171;}
.hxd-plora-empty{color:#8b949e;text-align:center;padding:14px 6px;line-height:1.6;}

.hxd-plora-ov{position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;}
.hxd-plora-dlg{width:min(760px,94vw);height:min(88vh,980px);display:flex;flex-direction:column;background:#1c1f26;border:1px solid #3a4049;border-radius:8px;box-shadow:0 16px 48px rgba(0,0,0,.55);color:#ddd;font:13px system-ui,sans-serif;}
.hxd-plora-dlg-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #333944;}
.hxd-plora-dlg-head b{flex:1 1 0;font-size:14px;}
.hxd-plora-dlg-head button{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:4px;padding:4px 10px;cursor:pointer;}
.hxd-plora-dlg-head button:hover{border-color:${BRAND};}
.hxd-plora-search{width:100%;box-sizing:border-box;background:#14171c;color:#ddd;border:1px solid #3a4049;border-radius:5px;padding:8px 10px;font:inherit;}
.hxd-plora-tree{flex:1 1 0;min-height:0;overflow:auto;padding:6px 10px;}
.hxd-plora-folder,.hxd-plora-file{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:4px;cursor:pointer;white-space:nowrap;}
.hxd-plora-folder:hover,.hxd-plora-file:hover{background:#2c3238;}
.hxd-plora-folder{color:#cbd5e1;font-weight:600;}
.hxd-plora-file{color:#c9ced6;}
.hxd-plora-file.sel{background:rgba(11,140,233,.22);color:#9fd0ff;}
.hxd-plora-arrow{width:14px;flex:0 0 auto;color:${BRAND};}
.hxd-plora-cnt{color:#8b949e;font-size:11px;font-weight:400;}
.hxd-plora-dlg-foot{display:flex;gap:8px;align-items:center;padding:10px 12px;border-top:1px solid #333944;}
.hxd-plora-dlg-foot .hxd-plora-selinfo{flex:1 1 0;color:#9ca3af;font-size:12px;}
.hxd-plora-ok{background:${BRAND};color:#fff;border:1px solid ${BRAND};border-radius:4px;padding:6px 14px;cursor:pointer;}
.hxd-plora-ok:hover{filter:brightness(1.15);}
.hxd-plora-msg{padding:6px 10px;color:#f87171;font-size:12px;}
`;

  document.head.appendChild(style);
}

/* ---------------- 栈 JSON 读写 ---------------- */
function readRows(node) {
  const w = node.widgets?.find((x) => x.name === "loras");
  let raw = w?.value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch (_e) { return []; }
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => r && typeof r === "object" && r.lora)
    .map((r) => ({
      lora: String(r.lora),
      on: r.on !== false,
      strength: Number.isFinite(Number(r.strength)) ? Number(r.strength) : 1,
      strengthTwo: Number.isFinite(Number(r.strengthTwo)) ? Number(r.strengthTwo) : Number(r.strength),
    }));
}
function writeRows(node, rows) {
  const w = node.widgets?.find((x) => x.name === "loras");
  if (!w) return;
  const state = node._hxdPlora;
  state.writing = true;
  try {
    w.setValue(JSON.stringify(rows), { node, canvas: app.canvas });
  } finally {
    state.writing = false;
  }
  renderRows(node);
}

/* ---------------- 节点内嵌列表 ---------------- */
// CLIP 强度只在节点真正接入 CLIP 线时才有意义：后端 load_loras 在 clip is None
// 时强制 strength_clip=0，没接线却显示一个改了也不生效的框只会白占空间。
function clipWired(node) {
  const inputs = node.inputs || [];
  const slot = inputs.find((s) => s && s.name === "clip");
  return !!(slot && slot.link != null);
}

// 节点高度按栈内行数自适应：1.59 前端 DOMWidget 占位读 getMinHeight + computeLayoutSize，
// 写死 160 会让只有 1 条 LoRA 时下方空出一大块。上限内精确贴合，超出后列表内部滚动。
const STACK_BAR_H = 38;      // 顶部按钮栏 + 列表上下 padding
const STACK_ROW_H = 38;      // 单行（含目录副行与行间距）；CLIP 强度仍在同一行内
const STACK_EMPTY_H = 76;    // 空态提示两行
const STACK_MAX_H = 340;     // 约 8 行；更多时列表内部滚动

function stackHeightFor(node) {
  const rows = readRows(node);
  const body = rows.length ? rows.length * STACK_ROW_H : STACK_EMPTY_H;
  return Math.min(STACK_MAX_H, STACK_BAR_H + body);
}

function applyStackHeight(node) {
  const state = node._hxdPlora;
  const widget = state?.widget;
  if (!widget || state.disposed) return;
  const h = stackHeightFor(node);
  widget.options.getMinHeight = () => h;
  widget.options.getMaxHeight = () => h;
  widget.computeLayoutSize = () => ({ minHeight: h, maxHeight: h, minWidth: 1 });
  node._widgetSlotsDirty = true;
  node.setDirtyCanvas?.(true, true);
}

function renderRows(node) {
  const state = node._hxdPlora;
  if (!state || state.disposed) return;
  const list = state.list;
  const rows = readRows(node);
  state.count.textContent = `${rows.filter((r) => r.on).length}/${rows.length} 启用`;
  list.innerHTML = "";
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "hxd-plora-empty";
    empty.textContent = "还没有 LoRA\n点上方按钮按目录挑选";
    list.appendChild(empty);
    applyStackHeight(node);
    return;
  }
  rows.forEach((row, index) => {
    const el = document.createElement("div");
    el.className = "hxd-plora-row" + (row.on ? "" : " off");
    el.dataset.index = String(index);

    const main = document.createElement("div");
    main.className = "hxd-plora-main";

    // 排序手柄：按住拖到另一行即可上下移动（用 HTML5 drag，节点内 pointerdown 已隔离）。
    const grip = document.createElement("span");
    grip.className = "hxd-plora-grip";
    grip.textContent = "⠿";
    grip.title = "按住拖动排序";
    grip.draggable = true;
    grip.addEventListener("dragstart", (e) => {
      state.dragIndex = index;
      try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(index)); } catch (_e) {}
    });
    grip.addEventListener("dragend", () => {
      state.dragIndex = null;
      for (const r of list.querySelectorAll(".hxd-plora-row")) r.classList.remove("dragover");
    });

    const on = document.createElement("input");
    on.type = "checkbox";
    on.checked = row.on;
    on.title = "启用这条 LoRA";
    on.addEventListener("change", () => {
      const next = readRows(node); next[index].on = on.checked; writeRows(node, next);
    });

    const name = document.createElement("div");
    name.className = "hxd-plora-name";
    name.title = row.lora;
    const dir = folderOf(row.lora);
    name.innerHTML = `<span>${esc(basename(row.lora))}</span>${dir ? `<small>${esc(dir)}</small>` : ""}`;

    // 行尾 ✕ 删除；强度输入框内联到本行，不再单独占第二行。
    const del = document.createElement("button");
    del.className = "hxd-plora-mini"; del.textContent = "✕"; del.title = "删除";
    del.addEventListener("click", () => {
      const next = readRows(node); next.splice(index, 1); writeRows(node, next);
    });

    const mkStrength = (key, title) => {
      const input = document.createElement("input");
      input.type = "number";
      input.step = "0.05";
      input.value = String(row[key]);
      input.title = title;
      input.addEventListener("change", () => {
        const v = Number(input.value);
        if (!Number.isFinite(v)) { input.value = String(row[key]); return; }
        const next = readRows(node); next[index][key] = v; writeRows(node, next);
      });
      return input;
    };
    // 强度框内联进 main（名字右侧）：模型强度常驻；CLIP 强度只在接入 CLIP 线时显示。
    main.append(grip, on, name, mkStrength("strength", "模型强度"));
    if (clipWired(node)) {
      const sc = mkStrength("strengthTwo", "CLIP 强度（已接入 CLIP，此处生效）");
      const l2 = document.createElement("span"); l2.className = "hxd-plora-lbl"; l2.textContent = "C";
      main.append(l2, sc);
    }
    main.append(del);
    el.append(main);
    list.appendChild(el);
  });
  applyStackHeight(node);
}

function addEmbeddedWidget(node) {
  // 原生 loras STRING 仍作为唯一的序列化源，但不在节点上占空间。
  const lw = node.widgets?.find((w) => w.name === "loras");
  if (lw) {
    lw.type = "hidden";
    lw.hidden = true;
    lw.computeSize = () => [0, 0];
    lw.draw = () => {};
    lw.mouse = () => false;
  }
  node.serialize_widgets = true;

  const root = document.createElement("div");
  root.className = "hxd-plora-root";
  const inner = document.createElement("div");
  inner.className = "hxd-plora-inner";
  const bar = document.createElement("div");
  bar.className = "hxd-plora-bar";
  const add = document.createElement("button");
  add.className = "hxd-plora-add";
  add.type = "button";
  add.textContent = "+ 选择 LoRA";
  const count = document.createElement("span");
  count.className = "hxd-plora-count";
  const list = document.createElement("div");
  list.className = "hxd-plora-list";
  add.appendChild(count); // 计数浮在按钮内部右侧，按钮宽度随节点自适应
  bar.appendChild(add);
  inner.append(bar, list);
  root.appendChild(inner);

  const widget = node.addDOMWidget("hxd_lora_stack", "hxd_lora_stack", root, {
    serialize: false,
    hideOnZoom: false,
    getMinHeight: () => stackHeightFor(node),
    getMaxHeight: () => stackHeightFor(node),
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
  });
  widget.serialize = false;
  widget.computeLayoutSize = () => {
    const h = stackHeightFor(node);
    return { minHeight: h, maxHeight: h, minWidth: 1 };
  };
  try {
    Object.defineProperty(widget.options, "canvasOnly", {
      configurable: true, enumerable: true,
      get() { return !window.LiteGraph?.vueNodesMode; },
    });
  } catch (_e) { widget.options.canvasOnly = !window.LiteGraph?.vueNodesMode; }
  try {
    Object.defineProperty(widget, "computedDisabled", {
      configurable: true, enumerable: false,
      get() { return false; }, set() {},
    });
  } catch (_e) { widget.computedDisabled = false; }

  const state = { root, inner, add, count, list, widget, writing: false, disposed: false, dragIndex: null };
  node._hxdPlora = state;
  list.addEventListener("dragover", (e) => {
    if (state.dragIndex == null) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = "move"; } catch (_e) {}
    const target = e.target.closest?.(".hxd-plora-row");
    for (const r of list.querySelectorAll(".hxd-plora-row")) r.classList.remove("dragover");
    if (target && Number(target.dataset.index) !== state.dragIndex) target.classList.add("dragover");
  });
  list.addEventListener("drop", (e) => {
    if (state.dragIndex == null) return;
    e.preventDefault();
    const target = e.target.closest?.(".hxd-plora-row");
    const from = state.dragIndex;
    const to = target ? Number(target.dataset.index) : from;
    state.dragIndex = null;
    for (const r of list.querySelectorAll(".hxd-plora-row")) r.classList.remove("dragover");
    const next = readRows(node);
    if (Number.isInteger(to) && to !== from && from >= 0 && from < next.length && to >= 0 && to < next.length) {
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      writeRows(node, next);
    } else {
      renderRows(node);
    }
  });
  add.addEventListener("click", (e) => { e.stopPropagation(); openPicker(node); });
  // 交互区统一拦 pointerdown 冒泡，避免拖动节点/画布抢走点击。
  inner.addEventListener("pointerdown", (e) => e.stopPropagation());
  inner.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  const originalChanged = node.onWidgetChanged;
  node.onWidgetChanged = function (name) {
    const result = originalChanged?.apply(this, arguments);
    if (name === "loras" && !state.writing) requestAnimationFrame(() => renderRows(node));
    return result;
  };
  const originalConfigure = node.onConfigure;
  node.onConfigure = function (info) {
    const result = originalConfigure?.apply(this, arguments);
    requestAnimationFrame(() => renderRows(node));
    return result;
  };
  // 接上/拔掉 CLIP 线时即时增删每行的 CLIP 强度框（连线变化不触发 onWidgetChanged）。
  const originalConnections = node.onConnectionsChange;
  node.onConnectionsChange = function (type, slot, connected, link_info) {
    const result = originalConnections?.apply(this, arguments);
    // MODEL/CLIP 都是输入 slot（loras 是 widget 不占位）；动态找 clip 的索引，不写死。
    const clipSlot = (node.inputs || []).findIndex((s) => s && s.name === "clip");
    if (slot === clipSlot || (link_info && link_info.type === "CLIP")) {
      requestAnimationFrame(() => renderRows(node));
    }
    return result;
  };
  const originalRemove = node.onRemoved;
  node.onRemoved = function () {
    state.disposed = true;
    return originalRemove?.apply(this, arguments);
  };

  renderRows(node);
  requestAnimationFrame(() => renderRows(node));
  node.setDirtyCanvas?.(true, true);
}

/* ---------------- 目录树选择器 ---------------- */
let _picker = null;

function buildTree(paths) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = String(p).replace(/\\/g, "/").split("/").filter(Boolean);
    let cur = root;
    for (const part of parts.slice(0, -1)) {
      if (!cur.dirs.has(part)) cur.dirs.set(part, { dirs: new Map(), files: [] });
      cur = cur.dirs.get(part);
    }
    cur.files.push(parts[parts.length - 1] || String(p));
  }
  return root;
}

function closePicker() {
  if (!_picker) return;
  _picker.close();
  _picker = null;
}

function openPicker(node) {
  closePicker();
  if (!node.widgets?.find((w) => w.name === "loras")) return;

  const overlay = document.createElement("div");
  overlay.className = "hxd-plora-ov";
  overlay.innerHTML = `
    <div class="hxd-plora-dlg" role="dialog" aria-label="HXD LoRA 选择器">
      <div class="hxd-plora-dlg-head">
        <b>选择 LoRA（按目录缩进）</b>
        <button class="hxd-plora-x" type="button">✕</button>
      </div>
      <div style="padding:8px 10px 0;"><input class="hxd-plora-search" type="text" placeholder="搜索文件名或目录…" autocomplete="off"></div>
      <div class="hxd-plora-msg" style="display:none;"></div>
      <div class="hxd-plora-tree"></div>
      <div class="hxd-plora-dlg-foot">
        <span class="hxd-plora-selinfo">点文件即添加并关闭</span>
        <button class="hxd-plora-ok" type="button">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const $ = (sel) => overlay.querySelector(sel);
  const treeEl = $(".hxd-plora-tree");
  const msgEl = $(".hxd-plora-msg");
  const search = $(".hxd-plora-search");
  const info = $(".hxd-plora-selinfo");

  const already = new Set(readRows(node).map((r) => String(r.lora).replace(/\\/g, "/")));
  const collapsed = new Set(); // 默认全部折叠，避免满屏
  let paths = [];

  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape") closePicker(); };
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) closePicker();
    e.stopPropagation();
  });
  $(".hxd-plora-x").addEventListener("click", closePicker);
  _picker = { close };

  function msg(text, isErr) {
    msgEl.textContent = text || "";
    msgEl.style.display = text ? "block" : "none";
    msgEl.style.color = isErr ? "#f87171" : "#9ca3af";
  }
  function updateInfo() {
    info.textContent = `栈中 ${already.size} 条 · 点文件即添加并关闭`;
  }

  function renderTree() {
    treeEl.innerHTML = "";
    const root = buildTree(paths);
    const q = search.value.trim().toLowerCase();
    const hasQuery = q.length > 0;

    const makeFile = (full, label, depth) => {
      if (hasQuery && !full.toLowerCase().includes(q)) return;
      const row = document.createElement("div");
      row.className = "hxd-plora-file" + (already.has(full) ? " sel" : "");
      row.style.paddingLeft = `${6 + depth * 18}px`;
      row.title = full;
      const mark = document.createElement("span");
      mark.textContent = already.has(full) ? "☑" : "☐";
      const name = document.createElement("span");
      name.textContent = label;
      row.append(mark, name);
      if (already.has(full)) {
        const hint = document.createElement("span");
        hint.className = "hxd-plora-cnt";
        hint.textContent = "已在栈中";
        row.appendChild(hint);
      }
      row.addEventListener("click", () => {
        // 选中即确认：点一个就写回栈并关闭，不再需要单独的确认按钮。
        const next = readRows(node);
        if (!next.some((r) => String(r.lora).replace(/\\/g, "/") === full)) {
          next.push({ lora: full, on: true, strength: 1, strengthTwo: 1 });
          writeRows(node, next);
        }
        closePicker();
      });
      treeEl.appendChild(row);
    };

    const subtreeMatches = (n, p) => {
      if (p.toLowerCase().includes(q)) return true;
      if (n.files.some((f) => (p ? `${p}/${f}` : f).toLowerCase().includes(q))) return true;
      for (const [name, child] of n.dirs) {
        if (subtreeMatches(child, p ? `${p}/${name}` : name)) return true;
      }
      return false;
    };
    const walk = (node, prefix, depth) => {
      const dirs = [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [name, child] of dirs) {
        const full = prefix ? `${prefix}/${name}` : name;
        if (hasQuery && !subtreeMatches(child, full)) continue;
        const match = hasQuery && full.toLowerCase().includes(q);
        const isCollapsed = hasQuery ? false : collapsed.has(full);
        const folder = document.createElement("div");
        folder.className = "hxd-plora-folder";
        folder.style.paddingLeft = `${6 + depth * 18}px`;
        const arrow = document.createElement("span");
        arrow.className = "hxd-plora-arrow";
        arrow.textContent = isCollapsed ? "▸" : "▾";
        const label = document.createElement("span");
        label.textContent = `📁 ${name}`;
        const cnt = document.createElement("span");
        cnt.className = "hxd-plora-cnt";
        let total = child.files.length;
        const countAll = (n) => { for (const c of n.dirs.values()) total += countAll(c); return total; };
        cnt.textContent = `(${countAll(child)})`;
        folder.append(arrow, label, cnt);
        folder.addEventListener("click", () => {
          if (collapsed.has(full)) collapsed.delete(full); else collapsed.add(full);
          renderTree();
        });
        treeEl.appendChild(folder);
        // 搜索到目录名时展开其下全部；否则按每级折叠状态递归显示。
        if (!isCollapsed || match) walk(child, full, depth + 1);
      }
      for (const f of [...node.files].sort((a, b) => a.localeCompare(b))) {
        makeFile(prefix ? `${prefix}/${f}` : f, f, depth);
      }
    };
    walk(root, "", 0);
    if (!treeEl.children.length) {
      treeEl.innerHTML = `<div class="hxd-plora-empty">${hasQuery ? "没有匹配的 LoRA" : "没有找到 LoRA 文件"}</div>`;
    }
  }

  async function load() {
    msg("加载 LoRA 列表…");
    try {
      const res = await fetch("/hxd/api/loras", { cache: "no-store" });
      const data = await res.json();
      if (!data.ok) throw new Error(data.message || "加载失败");
      // 后端在 Windows 上返回反斜杠相对路径；统一成正斜杠再建树/写回，
      // 否则选中写回的路径带 \，与 VALIDATE_INPUTS 的比对不一致导致不加载。
      paths = (data.loras || []).map((p) => String(p).replace(/\\/g, "/"));
      msg("");
      renderTree();
      updateInfo();
    } catch (e) {
      msg("加载失败: " + e.message, true);
    }
  }

  search.addEventListener("input", renderTree);
  $(".hxd-plora-ok").addEventListener("click", closePicker);

  load();
  search.focus();
}

/* ---------------- 注册 ---------------- */
app.registerExtension({
  name: EXT_NAME,
  async setup() { injectCSS(); },
  async nodeCreated(node) {
    if (node?.comfyClass !== NODE_NAME) return;
    try { addEmbeddedWidget(node); }
    catch (e) { console.warn("[HXD] PowerLoraLoader UI failed", e); }
  },
  getNodeMenuItems(node) {
    if (node?.comfyClass !== NODE_NAME) return [];
    return [{ content: "🦙 选择 LoRA（目录树）", callback: () => openPicker(node) }];
  },
});
