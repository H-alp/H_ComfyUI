// HXD 裁剪画板（节点内嵌）—— Crop 节点的可视化改造版。
// 自研：不依赖任何外部插件、不新增后端路由。旧弹窗 hxd_crop_editor.js 已删除。
// 保持节点注册名 Crop 与 x/y/width/height widget 契约不变，旧工作流无需重建；
// 图源只被动接收（节点执行时后端按 id 存固定名源图 + LoadImage 直连），自动路径绝不重跑上游；
// 手动「重新加载」走局部执行（只跑本画板所在链，非全局 run）；
// 拖框后即时写回 widget（不用点应用）。
import { app } from "../../scripts/app.js";
import { hxdAttachRefineButton } from "./hxd_shared/refine_core.mjs?v=20261227a";
import { api } from "../../scripts/api.js";
import {
  resolvePanelSource, watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261227a";

const NODE_TYPE = "Crop";
const W = "hxd_crop_canvas";
// 独立 widget TYPE，不能与 name 相同、也不能撞已注册的 Vue 组件名，
// 否则 Nodes 2.0 会用那个组件替掉 DOM。Pixaroma 素描同款。
const WTYPE = "hxd_crop_canvas_ui";
const RATIOS = [
  { label: "Free", w: 0, h: 0 }, { label: "1:1", w: 1, h: 1 },
  { label: "4:3", w: 4, h: 3 }, { label: "3:2", w: 3, h: 2 },
  { label: "16:9", w: 16, h: 9 }, { label: "4:5", w: 4, h: 5 },
  { label: "3:4", w: 3, h: 4 }, { label: "2:3", w: 2, h: 3 },
  { label: "9:16", w: 9, h: 16 }, { label: "5:4", w: 5, h: 4 },
];
const SNAPS = [
  { label: "None", val: 1 }, { label: "×8", val: 8 }, { label: "×16", val: 16 },
  { label: "×32", val: 32 }, { label: "×64", val: 64 },
];
const ALIGNS = [
  ["free", "自由"], ["tl", "左上"], ["tc", "上中"], ["tr", "右上"],
  ["ml", "左中"], ["mc", "居中"], ["mr", "右中"],
  ["bl", "左下"], ["bc", "下中"], ["br", "右下"],
];
// 尺寸模式（与后端 nodes/crop.py::_CROP_SIZE_MODE 逐字一致）。
// 「强制尺寸(方形)」已从 H_Image_Crop 下拉移除；这里保留映射只为兼容旧工作流
// 里已存下的 force 值，画板标线/输出尺寸不会把它误判成 raw。
const SIZE_MODES = [
  ["原始尺寸(不缩放)", "raw"], ["保持比例(长边)", "keep"],
  ["强制尺寸(方形)", "force"], ["自由(仅取整)", "free"],
];
const SIZE_MODE_LABELS = Object.fromEntries(SIZE_MODES.map(([label, id]) => [label, id]));
const MULT_OPTIONS = [8, 16, 32, 64];

/* ---- 后端 multiple 与画板快速按钮同步 ----
   snap 按钮 None(1)/×8/×16/×32/×64 与后端 multiple widget(8/16/32/64) 双向同步；
   None 没有对应 multiple 档位，点 None 时 multiple 保持不变。
   纯函数，可在 Node 离线测试。 */
export function syncedMultiple(snapVal, currentMultiple) {
  const v = Number(snapVal);
  return MULT_OPTIONS.includes(v) ? v : currentMultiple;
}
export function syncedSnap(multipleVal, currentSnap) {
  const v = Number(multipleVal);
  return MULT_OPTIONS.includes(v) ? v : currentSnap;
}
/* 旧工作流遗留的 size_mode「强制尺寸(方形)」与画板 1:1 比例挂钩：读到 force 时
   自动把裁剪框切到 1:1，避免输出方图时非方框被拉伸；其余模式不改比例。
   该档已从下拉移除，此逻辑只服务存量工作流；返回 null 表示不联动。 */
export function forceRatio(sizeMode) {
  return sizeMode === "强制尺寸(方形)" ? "1:1" : null;
}

/* 输出尺寸：镜像 nodes/crop.py::_resolve_output_size（底层复用 InpaintCrop 的
   compute_region 输出尺寸分支）。roundHalfEven 对齐 Python round（half-to-even），
   不能用 Math.round（half-up），否则画板标线与后端输出差 1px。 */
export function roundHalfEven(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}
function roundMult(v, m) {
  m = Math.max(1, Math.round(m));
  return Math.max(m, roundHalfEven(v / m) * m);
}
export function cropOutputSize(cropW, cropH, sizeMode, target, multiple) {
  const mode = SIZE_MODE_LABELS[String(sizeMode)] || "raw";
  if (mode === "raw") return [Math.max(1, Math.round(cropW)), Math.max(1, Math.round(cropH))];
  const mult = Math.max(1, Math.round(multiple));
  const tgt = Math.max(64, Math.round(target) || 1024);
  let outW, outH;
  if (mode === "force") {
    outW = Math.max(mult, roundMult(tgt, mult));
    outH = outW;  // Crop 无独立 target_w/h，方图边长=target（与 InpaintCrop 默认一致）
  } else if (mode === "free") {
    outW = roundMult(cropW, mult); outH = roundMult(cropH, mult);
  } else {  // keep：长边缩放到 target，保持比例，按倍数取整
    const longSide = Math.max(cropW, cropH);
    const s = longSide > 0 ? tgt / longSide : 1;
    outW = roundMult(cropW * s, mult); outH = roundMult(cropH * s, mult);
  }
  return [Math.max(mult, Math.round(outW)), Math.max(mult, Math.round(outH))];
}

function systemAccent() {
  try {
    const cs = getComputedStyle(document.documentElement);
    let v = (cs.getPropertyValue("--primary") || "").trim();
    if (v.startsWith("var(")) {
      const m = v.match(/var\(\s*(--[\w-]+)/);
      if (m) v = (cs.getPropertyValue(m[1]) || "").trim();
    }
    return /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : "#0b8ce9";
  } catch (_) { return "#0b8ce9"; }
}
// 1.59 的 setValue(value,{e,node,canvas}) 内部读 canvas.graph_mouse；只传 {node} 会抛错。
function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

/* ---- 图源（与 OutpaintCanvas / H_Painter 同构） ---- */
const loaderSubscriptions = new WeakMap();
function subscribeLoader(loader, notify) {
  if (!loader) return () => {};
  let subscription = loaderSubscriptions.get(loader);
  if (!subscription) {
    subscription = { listeners: new Set(), hooks: [] };
    const widgets = loader.widgets?.filter((item) => ["image", "图像", "image_type", "path"].includes(item.name)) || [];
    let pending = false;
    const changed = () => {
      if (pending) return;
      pending = true;
      queueMicrotask(() => { pending = false; for (const listener of subscription.listeners) listener(); });
    };
    // 不订阅 onExecuted：任意执行都广播，会触发无谓的 refresh；源图由 watchPanelSource 被动接收。
    for (const [owner, key] of [...widgets.map((widget) => [widget, "callback"]), [loader, "onWidgetChanged"], [loader, "onConfigure"]]) {
      if (!owner) continue;
      const original = owner[key];
      const wrapped = function () { const result = original?.apply(this, arguments); changed(); return result; };
      subscription.hooks.push({ owner, key, original, wrapped });
      owner[key] = wrapped;
    }
    loaderSubscriptions.set(loader, subscription);
  }
  subscription.listeners.add(notify);
  return () => {
    subscription.listeners.delete(notify);
    if (subscription.listeners.size) return;
    for (const { owner, key, original, wrapped } of subscription.hooks) {
      if (owner[key] === wrapped) owner[key] = original;
    }
    loaderSubscriptions.delete(loader);
  };
}
function imageUrl(filename, type = "input", subfolder = "") {
  const q = new URLSearchParams({ filename: String(filename || ""), type, rand: String(Date.now()) });
  if (subfolder) q.set("subfolder", subfolder);
  return api.apiURL(`/view?${q}`);
}
function loaderInfo(node) {
  const input = node.inputs?.find((item) => item.name === "图像" || item.name === "image");
  const link = input?.link ?? input?.links?.[0];
  const origin = link != null ? app.graph?.getLink?.(link)?.origin_id : null;
  const upstream = origin != null ? app.graph?.getNodeById?.(origin) : null;
  if (!upstream) return null;
  const cls = upstream.comfyClass || upstream.type;
  if (cls === "LoadImagePath") {
    const widget = upstream.widgets?.find((item) => item.name === "path");
    const value = widget?.value;
    return { node: upstream, widget, key: `path|${value || ""}`, url: value
      ? api.apiURL(`/hxd/api/folders/preview?path=${encodeURIComponent(value)}&t=${Date.now()}`) : null };
  }
  if (["LoadImage", "LoadImageOutput"].includes(cls)) {
    const widget = upstream.widgets?.find((item) => ["image", "图像"].includes(item.name));
    const value = widget?.value;
    if (!value || value === "无") return { node: upstream, widget, key: "", url: null };
    let raw = String(value).replaceAll("\\", "/");
    const annotated = raw.match(/\[(input|output|temp)\]\s*$/);
    const type = annotated?.[1] || "input";
    if (annotated) raw = raw.slice(0, annotated.index).trim();
    const parts = raw.split("/");
    const filename = parts.pop();
    const subfolder = parts.join("/");
    return { node: upstream, widget, key: `${type}|${subfolder}|${filename}`, url: imageUrl(filename, type, subfolder) };
  }
  return null;
}
async function loaderFor(node) { return loaderInfo(node)?.url || null; }
/* ---- 样式 ----
   不注入 .lg-node-widgets 的 grid-template-rows：Nodes 2.0 下 root 挂在覆盖层、
   closest() 取不到该容器，变量从未赋值 → var() 失效 → Vue 网格行高崩坏，
   渲染窗口被裁。改用 Pixaroma 验证过的 fill 方案（root 填行 + 固定行高）。 */
const CSS = `
.hxd-crop-canvas{font-family:system-ui,sans-serif;color:#ddd;}
.hxd-crop-bar{display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:3px 0;flex:0 0 auto;}
.hxd-crop-bar button,.hxd-crop-bar select{background:#30343c;color:#ddd;border:1px solid #59616d;
  border-radius:3px;padding:2px 5px;font:10px system-ui,sans-serif;line-height:normal;cursor:pointer;box-sizing:border-box;}
.hxd-crop-bar button:hover{background:#3b414b;}
.hxd-crop-bar button.on{border-color:var(--primary);color:var(--primary);
  background:color-mix(in srgb,var(--primary) 12%,transparent);}
.hxd-crop-bar select{max-width:92px;}
.hxd-crop-sep{width:1px;height:14px;background:#59616d;margin:0 2px;}
.hxd-crop-status{margin-left:auto;font-size:10px;color:#aaa;white-space:nowrap;}
.hxd-crop-viewport{position:relative;flex:1 1 0px;width:100%;min-height:220px;box-sizing:border-box;
  overflow:hidden;background:#20242b;border:1px solid #59616d;border-radius:4px;touch-action:none;}
.hxd-crop-viewport canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;}
.hxd-crop-inputs{display:flex;gap:4px;flex:0 0 auto;padding-top:4px;}
.hxd-crop-inputs label{display:flex;align-items:center;gap:2px;font-size:10px;color:#aaa;flex:1;min-width:0;}
.hxd-crop-inputs input{width:100%;min-width:0;background:#242832;color:#ddd;border:1px solid #59616d;
  border-radius:3px;padding:3px 4px;font:11px system-ui,sans-serif;}
`;
function injectCSS() {
  if (document.getElementById("hxd-crop-canvas-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-crop-canvas-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---- 主创建函数 ---- */
function createPreview(node) {
  if (node[W]) return node[W];
  const widgetOf = (name) => node.widgets?.find((item) => item.name === name);
  const root = document.createElement("div");
  root.className = "hxd-crop-canvas";
  root.style.cssText = "width:100%;height:100%;min-height:0;box-sizing:border-box;display:flex;flex-direction:column;";

  const bar = document.createElement("div"); bar.className = "hxd-crop-bar";
  const viewport = document.createElement("div"); viewport.className = "hxd-crop-viewport";
  const canvas = document.createElement("canvas"); viewport.append(canvas);
  const inputs = document.createElement("div"); inputs.className = "hxd-crop-inputs";
  const inputEls = {};
  for (const [key, label] of [["x", "X"], ["y", "Y"], ["w", "W"], ["h", "H"]]) {
    const wrap = document.createElement("label"); wrap.textContent = label + " ";
    const input = document.createElement("input"); input.type = "number"; input.min = key === "x" || key === "y" ? "0" : "1";
    wrap.append(input); inputs.append(wrap); inputEls[key] = input;
  }
  root.append(bar, viewport, inputs);

  const ratioBtns = RATIOS.map((r) => {
    const b = document.createElement("button"); b.type = "button";
    b.textContent = r.label; b.dataset.value = `${r.w}:${r.h}`; bar.append(b); return b;
  });
  bar.append(Object.assign(document.createElement("span"), { className: "hxd-crop-sep" }));
  const snapBtns = SNAPS.map((s) => {
    const b = document.createElement("button"); b.type = "button";
    b.textContent = s.label; b.dataset.value = String(s.val); bar.append(b); return b;
  });
  bar.append(Object.assign(document.createElement("span"), { className: "hxd-crop-sep" }));
  // 尺寸模式只在节点面板的后端 widget（size_mode/target/multiple）设置，画板不重复放控件；
  // 画板仅在图上画输出尺寸标线，并随面板参数变化更新（见 syncSizeModeFromWidgets / draw）。
  const align = document.createElement("select");
  for (const [id, label] of ALIGNS) {
    const o = document.createElement("option"); o.value = id; o.textContent = label; align.append(o);
  }
  const swap = document.createElement("button"); swap.type = "button"; swap.textContent = "⇄"; swap.title = "翻转宽高比";
  const full = document.createElement("button"); full.type = "button"; full.textContent = "全图"; full.title = "重置为全图";
  const zout = document.createElement("button"); zout.type = "button"; zout.textContent = "−"; zout.title = "缩小视图";
  const zin = document.createElement("button"); zin.type = "button"; zin.textContent = "+"; zin.title = "放大视图";
  const fit = document.createElement("button"); fit.type = "button"; fit.textContent = "适应"; fit.title = "适应窗口（100%）";
  const reload = document.createElement("button"); reload.type = "button"; reload.textContent = "重新加载"; reload.title = "仅局部重跑画板所在链，让当前裁剪框生效并刷新图像";
  bar.append(align, swap, full, zout, zin, fit, reload);
  hxdAttachRefineButton(bar, reload, node);
  const status = document.createElement("span"); status.className = "hxd-crop-status"; bar.append(status);

  // 固定高度下限要容得下 viewport(min 220) + bar(~30) + inputs(~30) ≈ 280。
  const widget = node.addDOMWidget(W, WTYPE, root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 300,
    getMaxHeight: () => undefined, afterResize: () => draw(),
  });
  widget.serialize = false;
  widget.computeLayoutSize = () => ({ minHeight: 300, minWidth: 1 });
  // canvasOnly live getter：经典下为 true（不进右侧参数面板、节点 body 照常绘制），
  // Nodes 2.0 下为 false（Vue body 渲染），Pixaroma applyAdaptiveCanvasOnly 同款。
  try {
    Object.defineProperty(widget.options, "canvasOnly", {
      configurable: true, enumerable: true,
      get() { return !window.LiteGraph?.vueNodesMode; },
    });
  } catch (_) { widget.options.canvasOnly = !window.LiteGraph?.vueNodesMode; }
  // DomWidget.vue 用 computedDisabled 决定整块 DOM 的 pointer-events。1.59 每帧
  // 写入 (widget.disabled || connected)，为 true 则整块画板变 pointer-events:none。
  // Pixaroma keepRowWhenWired 同款 getter 覆盖，保证画板可交互。
  try {
    Object.defineProperty(widget, "computedDisabled", {
      configurable: true, enumerable: false,
      get() { return false; }, set() {},
    });
  } catch (_) { widget.computedDisabled = false; }

  const state = {
    root, viewport, canvas, widget, bar, status,
    img: null, iw: 0, ih: 0, scale: 1, ox: 0, oy: 0,
    // 视图（与 InpaintCrop 同款：draw() 每次按当前画布重算 scale，拉窗口图像跟着放大）
    zoom: 1, panX: 0, panY: 0, panning: false, lastPan: null, space: false, inside: false,
    x: Number(widgetOf("x")?.value) || 0, y: Number(widgetOf("y")?.value) || 0,
    w: Number(widgetOf("width")?.value) || 512, h: Number(widgetOf("height")?.value) || 512,
    ratio: "0:0", snap: 1, align: "free", drag: null,
    // 尺寸模式（后端 widget；默认原始=旧行为零回归）
    sizeMode: String(widgetOf("size_mode")?.value || "原始尺寸(不缩放)"),
    target: Number(widgetOf("target")?.value) || 1024,
    multiple: Number(widgetOf("multiple")?.value) || 8,
    disposed: false, loaderKey: "", upstreamPreviewUrl: null, writing: false,
  };
  node[W] = state;
  const ctx = canvas.getContext("2d");
  const accent = systemAccent();

  function commit() {
    clampRect();
    // 吸附 / 比例 / 对齐只存在于画板 state，没有后端 widget 可序列化。
    // 每次提交时存进 node.properties，重开工作流才能恢复用户的选择。
    node.properties ??= {};
    node.properties.hxd_crop_snap = state.snap;
    node.properties.hxd_crop_ratio = state.ratio;
    node.properties.hxd_crop_align = state.align;
    state.writing = true;
    try {
      setWidgetValue(widgetOf("x"), node, Math.round(state.x));
      setWidgetValue(widgetOf("y"), node, Math.round(state.y));
      setWidgetValue(widgetOf("width"), node, Math.round(state.w));
      setWidgetValue(widgetOf("height"), node, Math.round(state.h));
    } finally { state.writing = false; }
    node.setDirtyCanvas?.(true, true);
    try { app.graph?.change?.(); } catch (_) {}
  }
  // 打开旧工作流时 onNodeCreated 先于 configure：创建时读到的是默认 0/0/512/512，
  // configure 只把数值写回 widget，不通知画板 → 数值对但框在左上角且尺寸不对。
  // configure 完成后（以及任何外部改 x/y/w/h 时）回读 widget 同步 state。
  function syncFromWidgets() {
    if (state.disposed) return;
    const read = (name, fallback) => {
      const v = Number(widgetOf(name)?.value);
      return Number.isFinite(v) ? v : fallback;
    };
    state.x = read("x", state.x); state.y = read("y", state.y);
    state.w = read("width", state.w); state.h = read("height", state.h);
    syncSizeModeFromWidgets();
    if (state.img) clampRect();
    syncInputs(); draw();
  }
  // 后端 widget → 画板 state：尺寸模式 / 目标尺寸 / 倍数。
  // 控件只在节点面板，画板只读 widget 更新 state（用于画输出尺寸标线），不反向写。
  function syncSizeModeFromWidgets() {
    const rawMode = widgetOf("size_mode")?.value;
    state.sizeMode = SIZE_MODE_LABELS[String(rawMode)] ? String(rawMode) : "原始尺寸(不缩放)";
    state.target = Number(widgetOf("target")?.value) || 1024;
    state.multiple = Number(widgetOf("multiple")?.value) || 8;
  }
  function syncInputs() {
    inputEls.x.value = String(Math.round(state.x)); inputEls.y.value = String(Math.round(state.y));
    inputEls.w.value = String(Math.round(state.w)); inputEls.h.value = String(Math.round(state.h));
  }
  function markPills(btns, value) { for (const b of btns) b.classList.toggle("on", b.dataset.value === String(value)); }
  // 回读画板专属选项（吸附按钮 None/×8/×16/×32/×64、比例、对齐）。
  // 数值非法时保持默认，避免旧工作流里的脏数据把画板弄坏。
  function restoreUiOptions(properties) {
    const props = properties || node.properties || {};
    const snap = Number(props.hxd_crop_snap);
    if (SNAPS.some((s) => s.val === snap)) state.snap = snap;
    if (RATIOS.some((r) => `${r.w}:${r.h}` === props.hxd_crop_ratio)) state.ratio = props.hxd_crop_ratio;
    if (ALIGNS.some((a) => a[0] === props.hxd_crop_align)) state.align = props.hxd_crop_align;
    markPills(ratioBtns, state.ratio);
    markPills(snapBtns, state.snap);
    align.value = state.align;
  }
  function fitCanvas() {
    canvas.width = Math.max(1, viewport.clientWidth); canvas.height = Math.max(1, viewport.clientHeight);
    draw();
  }
  function handles() {
    const rx = state.ox + state.x * state.scale, ry = state.oy + state.y * state.scale;
    const rw = state.w * state.scale, rh = state.h * state.scale;
    return [
      ["tl", rx, ry], ["tc", rx + rw / 2, ry], ["tr", rx + rw, ry],
      ["ml", rx, ry + rh / 2], ["mr", rx + rw, ry + rh / 2],
      ["bl", rx, ry + rh], ["bc", rx + rw / 2, ry + rh], ["br", rx + rw, ry + rh],
    ].map(([id, x, y]) => ({ id, x, y }));
  }
  // 拖动/平移合并到每帧一次重绘，避免 pointermove 高频逐事件全画布绘制。
  let _drawQueued = false;
  function requestDraw() {
    if (state.disposed || _drawQueued) return;
    _drawQueued = true;
    const flush = () => { _drawQueued = false; draw(); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
    else flush();
  }
  function draw() {
    if (state.disposed) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    if (!state.img) {
      ctx.fillStyle = "#888"; ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("连接图像后自动显示并画框", cw / 2, ch / 2);
      status.textContent = "源：等待上游图像"; syncInputs(); return;
    }
    // 与 InpaintCrop 的 syncCropGuides 一致：每次重绘都回读面板参数，
    // 保证任何触发路径下最终尺寸标线都是最新值。
    syncSizeModeFromWidgets();
    // 关键（与 InpaintCrop 一致）：每次重绘都按【当前画布尺寸】重算缩放，
    // 拉大窗口时画布变大 -> scale 跟着变大 -> 图像放大；不再在 setImage 时算死。
    const base = Math.min(cw / state.iw, ch / state.ih), s = base * state.zoom;
    const ox = (cw - state.iw * s) / 2 + state.panX, oy = (ch - state.ih * s) / 2 + state.panY;
    state.scale = s; state.ox = ox; state.oy = oy;
    ctx.drawImage(state.img, ox, oy, state.iw * s, state.ih * s);
    const rx = ox + state.x * s, ry = oy + state.y * s;
    const rw = state.w * s, rh = state.h * s;
    ctx.fillStyle = "rgba(0,0,0,.45)";
    ctx.fillRect(ox, oy, state.iw * s, Math.max(0, ry - oy));
    ctx.fillRect(ox, ry + rh, state.iw * s, Math.max(0, oy + state.ih * s - ry - rh));
    ctx.fillRect(ox, ry, Math.max(0, rx - ox), rh);
    ctx.fillRect(rx + rw, ry, Math.max(0, ox + state.iw * s - rx - rw), rh);
    ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.strokeRect(rx + 1, ry + 1, Math.max(0, rw - 2), Math.max(0, rh - 2));
    ctx.strokeStyle = "rgba(255,255,255,.35)"; ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(rx + rw / 3, ry); ctx.lineTo(rx + rw / 3, ry + rh);
    ctx.moveTo(rx + rw * 2 / 3, ry); ctx.lineTo(rx + rw * 2 / 3, ry + rh);
    ctx.moveTo(rx, ry + rh / 3); ctx.lineTo(rx + rw, ry + rh / 3);
    ctx.moveTo(rx, ry + rh * 2 / 3); ctx.lineTo(rx + rw, ry + rh * 2 / 3);
    ctx.stroke();
    ctx.fillStyle = "#fff"; ctx.strokeStyle = accent; ctx.lineWidth = 1;
    for (const h of handles()) { ctx.beginPath(); ctx.rect(h.x - 4, h.y - 4, 8, 8); ctx.fill(); ctx.stroke(); }
    // 输出尺寸标线（仿 InpaintCrop 蓝框标签）：非 raw 模式时显示后端将 resize 到的尺寸
    const [outW, outH] = cropOutputSize(state.w, state.h, state.sizeMode, state.target, state.multiple);
    if (state.sizeMode !== "原始尺寸(不缩放)") {
      const label = `${outW} × ${outH}`;
      ctx.font = "bold 11px system-ui, sans-serif";
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      const tw = ctx.measureText(label).width + 12;
      const by = Math.max(10, ry - 10);
      ctx.fillStyle = accent;
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(rx, by - 9, tw, 18, 3); ctx.fill(); }
      else ctx.fillRect(rx, by - 9, tw, 18);
      ctx.fillStyle = "#fff"; ctx.fillText(label, rx + 6, by);
    }
    syncInputs();
    const outTag = state.sizeMode === "原始尺寸(不缩放)" ? "" : ` → ${outW}×${outH}`;
    status.textContent = `${Math.round(state.zoom * 100)}% · ${state.iw}×${state.ih} → ${Math.round(state.w)}×${Math.round(state.h)}${outTag} @(${Math.round(state.x)},${Math.round(state.y)})`;
  }
  function clampRect() {
    if (!state.img) return;
    state.x = Math.max(0, Math.min(Math.round(state.x), Math.max(0, state.iw - 1)));
    state.y = Math.max(0, Math.min(Math.round(state.y), Math.max(0, state.ih - 1)));
    state.w = Math.max(1, Math.min(Math.round(state.w), state.iw - state.x));
    state.h = Math.max(1, Math.min(Math.round(state.h), state.ih - state.y));
  }
  // ALIGNS 的 id 形如 tl / mc / br：第 1 字符是垂直(t/c/b)，第 2 字符是水平(l/c/r)。
  function alignXY(id) {
    if (!id || id === "free") return null;
    const v = id[0], h = id[1];
    const x = h === "l" ? 0 : h === "c" ? Math.round((state.iw - state.w) / 2) : state.iw - state.w;
    const y = v === "t" ? 0 : v === "c" ? Math.round((state.ih - state.h) / 2) : state.ih - state.h;
    return { x: Math.max(0, x), y: Math.max(0, y) };
  }
  function applyAlign() {
    if (!state.img) return;
    const xy = alignXY(state.align);
    if (!xy) return;
    state.x = xy.x; state.y = xy.y; clampRect();
  }
  function snapVal(v) {
    const n = state.snap;
    return n <= 1 ? Math.round(v) : Math.max(n, Math.round(v / n) * n);
  }
  function activeRatio() {
    const [rw, rh] = state.ratio.split(":").map(Number);
    return rw && rh ? rw / rh : 0;
  }
  function computeWH(targetW) {
    const ratio = activeRatio(), n = state.snap, min = n > 1 ? n : 1;
    let w = Math.max(min, Math.min(snapVal(targetW), state.iw)), h;
    if (ratio > 0) {
      h = snapVal(w / ratio);
      while (h > state.ih && w > min) { w -= min; h = snapVal(w / ratio); }
      h = Math.min(h, state.ih);
    } else h = Math.max(1, Math.min(snapVal(state.h), state.ih));
    return { w, h };
  }
  function computeWHfromH(targetH) {
    const ratio = activeRatio(), n = state.snap, min = n > 1 ? n : 1;
    let h = Math.max(min, Math.min(snapVal(targetH), state.ih)), w;
    if (ratio > 0) {
      w = snapVal(h * ratio);
      while (w > state.iw && h > min) { h -= min; w = snapVal(h * ratio); }
      w = Math.min(w, state.iw);
    } else w = Math.max(1, Math.min(snapVal(state.w), state.iw));
    return { w, h };
  }
  function setCropCentered(nw, nh) {
    const cx = state.x + state.w / 2, cy = state.y + state.h / 2;
    state.w = nw; state.h = nh; state.x = cx - nw / 2; state.y = cy - nh / 2;
    clampRect(); if (state.align !== "free") applyAlign();
  }
  function applyRatio() {
    if (!state.img || activeRatio() <= 0) return;
    const { w, h } = computeWH(state.w || state.iw); setCropCentered(w, h);
  }
  function applySnap() {
    if (!state.img || state.snap <= 1) return;
    const { w, h } = computeWH(state.w); setCropCentered(w, h);
  }
  function applySwapRatio() {
    if (!state.img) return;
    const [rw, rh] = state.ratio.split(":").map(Number);
    state.ratio = rw && rh ? `${rh}:${rw}` : state.ratio;
    markPills(ratioBtns, state.ratio);
    if (activeRatio() > 0) { const { w, h } = computeWH(state.h); setCropCentered(w, h); }
  }

  function setImage(img) {
    state.img = img; state.iw = img.naturalWidth; state.ih = img.naturalHeight;
    state.scale = Math.min(canvas.width / state.iw, canvas.height / state.ih);
    state.ox = (canvas.width - state.iw * state.scale) / 2;
    state.oy = (canvas.height - state.ih * state.scale) / 2;
    clampRect(); applyAlign(); draw();
  }
  state.refresh = async () => {
    if (state.disposed) return;
    const request = state.refreshRequest = (state.refreshRequest || 0) + 1;
    try {
      // 只取已存在的图：LoadImage 直连或后端按节点 id 存的固定名源图；绝不 POST 重跑上游。
      const url = await resolvePanelSource(node, loaderFor);
      if (state.disposed || request !== state.refreshRequest) return;
      if (!url) { status.textContent = "请运行工作流以加载上游图像"; return; }
      state.upstreamPreviewUrl = url;
      const img = new Image();
      await new Promise((resolve) => {
        img.onload = () => { if (!state.disposed && request === state.refreshRequest) setImage(img); resolve(); };
        img.onerror = () => { if (!state.disposed) status.textContent = "图像预览加载失败"; resolve(); };
        img.src = url;
      });
    } catch (error) {
      if (!state.disposed && request === state.refreshRequest) status.textContent = error.message;
    }
  };
  function patchLoaderEvents(loader) {
    state.unsubscribeLoader?.(); state.loaderNode = loader;
    // loader widget 变化只重取直连 URL（零渲染）；任意上游靠 watchPanelSource 被动接收。
    state.unsubscribeLoader = subscribeLoader(loader, () => scheduleRefresh(state, () => state.refresh()));
  }
  // 被动接收本节点执行结果里的源图 ref；不 POST、不重跑上游、其它节点执行一概忽略。
  state.unwatchSource = watchPanelSource(node, (url) => {
    if (state.disposed) return;
    state.upstreamPreviewUrl = url;
    const img = new Image();
    img.onload = () => { if (!state.disposed) setImage(img); };
    img.src = url;
  }, () => {
    // 上游节点执行完成（如换了上游裁剪/加载图）→ 清缓存自动重取，零 POST。
    // 与 H_layoutBBox 的重新加载机制一致。
    state.upstreamPreviewUrl = null;
    scheduleRefresh(state, () => state.refresh());
  }, ["image", "图像", "background", "背景"]);
  patchLoaderEvents(loaderInfo(node)?.node);

  /* ---- 交互（事件不外泄，避免误拖节点） ---- */
  function stagePos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
  }
  function hit(p) {
    for (const h of handles()) if (Math.abs(p.x - h.x) <= 10 && Math.abs(p.y - h.y) <= 10) return h.id;
    const rx = state.ox + state.x * state.scale, ry = state.oy + state.y * state.scale;
    const rw = state.w * state.scale, rh = state.h * state.scale;
    if (p.x >= rx && p.x <= rx + rw && p.y >= ry && p.y <= ry + rh) return "move";
    return null;
  }
  function finalizeDrag(d) {
    if (!state.img || (state.snap <= 1 && activeRatio() <= 0)) return;
    const t = d.type;
    const r = (t === "t" || t === "b") ? computeWHfromH(state.h) : computeWH(state.w);
    state.w = r.w; state.h = r.h;
    if (t.includes("l")) state.x = d.box.x + d.box.w - state.w;
    if (t.includes("t")) state.y = d.box.y + d.box.h - state.h;
    clampRect();
  }
  viewport.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    // 中键或空格+左键 = 平移视图（与 InpaintCrop 一致）；捕获后不画框
    if (e.button === 1 || (e.button === 0 && state.space)) {
      e.preventDefault(); state.panning = true;
      state.lastPan = { x: e.clientX, y: e.clientY };
      viewport.setPointerCapture?.(e.pointerId); return;
    }
    if (!state.img || e.button !== 0) return;
    e.preventDefault();
    const p = stagePos(e), h = hit(p);
    if (h) {
      state.drag = { type: h, sx: p.x, sy: p.y, box: { x: state.x, y: state.y, w: state.w, h: state.h } };
      if (h !== "move") { state.align = "free"; align.value = "free"; }
    } else {
      const px = Math.max(0, Math.min((p.x - state.ox) / state.scale, state.iw));
      const py = Math.max(0, Math.min((p.y - state.oy) / state.scale, state.ih));
      state.x = px; state.y = py; state.w = 1; state.h = 1;
      state.drag = { type: "br", sx: p.x, sy: p.y, box: { x: px, y: py, w: 1, h: 1 } };
      state.align = "free"; align.value = "free";
    }
    viewport.setPointerCapture?.(e.pointerId);
  });
  viewport.addEventListener("pointermove", (e) => {
    e.stopPropagation();
    if (state.panning && state.lastPan) {
      state.panX += e.clientX - state.lastPan.x; state.panY += e.clientY - state.lastPan.y;
      state.lastPan = { x: e.clientX, y: e.clientY }; requestDraw(); return;
    }
    // 与 InpaintCrop 一致：进入画板即置位，供空格平移判定（空格按下需在画板内）
    state.inside = true;
    if (!state.drag || !state.img) return;
    const p = stagePos(e), b = state.drag.box, s = state.scale;
    const dx = (p.x - state.drag.sx) / s, dy = (p.y - state.drag.sy) / s;
    if (state.drag.type === "move") {
      state.x = Math.max(0, Math.min(b.x + dx, state.iw - b.w));
      state.y = Math.max(0, Math.min(b.y + dy, state.ih - b.h));
    } else {
      const t = state.drag.type;
      let nx = b.x, ny = b.y, nw = b.w, nh = b.h;
      if (t.includes("l")) { nx = b.x + dx; nw = b.w - dx; }
      if (t.includes("r")) nw = b.w + dx;
      if (t.includes("t")) { ny = b.y + dy; nh = b.h - dy; }
      if (t.includes("b")) nh = b.h + dy;
      const n = state.snap, ratio = activeRatio();
      if (n > 1) {
        const signed = (v) => Math.max(n, Math.round(Math.abs(v) / n) * n) * (v >= 0 ? 1 : -1);
        nw = signed(nw); nh = signed(nh);
      }
      if (ratio > 0 && t.length === 2) {
        const aw = Math.abs(nw);
        const ah = n > 1 ? Math.max(n, Math.round(aw / ratio / n) * n) : Math.round(aw / ratio);
        nh = nw >= 0 ? ah : -ah;
      } else if (ratio > 0 && t.length === 1) {
        if (t === "l" || t === "r") {
          const ah = n > 1 ? Math.max(n, Math.round(Math.abs(nw) / ratio / n) * n) : Math.abs(nw) / ratio;
          nh = ah; ny = b.y + (b.h - ah) / 2;
        } else {
          const aw = n > 1 ? Math.max(n, Math.round(Math.abs(nh) * ratio / n) * n) : Math.abs(nh) * ratio;
          nw = aw; nx = b.x + (b.w - aw) / 2;
        }
      }
      if (n > 1 || ratio > 0) {
        if (t.includes("l")) nx = b.x + b.w - Math.abs(nw);
        if (t.includes("t")) ny = b.y + b.h - Math.abs(nh);
      }
      if (nx < 0) { nw += nx; nx = 0; }
      if (ny < 0) { nh += ny; ny = 0; }
      nw = Math.max(1, Math.min(Math.abs(nw), state.iw - nx));
      nh = Math.max(1, Math.min(Math.abs(nh), state.ih - ny));
      state.x = nx; state.y = ny; state.w = nw; state.h = nh;
    }
    requestDraw();
  });
  const finishDrag = () => {
    state.panning = false; state.lastPan = null;
    if (!state.drag) return;
    const d = state.drag; state.drag = null;
    finalizeDrag(d); clampRect(); commit(); draw();
  };
  viewport.addEventListener("pointerup", (e) => { e.stopPropagation(); finishDrag(); });
  viewport.addEventListener("pointercancel", finishDrag);
  viewport.addEventListener("pointerenter", () => { state.inside = true; });
  viewport.addEventListener("pointerleave", () => { state.inside = false; });
  viewport.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
  // 滚轮以鼠标为中心缩放（与 InpaintCrop 同款：先记源点，draw 后再平移对齐）
  viewport.addEventListener("wheel", (e) => {
    if (!state.img) return;
    e.preventDefault(); e.stopPropagation();
    const p = stagePos(e), s = state.scale, ox = state.ox, oy = state.oy;
    const sx = (p.x - ox) / s, sy = (p.y - oy) / s;
    state.zoom = Math.max(0.1, Math.min(12, state.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    draw();
    state.panX = p.x - sx * state.scale - (canvas.width - state.iw * state.scale) / 2;
    state.panY = p.y - sy * state.scale - (canvas.height - state.ih * state.scale) / 2;
    draw();
  }, { passive: false });
  const onKeyDown = (e) => { if (e.code === "Space" && state.inside) { e.preventDefault(); state.space = true; } };
  const onKeyUp = (e) => { if (e.code === "Space") state.space = false; };
  document.addEventListener("keydown", onKeyDown); document.addEventListener("keyup", onKeyUp);

  for (const k of ["x", "y", "w", "h"]) {
    inputEls[k].addEventListener("pointerdown", (e) => e.stopPropagation());
    inputEls[k].addEventListener("change", () => {
      const v = Number(inputEls[k].value);
      if (!isFinite(v)) { syncInputs(); return; }
      if (k === "x") state.x = v;
      if (k === "y") state.y = v;
      if (k === "w") state.w = v;
      if (k === "h") state.h = v;
      state.align = "free"; align.value = "free";
      if (k === "w" || k === "h") {
        const r = k === "w" ? computeWH(state.w) : computeWHfromH(state.h);
        state.w = r.w; state.h = r.h;
      }
      clampRect(); commit(); draw();
    });
  }
  for (const b of ratioBtns) b.addEventListener("pointerdown", (e) => {
    e.stopPropagation(); state.ratio = b.dataset.value; markPills(ratioBtns, state.ratio); applyRatio(); commit(); draw();
  });
  for (const b of snapBtns) b.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    state.snap = Number(b.dataset.value); markPills(snapBtns, state.snap);
    // 同步后端 multiple widget（None=1 无对应档位，保持原值）。
    // state.writing 防 onWidgetChanged 回环：那边只更新标线，不反向改 snap。
    const mult = syncedMultiple(state.snap, widgetOf("multiple")?.value);
    if (mult !== undefined && Number(widgetOf("multiple")?.value) !== mult) {
      state.writing = true;
      try { setWidgetValue(widgetOf("multiple"), node, mult); } finally { state.writing = false; }
    }
    state.multiple = Number(widgetOf("multiple")?.value) || 8;
    applySnap(); commit(); draw();
  });
  align.addEventListener("pointerdown", (e) => e.stopPropagation());
  align.addEventListener("change", () => { state.align = align.value; applyAlign(); commit(); draw(); });
  swap.addEventListener("pointerdown", (e) => { e.stopPropagation(); applySwapRatio(); commit(); draw(); });
  // 视图按钮：缩放/适应（只改 state.zoom/pan，不写 widget、不改裁剪框）
  for (const [btn, fn] of [
    [zout, () => { state.zoom = Math.max(0.1, state.zoom / 1.2); draw(); }],
    [zin, () => { state.zoom = Math.min(12, state.zoom * 1.2); draw(); }],
    [fit, () => { state.zoom = 1; state.panX = state.panY = 0; draw(); }],
  ]) {
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
  }
  full.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (!state.img) return;
    state.x = 0; state.y = 0; state.w = state.iw; state.h = state.ih;
    state.align = "free"; state.ratio = "0:0"; state.snap = 1; align.value = "free";
    markPills(ratioBtns, state.ratio); markPills(snapBtns, state.snap); commit(); draw();
  });
  reload.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    // 与 H_layoutBBox 重新加载一致：重绑 loader 事件 + 清图源缓存，再局部执行。
    patchLoaderEvents(loaderInfo(node)?.node);
    state.upstreamPreviewUrl = null;
    void runWorkflowOnce(state, {
      node,
      beforeRun: () => state.commit?.(),
      afterRun: () => state.refresh?.(),
      status: (msg) => { status.textContent = msg; },
    });
  });

  restoreUiOptions(node.properties);
  syncSizeModeFromWidgets();  // 尺寸模式初值从后端 widget 回读（configure 后再刷一次）
  // 工作流 configure 在 onNodeCreated 之后才写入 widget 数值：必须回读，否则框回默认位置。
  const originalConfigure = node.onConfigure;
  node.onConfigure = function () {
    const result = originalConfigure?.apply(this, arguments);
    restoreUiOptions(this.properties);
    requestAnimationFrame(() => syncFromWidgets());
    return result;
  };
  // 面板改 size_mode / target / multiple 的统一处理：回读参数、联动画板选项、重绘最终尺寸。
  function onSizeParamChange(name) {
    if (state.writing) return;
    syncSizeModeFromWidgets();
    // 后端 multiple 反向同步画板吸附按钮高亮（None=1 无对应档位，保持原值）
    if (name === "multiple") {
      const snap = syncedSnap(state.multiple, state.snap);
      if (snap !== state.snap) { state.snap = snap; markPills(snapBtns, snap); applySnap(); }
    }
    // 旧工作流遗留 size_mode=force 挂钩 1:1 比例；其余模式不动比例
    if (name === "size_mode") {
      const ratio = forceRatio(state.sizeMode);
      if (ratio && ratio !== state.ratio) {
        state.ratio = ratio; markPills(ratioBtns, ratio); applyRatio();
      }
    }
    commit(); draw();
  }
  const originalChanged = node.onWidgetChanged;
  node.onWidgetChanged = function (name) {
    const result = originalChanged?.apply(this, arguments);
    if (state.writing) return result;
    if (["x", "y", "width", "height"].includes(name)) syncFromWidgets();
    // 节点参数面板里改尺寸模式/目标/倍数 -> 画板同步标线
    if (["size_mode", "target", "multiple"].includes(name)) onSizeParamChange(name);
    return result;
  };
  // ComfyUI 1.59 / Nodes 2.0 面板改参数走 widget.callback 而非 node.onWidgetChanged；
  // 与 InpaintCrop 的 GUIDE_WIDGETS 同款链式包装，保证最终尺寸实时刷新。
  const SIZE_WIDGETS = new Set(["size_mode", "target", "multiple"]);
  const guideHooks = [];
  for (const gw of node.widgets || []) {
    if (!SIZE_WIDGETS.has(gw.name)) continue;
    const orig = gw.callback;
    const wrapped = function () {
      const r = orig?.apply(this, arguments);
      onSizeParamChange(gw.name);
      return r;
    };
    gw.callback = wrapped;
    guideHooks.push({ gw, orig, wrapped });
  }
  const originalConnections = node.onConnectionsChange;
  const originalRemoved = node.onRemoved;
  node.onConnectionsChange = function (type, index) {
    const result = originalConnections?.apply(this, arguments);
    if (type !== 1 || !["图像", "image"].includes(this.inputs?.[index]?.name)) return result;
    state.upstreamPreviewUrl = null;
    patchLoaderEvents(loaderInfo(this)?.node); scheduleRefresh(state, () => state.refresh());
    return result;
  };
  node.onRemoved = function () {
    if (state.disposed) return;
    state.disposed = true; state.unwatchSource?.(); state.unsubscribeLoader?.();
    state.resizeObserver?.disconnect();
    for (const { gw, orig, wrapped } of guideHooks) if (gw.callback === wrapped) gw.callback = orig;
    document.removeEventListener("keydown", onKeyDown); document.removeEventListener("keyup", onKeyUp);
    root.remove(); canvas.width = canvas.height = 0;
    return originalRemoved?.apply(this, arguments);
  };
  const resizeObserver = new ResizeObserver(() => { if (!state.disposed) fitCanvas(); });
  resizeObserver.observe(viewport); state.resizeObserver = resizeObserver;
  state.commit = commit;
  fitCanvas(); scheduleRefresh(state, () => state.refresh());
  return state;
}

/* ---- 注册 ---- */
app.registerExtension({
  name: "HXD.CropCanvas",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;
    injectCSS();
    const created = nodeType.prototype.onNodeCreated;
    const computeSize = nodeType.prototype.computeSize;
    nodeType.prototype.computeSize = function () {
      const size = computeSize?.apply(this, arguments) || [360, 480];
      size[0] = Math.max(size[0], 320); size[1] = Math.max(size[1], 400);
      return size;
    };
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      createPreview(this); this.setSize([400, 560]);
      return result;
    };
    const resized = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function () { const result = resized?.apply(this, arguments); this.setDirtyCanvas?.(true, true); return result; };
  },
});
