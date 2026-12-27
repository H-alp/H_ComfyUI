// H_Merge —— Nuke 风格合成画板：显示 B 背景 + A 前景叠加，前景上叠公共 Nuke 圆环操作器
// （单轴/等比缩放 + 右长臂旋转 + Ctrl 移轴心），支持移动/缩放/旋转。
// 拖动手柄只做【纯前端】预览（canvas 2D 重绘），松手把 translate/scale/rotate 写回上游
// H_Transform 的 widget；绝不 POST /prompt、绝不自动重跑上游（用户自己 Run）。
// H_CornerPin 前景仍走 shared/cornerpin_geom 四角手柄；图源沿用 panel_source 固定名 temp 图。
import { app } from "../../scripts/app.js";
import { hxdAttachRefineButton, hxdSaveWidget } from "./hxd_shared/refine_core.mjs?v=20261227a";
import { api } from "../../scripts/api.js";
import {
  panelSourceUrl, refUrl, watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261227a";
import {
  HANDLE, rectPx, centerPlaceRect,
} from "./hxd_shared/transform_geom.mjs";
import {
  GIZMO_CURSOR, pivotOf, gizmoCenterOf, handlesFromPivot, hitGizmoHandle, pointInGizmoBox,
  computeGizmoDrag, cleanGizmoValues, drawGizmoHandles,
  modelFromWidgets, buildFormatMatrix, invertAffine, cornersFormat, mapLocalPoint,
  boxHandlesFromQuad, hitBoxHandle, computeBoxDrag,
} from "./hxd_shared/transform_gizmo.mjs?v=20261227a";
import {
  srcQuad as cpSrcQuad, targetQuad as cpTargetQuad, hitCorner as cpHitCorner,
  dragCorner as cpDragCorner, quadPx as cpQuadPx, toQuadSpace as cpToQuadSpace,
  quadToWidgets as cpQuadToWidgets, resetWidgets as cpResetWidgets, CORNER_IDS,
} from "./hxd_shared/cornerpin_geom.mjs";
import { hxdAdvancedToggleHidden } from "./hxd_shared/advanced_toggle.mjs";
import { activateLiveRefresh, installLiveRefreshExitHooks, registerLiveRefreshController } from "./hxd_shared/live_refresh.mjs?v=20261227a";

const CLASS = "H_Merge";
const TRANSFORM_CLASS = "H_Transform";
const TEXT_CLASS = "H_Text";
const CORNERPIN_CLASS = "H_CornerPin";
const CP_WIDGETS = ["tl_x", "tl_y", "tr_x", "tr_y", "br_x", "br_y", "bl_x", "bl_y"];
const W = "hxd_merge_editor";
const WTYPE = "hxd_merge_editor_ui";
const GRAB = HANDLE / 2 + 3;
const DEAD_PX = 3;
// 画板收进「高级 ▾」：默认折叠，properties 持久化；展开时恢复原尺寸。
const ADV_KEY = "hxdMergeAdvanced";
const ADV_BTN = "__hxdMergeAdvancedBtn";
const SIZE_OPEN = [440, 460];
const SIZE_CLOSED = [300, 160];

/** 纯函数：画板的 hidden 映射（折叠→隐藏）。可离线测试。 */
export function hxdMergeAdvancedHidden(expanded) {
  return hxdAdvancedToggleHidden([W], expanded);
}

/* ---- 视图缩放 / 平移（纯函数，可离线测试） ---- */
export const VIEW_MIN_ZOOM = 0.1;
export const VIEW_MAX_ZOOM = 16;
export function clampViewZoom(z) {
  const n = Number(z);
  return Math.max(VIEW_MIN_ZOOM, Math.min(VIEW_MAX_ZOOM, Number.isFinite(n) ? n : 1));
}
/** 适应窗口矩形按视图缩放/平移换算成画布像素矩形（zoom=1/pan=0 时与 fitRect 逐值相同）。 */
export function viewRectAt(fit, cw, ch, zoom = 1, panX = 0, panY = 0) {
  const z = clampViewZoom(zoom);
  const w = fit.w * z, h = fit.h * z;
  return {
    x: (cw - w) / 2 + (Number(panX) || 0),
    y: (ch - h) / 2 + (Number(panY) || 0),
    w, h,
  };
}
/** 以画布像素点 (mx,my) 为锚做滚轮缩放，保持锚点下的图像位置不动。 */
export function zoomViewAt(view, rect, cw, ch, factor, mx, my) {
  const old = clampViewZoom(view?.zoom ?? 1);
  const panX = Number(view?.panX) || 0, panY = Number(view?.panY) || 0;
  const next = clampViewZoom(old * (Number(factor) || 1));
  if (!(rect?.w > 0) || next === old) return { zoom: old, panX, panY };
  const k = next / old;
  const left = mx - (mx - rect.x) * k;
  const top = my - (my - rect.y) * k;
  return {
    zoom: next,
    panX: left + (rect.w / old) * next / 2 - cw / 2,
    panY: top + (rect.h / old) * next / 2 - ch / 2,
  };
}

const advancedLabel = (expanded) => (expanded ? "高级 ▾" : "高级 ▸");

/** 应用高级折叠到画板 widget + 节点尺寸；configure 后需再调一次。 */
function applyAdvanced(node, expanded) {
  const hidden = hxdMergeAdvancedHidden(expanded);
  const editor = node.widgets?.find((it) => it.name === W);
  if (editor) editor.hidden = hidden[W];
  node._widgetSlotsDirty = true;
  try { node.setSize?.(expanded ? SIZE_OPEN : SIZE_CLOSED); } catch (_) {}
  node.setDirtyCanvas?.(true, true);
}

/** 幂等挂载「高级 ▾」按钮，并按当前 properties 应用显隐。 */
function ensureAdvanced(node) {
  if (!node.widgets?.some((w) => w[ADV_BTN])) {
    let expanded = !!node.properties?.[ADV_KEY];
    const btn = node.addWidget("button", advancedLabel(expanded), null, () => {
      expanded = !expanded;
      btn.name = advancedLabel(expanded);
      try { node.properties[ADV_KEY] = expanded; } catch (_) {}
      applyAdvanced(node, expanded);
      if (expanded) {
        // 折叠期间 viewport 尺寸归零；展开后主动刷新一次图源与画布。
        try { requestAnimationFrame(() => {
          const st = node[W];
          if (st && !st.disposed) { st.fitCanvas?.(); st.refresh?.(); }
        }); } catch (_) {}
      }
    });
    btn[ADV_BTN] = true;
  }
  applyAdvanced(node, !!node.properties?.[ADV_KEY]);
}

const CSS = `
.hxd-mg-canvas{position:relative;width:100%;height:100%;box-sizing:border-box;display:flex;
  flex-direction:column;gap:3px;padding:4px;overflow:hidden;font-family:system-ui,sans-serif;color:#ddd;pointer-events:auto;}
.hxd-mg-bar{display:flex;flex-wrap:wrap;align-items:center;gap:4px;flex:0 0 auto;}
.hxd-mg-bar button{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:3px;
  padding:2px 7px;font:10px system-ui,sans-serif;cursor:pointer;box-sizing:border-box;}
.hxd-mg-bar button:hover{background:#3b414b;}
.hxd-mg-bar button.on{border-color:var(--primary);color:var(--primary);
  background:color-mix(in srgb,var(--primary) 12%,transparent);}
.hxd-mg-sep{width:1px;height:14px;background:#59616d;margin:0 2px;}
.hxd-mg-status{margin-left:auto;font-size:10px;color:#aaa;white-space:nowrap;}
.hxd-mg-viewport{position:relative;flex:1 1 0px;width:100%;min-height:180px;box-sizing:border-box;
  overflow:hidden;background:#1b1e24;border:1px solid #59616d;border-radius:4px;touch-action:none;}
.hxd-mg-viewport canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;}
.hxd-mg-side{display:none;}
`;
function injectCSS() {
  if (document.getElementById("hxd-merge-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-merge-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---- 上游前景节点定位与参数读写（H_Transform / H_Text / H_CornerPin） ---- */
/** A 口的直接上游前景节点，限 H_Transform / H_Text / H_CornerPin 三类。
 *  H_Text 内置与 H_Transform 同名的 translate/scale/rotate widget，故共用 9 把手写回。 */
function findForegroundNode(node) {
  try {
    const linkId = node.inputs?.find((it) => it.name === "A")?.link;
    if (linkId == null) return null;
    const link = app.graph?.getLink?.(linkId);
    const up = link ? app.graph?.getNodeById?.(link.origin_id) : null;
    if (!up) return null;
    const cls = up.comfyClass || up.type;
    return (cls === TRANSFORM_CLASS || cls === TEXT_CLASS || cls === CORNERPIN_CLASS) ? up : null;
  } catch (_) { return null; }
}
const foregroundKind = (node) => {
  const f = findForegroundNode(node);
  if (!f) return null;
  const cls = f.comfyClass || f.type;
  return cls === CORNERPIN_CLASS ? "cornerpin" : "transform";
};
// 兼容既有路径：Transform 专用定位（CornerPin 时返回 null；H_Text 内置变换同样命中）。
function findTransform(node) {
  const f = findForegroundNode(node);
  if (!f) return null;
  const cls = f.comfyClass || f.type;
  return (cls === TRANSFORM_CLASS || cls === TEXT_CLASS) ? f : null;
}

function widgetValue(node, name) {
  const w = node?.widgets?.find((it) => it.name === name);
  return w ? w.value : undefined;
}

function readTransform(tnode, outW, outH, srcW, srcH) {
  if (!tnode) return null;
  const num = (n, d) => {
    const v = Number(widgetValue(tnode, n));
    return Number.isFinite(v) ? v : d;
  };
  // 关键：width/height widget=0 表示「跟随输入图」（后端 fw=iw/fh=ih），
  // 绝不能当成 1——否则 translate 的像素值被 ÷1 放大成 20% 画布，编辑框与 A 错位。
  // 优先用 A 输出图(hxd_panel_out_<tid>)与源图(hxd_panel_src_<tid>)的真实像素尺寸。
  const wRaw = num("width", 0), hRaw = num("height", 0);
  const fw = Math.max(1, wRaw > 0 ? wRaw : (outW > 0 ? outW : 1));
  const fh = Math.max(1, hRaw > 0 ? hRaw : (outH > 0 ? outH : 1));
  const sw = Math.max(1, srcW > 0 ? srcW : fw);
  const sh = Math.max(1, srcH > 0 ? srcH : fh);
  // 与 H_Text 精修共用同一模型（含 skew / scale_x·scale_y / 轴心 / 居中留边 ox,oy），
  // 保证 Merge 画板与精修画布的手柄框、旋转、移动逐像素一致。
  return modelFromWidgets((n, d) => num(n, d), fw, fh, sw, sh);
}

/** H_Text 排版框参数（box_width/box_height + 阴影扩边），非 H_Text 返回 null。 */
function readBoxMetrics(tnode) {
  if (!tnode) return null;
  const has = (name) => tnode.widgets?.some((it) => it.name === name);
  if (!has("box_width") && !has("box_height")) return null;
  const num = (n, d) => {
    const v = Number(widgetValue(tnode, n));
    return Number.isFinite(v) ? v : d;
  };
  const bw = num("box_width", 0), bh = num("box_height", 0);
  const so = num("shadow_opacity", 0), sbl = num("shadow_blur", 0);
  const sox = num("shadow_offset_x", 0), soy = num("shadow_offset_y", 0);
  return { bw, bh, extra: so > 0 ? (sbl + Math.max(Math.abs(sox), Math.abs(soy)) + 2) : 0 };
}

/** 写回 H_Transform / H_Text：
 *  入参直接使用 widget 同名键（与 cleanGizmoValues 输出、精修编辑器写回同构）：
 *  translate_x / translate_y / scale / scale_x / scale_y / rotate / center_x / center_y。
 *  只写有限数值——undefined / NaN 绝不落到 FLOAT widget（否则序列化报「无效值类型」）。 */
const TRANSFORM_WRITE_KEYS = [
  "translate_x", "translate_y", "scale", "scale_x", "scale_y", "rotate", "center_x", "center_y",
];
function writeTransform(tnode, values = {}) {
  if (!tnode) return;
  const set = (name, value) => {
    if (!Number.isFinite(value)) return;
    const w = tnode.widgets?.find((it) => it.name === name);
    if (!w) return;
    w.value = value;
    try { w.callback?.(value, undefined, tnode); } catch (_) {}
  };
  WRITING_TRANSFORM = true;
  try {
    for (const name of TRANSFORM_WRITE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(values, name)) set(name, values[name]);
    }
  } finally { WRITING_TRANSFORM = false; }
  try { tnode.onWidgetChanged?.(); } catch (_) {}
  tnode.setDirtyCanvas?.(true, true);
  try { app.graph?.change?.(); } catch (_) {}
}

/* ---- H_Transform 前景四角几何 ----
 * 统一复用 hxd_shared/transform_gizmo.mjs 的 modelFromWidgets / buildFormatMatrix /
 * cornersFormat（与 H_Text 精修编辑器同一套矩阵与采样语义），不再在本文件另算一套。 */

/** 读上游 H_CornerPin：返回 format 尺寸 + 源四角 + 目标四角（format 比例）。 */
function readCornerPin(cnode, outW, outH, srcW, srcH) {
  if (!cnode) return null;
  const num = (n, d) => {
    const v = Number(widgetValue(cnode, n));
    return Number.isFinite(v) ? v : d;
  };
  const wRaw = num("width", 0), hRaw = num("height", 0);
  const fw = Math.max(1, wRaw > 0 ? wRaw : (outW > 0 ? outW : 1));
  const fh = Math.max(1, hRaw > 0 ? hRaw : (outH > 0 ? outH : 1));
  const sw = Math.max(1, srcW > 0 ? srcW : fw);
  const sh = Math.max(1, srcH > 0 ? srcH : fh);
  const src = cpSrcQuad(sw, sh, fw, fh);
  const target = cpTargetQuad(src, CP_WIDGETS.map((n) => num(n, -1)), fw, fh);
  return { fw, fh, sw, sh, src, target };
}

/** 写回 8 个角点 widget（format 像素值）。写回期间抑制参数反馈，防重复重绘/排队。 */
function writeCornerPin(cnode, values8) {
  if (!cnode || !Array.isArray(values8) || values8.length !== 8) return;
  const set = (name, value) => {
    const w = cnode.widgets?.find((it) => it.name === name);
    if (!w) return;
    w.value = value;
    try { w.callback?.(value, undefined, cnode); } catch (_) {}
  };
  WRITING_TRANSFORM = true; // 复用同一抑制标志（反馈逻辑对两类前景一致）
  try {
    CP_WIDGETS.forEach((name, i) => set(name, values8[i]));
  } finally { WRITING_TRANSFORM = false; }
  try { cnode.onWidgetChanged?.(); } catch (_) {}
  cnode.setDirtyCanvas?.(true, true);
  try { app.graph?.change?.(); } catch (_) {}
}

// H_Transform 参数反馈：用户在 H_Transform 面板直接改 translate/scale 时，
// 上游 widget callback 通知所有已挂载的 H_Merge 画板重绘手柄（纯前端 draw，零 POST）。
// 用 WeakMap 按节点存订阅者，一处 widget callback 只包装一次，避免重复挂载。
const TRANSFORM_WATCHERS = new WeakMap();
const WATCH_WIDGETS = ["translate_x", "translate_y", "scale", "scale_x", "scale_y",
  "center_x", "center_y", "width", "height", "rotate", "skew_x", "skew_y",
  "box_width", "box_height",
  "tl_x", "tl_y", "tr_x", "tr_y", "br_x", "br_y", "bl_x", "bl_y"];
let WRITING_TRANSFORM = false; // 自己写 widget 时不触发反馈，避免多次重绘/重复排队

function bindTransformFeedback(tnode, onChange) {
  if (!tnode || typeof onChange !== "function") return () => {};
  let set = TRANSFORM_WATCHERS.get(tnode);
  if (!set) { set = new Set(); TRANSFORM_WATCHERS.set(tnode, set); }
  set.add(onChange);
  // 每个 H_Transform 只包一次 callback：原 callback 先执行，再通知所有画板。
  if (!tnode.__hxdFeedbackWrapped) {
    tnode.__hxdFeedbackWrapped = true;
    for (const name of WATCH_WIDGETS) {
      const w = tnode.widgets?.find((it) => it.name === name);
      if (!w || w.__hxdFeedbackWrapped) continue;
      const orig = typeof w.callback === "function" ? w.callback : null;
      w.callback = function () {
        const r = orig?.apply(this, arguments);
        if (!WRITING_TRANSFORM) {
          const watchers = TRANSFORM_WATCHERS.get(tnode);
          if (watchers) for (const fn of watchers) { try { fn(); } catch (_) {} }
        }
        return r;
      };
      w.__hxdFeedbackWrapped = true;
    }
  }
  return () => { try { set.delete(onChange); } catch (_) {} };
}

const FORMAT_AUTO_KEY = "hxdMergeFormatAuto"; // node.properties：记录上次自动写的 format，用于区分手动值

/**
 * format 自动匹配 B 画布：fw = bw, fh = bh。
 * H_Merge 的输出画幅恒以 B（背景）为基础，A 只是前景贴在 B 上面；
 * 前景 format 与 B 一致时，translate 的像素坐标与 B 画布逐像素对齐，不会因
 * paste_centered 居中偏移后再被裁切。
 *
 * 手动值尊重：只有 width/height 仍为 0，或与上次【自动写入值】完全一致（说明没被
 * 用户改过）时才覆盖；用户在 H_Transform / H_Text 面板自己填了别的值则永久尊重。
 * B 尺寸未到位返回 false，等 loadSized 回调到位再算。
 * 返回是否写入。
 */
function matchFormatToCanvas(tnode, sw, sh, bw, bh) {
  if (!tnode || !(bw > 0) || !(bh > 0)) return false;
  const num = (n) => Number(widgetValue(tnode, n));
  const wRaw = num("width"), hRaw = num("height");
  const auto = tnode.properties?.[FORMAT_AUTO_KEY];
  // 未被用户接管：widget 还是默认 0，或仍等于上次自动写入值（未被手改）。
  const notTaken = ((wRaw <= 0) && (hRaw <= 0)) ||
    (auto && wRaw === auto.w && hRaw === auto.h);
  if (!notTaken) return false;
  const fw = bw, fh = bh;
  if (wRaw === fw && hRaw === fh) return false;
  const set = (name, value) => {
    const w = tnode.widgets?.find((it) => it.name === name);
    if (!w) return;
    w.value = value;
    try { w.callback?.(value, undefined, tnode); } catch (_) {}
  };
  set("width", fw);
  set("height", fh);
  try {
    tnode.properties = tnode.properties || {};
    tnode.properties[FORMAT_AUTO_KEY] = { w: fw, h: fh };
  } catch (_) {}
  try { tnode.onWidgetChanged?.(); } catch (_) {}
  tnode.setDirtyCanvas?.(true, true);
  try { app.graph?.change?.(); } catch (_) {}
  return true;
}

/* ---- 画板主创建 ---- */
function createEditor(node) {
  if (node[W]) return node[W];
  const root = document.createElement("div"); root.className = "hxd-mg-canvas";
  const bar = document.createElement("div"); bar.className = "hxd-mg-bar";
  const viewport = document.createElement("div"); viewport.className = "hxd-mg-viewport";
  const canvas = document.createElement("canvas"); viewport.append(canvas);
  const status = document.createElement("span"); status.className = "hxd-mg-status";
  const fitBtn = document.createElement("button"); fitBtn.type = "button"; fitBtn.textContent = "复位";
  fitBtn.title = "把上游 H_Transform 的平移/缩放复位为初始值";
  const viewFitBtn = document.createElement("button"); viewFitBtn.type = "button"; viewFitBtn.textContent = "适应视图";
  viewFitBtn.title = "重置画布缩放与平移（不改前景参数）；滚轮缩放，空格/中键拖动平移";
  const reloadBtn = document.createElement("button"); reloadBtn.type = "button"; reloadBtn.textContent = "刷新图源";
  reloadBtn.title = "只重新读取已存在的 B 背景与 A 源图，不重跑上游（改了上游参数请用「重新加载」）";
  const runBtn = document.createElement("button"); runBtn.type = "button"; runBtn.textContent = "重新加载";
  runBtn.title = "局部重跑本合成链，让上游 H_Transform 的新参数生效并刷新图源";
  const liveBtn = document.createElement("button"); liveBtn.type = "button"; liveBtn.textContent = "实时刷新";
  liveBtn.title = "开：每次拖动/复位写回参数后自动局部重跑出图（仅本链、非全局）；关：只做前端预览、不排队";
  bar.append(fitBtn, viewFitBtn, reloadBtn, runBtn, liveBtn, Object.assign(document.createElement("span"), { className: "hxd-mg-sep" }), status);
  hxdAttachRefineButton(bar, runBtn, node);
  const side = document.createElement("div"); side.className = "hxd-mg-side";
  side.innerHTML = `
    <div class="hxd-mg-side-title">合成信息</div>
    <div class="hxd-mg-row"><span>前景</span><b data-k="kind">—</b></div>
    <div class="hxd-mg-row"><span>format</span><b data-k="format">—</b></div>
    <div class="hxd-mg-row"><span>源 A</span><b data-k="src">—</b></div>
    <div class="hxd-mg-row"><span>背景 B</span><b data-k="canvas">—</b></div>
    <div class="hxd-mg-row"><span>平移</span><b data-k="translate">—</b></div>
    <div class="hxd-mg-row"><span>缩放</span><b data-k="scale">—</b></div>
    <div class="hxd-mg-row"><span>旋转</span><b data-k="rotate">—</b></div>
    <div class="hxd-mg-note">滚轮缩放 · 空格或中键拖动平移 · 拖手柄写回上游（全屏精修右侧显示）</div>`;
  const sideEls = {};
  for (const k of ["kind", "format", "src", "canvas", "translate", "scale", "rotate"]) {
    sideEls[k] = side.querySelector(`[data-k="${k}"]`);
  }
  root.append(bar, viewport, side);

  const domWidget = node.addDOMWidget(W, WTYPE, root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 300,
  });
  domWidget.serialize = false;
  domWidget.computeLayoutSize = () => ({ minHeight: 300, minWidth: 1 });
  try {
    Object.defineProperty(domWidget.options, "canvasOnly", {
      configurable: true, enumerable: true,
      get() { return !window.LiteGraph?.vueNodesMode; },
    });
  } catch (_) { domWidget.options.canvasOnly = !window.LiteGraph?.vueNodesMode; }
  try {
    Object.defineProperty(domWidget, "computedDisabled", {
      configurable: true, enumerable: false, get() { return false; }, set() {},
    });
  } catch (_) { domWidget.computedDisabled = false; }

  const ctx = canvas.getContext("2d");
  const state = {
    node, root, viewport, canvas, ctx, widget: domWidget, status,
    imgB: null, imgA: null, imgSrcA: null, iw: 0, ih: 0, sw: 0, sh: 0, bw: 0, bh: 0,
    rectInfo: null, aBox: { x: 0, y: 0, w: 1, h: 1 }, drag: null, disposed: false, showA: true,
    view: { zoom: 1, panX: 0, panY: 0 }, // 画布视图（滚轮缩放 / 空格或中键平移）；zoom=1 即适应窗口
    panDrag: null, space: false, inside: false, cursor: "crosshair", onZoom: null,
    hoverBox: "", // 鼠标悬停在 H_Text 排版框把手时的把手名
    onUpstreamChange: null, // 精修窗口右侧上游参数表单：canvas 拖手柄写回上游后刷新表单显示
    autoRun: false, // 实时刷新为会话内开关：默认关，重开工作流不恢复
    autoTimer: null, // 防抖：一次拖拽只触发一次局部重跑
    feedbackTnode: null, unbindFeedback: null, writingTransform: false, // 参数反馈订阅 / 写回防抖
  };
  node[W] = state;
  try { if (node.properties?.hxdMergeAutoRun) node.properties.hxdMergeAutoRun = false; } catch (_) {}
  installLiveRefreshExitHooks();

  // transformNode() 语义扩展为「A 口前景节点」（H_Transform / H_CornerPin 均可），
  // 让 format 匹配 / 参数反馈 / 图源加载三类既有路径对 CornerPin 一并生效。
  function transformNode() { return findForegroundNode(node); }
  function meta() {
    const f = transformNode();
    if (!f) return null;
    const cls = f.comfyClass || f.type;
    if (cls === CORNERPIN_CLASS) return readCornerPin(f, state.iw, state.ih, state.sw, state.sh);
    return readTransform(f, state.iw, state.ih, state.sw, state.sh);
  }

  // H_Text 排版框（box_width/box_height + 阴影扩边）的 format 四角 → 画布像素。
  // 与 H_Text 精修编辑器 boxQuad 同一套语义：buildFormatMatrix + mapLocalPoint(m.ox,m.oy)。
  function boxQuadPx(m, tnode, draft) {
    const bm = readBoxMetrics(tnode);
    if (!bm || !m) return null;
    const a = state.aBox, r = state.rectInfo;
    if (!a || !r || !(r.w > 0) || !(a.w > 0)) return null;
    const eff = draft ? { ...m, ...draft } : m;
    const M = buildFormatMatrix(eff, m.fw, m.fh);
    const cw = draft?.boxW !== undefined ? draft.boxW : bm.bw;
    const ch = draft?.boxH !== undefined ? draft.boxH : bm.bh;
    const lw = cw > 0 ? cw : Math.max(1, m.sw - 2 * bm.extra);
    const lh = ch > 0 ? ch : Math.max(1, m.sh - 2 * bm.extra);
    const ab = rectPx(a, r);
    const local = [[bm.extra, bm.extra], [bm.extra + lw, bm.extra],
      [bm.extra + lw, bm.extra + lh], [bm.extra, bm.extra + lh]];
    return local.map(([u, v]) => {
      const [fx, fy] = mapLocalPoint(M, m.ox, m.oy, u, v);
      return [ab.x + (fx / m.fw) * ab.w, ab.y + (fy / m.fh) * ab.h];
    });
  }

  function fitRect(aspect, cw, ch) {
    const m = 8;
    const aw = cw - 2 * m, ah = ch - 2 * m;
    if (!(aspect > 0 && aw > 0 && ah > 0)) return { x: 0, y: 0, w: 0, h: 0 };
    let w = aw, h = aw / aspect;
    if (h > ah) { h = ah; w = ah * aspect; }
    return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
  }

  // CornerPin 覆盖层：源四角虚线框（自动取）+ 目标四边形（蓝）+ 四个可拖角点。
  // 四边形顶点 = 目标四角（format 比例）经 aBox、rect 映射到画布像素。
  function drawCornerPin(m, rect) {
    const srcPx = cpQuadPx(m.src, state.aBox, rect);
    const dragT = state.drag?.target;
    const target = dragT || m.target;
    const dstPx = cpQuadPx(target, state.aBox, rect);
    ctx.save();
    ctx.beginPath(); ctx.rect(rect.x, rect.y, rect.w, rect.h); ctx.clip();
    // 源四角参考框（灰虚线）——自动获取、不参与交互。
    ctx.setLineDash([5, 4]); ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(srcPx[0][0], srcPx[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(srcPx[i][0], srcPx[i][1]);
    ctx.closePath(); ctx.stroke(); ctx.setLineDash([]);
    // 目标四边形（蓝填充+描边）。
    ctx.beginPath(); ctx.moveTo(dstPx[0][0], dstPx[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(dstPx[i][0], dstPx[i][1]);
    ctx.closePath();
    ctx.fillStyle = "rgba(11,140,233,0.14)"; ctx.fill();
    ctx.strokeStyle = "#0b8ce9"; ctx.lineWidth = 2; ctx.stroke();
    // 四个角手柄：顺序固定 TL(0)/TR(1)/BR(2)/BL(3)，配色区分、禁止交换。
    const colors = ["#ff5d5d", "#ffd166", "#57c98a", "#9b8cff"];
    dstPx.forEach((p, i) => {
      ctx.fillStyle = colors[i]; ctx.fillRect(p[0] - HANDLE / 2, p[1] - HANDLE / 2, HANDLE, HANDLE);
      ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5;
      ctx.strokeRect(p[0] - HANDLE / 2, p[1] - HANDLE / 2, HANDLE, HANDLE);
    });
    ctx.restore();
    const dragging = state.drag?.kind === "cornerpin" && state.drag.idx >= 0;
    const label = dragging ? `拖 ${CORNER_IDS[state.drag.idx]}` : "拖四角变形";
    status.textContent = `CornerPin · ${label} · format ${m.fw}×${m.fh} · 顺序 TL→TR→BR→BL 固定`;
  }

  // 光标必须同时写在 viewport 与 canvas 上：canvas 覆盖整个视口且自带 cursor 规则，
  // 只写父级会被 canvas 的 CSS 吞掉。
  function setCursor(c) {
    if (state.cursor === c) return;
    state.cursor = c;
    viewport.style.cursor = c;
    canvas.style.cursor = c;
  }
  // 高频交互合并到每帧一次重绘（全屏精修逐事件重绘明显卡顿）。
  let _drawQueued = false;
  function requestDraw() {
    if (state.disposed || _drawQueued) return;
    _drawQueued = true;
    const flush = () => { _drawQueued = false; draw(); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
    else flush();
  }
  function notifyZoom() {
    try { state.onZoom?.(state.view.zoom); } catch (_) {}
  }
  state.requestDraw = requestDraw; // 精修窗口参数栏写回后只请求重绘，不直接调内部 draw
  function applyView(v) {
    state.view.zoom = clampViewZoom(v.zoom);
    state.view.panX = Number(v.panX) || 0;
    state.view.panY = Number(v.panY) || 0;
    notifyZoom();
    requestDraw();
  }
  state.zoomBy = (factor, mx, my) => {
    const rect = state.rectInfo;
    if (!rect || !(rect.w > 0)) return;
    const cw = canvas.width, ch = canvas.height;
    const px = mx == null ? cw / 2 : mx, py = my == null ? ch / 2 : my;
    applyView(zoomViewAt(state.view, rect, cw, ch, factor, px, py));
  };
  state.fitView = () => {
    state.view.zoom = 1; state.view.panX = 0; state.view.panY = 0;
    notifyZoom();
    draw();
  };
  // 关闭全屏精修后还原节点小预览：清掉精修期间的缩放/平移，按还原后的节点尺寸重算画布。
  state.resetView = () => {
    state.view.zoom = 1; state.view.panX = 0; state.view.panY = 0;
    fitCanvas();
  };

  function updateSide(m, dr) {
    if (!sideEls.kind) return;
    const fKind = foregroundKind(node);
    sideEls.kind.textContent = m
      ? (fKind === "cornerpin" ? "H_CornerPin" : "H_Transform / H_Text")
      : "未接前景";
    if (!m) {
      for (const k of ["format", "src", "canvas", "translate", "scale", "rotate"]) sideEls[k].textContent = "—";
      return;
    }
    sideEls.format.textContent = `${m.fw} × ${m.fh}`;
    sideEls.src.textContent = (m.sw > 0 && m.sh > 0) ? `${m.sw} × ${m.sh}` : "—";
    sideEls.canvas.textContent = (state.bw > 0 && state.bh > 0) ? `${state.bw} × ${state.bh}` : "—";
    if (fKind === "cornerpin") {
      sideEls.translate.textContent = "四角变形";
      sideEls.scale.textContent = "—";
      sideEls.rotate.textContent = "—";
    } else {
      sideEls.translate.textContent = `${(dr ? dr.tx : m.tx).toFixed(1)}, ${(dr ? dr.ty : m.ty).toFixed(1)}`;
      sideEls.scale.textContent = `${(dr ? dr.sx : m.sx).toFixed(3)} × ${(dr ? dr.sy : m.sy).toFixed(3)}`;
      sideEls.rotate.textContent = `${(dr ? dr.rotate : m.rotate).toFixed(1)}°`;
    }
  }

  function draw() {
    if (state.disposed) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    const m = meta();
    // 画布比例以 B（背景，决定输出 format）为准；B 没到时退回 A 的 format。
    const bAspect = (state.bw > 0 && state.bh > 0) ? state.bw / state.bh : (m ? m.fw / m.fh : 1);
    const fit = fitRect(bAspect, cw, ch);
    const rect = viewRectAt(fit, cw, ch, state.view.zoom, state.view.panX, state.view.panY);
    state.rectInfo = rect;
    notifyZoom();
    if (!rect.w || !rect.h) return;
    // 背景 B：按画布画满（此时 rect 已按 B 比例，不再拉伸）。
    ctx.fillStyle = "#23272e"; ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    if (state.imgB) ctx.drawImage(state.imgB, rect.x, rect.y, rect.w, rect.h);
    if (!state.imgB) {
      ctx.strokeStyle = "rgba(255,255,255,0.06)"; ctx.lineWidth = 1; ctx.beginPath();
      for (const f of [0.25, 0.5, 0.75]) {
        ctx.moveTo(rect.x + rect.w * f, rect.y); ctx.lineTo(rect.x + rect.w * f, rect.y + rect.h);
        ctx.moveTo(rect.x, rect.y + rect.h * f); ctx.lineTo(rect.x + rect.w, rect.y + rect.h * f);
      }
      ctx.stroke();
    }
    // A 前景：H_Transform 输出图按【原始像素尺寸】居中贴入 B 画布，与后端 h_merge._fit_foreground
    // 逐字一致——必须用真实 fw/fh 与 bw/bh，不能用 centerFitRect（那会把 A 撑满 B 的一维，导致预览比出图大）。
    // 手柄框坐标是 format 比例 → 先映射到 A 贴入矩形 aBox，再映射到画布像素。
    // aBox = format 画布在 B 中的位置。H_Transform 输出恒为 format 尺寸，故用 fw/fh；
    // format 匹配 B 后即铺满全画布，手柄框 outRect(format 比例)映射到它才与后端一致。
    const aBox = (m && state.bw > 0 && state.bh > 0)
      ? centerPlaceRect(m.fw, m.fh, state.bw, state.bh)
      : (m ? centerPlaceRect(m.fw, m.fh, m.fw, m.fh) : { x: 0, y: 0, w: 1, h: 1 });
    state.aBox = aBox;
    if (state.showA && state.imgA) {
      const ab = rectPx(aBox, rect);
      ctx.drawImage(state.imgA, ab.x, ab.y, ab.w, ab.h);
    }
    ctx.strokeStyle = "rgba(255,255,255,0.25)"; ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(rect.x) + 0.5, Math.round(rect.y) + 0.5, Math.round(rect.w) - 1, Math.round(rect.h) - 1);

    if (!m) { updateSide(null, null); status.textContent = "请把 A 接入 H_Transform / H_CornerPin 输出"; return; }
    const fKind = foregroundKind(node);
    if (fKind === "cornerpin") {
      drawCornerPin(m, rect);
      updateSide(m, null);
      return;
    }
    // 公共几何：modelFromWidgets / buildFormatMatrix / cornersFormat（与 H_Text 精修同源）。
    // 拖动中读 draft 草稿，与 currentOut() 同源，保证预览与命中坐标一致。
    const dr = state.drag?.draft;
    const eff = dr ? { ...m, ...dr } : m;
    const ab = rectPx(aBox, rect);
    const cornersPx = cornersFormat(eff)
      .map(([x, y]) => [ab.x + (x / m.fw) * ab.w, ab.y + (y / m.fh) * ab.h]);
    const g = gizmoCenterOf(eff);
    const map = handlesFromPivot(ab.x + (g.cx / m.fw) * ab.w, ab.y + (g.cy / m.fh) * ab.h);
    const fnode = transformNode();
    const boxPts = boxQuadPx(m, fnode, state.drag?.kind === "box" ? dr : null);
    ctx.save();
    ctx.beginPath(); ctx.rect(rect.x, rect.y, rect.w, rect.h); ctx.clip();
    if (cornersPx.length >= 3) {
      ctx.beginPath();
      ctx.moveTo(cornersPx[0][0], cornersPx[0][1]);
      for (let i = 1; i < cornersPx.length; i++) ctx.lineTo(cornersPx[i][0], cornersPx[i][1]);
      ctx.closePath();
      ctx.fillStyle = "rgba(11,140,233,0.12)"; ctx.fill();
      ctx.strokeStyle = "#0b8ce9"; ctx.lineWidth = 2; ctx.stroke();
    }
    // H_Text 排版框（box_width/box_height，决定换行与对齐范围）：与精修画布同式虚线框 + 三个把手
    let boxTag = "";
    if (boxPts) {
      const bm = readBoxMetrics(fnode);
      const autoBox = !(bm && (bm.bw > 0 || bm.bh > 0));
      const bhMap = boxHandlesFromQuad(boxPts);
      const activeBox = state.drag?.kind === "box" ? state.drag.handle : state.hoverBox;
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.lineJoin = "round";
      ctx.beginPath();
      boxPts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.strokeStyle = "rgba(8,10,16,.8)"; ctx.lineWidth = 3.4; ctx.stroke();
      ctx.strokeStyle = "#0b8ce9"; ctx.globalAlpha = autoBox ? 0.55 : 0.95; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.globalAlpha = 1; ctx.setLineDash([]);
      for (const name of ["boxE", "boxS", "boxSE"]) {
        const [hx, hy] = bhMap[name], hi = activeBox === name;
        ctx.fillStyle = hi ? "#cfe8ff" : "#0b8ce9";
        ctx.strokeStyle = "rgba(8,10,16,.92)"; ctx.lineWidth = 1.6;
        ctx.fillRect(hx - 4, hy - 4, 8, 8);
        ctx.strokeRect(hx - 4, hy - 4, 8, 8);
      }
      ctx.restore();
      if (bm) boxTag = ` · 框 ${bm.bw > 0 ? bm.bw : "自动"}×${bm.bh > 0 ? bm.bh : "自动"}`;
    }
    drawGizmoHandles(ctx, map, { active: state.drag?.mode, hover: state.hoverGizmo });
    ctx.restore();
    updateSide(m, dr || null);
    status.textContent = `format ${m.fw}×${m.fh} · A ${m.sw}×${m.sh} · B ${state.bw}×${state.bh}` +
      ` · s ${m.sx.toFixed(2)}/${m.sy.toFixed(2)} · r ${(dr ? dr.rotate : m.rotate).toFixed(1)}°${boxTag}`;
  }

  function fitCanvas() {
    canvas.width = Math.max(1, viewport.clientWidth);
    canvas.height = Math.max(1, viewport.clientHeight);
    draw();
  }
  state.fitCanvas = fitCanvas; // 高级面板展开后主动复位画布尺寸

  function loadImage(url, key) {
    if (!url) { state[key] = null; draw(); return; }
    const img = new Image();
    img.onload = () => { if (!state.disposed) { state[key] = img; draw(); } };
    img.onerror = () => { if (!state.disposed) { state[key] = null; draw(); } };
    img.src = url;
  }

  // 记录图片真实像素尺寸，供 format/translate 的坐标换算使用（width=0 跟随输入图时尤其关键）。
  function rememberSize(img, wKey, hKey) {
    if (!img) return;
    state[wKey] = img.naturalWidth || img.width || 0;
    state[hKey] = img.naturalHeight || img.height || 0;
  }
  const loadSized = (url, key, wKey, hKey, onLoaded) => {
    if (!url) { state[key] = null; draw(); return; }
    const img = new Image();
    img.onload = () => {
      if (!state.disposed) {
        state[key] = img; rememberSize(img, wKey, hKey);
        if (typeof onLoaded === "function") onLoaded(img);
        draw();
      }
    };
    img.onerror = () => { if (!state.disposed) { state[key] = null; draw(); } };
    img.src = url;
  };

  state.refresh = async () => {
    if (state.disposed) return;
    const ownId = node.id;
    if (ownId == null) return;
    const t = transformNode();

    // 参数反馈：上游 H_Transform 的 widget 若被用户直接改动，回调里通知本画板重绘手柄。
    // 连线变化会换上游节点，故每次 refresh 校验订阅对象。onChange 只做前端 draw + 可选局部重跑，零自激。
    if (t !== state.feedbackTnode) {
      try { state.unbindFeedback?.(); } catch (_) {}
      state.feedbackTnode = t;
      state.unbindFeedback = t ? bindTransformFeedback(t, () => {
        if (state.disposed) return;
        draw();
        try { state.onUpstreamChange?.(); } catch (_) {}
        if (state.autoRun) requestAutoRun(); // 实时刷新开：面板改参数也触发局部重跑
      }) : null;
    }

    // format 自动匹配 B 画布：画布恒以 B 为基础，A 只是贴在 B 上面。
    const tryMatchFormat = (msg) => {
      if (matchFormatToCanvas(transformNode(), state.sw, state.sh, state.bw, state.bh)) {
        status.textContent = msg || `format 已匹配 B 画布 ${state.bw}×${state.bh}`;
      }
    };
    // B 背景：本节点执行时存的固定名源图；真实宽高决定输出画布与前景 format。
    loadSized(panelSourceUrl(ownId), "imgB", "bw", "bh", () => tryMatchFormat());
    // A 前景：上游 H_Transform / H_Text 的输出图（format 尺寸，最近一次 Run 的合成预览）
    if (t && t.id != null) {
      const tid = String(t.id);
      loadSized(refUrl({ filename: `hxd_panel_out_${tid}.png`, type: "temp" }), "imgA", "iw", "ih");
      // A 源图真实尺寸 → sourceRect 的 sw/sh，供手柄框定位。
      loadSized(panelSourceUrl(t.id), "imgSrcA", "sw", "sh");
    } else {
      state.imgA = null; state.imgSrcA = null;
    }
    draw();
  };

  // 实时刷新：仅由「用户主动编辑」调用（拖手柄松手 / 复位）。
  // 铁律：绝不订阅 executed/execution_success 来触发它——那会形成
  //   「执行→提交→再执行」自激风暴。图源刷新仍走 watchPanelSource 被动只读。
  // 防抖：拖拽 finish 会连续写回，合并为最后一次提交；runBusy 由 runWorkflowOnce 去重。
  const requestAutoRun = () => {
    if (!state.autoRun || state.disposed) return;
    clearTimeout(state.autoTimer);
    state.autoTimer = setTimeout(() => {
      state.autoTimer = null;
      if (!state.autoRun || state.disposed) return;
      void runWorkflowOnce(state, {
        node,
        status: (msg) => { status.textContent = msg; },
        afterRun: () => state.refresh(),
        liveRefresh: true,
      });
    }, 260);
  };
  state.requestAutoRun = requestAutoRun; // 精修窗口参数栏改参数后：仅实时刷新开启时防抖局部重跑
  state.refreshUpstream = () => state.refresh(); // 上游参数改动后允许手动刷新图源

  /* ---- 手柄交互 ---- */
  const toArea = (e) => {
    const r = canvas.getBoundingClientRect();
    const k = r.width > 0 ? canvas.width / r.width : 1;
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k];
  };
  // 当前前景四角 + 公共 Nuke 圆环操作器（画布像素）。拖动中用 draft 草稿预览。
  const currentOut = () => {
    const m = meta();
    if (!m) return null;
    const dr = state.drag?.draft;
    const eff = dr ? { ...m, ...dr } : m;
    const a = state.aBox, r = state.rectInfo;
    if (!a || !r || !(r.w > 0) || !(a.w > 0)) return null;
    const ab = rectPx(a, r);
    const cornersPx = cornersFormat(eff)
      .map(([x, y]) => [ab.x + (x / m.fw) * ab.w, ab.y + (y / m.fh) * ab.h]);
    const g = gizmoCenterOf(eff);
    const handles = handlesFromPivot(ab.x + (g.cx / m.fw) * ab.w, ab.y + (g.cy / m.fh) * ab.h);
    const fnode = transformNode();
    const boxPts = boxQuadPx(m, fnode, state.drag?.kind === "box" ? dr : null);
    const box = boxPts ? { pts: boxPts, handles: boxHandlesFromQuad(boxPts), metrics: readBoxMetrics(fnode) } : null;
    const xs = cornersPx.map((p) => p[0]), ys = cornersPx.map((p) => p[1]);
    return {
      cornersPx, handles, cx: g.cx, cy: g.cy, m, a, r, ab, box,
      textBounds: { box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } },
    };
  };
  // 旋转轴（H_Transform 的 center）在屏幕像素中的位置
  const centerPxOf = (m) => {
    const { cx, cy } = gizmoCenterOf(m);
    const a = state.aBox, r = state.rectInfo;
    if (!a || !r) return [0, 0];
    const ab = rectPx(a, r);
    return [ab.x + (cx / m.fw) * ab.w, ab.y + (cy / m.fh) * ab.h];
  };

  const finishPan = () => {
    const d = state.panDrag;
    if (!d) return;
    state.panDrag = null;
    try { viewport.releasePointerCapture(d.pointerId); } catch (_) {}
    setCursor(state.space ? "grab" : "crosshair");
  };
  const finish = (keep) => {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    try { viewport.releasePointerCapture(d.pointerId); } catch (_) {}
    if (!keep) { draw(); return; }
    if (d.kind === "cornerpin") {
      const vals = cpQuadToWidgets(d.target, d.m.fw, d.m.fh);
      writeCornerPin(transformNode(), vals);
      if (d.moved) requestAutoRun(); // 只有真的拖动过才触发实时刷新，单击手柄不算
    } else if (d.kind === "box") {
      // H_Text 排版框把手：写回 box_width / box_height（与精修编辑器同一写回路径）
      const tn = transformNode();
      if (d.draft.boxW !== undefined) hxdSaveWidget(tn, "box_width", d.draft.boxW);
      if (d.draft.boxH !== undefined) hxdSaveWidget(tn, "box_height", d.draft.boxH);
      try { state.onUpstreamChange?.(); } catch (_) {}
      if (d.moved) requestAutoRun();
    } else {
      // 公共 Nuke 操作器在 draft 里算好，松手一次性按 widget 同名键写回 H_Transform / H_Text
      writeTransform(transformNode(), cleanGizmoValues(d.draft));
      if (d.moved) requestAutoRun();
    }
    draw();
  };

  viewport.addEventListener("pointerdown", (e) => {
    // 空格 + 左键 / 中键：拖动平移视图（不改前景参数）
    if (e.button === 1 || (e.button === 0 && state.space)) {
      e.preventDefault(); e.stopPropagation();
      state.panDrag = {
        startX: e.clientX, startY: e.clientY,
        panX: state.view.panX, panY: state.view.panY, pointerId: e.pointerId,
      };
      setCursor("grabbing");
      try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
      return;
    }
    if (e.button !== 0 || state.drag) return;
    const rect = state.rectInfo;
    if (!rect || !rect.w) return;
    const isCP = foregroundKind(node) === "cornerpin";
    const cur = isCP ? null : currentOut();
    if (!isCP && !cur) return;
    e.stopPropagation(); e.preventDefault();
    const px = toArea(e);
    if (isCP) {
      const cp = meta();
      if (!cp) return;
      const dstPx = cpQuadPx(cp.target, state.aBox, rect);
      const idx = cpHitCorner(dstPx, px, GRAB + 3);
      if (idx < 0) return;
      try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
      state.drag = {
        kind: "cornerpin", idx, startPx: px, m: cp,
        target: cp.target.map((q) => [q[0], q[1]]),
        moved: false, pointerId: e.pointerId,
      };
      draw();
      return;
    }
    const ctrl = !!(e.ctrlKey || e.metaKey);
    const handle = hitGizmoHandle(cur.handles, px[0], px[1], GRAB + 2, ctrl);
    const bHandle = cur.box ? hitBoxHandle(cur.box.handles, px[0], px[1], 8) : null;
    const inText = pointInGizmoBox(cur.textBounds, px[0], px[1], 3);
    if (!handle && !bHandle && !inText) return;
    try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
    const m = cur.m;
    const p = pivotOf(m);
    const start = {
      tx: m.tx, ty: m.ty, rotate: m.rotate,
      scale: m.scale, scaleX: m.scaleX, scaleY: m.scaleY,
      sx: m.sx, sy: m.sy, centerX: p.cx, centerY: p.cy,
      skewX: m.skewX, skewY: m.skewY, skewOrder: m.skewOrder,
      boxW: cur.box ? cur.box.metrics.bw : 0, boxH: cur.box ? cur.box.metrics.bh : 0,
    };
    if (bHandle && cur.box) {
      // H_Text 排版框把手：把指针反解到文字层局部坐标，直接改 box_width/box_height
      const M = buildFormatMatrix(m, m.fw, m.fh);
      const Mfull = [
        M[0], M[1], M[0] * m.ox + M[1] * m.oy + M[2],
        M[3], M[4], M[3] * m.ox + M[4] * m.oy + M[5],
      ];
      state.drag = {
        kind: "box",
        mode: bHandle === "boxE" ? "boxW" : (bHandle === "boxS" ? "boxH" : "boxWH"),
        handle: bHandle, startPx: px,
        invM: invertAffine(Mfull), off: [cur.ab.x, cur.ab.y], vs: Math.max(1e-6, cur.ab.w / m.fw),
        extra: cur.box.metrics.extra,
        start, draft: { ...start },
        moved: false, pointerId: e.pointerId,
      };
      state.hoverBox = bHandle;
      draw();
      return;
    }
    const mode = handle === "pivot" ? "pivot"
      : (handle === "rot" ? "rotate"
        : (handle === "n" || handle === "s" ? "scaleY"
          : (handle === "e" || handle === "w" ? "scaleX"
            : (handle === "diag" ? "scale" : "move"))));
    state.drag = {
      kind: "transform", mode, handle: handle || "center",
      startPx: px, startMouse: px, centerPx: centerPxOf(m),
      viewScale: Math.max(1e-6, cur.ab.w / m.fw),
      start, draft: { ...start },
      m, moved: false, pointerId: e.pointerId,
    };
    state.hoverGizmo = "";
    draw();
  });
  viewport.addEventListener("pointermove", (e) => {
    // 拖动平移：屏幕位移换算到画布像素（含 DPR/缩放比），直接改 view.pan
    if (state.panDrag) {
      const d = state.panDrag;
      if (e.pointerId !== d.pointerId) return;
      const r = canvas.getBoundingClientRect();
      const k = r.width > 0 ? canvas.width / r.width : 1;
      state.view.panX = d.panX + (e.clientX - d.startX) * k;
      state.view.panY = d.panY + (e.clientY - d.startY) * k;
      requestDraw();
      return;
    }
    const rect = state.rectInfo;
    if (!rect) return;
    const isCP = foregroundKind(node) === "cornerpin";
    const cur = isCP ? null : currentOut();
    if (!isCP && !cur) return;
    if (!state.drag) {
      if (state.space) { setCursor("grab"); return; }
      if (isCP) {
        const cp = meta();
        const idx = cp ? cpHitCorner(cpQuadPx(cp.target, state.aBox, rect), toArea(e), GRAB + 3) : -1;
        setCursor(idx >= 0 ? "move" : "crosshair");
      } else {
        const q = toArea(e), ctrl = !!(e.ctrlKey || e.metaKey);
        const handle = hitGizmoHandle(cur.handles, q[0], q[1], GRAB + 2, ctrl);
        const bHandle = cur.box ? hitBoxHandle(cur.box.handles, q[0], q[1], 8) : null;
        const inText = pointInGizmoBox(cur.textBounds, q[0], q[1], 3);
        const nextHover = handle || "";
        const nextBoxHover = bHandle || "";
        if (nextHover !== (state.hoverGizmo || "") || nextBoxHover !== (state.hoverBox || "")) {
          state.hoverGizmo = nextHover;
          state.hoverBox = nextBoxHover;
          requestDraw();
        }
        setCursor(handle ? (GIZMO_CURSOR[handle] || "move")
          : (bHandle ? (GIZMO_CURSOR[bHandle] || "nwse-resize")
            : (inText ? "move" : "crosshair")));
      }
      return;
    }
    if (e.pointerId !== state.drag.pointerId) return;
    if (!(e.buttons & 1)) { finish(true); return; }
    const px = toArea(e), d = state.drag;
    if (!d.moved && Math.hypot(px[0] - d.startPx[0], px[1] - d.startPx[1]) < DEAD_PX) return;
    d.moved = true;
    if (d.kind === "cornerpin") {
      const p = cpToQuadSpace(px, state.aBox, rect);
      d.target = cpDragCorner(d.target, d.idx, p); // 凸性约束：破坏顺序/自交则拒绝该步
      requestDraw();
      return;
    }
    // 公共 Nuke 操作器 / H_Text 排版框：统一几何与拖拽数学，草稿参数一次算出
    d.draft = d.kind === "box" ? computeBoxDrag(d, px) : computeGizmoDrag(d, px);
    requestDraw();
  });
  viewport.addEventListener("pointerup", (e) => {
    finishPan();
    if (state.drag && e.pointerId === state.drag.pointerId) finish(true);
  });
  viewport.addEventListener("pointercancel", () => { finishPan(); finish(false); });
  viewport.addEventListener("lostpointercapture", () => finishPan());
  viewport.addEventListener("pointerenter", () => { state.inside = true; });
  viewport.addEventListener("pointerleave", () => {
    state.inside = false;
    if (!state.panDrag && !state.drag) state.space = false;
    if (!state.panDrag && !state.drag) setCursor("crosshair");
  });
  viewport.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
  // 滚轮缩放：以鼠标位置为锚点（图像在光标下保持不动），范围 10%–1600%
  viewport.addEventListener("wheel", (e) => {
    if (!state.rectInfo || !(state.rectInfo.w > 0)) return;
    e.preventDefault(); e.stopPropagation();
    const r = canvas.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return;
    const kx = canvas.width / r.width, ky = canvas.height / r.height;
    const mx = (e.clientX - r.left) * kx, my = (e.clientY - r.top) * ky;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    applyView(zoomViewAt(state.view, state.rectInfo, canvas.width, canvas.height, factor, mx, my));
  }, { passive: false });
  const isEditableTarget = (t) => {
    const tag = (t?.tagName || "").toUpperCase();
    return ["INPUT", "TEXTAREA", "SELECT"].includes(tag) || !!t?.isContentEditable;
  };
  const onKeyDown = (e) => {
    if (e.code === "Space" && state.inside && !isEditableTarget(e.target)) {
      e.preventDefault();
      if (!state.space) {
        state.space = true;
        if (!state.drag && !state.panDrag) setCursor("grab");
      }
    }
  };
  const onKeyUp = (e) => {
    if (e.code !== "Space") return;
    state.space = false;
    if (!state.drag && !state.panDrag) setCursor("crosshair");
  };
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("keyup", onKeyUp);

  viewFitBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  viewFitBtn.addEventListener("click", (e) => { e.stopPropagation(); state.fitView(); });
  fitBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  fitBtn.title = "复位前景变换：H_Transform 平移/缩放归零，H_CornerPin 四角跟随源角";
  fitBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (foregroundKind(node) === "cornerpin") writeCornerPin(transformNode(), cpResetWidgets());
    else writeTransform(transformNode(), { translate_x: 0, translate_y: 0, scale: 1, scale_x: 1, scale_y: 1, rotate: 0, center_x: -1, center_y: -1 });
    requestAutoRun();
    draw();
  });
  reloadBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  reloadBtn.addEventListener("click", (e) => { e.stopPropagation(); state.refresh(); });
  runBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  runBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    runWorkflowOnce(state, {
      node,
      status: (msg) => { status.textContent = msg; },
      afterRun: () => state.refresh(),
    });
  });
  liveBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  const syncLiveBtn = () => {
    liveBtn.classList.toggle("on", state.autoRun);
    liveBtn.title = state.autoRun
      ? "实时刷新：开。每次拖动/复位后自动局部重跑出图（仅本链、非全局）。点击关闭恢复静默"
      : "实时刷新：关。拖动只做前端预览、不排队，需手动 Run 出图。点击打开";
  };
  state.syncLiveBtn = syncLiveBtn;
  // 统一退出入口：执行下一条命令 / 保存 / 重开工作流时由 live_refresh.mjs 调用。
  state.turnOff = () => {
    const was = state.autoRun;
    state.autoRun = false;
    clearTimeout(state.autoTimer); state.autoTimer = null;
    try { if (node.properties) node.properties.hxdMergeAutoRun = false; } catch (_) {}
    syncLiveBtn();
    return was;
  };
  const unregisterLive = registerLiveRefreshController(node, state.turnOff);
  syncLiveBtn();
  liveBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const next = !state.autoRun;
    if (next) activateLiveRefresh(node); // 全局互斥：打开本节点即关闭其他所有实时刷新
    state.autoRun = next;
    try { node.properties.hxdMergeAutoRun = state.autoRun; } catch (_) {}
    syncLiveBtn();
    if (state.autoRun) requestAutoRun(); // 打开即触发一次，让当前参数真正生效
    else { clearTimeout(state.autoTimer); state.autoTimer = null; } // 关闭撤销未提交的排队
  });
  const unwatch = watchPanelSource(node, () => scheduleRefresh(state, () => state.refresh()),
    () => scheduleRefresh(state, () => state.refresh()), ["A", "B", "image", "图像"]);
  node.onConnectionsChange = ((orig) => function (type) {
    const r = orig?.apply(this, arguments);
    if (type === 1) scheduleRefresh(state, () => state.refresh());
    return r;
  })(node.onConnectionsChange);
  node.onRemoved = ((orig) => function () {
    if (state.disposed) return;
    state.disposed = true; unregisterLive?.(); unwatch?.(); ro?.disconnect();
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("keyup", onKeyUp);
    state.onZoom = null;
    state.panDrag = null;
    clearTimeout(state.autoTimer); state.autoTimer = null;
    try { state.unbindFeedback?.(); } catch (_) {}
    state.unbindFeedback = null; state.feedbackTnode = null;
    canvas.width = canvas.height = 0;
    return orig?.apply(this, arguments);
  })(node.onRemoved);
  const ro = new ResizeObserver(() => { if (!state.disposed) fitCanvas(); });
  ro.observe(viewport);
  fitCanvas();
  scheduleRefresh(state, () => state.refresh());
  return state;
}

app.registerExtension({
  name: "HXD.NukeMerge",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== CLASS) return;
    injectCSS();
    console.log("[HXD.NukeMerge] 画板已加载：A 接 H_Transform 拖框改平移/缩放，或接 H_CornerPin 拖四角做透视（纯前端预览，Run 出图）");
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      createEditor(this);
      ensureAdvanced(this);
      return r;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      if (!this[W]) { try { createEditor(this); } catch (_) {} }
      const st = this[W];
      if (st && !st.disposed) {
        // 重新打开工作流时实时刷新一律关闭，不随 node.properties 恢复。
        st.turnOff?.();
        queueMicrotask(() => { if (!st.disposed) st.refresh(); });
      }
      // properties 恢复晚于 onNodeCreated：再同步一次高级显隐、按钮文本与节点尺寸。
      ensureAdvanced(this);
      return r;
    };
  },
  setup() {
    const repair = () => {
      for (const n of app.graph?._nodes || app.graph?.nodes || []) {
        if (n && (n.comfyClass === CLASS || n.type === CLASS) && !n[W] && !n.disposed) {
          try { createEditor(n); ensureAdvanced(n); } catch (_) {}
        }
      }
    };
    repair();
    for (const ms of [300, 1200]) setTimeout(repair, ms);
  },
});
