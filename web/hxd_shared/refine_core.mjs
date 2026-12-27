// HXD 精修窗口共享核心：全屏 overlay、既有画板 DOM 提升/还原、widget 写回、
// 字体只读枚举与公共可调分栏。
//
// 设计要点：
//   - 四类内嵌画板已有成熟的交互与保存写回，全屏窗口只把它们的 DOM 根节点临时
//     提升到 overlay 的 stage 中（保留原父节点与兄弟锚点），由画板自带的
//     ResizeObserver 自动重算视图；关闭时还原，节点内嵌画板零回归。
//   - 所有精修走同一条 openPanelRefine 路径，共用分栏拖柄、参数表单与视图顶栏；
//     无内嵌画板的纯参数节点走公共参数精修视图，与四画板共用同一套实时刷新与控件。
//   - 不 POST /prompt 构造预览任务；图源一律走 panel_source.mjs 被动接收。

import { api } from "../../../scripts/api.js";
import { app } from "../../../scripts/app.js";

export const REFINE_PANELS = {
  Crop: { widget: "hxd_crop_canvas", label: "裁剪精修" },
  InpaintCrop: { widget: "hxd_inpaint_canvas", label: "蒙版精修" },
  H_Painter: { widget: "hxd_sketch_canvas", label: "绘制精修" },
  H_Merge: { widget: "hxd_merge_editor", label: "合成精修" },
};

export const REFINE_BTN = "hxd_refine_editor_btn";
export const REFINE_BTN_LABEL = "精修";
export const BOX_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

let _refineOpener = null;
/** 由精修入口扩展注册打开函数，画板工具条只依赖本模块，不产生循环引用。 */
export function hxdSetRefineOpener(fn) { _refineOpener = fn; }
export function hxdOpenRefine(node) { return !!_refineOpener?.(node); }

/**
 * 公共精修入口按钮：插在画板工具条「重新加载」之后，作为普通按钮，不占 widgets_values。
 * 四类既有画板统一调用，避免逐节点在 widget 列表顶部塞入口。
 */
export function hxdAttachRefineButton(bar, reloadBtn, node) {
  if (!bar || !reloadBtn) return null;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "hxd-refine-entry";
  btn.textContent = REFINE_BTN_LABEL;
  btn.title = "打开全屏精修窗口";
  btn.dataset.hxdRefineEntry = node?.comfyClass || node?.type || "";
  btn.addEventListener("click", (e) => {
    e.stopPropagation?.();
    hxdOpenRefine(node);
  });
  const next = reloadBtn.nextSibling;
  if (next) bar.insertBefore(btn, next);
  else bar.appendChild(btn);
  return btn;
}

/**
 * 公共按钮行：无内嵌画板的节点把「实时刷新」等控件排成一行。
 * liveSlot 交给 attachLiveRefresh 的 container 挂载开关；refine 为 false 时不放精修入口。
 */
export function hxdCreateActionRow(node, opts = {}) {
  const row = document.createElement("div");
  row.className = "hxd-refine-actions";
  const liveSlot = document.createElement("span");
  liveSlot.className = "hxd-refine-live-slot";
  row.append(liveSlot);
  let refineBtn = null;
  if (opts.refine !== false) {
    refineBtn = document.createElement("button");
    refineBtn.type = "button";
    refineBtn.className = "hxd-refine-entry";
    refineBtn.textContent = REFINE_BTN_LABEL;
    refineBtn.title = "打开全屏精修窗口";
    refineBtn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      hxdOpenRefine(node);
    });
    row.append(refineBtn);
  }
  const widget = node.addDOMWidget("hxd_refine_actions", "hxd_refine_actions", row, {
    serialize: false,
    getMinHeight: () => 24,
    getMaxHeight: () => 24,
  });
  widget.serialize = false;
  widget.computeSize = () => [260, 24];
  // 支持插到指定 widget 之前（H_Text：text 输入口上边），默认追加末尾兼容其余节点。
  if (opts.beforeWidget && Array.isArray(node.widgets)) {
    const at = node.widgets.indexOf(widget);
    const anchor = node.widgets.findIndex((w) => w.name === opts.beforeWidget);
    if (at >= 0 && anchor >= 0 && at !== anchor) {
      node.widgets.splice(at, 1);
      node.widgets.splice(anchor, 0, widget);
      node._widgetSlotsDirty = true;
    }
  }
  return { el: row, liveSlot, refineBtn, widget };
}

/** 纯函数：数字参数横向拖动 / 滚轮步进后的新值（按步长小数位量化，越界钳制）。 */
export function hxdStepNumber(start, delta, step = 1, min, max) {
  const inc = Math.abs(Number(step)) || 1;
  const base = Number.isFinite(Number(start)) ? Number(start) : 0;
  const d = Number.isFinite(Number(delta)) ? Number(delta) : 0;
  const m = String(inc).match(/\.(\d+)/);
  const dec = m ? m[1].length : 0;
  let v = base + d;
  if (min !== null && min !== undefined && Number.isFinite(Number(min))) v = Math.max(Number(min), v);
  if (max !== null && max !== undefined && Number.isFinite(Number(max))) v = Math.min(Number(max), v);
  return Number(v.toFixed(Math.min(6, dec)));
}

/**
 * 纯函数：从 ComfyUI / litegraph widget 推断参数表单控件类型。
 * 返回 combo | toggle | number | multiline | text | skip。
 * 按钮类（含入口按钮 / DOM 画板 widget）一律 skip，不进入参数栏。
 */
export function hxdParamControlType(w) {
  // 注意：不跳过 w.hidden —— 节点内「高级 ▸」折叠掉的参数在精修参数栏里仍应全部可见可改。
  // 只跳过非序列化控件（按钮 / 状态栏 / 动作行 / 画板 DOMWidget），它们不是参数。
  if (!w || w.serialize === false || w.type === "button" || w.__hxdRefineBtn) return "skip";
  if (typeof w.type === "string" && /^hxd_/.test(w.type)) return "skip";
  const t = String(w.type || "").toLowerCase();
  if (t === "toggle" || typeof w.value === "boolean") return "toggle";
  if (t === "combo" || Array.isArray(w.options?.values) || Array.isArray(w.values)) return "combo";
  if (t === "number" || t === "slider" || t === "int" || typeof w.value === "number") return "number";
  if (t === "customtext" || t === "text" || t === "string" || typeof w.value === "string") {
    const inputEl = w.inputEl || w.element?.querySelector?.("textarea");
    const tag = String(inputEl?.tagName || "").toUpperCase();
    const multi = !!(w.options?.multiline || tag === "TEXTAREA");
    return multi ? "multiline" : "text";
  }
  return "skip";
}

/** 纯函数：给定节点返回可精修的目标类别；不可精修返回 null。 */
export function hxdRefineTarget(node) {
  const cls = node?.comfyClass || node?.type;
  return REFINE_PANELS[cls] ? cls : null;
}

/** 纯函数：从节点上取内嵌画板的 DOM 根节点（DOMWidget.element 或状态对象 root）。 */
export function hxdPanelRoot(node, widgetName) {
  if (!node || !widgetName) return null;
  for (const w of node.widgets || []) {
    if (w.name === widgetName) return w.element || w.domElement || null;
  }
  return node[widgetName]?.root || null;
}

/** 写回一个 widget（含 hidden widget），触发其 callback 让精修窗口与节点保持同步。 */
export function hxdSaveWidget(node, name, value) {
  const w = (node?.widgets || []).find((it) => it.name === name);
  if (!w) return false;
  if (w.value === value) return true;
  w.value = value;
  try { w.callback?.(value); } catch (_) { /* 回调异常不阻断其它写回 */ }
  return true;
}

/** 解析 widget 默认值：优先后端 INPUT_TYPES 经全局复位扩展收集的 __hxdResetSpecs，
 *  回退 widget.options.default；COMBO 无 default 取第一项。与节点原生 Ctrl+左键同源。 */
export function hxdDefaultWidgetValue(node, w) {
  if (!w) return undefined;
  const specs = node?.constructor?.__hxdResetSpecs || node?.__hxdResetSpecs || null;
  const spec = specs?.[w.name];
  if (spec) {
    if (spec.hasDefault && spec.default !== undefined) return spec.default;
    if (spec.type === "COMBO" && Array.isArray(spec.values) && spec.values.length) return spec.values[0];
  }
  const o = w.options || {};
  if (Object.prototype.hasOwnProperty.call(o, "default") && o.default !== undefined) return o.default;
  const raw = Array.isArray(o.values) ? o.values : (Array.isArray(w.values) ? w.values : null);
  if (raw && raw.length) return raw[0];
  return undefined;
}

/** 批量写回，返回实际写入的键名。 */
export function hxdSaveWidgets(node, values = {}) {
  const written = [];
  for (const [name, value] of Object.entries(values)) {
    if (hxdSaveWidget(node, name, value)) written.push(name);
  }
  try { node?.setDirtyCanvas?.(true, true); } catch (_) {}
  try { app?.graph?.change?.(); } catch (_) {}
  return written;
}

/** 纯函数：计算排版框 8 个把手在画布坐标系中的位置。 */
export function hxdBoxHandlePoints(box) {
  const { x, y, w, h } = box;
  const mx = x + w / 2, my = y + h / 2;
  return {
    nw: [x, y], n: [mx, y], ne: [x + w, y],
    e: [x + w, my], se: [x + w, y + h], s: [mx, y + h],
    sw: [x, y + h], w: [x, my],
  };
}

/** 纯函数：命中把手（半径按视图缩放反算，保持屏幕像素恒定）。 */
export function hxdHitBoxHandle(box, px, py, radius = 8) {
  const pts = hxdBoxHandlePoints(box);
  for (const name of BOX_HANDLES) {
    const [hx, hy] = pts[name];
    if (Math.abs(px - hx) <= radius && Math.abs(py - hy) <= radius) return name;
  }
  return null;
}

/** 纯函数：按拖动的把手把矩形改成新尺寸，返回 {x,y,w,h}（最小 8px，防止翻转）。 */
export function hxdResizeBox(box, handle, dx, dy) {
  let { x, y, w, h } = box;
  if (handle.includes("w")) { x += dx; w -= dx; }
  if (handle.includes("e")) { w += dx; }
  if (handle.includes("n")) { y += dy; h -= dy; }
  if (handle.includes("s")) { h += dy; }
  if (w < 8) { if (handle.includes("w")) x -= 8 - w; w = 8; }
  if (h < 8) { if (handle.includes("n")) y -= 8 - h; h = 8; }
  return { x, y, w, h };
}

/**
 * 纯函数：排版框 <-> translate 坐标换算。
 * 后端链路：render_text_rgba 生成 iw×ih → paste_centered 到 fw×fh → 以 (fw/2,fh/2)
 * 为中心施加 T2@R@SK@S@T1，其中 translate_y 向上为正（build_matrix 里 y 取负）。
 * 无旋转/缩放时，box 在输出画布上的矩形即：
 *   x = fw/2 + tx - iw/2, y = fh/2 - ty - ih/2
 */
export function hxdBoxToTranslate(box, formatW, formatH, iw, ih) {
  return {
    translate_x: box.x + iw / 2 - formatW / 2,
    translate_y: formatH / 2 - (box.y + ih / 2),
  };
}

export function hxdTranslateToBox(tx, ty, formatW, formatH, iw, ih) {
  return {
    x: formatW / 2 + tx - iw / 2,
    y: formatH / 2 - ty - ih / 2,
    w: iw,
    h: ih,
  };
}

/** 只读获取后端枚举的字体列表，失败返回空列表（不阻塞窗口打开）。 */
export async function hxdFetchFonts(forceRefresh = false) {
  const path = forceRefresh ? "/hxd/api/text/fonts/refresh" : "/hxd/api/text/fonts";
  try {
    const url = api.apiURL(path);
    const r = forceRefresh
      ? await fetch(url, { method: "POST" })
      : await fetch(url);
    if (!r.ok) return { fonts: [], default: "" };
    const data = await r.json();
    return {
      fonts: Array.isArray(data.fonts) ? data.fonts : [],
      default: String(data.default || ""),
    };
  } catch (_) {
    return { fonts: [], default: "" };
  }
}

// 常见字体的中文显示名与浏览器 CSS 回退（后端未返回 label/family 时的兜底）；
// 节点 combo 与 widget 值始终是文件 stem（如 msyh），保证旧工作流零回归。
const FONT_DISPLAY = {
  msyh: "微软雅黑", msyhbd: "微软雅黑 粗体", msyhl: "微软雅黑 细体",
  simhei: "黑体", simsun: "宋体", simsunb: "宋体 粗体", simsunextg: "宋体扩展",
  deng: "等线", dengb: "等线 粗体", dengl: "等线 细体",
  kaiti: "楷体", kaitib: "楷体 粗体", fangsong: "仿宋", fangsongb: "仿宋 粗体",
  "notosanssc-vf": "思源黑体 SC", "inter-variable": "Inter Variable",
};
const FONT_CSS_FAMILY = {
  msyh: '"Microsoft YaHei", "微软雅黑"',
  msyhbd: '"Microsoft YaHei", "微软雅黑"',
  msyhl: '"Microsoft YaHei", "微软雅黑"',
  simhei: '"SimHei", "黑体"',
  simsun: '"SimSun", "宋体"',
  simsunb: '"SimSun", "宋体"',
  simsunextg: '"SimSun", "宋体"',
  deng: '"DengXian", "等线"',
  dengb: '"DengXian", "等线"',
  dengl: '"DengXian", "等线"',
  kaiti: '"KaiTi", "楷体"',
  kaitib: '"KaiTi", "楷体"',
  fangsong: '"FangSong", "仿宋"',
  fangsongb: '"FangSong", "仿宋"',
  "notosanssc-vf": '"Noto Sans SC", "Source Han Sans SC"',
  "inter-variable": '"Inter Variable", "Inter"',
};

const _fontKey = (name) => "hxd_font_" + String(name || "").replace(/[^a-zA-Z0-9_]/g, "_");

/** 中文友好字体显示名：优先后端 label，未命中用内置表，再退回原文件名。 */
export function hxdFontDisplay(name, label) {
  if (label) return String(label);
  const key = String(name || "").replace(/\.[^.]+$/, "").toLowerCase();
  return FONT_DISPLAY[key] || String(name || "");
}

const _fontLabels = new Map();
const _fontFamilies = new Map();
let _fontListReady = null;

/** 全局显示名：来自后端字体 name 表（覆盖全部系统字体），widget 值仍是文件 stem。 */
export function hxdFontLabel(name, label) {
  const key = String(name ?? "");
  return label ? String(label) : (_fontLabels.get(key) || hxdFontDisplay(key));
}

/** 拉一次字体枚举并缓存全局显示名 / CSS 族名；供节点 combo 与所有精修面板共用。 */
export async function hxdEnsureFontLabels(forceRefresh = false) {
  if (!forceRefresh && _fontListReady) return _fontListReady;
  _fontListReady = (async () => {
    const res = await hxdFetchFonts(forceRefresh);
    _fontLabels.clear();
    _fontFamilies.clear();
    for (const f of res.fonts || []) {
      _fontLabels.set(f.name, f.label || hxdFontDisplay(f.name));
      if (f.family) _fontFamilies.set(f.name, f.family);
    }
    if (!(res.fonts || []).length) _fontListReady = null;
    return res;
  })();
  return _fontListReady;
}

/** 浏览器 Canvas 预览字体栈：先 FontFace 内部名，再系统 CSS 族名（.ttc 加载失败仍显示真字体）。 */
export function hxdFontStack(name, family) {
  const key = String(name || "");
  const sys = family || _fontFamilies.get(key)
    || FONT_CSS_FAMILY[key.replace(/\.[^.]+$/, "").toLowerCase()] || "";
  const parts = [`"${_fontKey(key)}"`];
  if (sys) parts.push(sys);
  if (key) parts.push(`"${key}"`);
  parts.push("sans-serif");
  return parts.join(", ");
}

const _loadedFonts = new Map();
/** 按后端白名单文件名加载 FontFace，供画板实时预览系统字体（不复制字体文件）。 */
export async function hxdLoadFontFace(name, file) {
  if (!name || !file || typeof FontFace === "undefined") return false;
  if (_loadedFonts.has(name)) return _loadedFonts.get(name);
  const p = (async () => {
    const face = new FontFace(_fontKey(name), `url("${api.apiURL("/hxd/api/text/font_file?file=" + encodeURIComponent(file))}")`);
    await face.load();
    document.fonts.add(face);
    return true;
  })().catch(() => false);
  _loadedFonts.set(name, p);
  return p;
}

/** 创建全屏 overlay 骨架；返回 stage / status / close 与 destroy。 */
export function hxdCreateRefineOverlay(title = "精修") {
  let resizeObs = null;
  let onClose = null;
  let closed = false;
  const old = document.getElementById("hxd-refine-overlay");
  if (old) {
    try { old.__hxdClose?.(); } catch (_) {}
    old.remove();
  }

  const overlay = document.createElement("div");
  overlay.id = "hxd-refine-overlay";
  overlay.className = "hxd-refine-ov";
  overlay.innerHTML = `
    <div class="hxd-refine-dlg" role="dialog" aria-label="${title}">
      <div class="hxd-refine-bar">
        <span class="hxd-refine-title"></span>
        <span class="hxd-refine-tools">
          <button type="button" data-act="fit">适应</button>
          <button type="button" data-act="zin">＋</button>
          <button type="button" data-act="zout">－</button>
          <span class="hxd-refine-zoom">100%</span>
        </span>
        <span class="hxd-refine-sp"></span>
        <button type="button" class="hxd-live-btn hxd-refine-live" data-act="live">实时刷新 ○</button>
        <button type="button" class="hxd-refine-x" title="关闭 (Esc)">✕</button>
      </div>
      <div class="hxd-refine-body"></div>
      <div class="hxd-refine-foot">
        <span class="hxd-refine-status"></span>
      </div>
    </div>`;
  overlay.querySelector(".hxd-refine-title").textContent = title;
  const body = overlay.querySelector(".hxd-refine-body");
  const status = overlay.querySelector(".hxd-refine-status");
  const zoomLabel = overlay.querySelector(".hxd-refine-zoom");
  const liveBtn = overlay.querySelector(".hxd-refine-live");
  document.body.appendChild(overlay);
  // 全屏精修时暂停后台 ComfyUI 画布渲染：litegraph 主画布 + 节点 DOM 仍在背后
  // 以 rAF 逐帧重绘，图大/节点多时与前景画板抢主线程，精修窗口明显掉帧。
  // 关闭窗口时恢复；stopRendering 不存在的版本只做隐藏，仍省合成开销。
  const graphCanvasEl = typeof document.getElementById === "function"
    ? document.getElementById("graph-canvas") : null;
  const bgVis = graphCanvasEl ? graphCanvasEl.style.visibility : null;
  let suspendedGraph = false;
  try {
    if (graphCanvasEl) graphCanvasEl.style.visibility = "hidden";
    app?.canvas?.stopRendering?.();
    suspendedGraph = true;
  } catch (_) {}
  const resumeGraph = () => {
    if (!suspendedGraph) return;
    suspendedGraph = false;
    try { if (graphCanvasEl) graphCanvasEl.style.visibility = bgVis ?? ""; } catch (_) {}
    try { app?.canvas?.startRendering?.(); } catch (_) {}
    try { app?.canvas?.setDirty?.(true, true); } catch (_) {}
  };

  const onKey = (e) => { if (e.key === "Escape") requestClose(); };
  window.addEventListener("keydown", onKey);
  const close = () => {
    if (closed) return;
    closed = true;
    window.removeEventListener("keydown", onKey);
    try { resizeObs?.disconnect?.(); } catch (_) {}
    overlay.remove();
    resumeGraph();
  };
  overlay.__hxdClose = close;
  // X 按钮与 Esc 统一走 onClose，确保提升的画板先原位还原；无 onClose 时直接关闭。
  function requestClose() {
    if (closed) return;
    if (onClose) onClose();
    else close();
  }
  overlay.querySelector(".hxd-refine-x").addEventListener("click", requestClose);
  return {
    overlay, body, status, zoomLabel, liveBtn, close, requestClose,
    setOnClose: (fn) => { onClose = fn; },
    setResizeObserver: (obs) => { resizeObs = obs; },
  };
}

// 所有精修面板共用的左右侧栏宽度记忆（按面板键分别记住，会话内有效）。
const _refineColWidths = new Map();

/**
 * 定位真正承载三栏 grid 的容器：部分画板把 grid 放在提升 root 的子节点上，
 * 拖柄若挂在包装层会脱离 grid 而不可见/不可拖。统一在此处向下探测，避免逐节点补丁。
 */
export function hxdRefineGridHost(root) {
  if (!root) return null;
  if (root.matches?.("[data-hxd-refine-grid]")) return root;
  const tagged = root.querySelector?.("[data-hxd-refine-grid]");
  if (tagged) return tagged;
  if (typeof getComputedStyle === "function") {
    for (const el of [root, ...(root.querySelectorAll?.("*") || [])]) {
      try {
        const cs = getComputedStyle(el);
        if (cs.display.includes("grid") && cs.gridTemplateColumns.split(/\s+/).length >= 3) return el;
      } catch (_) {}
    }
  }
  return root;
}

/**
 * 公共控件：给任意精修面板挂左右侧栏可调拖柄，写 --hxd-refine-left / --hxd-refine-right。
 * 面板只需在 CSS 里把三列写成 var(--hxd-refine-left, 默认) 5px minmax(0,1fr) 5px var(--hxd-refine-right, 默认)。
 * 返回清理函数（随精修关闭移除拖柄，节点内嵌画板零残留）。
 */
export function hxdAttachRefineSplitters(root, key, defaults = { left: 180, right: 220 }) {
  const host = hxdRefineGridHost(root);
  if (!host) return () => {};
  let w = _refineColWidths.get(key);
  if (!w) {
    w = { left: defaults.left ?? 180, right: defaults.right ?? 220 };
    _refineColWidths.set(key, w);
  }
  host.style.setProperty("--hxd-refine-left", `${w.left}px`);
  host.style.setProperty("--hxd-refine-right", `${w.right}px`);
  const make = (side) => {
    const el = document.createElement("div");
    el.className = `hxd-refine-split ${side}`;
    el.style.gridColumn = side === "left" ? "2" : (defaults.left === false ? "2" : "4");
    el.title = "按住左右拖动调整侧栏宽度";
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault(); ev.stopPropagation();
      const startX = ev.clientX, startW = w[side];
      const other = side === "left" ? w.right : w.left;
      const total = (host.clientWidth || 1200) - 10;
      const lo = side === "left" ? 120 : 130;
      const hi = Math.max(lo, total - other - 260);
      el.classList.add("dragging");
      try { el.setPointerCapture?.(ev.pointerId); } catch (_) {}
      const onMove = (e) => {
        if (e.pointerId !== ev.pointerId) return;
        const dx = e.clientX - startX;
        const raw = side === "left" ? startW + dx : startW - dx;
        w[side] = Math.round(Math.max(lo, Math.min(hi, raw)));
        host.style.setProperty(
          side === "left" ? "--hxd-refine-left" : "--hxd-refine-right", `${w[side]}px`);
      };
      const onUp = (e) => {
        if (e.pointerId && e.pointerId !== ev.pointerId) return;
        el.classList.remove("dragging");
        try { el.releasePointerCapture?.(ev.pointerId); } catch (_) {}
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        el.removeEventListener("pointercancel", onUp);
      };
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
      el.addEventListener("pointercancel", onUp);
    });
    return el;
  };
  const parts = [];
  if (defaults.left !== false) parts.push(make("left"));
  parts.push(make("right"));
  host.append(...parts);
  return () => { for (const el of parts) { try { el.remove(); } catch (_) {} } };
}

/** 把节点内嵌画板 DOM 提升进全屏容器，并触发其 ResizeObserver 重算视图。
 *  Vue 节点在 onUpdated 时会用 replaceChildren(widget.element) 把 DOM widget
 *  挂回节点容器，故在公共提升层守护画板始终留在全屏 stage，关闭时解除。 */
export function hxdPromotePanel(root, stage) {
  if (!root || !stage) return null;
  const origin = {
    parent: root.parentNode,
    next: root.nextSibling,
    style: root.getAttribute("style") || "",
  };
  const placeholder = document.createComment("hxd-refine-origin");
  if (origin.parent) origin.parent.insertBefore(placeholder, root);
  root.style.width = "100%";
  root.style.height = "100%";
  root.style.minHeight = "0";
  root.style.flex = "1 1 auto";
  // 高级折叠隐藏的画板（widget.hidden）内联 display:none 会跟着带进全屏；
  // 提升时强制显示，关闭 restore() 会按原 style 属性还原。
  root.style.display = "flex";
  stage.appendChild(root);
  try { root.dispatchEvent(new Event("resize")); } catch (_) {}
  let guard = null;
  if (typeof MutationObserver === "function") {
    guard = new MutationObserver(() => {
      if (root.parentNode !== stage) {
        stage.appendChild(root);
        try { root.dispatchEvent(new Event("resize")); } catch (_) {}
      }
    });
    if (origin.parent) guard.observe(origin.parent, { childList: true });
    guard.observe(stage, { childList: true });
    // Vue 节点的 DOMWidget 初始可能尚未挂入节点 DOM，之后才由 WidgetDOM.vue
    // 在组件更新时挂回；从 body 子树捕获可覆盖所有挂载时机与容器。
    if (document.body) guard.observe(document.body, { childList: true, subtree: true });
  }
  return {
    restore() {
      try {
        guard?.disconnect();
        if (origin.style) root.setAttribute("style", origin.style);
        else root.removeAttribute("style");
        if (placeholder.parentNode) placeholder.parentNode.insertBefore(root, placeholder);
        else if (origin.parent) origin.parent.appendChild(root);
        placeholder.remove();
        root.dispatchEvent(new Event("resize"));
      } catch (_) { /* 节点已删除则忽略 */ }
    },
  };
}
