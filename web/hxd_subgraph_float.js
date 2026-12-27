// HXD Subgraph Float —— 子图节点右下角「+」号，点击弹出叠在主画布之上的浮动编辑面板
//
// 【设计】主画布完全不动，底下继续显示正式工作流与原有 Vue 节点外观；浮窗是叠层，
// 内部用第二个 LGraphCanvas 实例（直接复用 app.canvas.constructor）加载 node.subgraph。
// Vue 节点模式下 LiteGraph 会跳过 canvas 节点绘制与指针交互，因此只对这一个浮窗
// 实例的绘制与事件处理做同步作用域的 vueNodesMode=false 包裹（调用完立即还原），
// 主画布与 Vue DOM 层全程不受影响；浮窗内是完整可编辑的经典节点流（拖节点、
// 连/改连线、改参数 widget、滚轮缩放），改动直接写进子图定义随工作流保存。
// 浮窗按子图节点位置摆放，并随节点拖动 / 画布平移缩放严格 1:1 跟随。
// 经典 Canvas 渲染器下退化为标题栏「+」按钮；Vue 节点模式为右下角角标。
import { app } from "../../scripts/app.js";

const STYLE_ID = "hxd-subgraph-float-style";
const BTN_CLASS = "hxd-sf-plus";
const SHELL_ID = "hxd-sf-shell";
const HEADER_H = 34;
const DEF_W = 960, DEF_H = 620, MIN_W = 420, MIN_H = 300;
const GAP = 18;

let _state = null;   // 当前浮窗状态

// 强调色与 RunTimer 一致：取 ComfyUI 系统默认蓝 var(--primary)，解析失败兜底 #0b8ce9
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

function injectCSS() {
  if (document.getElementById(STYLE_ID)) return;
  const blue = systemAccent();
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
:root{--hxd-sf-blue:${blue};}
/* 官方底部「错误诊断 / 进入子图」按钮保持可见；+ 号在 footer 上方避让 */
.lg-node:has(> .isolate:has(> [data-testid="subgraph-enter-button"])) .${BTN_CLASS}{
  bottom:48px !important;
}
.lg-node .${BTN_CLASS}{
  position:absolute !important;
  right:-10px !important;
  bottom:-10px !important;
  width:24px !important;
  height:24px !important;
  padding:0 !important;
  margin:0 !important;
  border:1px solid var(--hxd-sf-blue) !important;
  border-radius:6px !important;
  background:var(--hxd-sf-blue) !important;
  color:#fff !important;
  font:700 17px/22px 'Segoe UI', system-ui, sans-serif !important;
  text-align:center !important;
  cursor:pointer !important;
  box-shadow:0 2px 6px rgba(0,0,0,.45) !important;
  z-index:35 !important;
  user-select:none !important;
}
.lg-node .${BTN_CLASS}:hover{filter:brightness(1.14) !important;}
.lg-node .${BTN_CLASS}.hxd-sf-plus-active{
  background:var(--hxd-sf-blue) !important;
  color:#fff !important;
  box-shadow:0 0 0 2px rgba(255,255,255,.28),0 2px 8px rgba(0,0,0,.5) !important;
}
#${SHELL_ID}{
  position:fixed;
  z-index:60;
  display:flex;flex-direction:column;
  background:#1e1e22;
  border:1px solid var(--hxd-sf-blue);
  border-radius:8px;
  box-shadow:0 14px 44px rgba(0,0,0,.68);
  overflow:hidden;
}
#${SHELL_ID} .hxd-sf-head{
  flex:0 0 ${HEADER_H}px;height:${HEADER_H}px;
  display:flex;align-items:center;gap:8px;
  padding:0 10px;box-sizing:border-box;
  background:#23252a;border-bottom:1px solid rgba(255,255,255,.1);
  color:#e8ecf2;font:600 12px 'Segoe UI', system-ui, sans-serif;
  cursor:move;user-select:none;
}
#${SHELL_ID} .hxd-sf-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;}
#${SHELL_ID} .hxd-sf-btn{
  border:1px solid rgba(255,255,255,.22);border-radius:4px;
  background:rgba(255,255,255,.08);color:#e8ecf2;
  font:500 11px 'Segoe UI', system-ui, sans-serif;
  padding:3px 8px;cursor:pointer;
}
#${SHELL_ID} .hxd-sf-btn:hover{background:rgba(255,255,255,.18);}
#${SHELL_ID} .hxd-sf-canvas-wrap{position:relative;flex:1;min-height:0;}
#${SHELL_ID} .hxd-sf-canvas{display:block;width:100%;height:100%;}
/* DOM widget 覆盖层：与主画布 DomWidgets 同源，按官方 pos/size + transform:scale(ds.scale) 定位 */
#${SHELL_ID} .hxd-sf-dom-layer{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:1;}
#${SHELL_ID} .hxd-sf-dom-item{position:absolute;transform-origin:0 0;pointer-events:auto;}
#${SHELL_ID} .hxd-sf-dom-item > .dom-widget{width:100%;height:100%;}
/* 浮窗内原生右键菜单 / 拉线搜索框须盖在浮窗（z-index:60）之上 */
.litegraph.litecontextmenu,.litegraph.litesearchbox{z-index:120 !important;}
#${SHELL_ID} .hxd-sf-grip{
  position:absolute;right:0;bottom:0;width:18px;height:18px;
  z-index:2;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,var(--hxd-sf-blue) 50%,var(--hxd-sf-blue) 62%,transparent 62%,transparent 74%,var(--hxd-sf-blue) 74%,var(--hxd-sf-blue) 86%,transparent 86%);
}
`;
  document.head.appendChild(style);
}

// Vue 节点 data-node-id 是 locatorId（如 root:12），取末段匹配当前画布节点 id
function findNodeByDomId(domId) {
  const graph = app.canvas?.graph;
  const nodes = graph?._nodes || [];
  const tail = String(domId || "").split(":").pop();
  return nodes.find((n) => String(n.id) === tail) || null;
}

// LiteGraph 新版把 LGraphCanvas.active_canvas 设为只读 getter（setter 已弃用为空操作），
// 构造画布时直接把静态字段 _activeCanvas 写成 this。旧版没有 _activeCanvas，可直接写 active_canvas。
function getLitegraphActive(Ctor) {
  if (!Ctor) return undefined;
  try { return Ctor._activeCanvas !== undefined ? Ctor._activeCanvas : Ctor.active_canvas; } catch (_e) { return undefined; }
}
function setLitegraphActive(Ctor, c) {
  if (!Ctor || !c) return;
  try {
    if (Object.prototype.hasOwnProperty.call(Ctor, "_activeCanvas")) Ctor._activeCanvas = c;
    else Ctor.active_canvas = c;
  } catch (_e) {}
}

// 同步作用域内临时把全局交互焦点切到浮窗：关 Vue 节点模式、左键空白改框选、
// active_canvas 指向浮窗（官方 showSearchBox / 创建节点 / 连线菜单都读它）。
// JS 单线程保证主画布 rAF、Vue DOM 层与全局菜单全程看不到改动，主画布外观与行为完全不变。
function withClassic(fn, c) {
  const lg = globalThis.__COMFY_LITEGRAPH_INSTANCE__;
  const Ctor = c?.constructor;
  const prevVue = lg?.vueNodesMode;
  const prevBehavior = lg?.leftMouseClickBehavior;
  const prevReleaseMenu = lg?.release_link_on_empty_shows_menu;
  const prevActive = getLitegraphActive(Ctor);
  const prevFloatCtx = globalThis.__hxdActiveFloatCanvas;
  if (lg) {
    lg.vueNodesMode = false;
    lg.leftMouseClickBehavior = "select";
    lg.release_link_on_empty_shows_menu = true; // Vue 模式全局关掉了拉线空白释放菜单，浮窗内临时恢复
  }
  if (Ctor && c) setLitegraphActive(Ctor, c);
  globalThis.__hxdActiveFloatCanvas = c;
  try { return fn(); } finally {
    if (lg) {
      lg.vueNodesMode = prevVue;
      lg.leftMouseClickBehavior = prevBehavior;
      lg.release_link_on_empty_shows_menu = prevReleaseMenu;
    }
    // 若切入浮窗前 active 已指向失效画布（如图被 detach 后 graph=null），
    // 还原时交还主画布；否则官方 LGraphCanvas.onMenuAdd 读空 graph 会直接 return。
    if (Ctor) {
      const validPrev = prevActive && (typeof prevActive !== "object" || prevActive.graph);
      setLitegraphActive(Ctor, validPrev ? prevActive : (globalThis.app?.canvas || prevActive));
    }
    globalThis.__hxdActiveFloatCanvas = prevFloatCtx;
  }
}

// 主画布的 SelectionRectangle.vue 只画主画布的 dragging_rectangle，
// 浮窗需自行补画框选蓝框（样式与官方一致：蓝边 + 20% 半透明蓝填充）。
function drawSelectionRect(c) {
  const r = c.dragging_rectangle;
  if (!r) return;
  const ctx = c.ctx || c.canvas?.getContext?.("2d");
  if (!ctx) return;
  const ds = c.ds || { scale: 1, offset: [0, 0] };
  const sc = ds.scale || 1, ox = ds.offset?.[0] || 0, oy = ds.offset?.[1] || 0;
  const x1 = (r[0] + ox) * sc, y1 = (r[1] + oy) * sc;
  const x = Math.min(x1, x1 + r[2] * sc), y = Math.min(y1, y1 + r[3] * sc);
  const w = Math.abs(r[2] * sc), h = Math.abs(r[3] * sc);
  if (w < 1 && h < 1) return;
  ctx.save();
  ctx.setTransform(c.dpr || 1, 0, 0, c.dpr || 1, 0, 0);
  ctx.fillStyle = "rgba(96, 165, 250, 0.20)";
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = "#60a5fa";
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w, h);
  ctx.restore();
}

// 右键拖动子图卡槽排序时的蓝色插入参考线
function drawIoDragHint(c, drag) {
  if (!drag?.active) return;
  const list = (drag.io === c.graph?.inputNode ? c.graph?.inputs : c.graph?.outputs) || [];
  const b = list[drag.targetIdx]?.boundingRect;
  if (!b || b.length < 4) return;
  const ctx = c.ctx || c.canvas?.getContext?.("2d");
  if (!ctx) return;
  const ds = c.ds || { scale: 1, offset: [0, 0] };
  const y = (b[1] + b[3] / 2 + (ds.offset?.[1] || 0)) * (ds.scale || 1);
  const w = c.canvas?.clientWidth || 600;
  ctx.save();
  ctx.setTransform(c.dpr || 1, 0, 0, c.dpr || 1, 0, 0);
  ctx.strokeStyle = "#0b8ce9";
  ctx.lineWidth = 2;
  ctx.setLineDash?.([6, 4]);
  ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  ctx.restore();
}

// 浮窗内 DOM widget 覆盖层：主画布的 DomWidgets Vue 组件只为 currentGraph 挂载 widget.element，
// 浮窗第二画布的 DOM widget（如 LoRA 栈加载器的「+ 选择 LoRA」列表）在经典渲染下只剩空占位框。
// 这里按官方 DomWidgets.updateWidgets + useAbsolutePosition({useTransform:true}) 的坐标算法，
// 把 element 移入浮窗叠加层并随 ds 实时定位；关闭浮窗时还原到原父节点。
function syncDomWidgets(c, layer, registry) {
  if (!c || !layer || !registry || !c.graph?.nodes) return;
  const ds = c.ds || { scale: 1, offset: [0, 0] };
  const sc = ds.scale || 1, ox = ds.offset?.[0] || 0, oy = ds.offset?.[1] || 0;
  const low = !!c.low_quality;
  const seen = new Set();
  const nodes = c.graph.nodes;
  for (let ni = 0; ni < nodes.length; ni++) {
    const node = nodes[ni];
    if (!node?.widgets) continue;
    for (const w of node.widgets) {
      const el = w.element;
      if (!el || el.nodeType !== 1) continue;
      seen.add(el);
      const visible = w.isVisible?.() !== false
        && c.isNodeVisible?.(node) !== false
        && !(w.options?.hideOnZoom && low);
      let entry = registry.get(el);
      if (!visible) {
        if (entry && entry.item.style.display !== "none") entry.item.style.display = "none";
        continue;
      }
      if (!entry) {
        const item = document.createElement("div");
        item.className = "hxd-sf-dom-item";
        entry = { item, parent: el.parentNode || null, key: "" };
        el.classList?.add("h-full", "w-full");
        item.appendChild(el);
        layer.appendChild(item);
        registry.set(el, entry);
      }
      const m = w.margin ?? 10;
      const wx = (node.pos?.[0] ?? 0) + m;
      const wy = (node.pos?.[1] ?? 0) + m + (w.y || 0);
      const ww = (w.width ?? node.size?.[0] ?? node.width ?? 160) - m * 2;
      const wh = (w.computedHeight ?? 50) - m * 2;
      const it = entry.item;
      const left = `${(wx + ox) * sc}px`, top = `${(wy + oy) * sc}px`;
      const width = `${Math.max(1, ww)}px`, height = `${Math.max(1, wh)}px`;
      const transform = `scale(${sc})`, zIndex = String(ni + 1);
      const key = `${left}|${top}|${width}|${height}|${transform}|${zIndex}`;
      if (entry.key !== key) {
        it.style.display = "";
        it.style.left = left; it.style.top = top;
        it.style.width = width; it.style.height = height;
        it.style.transform = transform; it.style.zIndex = zIndex;
        entry.key = key;
      } else if (it.style.display === "none") {
        it.style.display = "";
      }
    }
  }
  for (const [el, entry] of registry) {
    if (!seen.has(el) && entry.item.style.display !== "none") entry.item.style.display = "none";
  }
}

function restoreDomWidgets(registry) {
  if (!registry) return;
  for (const [el, entry] of registry) {
    try {
      if (entry.parent?.isConnected) entry.parent.appendChild(el);
      else el.remove?.();
      entry.item.remove?.();
    } catch (_e) {}
  }
  registry.clear();
}

// 调整子图输入/输出插槽的上下顺序：必须同步子图内部连线、宿主 SubgraphNode 的外部连线
// 以及主画布 Vue widgetValue store 的排序，否则面板顺序不变或连线指错相邻插槽。
// 与官方 reorderSubgraphInputs + applySubgraphInputOrder 等价，并支持输出槽与跨多行拖拽。
function reorderFloatSlot(c, ioNode, idx, to) {
  const sg = c?.graph;
  if (!sg || !ioNode) return false;
  const isInput = ioNode === sg.inputNode;
  const list = isInput ? sg.inputs : sg.outputs;
  if (!Array.isArray(list)) return false;
  if (idx < 0 || to < 0 || idx >= list.length || to >= list.length || idx === to) return false;

  // ordered[k] = 新位置 k 上的元素来自旧位置几（把 idx 处的元素插入到 to，其余顺次移动）
  const ordered = Array.from({ length: list.length }, (_, k) => {
    if (k === to) return idx;
    if (idx < to) return k >= idx && k < to ? k + 1 : k;
    return k > to && k <= idx ? k - 1 : k;
  });
  const reorder = (arr) => {
    if (!Array.isArray(arr) || arr.length !== list.length) return false;
    const before = [...arr];
    arr.splice(0, arr.length, ...ordered.map((i) => before[i]));
    return true;
  };
  const getLinks = (obj) => obj?.links?.values ? [...obj.links.values()]
    : Object.values(obj?.links || {});

  const oldOrder = list.map((s) => s.id);
  reorder(list);

  // 子图内部：输入槽对应 inputNode 的 origin_slot，输出槽对应 outputNode 的 target_slot
  for (let i = 0; i < list.length; i++) {
    for (const lid of list[i].linkIds || []) {
      const link = sg.links?.get?.(lid) || sg.getLink?.(lid);
      if (!link) continue;
      if (isInput && link.origin_id === ioNode.id) link.origin_slot = i;
      else if (!isInput && link.target_id === ioNode.id) link.target_slot = i;
    }
  }

  // 主画布上的宿主子图节点（同一子图定义可能有多处引用）
  const root = sg.rootGraph;
  const allRootLinks = [...getLinks(root), ...getLinks({ links: root?.floatingLinks })];
  for (const host of root?._nodes || []) {
    if (!host || (host.subgraph !== sg && host.type !== sg.id)) continue;
    const hostSlots = isInput ? host.inputs : host.outputs;
    if (!reorder(hostSlots)) continue;
    // 按旧索引记录外部连线，重排后按新索引逐一写回，避免跨行拖拽时索引错乱
    const key = isInput ? "target_slot" : "origin_slot";
    const nodeKey = isInput ? "target_id" : "origin_id";
    const byOld = Array.from({ length: list.length }, () => []);
    for (const link of allRootLinks) {
      if (link?.[nodeKey] === host.id) {
        const oldIdx = link[key];
        if (oldIdx >= 0 && oldIdx < byOld.length) byOld[oldIdx].push(link);
      }
    }
    for (let k = 0; k < list.length; k++) {
      for (const link of byOld[ordered[k]]) link[key] = k;
      if (isInput && hostSlots[k]) hostSlots[k]._subgraphSlot = list[k];
    }
    host.invalidatePromotedViews?.();
    host.setDirtyCanvas?.(true, true);
  }

  // 主画布 Vue 节点面板按 widgetValue store 的 nodeWidgetOrder 渲染行顺序：
  // 不同步它，浮窗里虽已重排，主画布面板仍显示旧顺序（与官方 applySubgraphInputOrder 一致）。
  try {
    const pinia = globalThis.document?.querySelector?.("#vue-app")?.__vue_app__
      ?.config?.globalProperties?.$pinia;
    const widgetStore = pinia?._s?.get?.("widgetValue");
    if (widgetStore?.setNodeWidgetOrder) {
      for (const host of root?._nodes || []) {
        if (!host || (host.subgraph !== sg && host.type !== sg.id)) continue;
        if (!Array.isArray(host.inputs)) continue;
        widgetStore.setNodeWidgetOrder(root.id, host.id,
          host.inputs.flatMap((s) => s.widgetId ? [s.widgetId] : []));
      }
    }
  } catch (_e) {}

  const newOrder = list.map((s) => s.id);
  if (isInput) sg.events?.dispatch?.("inputs-reordered", { subgraph: sg, oldOrder, newOrder });
  ioNode.arrange?.();
  sg.setDirtyCanvas?.(true, true);
  c.setDirty?.(true, true);
  return true;
}

function moveFloatSlot(c, ioNode, slot, delta) {
  const sg = c?.graph;
  const list = ioNode === sg?.inputNode ? sg?.inputs : sg?.outputs;
  const idx = Array.isArray(list) ? list.indexOf(slot) : -1;
  return idx >= 0 ? reorderFloatSlot(c, ioNode, idx, idx + delta) : false;
}

// 主画布节点面板改名走官方 renameWidget：只写宿主 input.label 与 widgetValue store，
// 不写 subgraph.inputs[i].label，浮窗里的 IO 节点读 displayName 仍显示旧名。
// 以下三个函数补齐宿主面板 ↔ 子图定义的标签双向同步。
function hostNodesOf(subgraph) {
  const slots = subgraph?.inputs || [];
  return (subgraph?.rootGraph?._nodes || []).filter((n) =>
    n && (n.subgraph === subgraph || n.type === subgraph?.id
      || (n.inputs || []).some((i) => i?._subgraphSlot && slots.includes(i._subgraphSlot))));
}

function syncHostLabelToSubgraph(subgraph, host) {
  const list = subgraph?.inputs || [];
  const hostInputs = host?.inputs || [];
  let changed = false;
  for (const sgIn of list) {
    const hIn = hostInputs.find((i) => i?._subgraphSlot === sgIn)
      || (sgIn?.id != null && hostInputs.find((i) => i?._subgraphSlot?.id === sgIn.id));
    if (!hIn || hIn.label === sgIn.label) continue;
    sgIn.label = hIn.label;
    changed = true;
  }
  return changed;
}

function syncSubgraphLabelToHost(subgraph, slot, name, store) {
  if (!subgraph || !slot) return false;
  let changed = false;
  for (const host of hostNodesOf(subgraph)) {
    const hIn = (host.inputs || []).find((i) =>
      i?._subgraphSlot === slot || (slot?.id != null && i?._subgraphSlot?.id === slot.id));
    if (!hIn) continue;
    if (hIn.label !== name) { hIn.label = name; changed = true; }
    if (hIn.widgetId && store?.setLabel) store.setLabel(hIn.widgetId, name);
    host.invalidatePromotedViews?.();
    host.setDirtyCanvas?.(true, true);
  }
  return changed;
}

function installHostLabelSync(subgraph, getState) {
  const events = subgraph?.rootGraph?.events;
  if (typeof events?.addEventListener !== "function") return null;
  const handler = (e) => {
    const s = getState?.();
    if (!s || s.subgraph !== subgraph) return;
    const detail = e?.detail || {};
    const host = hostNodesOf(subgraph).find((n) => n?.id === detail.nodeId);
    if (!host) return;
    if (syncHostLabelToSubgraph(subgraph, host)) s.floatCanvas?.setDirty?.(true, true);
  };
  events.addEventListener("node:slot-label:changed", handler);
  return () => events.removeEventListener("node:slot-label:changed", handler);
}

// 子图输入/输出边界节点（SubgraphInputNode / SubgraphOutputNode）的右键不走
// LGraphCanvas.processContextMenu，而是 SubgraphIONodeBase.showSlotContextMenu。
function showFloatSlotMenu(c, ioNode, slot, event) {
  const lg = globalThis.__COMFY_LITEGRAPH_INSTANCE__;
  if (!lg?.ContextMenu) return;
  lg.closeAllContextMenus?.();
  const items = [];
  if (slot && slot !== ioNode?.emptySlot) {
    if (slot.linkIds?.length) items.push({
      content: "断开此插槽连线",
      callback: () => { slot.disconnect?.(); c.setDirty?.(true, true); },
    });
    items.push({
      content: "重命名插槽",
      callback: () => {
        if (typeof c.prompt === "function") {
          c.prompt("插槽名称", slot.displayName || slot.name || "", (v) => {
            if (!v) return;
            ioNode.renameSlot?.(slot, v);
            withClassic(() => {
              const pinia = globalThis.document?.querySelector?.("#vue-app")
                ?.__vue_app__?.config?.globalProperties?.$pinia;
              syncSubgraphLabelToHost(c.graph, slot, v, pinia?._s?.get?.("widgetValue"));
            }, c);
            c.setDirty?.(true, true);
          }, event);
        } else ioNode._promptForSlotRename?.(slot, event);
      },
    });
    const list = ioNode === c.graph?.inputNode ? c.graph?.inputs : c.graph?.outputs;
    const idx = Array.isArray(list) ? list.indexOf(slot) : -1;
    if (idx > 0) items.push({
      content: "上移插槽",
      callback: () => { moveFloatSlot(c, ioNode, slot, -1); },
    });
    if (idx >= 0 && idx < (list?.length || 0) - 1) items.push({
      content: "下移插槽",
      callback: () => { moveFloatSlot(c, ioNode, slot, 1); },
    });
    items.push(null, {
      content: "删除插槽",
      callback: () => { ioNode.removeSlot?.(slot); c.setDirty?.(true, true); },
    });
    items.push(null);
  }
  // 与主画布及拉线上下文菜单一致：Add Node 走官方分类级联子菜单，不弹独立搜索面板
  items.push({
    content: "添加节点",
    has_submenu: true,
    callback: (value, opts, ev, parentMenu) => {
      const Ctor = c?.constructor;
      if (typeof Ctor?.onMenuAdd === "function") {
        withClassic(() => Ctor.onMenuAdd(value, opts, ev, parentMenu), c);
      } else c.showSearchBox?.(event);
    },
  });
  items.push({ content: "关闭子图浮窗", callback: () => closeFloat() });
  new lg.ContextMenu(items, {
    event,
    title: slot?.name || (ioNode === c.graph?.inputNode ? "子图输入" : "子图输出"),
  });
}

function patchIoNodeMenus(c) {
  const g = c?.graph;
  const patched = [];
  for (const io of [g?.inputNode, g?.outputNode]) {
    if (!io || typeof io.showSlotContextMenu !== "function" || io.__hxdSfSlotMenuOrig) continue;
    const orig = io.showSlotContextMenu.bind(io);
    io.__hxdSfSlotMenuOrig = orig;
    io.showSlotContextMenu = (slot, event) => withClassic(() => {
      if (_state?.floatCanvas === c) showFloatSlotMenu(c, io, slot, event);
      else orig(slot, event);
    }, c);
    patched.push(io);
  }
  return patched;
}

function unpatchIoNodeMenus(patched) {
  for (const io of patched || []) {
    if (io?.__hxdSfSlotMenuOrig) {
      io.showSlotContextMenu = io.__hxdSfSlotMenuOrig;
      delete io.__hxdSfSlotMenuOrig;
    }
  }
}

let _searchRestore = null;  // 打开新版搜索时暂存的上下文还原钩子

// 浮窗内「添加节点…」优先复用 ComfyUI 主画布的新版 Vue 搜索框（NodeSearchBoxPopover）。
// 官方新版搜索监听 document 的 litegraph:canvas/empty-double-click 事件，选中节点时
// useLitegraphService().addNodeOnGraph 依据 workflow.activeSubgraph 决定落到哪张图；
// 所以搜索期间临时把 activeSubgraph 指向浮窗子图，关闭后还原导航栈、视口缓存与主画布视口。
// 若用户把 Comfy.NodeSearchBoxImpl 设成 litegraph (legacy) 或新版组件不可用，则回退经典搜索。
function showFloatNewSearch(c, event, fallback) {
  const doc = globalThis.document;
  const pinia = doc?.querySelector?.("#vue-app")?.__vue_app__?.config?.globalProperties?.$pinia;
  const sb = pinia?._s?.get?.("searchBox");
  if (!pinia || !sb || !sb.newSearchBoxEnabled || typeof globalThis.CustomEvent !== "function") {
    fallback?.();
    return false;
  }
  const wf = pinia._s.get("workflow");
  const nav = pinia._s.get("subgraphNavigation");
  const main = globalThis.app?.canvas;
  const prevActive = wf?.activeSubgraph ?? null;
  const navState = nav?.exportState?.() ?? null;
  const vpCache = nav?.viewportCache instanceof Map ? new Map(nav.viewportCache) : null;
  const ds = main?.ds ? { scale: main.ds.scale, offset: [...(main.ds.offset || [0, 0])] } : null;

  // 新版搜索以 originalEvent.canvasX/Y 作为新节点落点，这里给浮窗内的画布坐标
  const rect = c.canvas?.getBoundingClientRect?.();
  let cx = event?.canvasX, cy = event?.canvasY;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
    try {
      const p = c.convertEventToCanvasOffset?.(event);
      cx = p?.[0]; cy = p?.[1];
    } catch (_e) {}
  }
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
    const d = c.ds || { scale: 1, offset: [0, 0] };
    cx = ((event?.clientX ?? (rect?.left || 0)) - (rect?.left || 0)) / (d.scale || 1) - (d.offset?.[0] || 0);
    cy = ((event?.clientY ?? (rect?.top || 0)) - (rect?.top || 0)) / (d.scale || 1) - (d.offset?.[1] || 0);
  }
  const originalEvent = {
    clientX: event?.clientX ?? (rect?.left || 0) + 80,
    clientY: event?.clientY ?? (rect?.top || 0) + 80,
    canvasX: cx, canvasY: cy,
    pointerType: event?.pointerType || "mouse",
    preventDefault() {}, stopPropagation() {},
  };

  let restore = () => {};
  if (wf && c.graph) {
    try { wf.activeSubgraph = c.graph; } catch (_e) {}
  }
  restore = () => {
    if (_searchRestore !== restore) return;
    _searchRestore = null;
    try { if (wf) wf.activeSubgraph = prevActive; } catch (_e) {}
    try { if (nav && navState) nav.restoreState?.(navState); } catch (_e) {}
    try {
      if (nav?.viewportCache && vpCache) {
        nav.viewportCache.clear();
        for (const [k, v] of vpCache) nav.viewportCache.set(k, v);
      }
    } catch (_e) {}
    try {
      if (main?.ds && ds) {
        main.ds.scale = ds.scale;
        main.ds.offset[0] = ds.offset[0];
        main.ds.offset[1] = ds.offset[1];
        main.setDirty?.(true, true);
      }
    } catch (_e) {}
  };
  _searchRestore = restore;

  let frames = 0;
  const watch = () => {
    if (_searchRestore !== restore) return;
    // dispatchEvent 后已确认 sb.visible 为 true；一旦转 false 即还原上下文
    if (!sb.visible || ++frames > 3600) { restore(); return; }
    globalThis.requestAnimationFrame?.(watch);
  };
  try {
    doc.dispatchEvent(new globalThis.CustomEvent("litegraph:canvas", {
      detail: { subType: "empty-double-click", originalEvent },
    }));
    if (!sb.visible) { restore(); fallback?.(); return false; }
    globalThis.requestAnimationFrame?.(watch);
    return true;
  } catch (_e) {
    restore(); fallback?.(); return false;
  }
}

// 节点模式常量（LiteGraph 事件模式：0 正常 / 2 禁用 NEVER / 4 绕过 BYPASS）
const NODE_MODE_ALWAYS = 0, NODE_MODE_NEVER = 2, NODE_MODE_BYPASS = 4;

// 切换浮窗所选节点模式（官方 toggleSelectedNodesMode 语义：已全部是目标模式则恢复正常）。
// fallbackNode 供右键菜单使用：右键未选中的节点时只作用于该节点。
function toggleFloatNodesMode(c, mode, fallbackNode) {
  const sel = [...(c?.selectedItems || [])].filter((n) => n && typeof n === "object" && "mode" in n);
  const targets = fallbackNode && !sel.includes(fallbackNode)
    ? [fallbackNode]
    : (sel.length ? sel : (fallbackNode ? [fallbackNode] : []));
  if (!targets.length) return;
  const next = targets.every((n) => n.mode === mode) ? NODE_MODE_ALWAYS : mode;
  try { c.graph?.beforeChange?.(); } catch (_e) {}
  for (const n of targets) n.mode = next;
  try { c.graph?.afterChange?.(); } catch (_e) {}
  try { c.graph?.change?.(); } catch (_e) {}
  c.setDirty?.(true, true);
}

// 浮窗原生右键菜单：优先复用官方 getCanvasMenuOptions / getNodeMenuOptions
// （已被 ComfyUI useContextMenuTranslation 包装，含「添加节点 → 分类」级联菜单、
// 扩展菜单项与中文翻译，与主画布及拉线上下文菜单一致）；所有回调都在 withClassic
// 作用域内执行，确保 onMenuAdd / 扩展项读到的 active_canvas 与背板图上下文都是浮窗子图。
function showFloatMenu(c, node, event) {
  const lg = globalThis.__COMFY_LITEGRAPH_INSTANCE__;
  if (!lg?.ContextMenu) return;
  lg.closeAllContextMenus?.();
  const sg = c.graph;
  const Ctor = c?.constructor;
  const wrap = (list) => (Array.isArray(list) ? list : []).map((it) => {
    if (!it || typeof it !== "object") return it;
    let out = it;
    if (typeof it.callback === "function") {
      const fn = it.callback;
      out = { ...it, callback: (...a) => withClassic(() => fn(...a), c) };
    }
    if (it.submenu && typeof it.submenu === "object") {
      out = { ...out, submenu: { ...it.submenu, options: wrap(it.submenu.options) } };
    }
    return out;
  });

  let official = null;
  try {
    official = wrap(node ? c.getNodeMenuOptions?.(node) : c.getCanvasMenuOptions?.());
  } catch (_e) { official = null; }
  if (Array.isArray(official) && official.length) {
    if (node) {
      // Vue 节点模式下官方菜单默认项（绕过/禁用等）由 Vue 菜单层提供，经典浮窗菜单需自行补齐
      const hasItem = (re) => official.some((it) => it && typeof it === "object" && re.test(String(it.content || "")));
      const nodeOps = [];
      if (!hasItem(/bypass|绕过/i)) {
        nodeOps.push({
          content: node.mode === NODE_MODE_BYPASS ? "取消绕过节点" : "绕过节点（Bypass）",
          callback: () => toggleFloatNodesMode(c, NODE_MODE_BYPASS, node),
        });
      }
      if (!hasItem(/mute|禁用|静音/i)) {
        nodeOps.push({
          content: node.mode === NODE_MODE_NEVER ? "取消禁用节点" : "禁用节点（Mute）",
          callback: () => toggleFloatNodesMode(c, NODE_MODE_NEVER, node),
        });
      }
      if (nodeOps.length) official.unshift(...nodeOps, null);
    }
    if (c.linkConnector?.isConnecting) {
      official.unshift({ content: "取消当前连线", callback: () => c.linkConnector.reset() }, null);
    }
    official.push(null, { content: "关闭子图浮窗", callback: () => closeFloat() });
    new lg.ContextMenu(official, { event, extra: node, ...(node ? { title: node.displayType } : {}) });
    return;
  }

  // 官方菜单不可用时的兜底（独立浮窗 canvas 未继承 LGraphCanvas.prototype 包装）
  const items = [];
  const add = (content, callback) => items.push({ content, callback });
  const addNode = (value, opts, ev, parentMenu) => {
    if (typeof Ctor?.onMenuAdd === "function") {
      withClassic(() => Ctor.onMenuAdd(value, opts, ev, parentMenu), c);
    } else c.showSearchBox?.(event);
  };
  const cancelLink = () => {
    if (c.linkConnector?.isConnecting) {
      c.linkConnector.reset();
      return true;
    }
    return false;
  };

  // 插槽右键：断开该插槽连线
  const slot = node?.getSlotInPosition?.(event.canvasX, event.canvasY);
  if (slot) {
    add("断开此插槽连线", () => {
      sg?.beforeChange?.();
      if (slot.input) sg?.removeInputLinks?.(node, slot.slot);
      else sg?.removeOutputLinks?.(node, slot.slot);
      sg?.afterChange?.();
      c.setDirty?.(true, true);
    });
    if (c.linkConnector?.isConnecting) add("取消当前连线", cancelLink);
    new lg.ContextMenu(items, { event });
    return;
  }

  if (node) {
    add("删除节点", () => {
      c.deselectAll?.({ notify: false });
      c.select?.(node);
      c.deleteSelected?.();
    });
    add("克隆节点", () => {
      const clone = node.clone?.(sg);
      if (!clone) return;
      clone.pos = [node.pos[0] + 24, node.pos[1] + 24];
      sg?.add?.(clone);
      c.setDirty?.(true, true);
    });
    add(node.mode === NODE_MODE_BYPASS ? "取消绕过节点" : "绕过节点（Bypass）", () => {
      toggleFloatNodesMode(c, NODE_MODE_BYPASS, node);
    });
    add(node.mode === NODE_MODE_NEVER ? "取消禁用节点" : "禁用节点（Mute）", () => {
      toggleFloatNodesMode(c, NODE_MODE_NEVER, node);
    });
    items.push(null);
  }
  if (c.linkConnector?.isConnecting) add("取消当前连线", cancelLink);
  items.push({ content: "添加节点", has_submenu: true, callback: addNode });
  if ((c.selectedItems?.size || 0) > 0) add("删除选中项", () => c.deleteSelected?.());
  add("全选节点", () => {
    for (const n of sg?.nodes || []) c.select?.(n);
    c.setDirty?.(true, true);
  });
  add("适配视图", () => { if (c.canvas) fitSubgraph(c.canvas, c, sg); });
  items.push(null);
  add("关闭子图浮窗", () => closeFloat());
  new lg.ContextMenu(items, { event });
}

// 连线右键同样走原生菜单，避免被主画布 Vue 菜单吞掉
function showFloatLinkMenu(c, segment, event, link) {
  const lg = globalThis.__COMFY_LITEGRAPH_INSTANCE__;
  if (!lg?.ContextMenu) return;
  lg.closeAllContextMenus?.();
  const items = [{
    content: "删除连线",
    callback: () => {
      const id = link?.id ?? segment?.id;
      if (id != null) c.graph?.removeLink?.(id);
      c.setDirty?.(true, true);
    },
  }];
  if (c.linkConnector?.isConnecting) {
    items.push(null, { content: "取消当前连线", callback: () => c.linkConnector.reset() });
  }
  new lg.ContextMenu(items, { event });
}

// 子图 IO 节点右键按屏幕坐标直接命中插槽，不依赖 LGraphCanvas.processMouseDown 的分支
// （IO 节点在 pointerdown 阶段走 onPointerDown → showSlotContextMenu，且各版本判定不一）。
// 绑在 canvas 上 capture 阶段、排在 LiteGraph 之后：先关掉它可能弹出的菜单，再弹浮窗插槽菜单。
function installFloatIoMenu(c, canvasEl) {
  let detachDrag = null;
  const onMove = (drag, ev) => {
    if (!_state || _state.floatCanvas !== c) return;
    if (!drag.active && Math.abs(ev.clientY - drag.startY) < 6) return;
    drag.active = true;
    const list = (drag.io === c.graph?.inputNode ? c.graph?.inputs : c.graph?.outputs) || [];
    const ds = c.ds || { scale: 1, offset: [0, 0] };
    const sc = ds.scale || 1, oy = ds.offset?.[1] || 0;
    const top = canvasEl.getBoundingClientRect?.()?.top || 0;
    let best = drag.startIdx, bestD = Infinity;
    for (let i = 0; i < list.length; i++) {
      const b = list[i]?.boundingRect;
      if (!b || b.length < 4) continue;
      const sy = (b[1] + b[3] / 2 + oy) * sc + top;
      const d = Math.abs(sy - ev.clientY);
      if (d < bestD) { bestD = d; best = i; }
    }
    drag.targetIdx = best;
    _state.ioDrag = drag;
    c.setDirty?.(true, true);
  };
  const onUp = (drag, ev) => {
    detachDrag?.(); detachDrag = null;
    if (_state?.ioDrag === drag) delete _state.ioDrag;
    if (!_state || _state.floatCanvas !== c) return;
    if (drag.active) {
      if (drag.targetIdx !== drag.startIdx) {
        withClassic(() => reorderFloatSlot(c, drag.io, drag.startIdx, drag.targetIdx), c);
      }
    } else {
      withClassic(() => showFloatSlotMenu(c, drag.io, drag.slot, ev), c);
    }
    c.setDirty?.(true, true);
  };
  const onDown = (e) => {
    if (!_state || _state.floatCanvas !== c || e.button !== 2) return;
    const r = canvasEl.getBoundingClientRect?.();
    const ds = c.ds || { scale: 1, offset: [0, 0] };
    const sc = ds.scale || 1, ox = ds.offset?.[0] || 0, oy = ds.offset?.[1] || 0;
    const cx = Number.isFinite(e.canvasX) ? e.canvasX : (e.clientX - (r?.left || 0)) / sc - ox;
    const cy = Number.isFinite(e.canvasY) ? e.canvasY : (e.clientY - (r?.top || 0)) / sc - oy;
    for (const io of [c.graph?.inputNode, c.graph?.outputNode]) {
      if (!io) continue;
      if (io.containsPoint && !io.containsPoint([cx, cy])) continue;
      let slot = io.getSlotInPosition?.(cx, cy);
      if (!slot) { io.arrange?.(); slot = io.getSlotInPosition?.(cx, cy); }
      if (!slot) {
        // 兜底：按纵坐标取最近插槽，兼容 boundingRect 未刷新或点在行间
        let bestD = Infinity;
        for (const s of io.allSlots || io.slots || []) {
          const b = s.boundingRect;
          if (!b || b.length < 4) continue;
          const d = Math.abs((b[1] + b[3] / 2) - cy);
          if (d < bestD && d <= Math.max(20, b[3])) { bestD = d; slot = s; }
        }
      }
      if (!slot) continue;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      const list = io === c.graph?.inputNode ? c.graph?.inputs : c.graph?.outputs;
      const drag = {
        io, slot, startIdx: Array.isArray(list) ? list.indexOf(slot) : -1,
        targetIdx: Array.isArray(list) ? list.indexOf(slot) : -1,
        startY: e.clientY, active: false,
      };
      if (drag.startIdx >= 0) {
        detachDrag?.();
        const move = (ev) => onMove(drag, ev);
        const up = (ev) => onUp(drag, ev);
        const ctx = (ev) => { if (_state?.ioDrag === drag) {
          ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation?.();
        } };
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
        canvasEl.addEventListener("contextmenu", ctx, true);
        detachDrag = () => {
          window.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", up, true);
          canvasEl.removeEventListener("contextmenu", ctx, true);
        };
      } else withClassic(() => showFloatSlotMenu(c, io, slot, e), c);
      return;
    }
  };
  canvasEl.addEventListener("pointerdown", onDown, true);
  return () => {
    canvasEl.removeEventListener("pointerdown", onDown, true);
    detachDrag?.(); detachDrag = null;
    if (_state?.ioDrag) delete _state.ioDrag;
  };
}

// 浮窗内键盘：Delete/Backspace 只删浮窗选中项，Escape 取消浮窗连线，Shift+F10 呼出菜单
function installFloatKeys(c, canvasEl) {
  const onKey = (e) => {
    if (!_state || _state.floatCanvas !== c || e.target !== canvasEl) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      if (!c.selectedItems?.size) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      withClassic(() => c.deleteSelected?.(), c);
    } else if (e.key === "Escape" && c.linkConnector?.isConnecting) {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      withClassic(() => c.linkConnector.reset(), c);
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey
      && (e.code === "KeyB" || String(e.key || "").toLowerCase() === "b")) {
      // 官方 Ctrl+B 快捷键只绑定在主画布容器上，且按主画布选区执行；浮窗内自行处理本画布选区
      if (!c.selectedItems?.size) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      withClassic(() => toggleFloatNodesMode(c, NODE_MODE_BYPASS), c);
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey
      && (e.code === "KeyM" || String(e.key || "").toLowerCase() === "m")) {
      if (!c.selectedItems?.size) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      withClassic(() => toggleFloatNodesMode(c, NODE_MODE_NEVER), c);
    } else if (e.key === "F10" && e.shiftKey) {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      const r = canvasEl.getBoundingClientRect();
      const ev = new MouseEvent("contextmenu", {
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true,
      });
      withClassic(() => showFloatMenu(c, undefined, ev), c);
    }
  };
  canvasEl.addEventListener("keydown", onKey, true);
  window.addEventListener("keydown", onKey, true);
  return () => {
    canvasEl.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keydown", onKey, true);
  };
}

// 给浮窗画布实例局部打补丁：绘制与指针/键盘事件走经典渲染，再重绑事件使回调指向包装方法
function patchFloatCanvas(c) {
  const methods = [
    "draw", "drawBackCanvas",
    "processMouseDown", "processMouseMove", "processMouseUp",
    "processMouseOut", "processMouseCancel", "processMouseWheel",
    "processDoubleClick", "processKey",
    "showSearchBox", "showConnectionMenu", "deleteSelected",
  ];
  for (const k of methods) {
    if (typeof c[k] !== "function") continue;
    const orig = c[k].bind(c);
    c[k] = (...args) => withClassic(() => orig(...args), c);
  }
  if (typeof c.drawFrontCanvas === "function") {
    const orig = c.drawFrontCanvas.bind(c);
    c.drawFrontCanvas = (...args) => withClassic(() => {
      const out = orig(...args);
      drawSelectionRect(c);
      drawIoDragHint(c, _state?.floatCanvas === c ? _state.ioDrag : null);
      return out;
    }, c);
  }
  c.processContextMenu = (node, event) => withClassic(() => showFloatMenu(c, node, event), c);
  c.showLinkMenu = (segment, event, link) => withClassic(() => showFloatLinkMenu(c, segment, event, link), c);
  if (typeof c.showSearchBox === "function") {
    const classicSearch = c.showSearchBox.bind(c);
    c.showSearchBox = (ev, opts) =>
      showFloatNewSearch(c, ev, () => withClassic(() => classicSearch(ev, opts), c));
  }
  // 浮窗不保留待点击确认的幽灵（ghost placement）节点：搜索创建后立即落定并清除 flags.ghost。
  // 否则关闭浮窗时 unbindEvents 会以 finalizeGhostPlacement(true) 把刚创建的节点当取消移除。
  if (typeof c.startGhostPlacement === "function" && !c._hxdSfGhostWrapped) {
    const origStartGhost = c.startGhostPlacement.bind(c);
    c._hxdSfGhostWrapped = true;
    c.startGhostPlacement = (node, dragEvent) => withClassic(() => {
      origStartGhost(node, dragEvent);
      try { c.finalizeGhostPlacement?.(false); } catch (_e) {}
    }, c);
  }
  // 与 GraphView.cancelNextReset 等价：连线释放到空白时同时拦住两步清线，
  // 让连线吸附在释放点保持可见直到上下文菜单关闭。
  // ① dropped-on-canvas 的 preventDefault 阻止 dropOnNothing 的 disconnectLinks()；
  // ② 一次性拦住紧随其后的 pointer.finally → linkConnector.reset(true)，
  //    否则 renderLinks 会立刻被清空（仅做 ① 时菜单弹出后线仍会消失）。
  const lc = c.linkConnector;
  if (lc?.events?.addEventListener && !lc._hxdSfDropHook) {
    const preventReset = (ev) => ev.preventDefault?.();
    const clearPreventReset = () => {
      lc.events.removeEventListener("reset", preventReset);
      if (lc._hxdSfPreventReset === preventReset) lc._hxdSfPreventReset = null;
    };
    const onDrop = (e) => {
      if (_state?.floatCanvas !== c || lc.state?.connectingTo === undefined) return;
      const now = () => globalThis.performance?.now?.() ?? Date.now();
      // 官方 LGraphCanvas 的 dropped-on-canvas 监听器早于本钩子执行。
      // Vue 侧 watchEffect 会把全局 release_link_on_empty_shows_menu 写死为 false，
      // 一旦官方因此没弹菜单，这里补弹，避免「菜单没出却拦住 reset」留下脏连线。
      if (c._hxdSfMenuWrapped && !(c._hxdSfMenuAt && now() - c._hxdSfMenuAt < 80)) {
        const first = lc.renderLinks?.[0];
        if (first?.node && first?.fromSlot) {
          const ev = { ...(e.detail || {}), preventDefault() {}, stopPropagation() {} };
          const opts = lc.state?.connectingTo === "input"
            ? { nodeTo: first.node, slotTo: first.fromSlot, e: ev, afterRerouteId: first.fromReroute?.id }
            : { nodeFrom: first.node, slotFrom: first.fromSlot, e: ev, afterRerouteId: first.fromReroute?.id };
          withClassic(() => c.showConnectionMenu(opts), c);
        }
      }
      // 只有菜单确实弹出时才保线并拦住紧随其后的 pointer.finally → reset
      if (c._hxdSfMenuWrapped && !c._hxdSfMenuOk) {
        clearPreventReset();
        return;
      }
      e.preventDefault?.();
      if (lc.state) lc.state.snapLinksPos = [e.detail?.canvasX ?? 0, e.detail?.canvasY ?? 0];
      clearPreventReset();
      lc.events.addEventListener("reset", preventReset, { once: true });
      lc._hxdSfPreventReset = preventReset;
      c.setDirty?.(true, true);
    };
    lc._hxdSfDropHook = onDrop;
    lc._hxdSfPreventReset = preventReset;
    lc.events.addEventListener("dropped-on-canvas", onDrop);
  }
  if (typeof c.showConnectionMenu === "function") {
    const origConnMenu = c.showConnectionMenu.bind(c);
    c._hxdSfMenuWrapped = true;
    c.showConnectionMenu = (...args) => withClassic(() => {
      const menu = origConnMenu(...args);
      c._hxdSfMenuAt = globalThis.performance?.now?.() ?? Date.now();
      c._hxdSfMenuOk = !!menu;
      if (!menu) {
        const lc = c.linkConnector;
        if (lc?._hxdSfPreventReset) {
          lc.events?.removeEventListener?.("reset", lc._hxdSfPreventReset);
          lc._hxdSfPreventReset = null;
        }
        lc?.reset?.(true);
        return null;
      }
      // 拉线上下文菜单的 Add Node / Search 走 options.callback 分派，用户点击时已退出
      // withClassic；这里补包一层，保证「Add Node」分类菜单把节点加进浮窗子图。
      try {
        if (menu?.options && typeof menu.options.callback === "function") {
          const fn = menu.options.callback;
          menu.options.callback = (...a) => withClassic(() => fn(...a), c);
        }
        for (const el of menu?.root?.querySelectorAll?.(".litemenu-entry") || []) {
          const it = el.value;
          if (it && typeof it.callback === "function") {
            const fn = it.callback;
            it.callback = (...a) => withClassic(() => fn(...a), c);
          }
        }
      } catch (_e) {}
      const signal = menu?.controller?.signal;
      if (signal) {
        signal.addEventListener("abort", () => {
          try {
            const lc = c.linkConnector;
            if (lc?._hxdSfPreventReset) {
              lc.events?.removeEventListener?.("reset", lc._hxdSfPreventReset);
              lc._hxdSfPreventReset = null;
            }
            c._hxdSfMenuOk = false;
            lc?.reset?.(true);
            c.setDirty?.(true, true);
          } catch (_e) {}
        }, { once: true });
      }
      return menu;
    }, c);
  }
  // 背板画在 bgcanvas（节点与连线天然在其上层）：浮窗第二画布复用主画布背板绘制器
  if (typeof c.onDrawBackground === "function" || globalThis.__hxdBackdropDrawForCanvas) {
    const prevBg = typeof c.onDrawBackground === "function" ? c.onDrawBackground.bind(c) : null;
    c.onDrawBackground = function (ctx, area) {
      if (prevBg) { try { prevBg(ctx, area); } catch (_e) {} }
      try { globalThis.__hxdBackdropDrawForCanvas?.(c, ctx, area); } catch (_e) {}
    };
  }
  try { c.unbindEvents?.(); } catch (_e) {}
  try { c.bindEvents?.(); } catch (_e) {}
}

// 子图节点在主画布上的屏幕矩形
// 严格对齐官方 DragAndScale.toCanvasContext / Vue TransformPane：screen = (canvas + offset) * scale
function anchorRect(node, domDelta) {
  const ds = app.canvas?.ds;
  if (!node || !node.pos || !ds) return null;
  const sc = ds.scale || 1;
  const ox = ds.offset?.[0] || 0, oy = ds.offset?.[1] || 0;
  const cr = app.canvas?.canvas?.getBoundingClientRect?.();
  const bx = cr?.left || 0, by = cr?.top || 0;
  const w = node.size?.[0] ?? 220, h = node.size?.[1] ?? 100;
  const r = {
    left: (node.pos[0] + ox) * sc + bx,
    top: (node.pos[1] + oy) * sc + by,
    right: (node.pos[0] + w + ox) * sc + bx,
    bottom: (node.pos[1] + h + oy) * sc + by,
  };
  if (domDelta) {
    // domDelta 是打开瞬间量得的屏幕像素差，随当前缩放比例等比缩放
    const k = sc / (domDelta.scale || 1);
    r.left += domDelta.dx * k; r.right += (domDelta.dx + domDelta.dw) * k;
    r.top += domDelta.dy * k; r.bottom += (domDelta.dy + domDelta.dh) * k;
  }
  return r;
}

// 浮窗默认放在子图节点右侧，右侧明显不足且左侧更宽时才翻到左侧；侧别打开时定下，不随平移跳变
function followBase(s) {
  const r = anchorRect(s.node, s.domDelta);
  if (!r) return null;
  return {
    x: s.follow.side === "right" ? r.right + GAP : r.left - s.w - GAP,
    y: r.top,
    r,
  };
}

function chooseSide(r, w) {
  const rightSpace = window.innerWidth - (r.right + GAP) - 8;
  const leftSpace = r.left - GAP - 8;
  if (rightSpace >= w) return "right";
  if (leftSpace >= w) return "left";
  return rightSpace >= leftSpace ? "right" : "left";
}

function placeBeside() {
  const s = _state;
  if (!s) return;
  const b = followBase(s);
  if (!b) return;
  // 只做软约束：保证浮窗至少露出 100px 宽和标题栏，其余位置完全由子图节点锚定
  const x = Math.max(100 - s.w, Math.min(window.innerWidth - 100, b.x + s.follow.dx));
  const y = Math.max(8, Math.min(window.innerHeight - HEADER_H - 8, b.y + s.follow.dy));
  const changed = x !== s.x || y !== s.y;
  s.x = x; s.y = y;
  if (changed) layoutFloat();
}

// 切换工作流 / 进出子图后，浮窗锚定的节点已不属于当前图，必须立即收起
function inGraph(g, node) {
  if (!g) return false;
  if (node.graph && node.graph !== g) return false;
  return (g._nodes || []).includes(node);
}
function isNodeInCurrentGraph(node) {
  if (!node) return false;
  return inGraph(app.graph, node) && inGraph(app.canvas?.graph, node);
}
function closeIfStale() {
  if (_state && !isNodeInCurrentGraph(_state.node)) closeFloat();
}

function startFollow() {
  const tick = () => {
    if (!_state) return;
    closeIfStale();
    if (!_state) return;
    placeBeside();
    if (_state) syncDomWidgets(_state.floatCanvas, _state.domLayer, _state.domWidgets);
    if (_state) _state.followRaf = requestAnimationFrame(tick);
  };
  _state.followRaf = requestAnimationFrame(tick);
}

// 首次打开时把子图内部节点缩放居中到浮窗可视区
function fitSubgraph(canvasEl, floatCanvas, subgraph) {
  const nodes = subgraph?.nodes || [];
  if (!nodes.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const x = n.pos?.[0] ?? 0, y = n.pos?.[1] ?? 0;
    const w = n.size?.[0] ?? 160, h = n.size?.[1] ?? 80;
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
  }
  const vw = canvasEl.clientWidth || 800, vh = canvasEl.clientHeight || 500;
  const pad = 40, bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const scale = Math.max(0.15, Math.min(1, (vw - pad * 2) / bw, (vh - pad * 2) / bh));
  floatCanvas.ds.scale = scale;
  floatCanvas.ds.offset[0] = (vw - bw * scale) / 2 - minX * scale;
  floatCanvas.ds.offset[1] = (vh - bh * scale) / 2 - minY * scale;
  floatCanvas.setDirty(true, true);
}

// 角标开关状态：打开时 +→−，关闭时还原 +
function setPlusState(domEl, active) {
  const btn = domEl?.querySelector?.(`.${BTN_CLASS}`);
  if (!btn) return;
  btn.textContent = active ? "−" : "+";
  btn.title = active ? "关闭子图浮窗" : "浮动打开子图（可编辑连线与参数）";
  btn.classList.toggle("hxd-sf-plus-active", !!active);
}

function attachPlusButtons() {
  if (_state) return; // 浮窗打开期间不重复挂
  const nodes = document.querySelectorAll(".lg-node");
  for (const el of nodes) {
    if (!el.querySelector('[data-testid="subgraph-enter-button"]')) continue;
    if (!el.dataset.nodeId || el.querySelector(`.${BTN_CLASS}`)) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = BTN_CLASS;
    btn.textContent = "+";
    btn.title = "浮动打开子图（可编辑连线与参数）";
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      const node = findNodeByDomId(el.dataset.nodeId);
      if (!node?.subgraph) return;
      if (_state?.node === node) closeFloat(); // 点 − 关闭当前浮窗
      else openFloat(node, el);
    });
    el.appendChild(btn);
  }
}

function layoutFloat() {
  if (!_state) return;
  const { shell, x, y, w, h } = _state;
  if (shell.style.left !== `${x}px`) shell.style.left = `${x}px`;
  if (shell.style.top !== `${y}px`) shell.style.top = `${y}px`;
  if (shell.style.width !== `${w}px`) shell.style.width = `${w}px`;
  if (shell.style.height !== `${h}px`) shell.style.height = `${h}px`;
}

function startDrag(e, mode) {
  if (!_state || e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const s = _state;
  const ox = e.clientX, oy = e.clientY;
  const sx = s.x, sy = s.y, sw = s.w, sh = s.h;
  const onMove = (ev) => {
    if (!_state) return;
    if (mode === "move") {
      const nx = sx + ev.clientX - ox;
      const ny = sy + ev.clientY - oy;
      const b = followBase(s);
      if (b) {
        s.follow.dx = nx - b.x;
        s.follow.dy = ny - b.y;
        placeBeside();
      } else {
        s.x = Math.max(0, Math.min(window.innerWidth - 80, nx));
        s.y = Math.max(0, Math.min(window.innerHeight - HEADER_H - 20, ny));
        layoutFloat();
      }
    } else {
      s.w = Math.max(MIN_W, Math.min(window.innerWidth - s.x, sw + ev.clientX - ox));
      s.h = Math.max(MIN_H, Math.min(window.innerHeight - s.y, sh + ev.clientY - oy));
      layoutFloat();
      placeBeside();
    }
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
  };
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
}

function closeFloat() {
  if (!_state) return;
  const s = _state;
  _state = null;
  if (globalThis.__hxdBackdropFloatCanvas === s.floatCanvas) delete globalThis.__hxdBackdropFloatCanvas;
  try {
    const Ctor = app.canvas?.constructor;
    const cur = getLitegraphActive(Ctor);
    if (Ctor && (cur === s.floatCanvas || !cur?.graph)) {
      setLitegraphActive(Ctor, app.canvas);
    }
    if (globalThis.__hxdActiveFloatCanvas === s.floatCanvas) delete globalThis.__hxdActiveFloatCanvas;
  } catch (_e) {}
  try { _searchRestore?.(); } catch (_e) {}
  try { if (s.followRaf) cancelAnimationFrame(s.followRaf); } catch (_e) {}
  try { s.resizeObserver?.disconnect(); } catch (_e) {}
  try { s.floatCanvas?.stopRendering(); } catch (_e) {}
  try {
    const lc = s.floatCanvas?.linkConnector;
    if (lc?._hxdSfPreventReset) {
      lc.events?.removeEventListener?.("reset", lc._hxdSfPreventReset);
      lc._hxdSfPreventReset = null;
      lc.reset?.(true);
    }
  } catch (_e) {}
  try { s.uninstallKeys?.(); } catch (_e) {}
  try { s.uninstallIoMenu?.(); } catch (_e) {}
  try { s.uninstallHostLabelSync?.(); } catch (_e) {}
  try { s.floatCanvas?.unbindEvents?.(); } catch (_e) {}
  try { restoreDomWidgets(s.domWidgets); } catch (_e) {}
  try { unpatchIoNodeMenus(s.patchedIo); } catch (_e) {}
  try {
    if (s.floatCanvas && s.subgraph.detachCanvas) s.subgraph.detachCanvas(s.floatCanvas);
    if ("primaryCanvas" in s.subgraph) s.subgraph.primaryCanvas = s.prevPrimary;
  } catch (err) { console.warn("[HXD SubgraphFloat] 解绑子图画布失败", err); }
  setPlusState(s.domEl, false);
  s.shell.remove();
}

function openFloat(node, domEl) {
  const subgraph = node?.subgraph;
  const CanvasCtor = app.canvas?.constructor;
  if (!subgraph || typeof CanvasCtor !== "function") {
    console.warn("[HXD SubgraphFloat] 缺少子图定义或画布类");
    return;
  }
  if (_state) closeFloat();

  // 隐藏 Vue DOM 层前先量一次真实节点框，与 ds 换算结果作差，之后跟随仍以真实框为准
  let domDelta = null;
  const dsRect = anchorRect(node);
  if (domEl?.isConnected && dsRect && typeof domEl.getBoundingClientRect === "function") {
    const dr = domEl.getBoundingClientRect();
    domDelta = {
      dx: dr.left - dsRect.left,
      dy: dr.top - dsRect.top,
      dw: (dr.right - dr.left) - (dsRect.right - dsRect.left),
      dh: (dr.bottom - dr.top) - (dsRect.bottom - dsRect.top),
      scale: app.canvas?.ds?.scale || 1,
    };
  }
  const r0 = anchorRect(node, domDelta);
  const side = r0 ? chooseSide(r0, DEF_W) : "right";
  const availW = r0
    ? (side === "right" ? window.innerWidth - (r0.right + GAP) - 8 : r0.left - GAP - 8)
    : window.innerWidth - 80;
  const availH = r0 ? window.innerHeight - r0.top - 8 : window.innerHeight - 80;
  const w = Math.min(DEF_W, Math.max(MIN_W, Math.min(window.innerWidth - 80, availW)));
  const h = Math.min(DEF_H, Math.max(MIN_H, Math.min(window.innerHeight - 80, availH)));
  const follow = { side, dx: 0, dy: 0 };

  const shell = document.createElement("div");
  shell.id = SHELL_ID;
  const head = document.createElement("div");
  head.className = "hxd-sf-head";
  const title = document.createElement("span");
  title.className = "hxd-sf-title";
  title.textContent = `子图 · ${node.title || subgraph.name || "Subgraph"}`;
  const fullBtn = document.createElement("button");
  fullBtn.type = "button";
  fullBtn.className = "hxd-sf-btn";
  fullBtn.textContent = "全画布编辑";
  fullBtn.title = "进入官方子图编辑模式，使用完整画布";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "hxd-sf-btn";
  closeBtn.textContent = "×";
  closeBtn.title = "关闭浮窗";
  head.append(title, fullBtn, closeBtn);
  const wrap = document.createElement("div");
  wrap.className = "hxd-sf-canvas-wrap";
  const canvasEl = document.createElement("canvas");
  canvasEl.className = "hxd-sf-canvas";
  canvasEl.tabIndex = 0; // 让 processMouseDown 的 canvas.focus() 真正生效，Delete/右键菜单才能命中浮窗
  canvasEl.style.outline = "none";
  const domLayer = document.createElement("div");
  domLayer.className = "hxd-sf-dom-layer";
  wrap.appendChild(canvasEl);
  wrap.appendChild(domLayer);
  const grip = document.createElement("div");
  grip.className = "hxd-sf-grip";
  shell.append(head, wrap, grip);
  document.body.appendChild(shell);

  _state = {
    node, domEl, domDelta, subgraph, shell, x: 0, y: 0, w, h, follow,
    canvasEl, domLayer, domWidgets: new Map(), patchedIo: [],
    floatCanvas: null, resizeObserver: null, followRaf: 0,
  };
  placeBeside();
  setPlusState(domEl, true);
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".hxd-sf-btn")) return;
    startDrag(e, "move");
  });
  grip.addEventListener("pointerdown", (e) => startDrag(e, "resize"));
  fullBtn.addEventListener("click", () => {
    const sg = _state?.subgraph, nd = _state?.node;
    closeFloat();
    if (sg && app.canvas?.openSubgraph) app.canvas.openSubgraph(sg, nd);
  });
  closeBtn.addEventListener("click", () => closeFloat());

  // 第二画布实例：自带事件绑定与 rAF 渲染，直接编辑子图定义，主画布保持显示正式工作流
  const prevPrimary = subgraph.primaryCanvas;
  let floatCanvas;
  try {
    floatCanvas = new CanvasCtor(canvasEl, subgraph, {});
  } catch (err) {
    console.warn("[HXD SubgraphFloat] 创建子图画布失败", err);
    closeFloat();
    return;
  }
  _state.floatCanvas = floatCanvas;
  _state.prevPrimary = prevPrimary;
  globalThis.__hxdBackdropFloatCanvas = floatCanvas;
  // 构造第二画布会把静态 active_canvas 抢到浮窗，浮窗交互只在 withClassic 内临时切换，
  // 常态必须归还主画布，否则主画布 Vue 拉线 / 菜单会全部查错画布。
  setLitegraphActive(CanvasCtor, app.canvas || floatCanvas);
  patchFloatCanvas(floatCanvas);
  _state.patchedIo = patchIoNodeMenus(floatCanvas);
  _state.uninstallIoMenu = installFloatIoMenu(floatCanvas, canvasEl);
  _state.uninstallKeys = installFloatKeys(floatCanvas, canvasEl);
  _state.uninstallHostLabelSync = installHostLabelSync(subgraph, () => _state);
  floatCanvas.resize();
  floatCanvas.draw?.(true, true); // 让节点先 arrange 出真实尺寸再 fit
  fitSubgraph(canvasEl, floatCanvas, subgraph);
  syncDomWidgets(floatCanvas, domLayer, _state.domWidgets);
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      try { floatCanvas.resize(); floatCanvas.setDirty(true, true); } catch (_e) {}
      try { syncDomWidgets(floatCanvas, domLayer, _state?.domWidgets); } catch (_e) {}
    });
    ro.observe(wrap);
    _state.resizeObserver = ro;
  }
  startFollow();
}

app.registerExtension({
  name: "HXD.SubgraphFloat",
  // 打开其他工作流 / 新建空白图前先收起浮窗，避免旧图的浮窗残留到新工作流上
  beforeLoadGraph() { closeFloat(); },
  async setup() {
    injectCSS();
    app.api?.addEventListener?.("graphChanged", closeIfStale);
    if (!window.__hxdSubgraphFloatTimer) {
      window.__hxdSubgraphFloatTimer = setInterval(() => {
        try { attachPlusButtons(); } catch (err) { console.warn("[HXD SubgraphFloat] 挂载 + 号失败", err); }
      }, 400);
    }
  },
  // 经典 Canvas 渲染器兜底：无 DOM 节点可挂角标，退化为标题栏「+」按钮
  nodeCreated(node) {
    if (!node?.isSubgraphNode?.() || typeof node.addTitleButton !== "function") return;
    node.addTitleButton({ name: "hxd_float_subgraph", text: "+", xOffset: -10, fontSize: 16 });
    const prev = node.onTitleButtonClick?.bind(node);
    node.onTitleButtonClick = (button, canvas) => {
      if (button?.name === "hxd_float_subgraph") {
        if (_state?.node === node) closeFloat();
        else openFloat(node);
        return;
      }
      if (prev) return prev(button, canvas);
    };
  },
});
