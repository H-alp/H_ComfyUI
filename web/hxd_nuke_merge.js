// H_Merge —— Nuke 风格合成画板：显示 B 背景 + A 前景叠加，前景上叠 H_Painter 风格 9 把手
// （八向缩放 + 顶边旋转把手），支持移动/缩放/旋转。
// 拖动手柄只做【纯前端】预览（canvas 2D 重绘），松手把 translate/scale/rotate 写回上游
// H_Transform 的 widget；绝不 POST /prompt、绝不自动重跑上游（用户自己 Run）。
// H_CornerPin 前景仍走 shared/cornerpin_geom 四角手柄；图源沿用 panel_source 固定名 temp 图。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
  panelSourceUrl, refUrl, watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261224c";
import {
  HANDLE, HANDLE_CURSOR, sourceRect, rectPx, centerOf, centerPlaceRect,
} from "./hxd_shared/transform_geom.mjs";
import {
  srcQuad as cpSrcQuad, targetQuad as cpTargetQuad, hitCorner as cpHitCorner,
  dragCorner as cpDragCorner, quadPx as cpQuadPx, toQuadSpace as cpToQuadSpace,
  quadToWidgets as cpQuadToWidgets, resetWidgets as cpResetWidgets, CORNER_IDS,
} from "./hxd_shared/cornerpin_geom.mjs";
import { hxdAdvancedToggleHidden } from "./hxd_shared/advanced_toggle.mjs";
import { activateLiveRefresh, installLiveRefreshExitHooks, registerLiveRefreshController } from "./hxd_shared/live_refresh.mjs?v=20261224d";

const CLASS = "H_Merge";
const TRANSFORM_CLASS = "H_Transform";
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
`;
function injectCSS() {
  if (document.getElementById("hxd-merge-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-merge-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---- 上游前景节点定位与参数读写（H_Transform / H_CornerPin） ---- */
/** A 口的直接上游前景节点，限 H_Transform / H_CornerPin 两类。 */
function findForegroundNode(node) {
  try {
    const linkId = node.inputs?.find((it) => it.name === "A")?.link;
    if (linkId == null) return null;
    const link = app.graph?.getLink?.(linkId);
    const up = link ? app.graph?.getNodeById?.(link.origin_id) : null;
    if (!up) return null;
    const cls = up.comfyClass || up.type;
    return (cls === TRANSFORM_CLASS || cls === CORNERPIN_CLASS) ? up : null;
  } catch (_) { return null; }
}
const foregroundKind = (node) => {
  const f = findForegroundNode(node);
  if (!f) return null;
  const cls = f.comfyClass || f.type;
  return cls === CORNERPIN_CLASS ? "cornerpin" : "transform";
};
// 兼容既有路径：Transform 专用定位（ CornerPin 时返回 null）。
function findTransform(node) {
  const f = findForegroundNode(node);
  if (!f) return null;
  const cls = f.comfyClass || f.type;
  return cls === TRANSFORM_CLASS ? f : null;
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
  const scale = num("scale", 1), scaleX = num("scale_x", 1), scaleY = num("scale_y", 1);
  return {
    fw, fh, sw, sh,
    tx: num("translate_x", 0), ty: num("translate_y", 0),
    scale, scaleX, scaleY,                 // 原始三值：总缩放 / 各轴微调（角把手只动 scale）
    sx: scale * scaleX,                    // 有效总缩放 = scale × scale_x（与后端一致，仅供预览/halfW）
    sy: scale * scaleY,
    centerX: num("center_x", -1), centerY: num("center_y", -1),
    rotate: num("rotate", 0),
  };
}

/**
 * 写回 H_Transform：
 * - scale = 总缩放（角把手等比写这里），scale_x/scale_y = 各轴微调（边把手写这里）
 * - 有效缩放仍是 scale×scale_x / scale×scale_y（后端语义），职责分离后角等比不再压扁宽高比
 * - translate=tx/ty；rotate（度/逆时针为正）
 * - 兼容旧调用：若只传 sx/sy（无 scaleX/scaleY），沿用旧语义 scale=1、scale_x=sx、scale_y=sy
 */
function writeTransform(tnode, { tx, ty, sx, sy, rotate, scale, scaleX, scaleY }) {
  if (!tnode) return;
  const set = (name, value) => {
    const w = tnode.widgets?.find((it) => it.name === name);
    if (!w) return;
    w.value = value;
    try { w.callback?.(value, undefined, tnode); } catch (_) {}
  };
  const hasSplit = Number.isFinite(scale) && Number.isFinite(scaleX) && Number.isFinite(scaleY);
  WRITING_TRANSFORM = true;
  try {
    if (hasSplit) {
      set("scale", scale);
      set("scale_x", scaleX);
      set("scale_y", scaleY);
    } else {
      // 旧调用路径（如未传三值的复位）：保持旧行为零回归
      set("scale", 1);
      set("scale_x", sx);
      set("scale_y", sy);
    }
    set("translate_x", tx);
    set("translate_y", ty);
    // rotate 缺省时不动 widget（CornerPin 复位等旧调用路径不传）
    if (Number.isFinite(rotate)) set("rotate", rotate);
  } finally { WRITING_TRANSFORM = false; }
  try { tnode.onWidgetChanged?.(); } catch (_) {}
  tnode.setDirtyCanvas?.(true, true);
  try { app.graph?.change?.(); } catch (_) {}
}

/* ---- H_Painter 风格 9 把手（内联；不新增 mjs 静态导出：旧缓存缺导出会让整块脚本失效） ---- */
const R9_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w", "rot"];
const R9_CURSOR = { ...HANDLE_CURSOR, rot: "grab" };

/**
 * H_Transform 前景四角（format 比例空间）：src 四角绕 center 先缩放、再旋转、再平移。
 * 与后端 h_transform.build_matrix 同序（S→R→T，无 skew）：rotate 单位【度】、逆时针为正；
 * ty 向上为正（画布 y 向下故取负）。后端 r=[[c,sn],[-sn,c]] -> x'=c*dx+sn*dy, y'=-sn*dx+c*dy。
 */
function hxdQuad(src, cx, cy, sx, sy, tx, ty, rotate, fw, fh) {
  if (!src || !(src.w > 0) || !(src.h > 0) || !(fw > 0) || !(fh > 0)) return [];
  const rad = (Number(rotate) || 0) * Math.PI / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  const corners = [
    [src.x, src.y], [src.x + src.w, src.y],
    [src.x + src.w, src.y + src.h], [src.x, src.y + src.h],
  ];
  return corners.map(([x, y]) => {
    const dx = (x - cx) * sx, dy = (y - cy) * sy;
    return [cx + dx * c + dy * s + (Number(tx) || 0) / fw,
            cy - dx * s + dy * c - (Number(ty) || 0) / fh];
  });
}

/** 9 把手屏幕位置：四角 bbox 的 8 点 + 顶边上方 22px 旋转把手（照 H_Painter）。 */
function hxdHandles9(cornersPx) {
  if (!cornersPx || cornersPx.length < 4) return null;
  const xs = cornersPx.map((p) => p[0]), ys = cornersPx.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  return {
    nw: [x0, y0], n: [mx, y0], ne: [x1, y0], e: [x1, my], se: [x1, y1],
    s: [mx, y1], sw: [x0, y1], w: [x0, my], rot: [mx, y0 - 22],
    box: { x0, y0, x1, y1, mx, my },
  };
}

/** 命中把手（与 H_Painter 同序：旋转把手也在列表内）。 */
function hxdHitHandle(map, px, radius) {
  if (!map) return null;
  for (const name of R9_HANDLES) {
    const h = map[name];
    if (h && Math.hypot(px[0] - h[0], px[1] - h[1]) <= radius) return name;
  }
  return null;
}

/** 屏幕位移反旋到 H_Transform 局部坐标：R^-1=[[c,-s],[s,c]]。 */
function hxdUnrotate(dx, dy, rotateDeg) {
  const rad = (Number(rotateDeg) || 0) * Math.PI / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  return [dx * c - dy * s, dx * s + dy * c];
}

/** 把手方向反旋到局部坐标（缩放用）：e/w 只影响 x，n/s 只影响 y；角把手两轴都动。 */
function hxdHandleLocalDir(handle, rotateDeg) {
  let dx = 0, dy = 0;
  if (handle.includes("e")) dx += 1;
  if (handle.includes("w")) dx -= 1;
  if (handle.includes("s")) dy += 1;
  if (handle.includes("n")) dy -= 1;
  return dx || dy ? hxdUnrotate(dx, dy, rotateDeg) : [0, 0];
}

/**
 * 相对缩放因子 [kx,ky]：角把手（nw/ne/sw/se）恒等比——取 kx/ky 中偏离 1 更大的一轴统一；
 * 调用方把该等比因子写进【总 scale】，而非写进 scale_x/scale_y（那样会把两者拉平、压扁宽高比）。
 * 边把手（n/s/e/w）只动单边，维持自由缩放。锚点由 H_Transform.center_x/y 决定，此处不动。
 */
function hxdScaleFactors(handle, lx, ly, dir, halfW, halfH) {
  let kx = 1, ky = 1;
  if (dir[0]) kx = Math.max(0.05, 1 + lx * dir[0] / halfW);
  if (dir[1]) ky = Math.max(0.05, 1 + ly * dir[1] / halfH);
  if (handle === "e" || handle === "w") ky = 1;
  else if (handle === "n" || handle === "s") kx = 1;
  else if (handle === "nw" || handle === "ne" || handle === "sw" || handle === "se") {
    const k = Math.abs(kx - 1) >= Math.abs(ky - 1) ? kx : ky;
    kx = ky = k;
  }
  return [kx, ky];
}

/** 旋转拖动的度增量：屏幕顺时针为正 → H_Transform 逆时针为正，故反号；弧度转度。 */
function hxdRotateDelta(startMouse, mouse, centerPx, startRotate) {
  const a0 = Math.atan2(startMouse[1] - centerPx[1], startMouse[0] - centerPx[0]);
  const a1 = Math.atan2(mouse[1] - centerPx[1], mouse[0] - centerPx[0]);
  let d = a1 - a0;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.max(-360, Math.min(360, (Number(startRotate) || 0) - d * 180 / Math.PI));
}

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
 * format 自动匹配画布 = 逐边 max(A 源图, B)：
 *   fw = max(sw, bw), fh = max(sh, bh)
 * A 源图(sw/sh)与 B(bw/bh)都完整容纳、谁都不裁——H_Transform 的 paste_centered
 * 会把源图贴进 format 画布，format 小于源图就会把 A 裁掉（A>B 被裁的根因）。
 * 与 H_Merge 后端画幅规则（A 任一维>B → 画幅=A）方向一致：format 够大，A 原生不裁，
 * 较小的一方居中留空。translate 仍在这个统一画布坐标系里生效。
 *
 * 手动值尊重：只有 width/height 仍为 0，或与上次【自动写入值】完全一致（说明没被
 * 用户改过）时才覆盖；用户在 H_Transform 面板自己填了别的值则永久尊重，不再自动写。
 * 两个尺寸任一未到位都返回 false，等另一个回调凑齐再算。
 * 返回是否写入。
 */
function matchFormatToCanvas(tnode, sw, sh, bw, bh) {
  if (!tnode || !(sw > 0) || !(sh > 0) || !(bw > 0) || !(bh > 0)) return false;
  const num = (n) => Number(widgetValue(tnode, n));
  const wRaw = num("width"), hRaw = num("height");
  const auto = tnode.properties?.[FORMAT_AUTO_KEY];
  // 未被用户接管：widget 还是默认 0，或仍等于上次自动写入值（未被手改）。
  const notTaken = ((wRaw <= 0) && (hRaw <= 0)) ||
    (auto && wRaw === auto.w && hRaw === auto.h);
  if (!notTaken) return false;
  const fw = Math.max(sw, bw), fh = Math.max(sh, bh);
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
  const reloadBtn = document.createElement("button"); reloadBtn.type = "button"; reloadBtn.textContent = "刷新图源";
  reloadBtn.title = "只重新读取已存在的 B 背景与 A 源图，不重跑上游（改了上游参数请用「重新加载」）";
  const runBtn = document.createElement("button"); runBtn.type = "button"; runBtn.textContent = "重新加载";
  runBtn.title = "局部重跑本合成链，让上游 H_Transform 的新参数生效并刷新图源";
  const liveBtn = document.createElement("button"); liveBtn.type = "button"; liveBtn.textContent = "实时刷新";
  liveBtn.title = "开：每次拖动/复位写回参数后自动局部重跑出图（仅本链、非全局）；关：只做前端预览、不排队";
  bar.append(fitBtn, reloadBtn, runBtn, liveBtn, Object.assign(document.createElement("span"), { className: "hxd-mg-sep" }), status);
  root.append(bar, viewport);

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

  function draw() {
    if (state.disposed) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    const m = meta();
    // 画布比例以 B（背景，决定输出 format）为准；B 没到时退回 A 的 format。
    const bAspect = (state.bw > 0 && state.bh > 0) ? state.bw / state.bh : (m ? m.fw / m.fh : 1);
    const rect = fitRect(bAspect, cw, ch);
    state.rectInfo = rect;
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

    if (!m) { status.textContent = "请把 A 接入 H_Transform / H_CornerPin 输出"; return; }
    const fKind = foregroundKind(node);
    if (fKind === "cornerpin") {
      drawCornerPin(m, rect);
      return;
    }
    // H_Painter 风格：旋转四边形填充 + 虚线 bbox + 9 把手（含旋转把手）。
    // 拖动中读 draft 草稿，与 currentOut() 同源，保证预览与命中坐标一致。
    const src = sourceRect(m.sw, m.sh, m.fw, m.fh);
    const { cx, cy } = centerOf(m.centerX, m.centerY, m.fw, m.fh);
    const dr = state.drag?.draft;
    const quad = hxdQuad(src, cx, cy,
      dr ? dr.sx : m.sx, dr ? dr.sy : m.sy,
      dr ? dr.tx : m.tx, dr ? dr.ty : m.ty,
      dr ? dr.rotate : m.rotate, m.fw, m.fh);
    const ab = rectPx(aBox, rect);
    const cornersPx = quad.map(([x, y]) => [ab.x + x * ab.w, ab.y + y * ab.h]);
    const map = hxdHandles9(cornersPx);
    if (map) {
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
      const b = map.box;
      ctx.setLineDash([5, 3]); ctx.lineWidth = 1.5;
      ctx.strokeRect(b.x0 - 6, b.y0 - 6, b.x1 - b.x0 + 12, b.y1 - b.y0 + 12);
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(b.mx, b.y0 - 6); ctx.lineTo(map.rot[0], map.rot[1]);
      ctx.strokeStyle = "#ffd21a"; ctx.stroke();
      for (const name of R9_HANDLES) {
        const h = map[name];
        ctx.beginPath(); ctx.arc(h[0], h[1], name === "rot" ? 5 : 4, 0, Math.PI * 2);
        ctx.fillStyle = name === "rot" ? "#ffd21a" : "#fff";
        ctx.strokeStyle = "#0b8ce9"; ctx.lineWidth = 1;
        ctx.fill(); ctx.stroke();
      }
      ctx.restore();
    }
    status.textContent = `format ${m.fw}×${m.fh} · A ${m.sw}×${m.sh} · B ${state.bw}×${state.bh}` +
      ` · s ${m.sx.toFixed(2)}/${m.sy.toFixed(2)} · r ${(dr ? dr.rotate : m.rotate).toFixed(1)}°`;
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
        if (state.autoRun) requestAutoRun(); // 实时刷新开：面板改参数也触发局部重跑
      }) : null;
    }

    // format 自动匹配：逐边 max(A 源图, B)，谁都不裁（A 比 B 大时被裁的根因）。
    // A 源图(sw/sh)与 B(bw/bh)是两个异步 loadSized 回调，顺序不定；两者都调用匹配，
    // 函数内部凑齐四个尺寸才算，避免先到的那个拿到 0 而误判。
    const tryMatchFormat = (msg) => {
      if (matchFormatToCanvas(transformNode(), state.sw, state.sh, state.bw, state.bh)) {
        status.textContent = msg || `format 已匹配 max(A,B) ${Math.max(state.sw, state.bw)}×${Math.max(state.sh, state.bh)}`;
      }
    };
    // B 背景：本节点执行时存的固定名源图；真实宽高比决定 B 侧尺寸。
    loadSized(panelSourceUrl(ownId), "imgB", "bw", "bh", () => tryMatchFormat());
    // A 前景：上游 H_Transform 的输出图（format 尺寸，最近一次 Run 的合成预览）
    if (t && t.id != null) {
      const tid = String(t.id);
      loadSized(refUrl({ filename: `hxd_panel_out_${tid}.png`, type: "temp" }), "imgA", "iw", "ih");
      // A 源图（H_Transform 输入）真实尺寸 → sourceRect 的 sw/sh；到位后也尝试匹配 format。
      loadSized(panelSourceUrl(t.id), "imgSrcA", "sw", "sh", () => tryMatchFormat());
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

  /* ---- 手柄交互 ---- */
  const toArea = (e) => {
    const r = canvas.getBoundingClientRect();
    const k = r.width > 0 ? canvas.width / r.width : 1;
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k];
  };
  // 当前前景四角 + H_Painter 风格 9 把手（屏幕像素）。拖动中用 draft 草稿预览。
  const currentOut = () => {
    const m = meta();
    if (!m) return null;
    const src = sourceRect(m.sw, m.sh, m.fw, m.fh);
    const { cx, cy } = centerOf(m.centerX, m.centerY, m.fw, m.fh);
    const dr = state.drag?.draft;
    const quad = hxdQuad(src, cx, cy,
      dr ? dr.sx : m.sx, dr ? dr.sy : m.sy,
      dr ? dr.tx : m.tx, dr ? dr.ty : m.ty,
      dr ? dr.rotate : m.rotate, m.fw, m.fh);
    const a = state.aBox, r = state.rectInfo;
    if (!a || !r || !(r.w > 0) || !(a.w > 0)) return null;
    const ab = rectPx(a, r);
    const cornersPx = quad.map(([x, y]) => [ab.x + x * ab.w, ab.y + y * ab.h]);
    const handles = hxdHandles9(cornersPx);
    if (!handles) return null;
    return { quad, cornersPx, handles, src, cx, cy, m, a, r };
  };
  // 旋转轴（H_Transform 的 center）在屏幕像素中的位置
  const centerPxOf = (m) => {
    const { cx, cy } = centerOf(m.centerX, m.centerY, m.fw, m.fh);
    const a = state.aBox, r = state.rectInfo;
    if (!a || !r) return [0, 0];
    const ab = rectPx(a, r);
    return [ab.x + cx * ab.w, ab.y + cy * ab.h];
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
    } else {
      // H_Painter 风格三模式统一在 draft 里算好，松手一次性写回 H_Transform
      writeTransform(transformNode(), d.draft);
      if (d.moved) requestAutoRun();
    }
    draw();
  };

  viewport.addEventListener("pointerdown", (e) => {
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
    const handle = hxdHitHandle(cur.handles, px, GRAB + 2);
    const b = cur.handles.box;
    const inBox = px[0] >= b.x0 - 3 && px[0] <= b.x1 + 3 &&
                  px[1] >= b.y0 - 3 && px[1] <= b.y1 + 3;
    if (!handle && !inBox) return;
    try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
    const m = cur.m;
    const start = {
      tx: m.tx, ty: m.ty, rotate: m.rotate,
      scale: m.scale, scaleX: m.scaleX, scaleY: m.scaleY, // 分离三值：角把手只动 scale
      sx: m.sx, sy: m.sy,                                 // 有效总缩放（预览/halfW 用）
    };
    state.drag = {
      kind: "transform",
      mode: handle === "rot" ? "rotate" : (handle ? "scale" : "move"),
      handle: handle || null, startPx: px, startMouse: px,
      centerPx: centerPxOf(m), start, draft: { ...start },
      src: cur.src, m, moved: false, pointerId: e.pointerId,
    };
    draw();
  });
  viewport.addEventListener("pointermove", (e) => {
    const rect = state.rectInfo;
    if (!rect) return;
    const isCP = foregroundKind(node) === "cornerpin";
    const cur = isCP ? null : currentOut();
    if (!isCP && !cur) return;
    if (!state.drag) {
      if (isCP) {
        const cp = meta();
        const idx = cp ? cpHitCorner(cpQuadPx(cp.target, state.aBox, rect), toArea(e), GRAB + 3) : -1;
        viewport.style.cursor = idx >= 0 ? "move" : "crosshair";
      } else {
        const handle = hxdHitHandle(cur.handles, toArea(e), GRAB + 2);
        const b = cur.handles.box, q = toArea(e);
        const inBox = q[0] >= b.x0 - 3 && q[0] <= b.x1 + 3 &&
                      q[1] >= b.y0 - 3 && q[1] <= b.y1 + 3;
        viewport.style.cursor = handle ? (R9_CURSOR[handle] || "move") : (inBox ? "move" : "crosshair");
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
      draw();
      return;
    }
    // H_Painter 三模式：屏幕位移 -> format 像素位移，再按模式改草稿参数
    const dxPx = px[0] - d.startPx[0], dyPx = px[1] - d.startPx[1];
    const a = state.aBox, fw = d.m.fw, fh = d.m.fh;
    const fx = dxPx / Math.max(1e-6, rect.w * (a?.w || 1)) * fw;
    const fy = dyPx / Math.max(1e-6, rect.h * (a?.h || 1)) * fh;
    if (d.mode === "move") {
      d.draft.tx = d.start.tx + fx;
      d.draft.ty = d.start.ty - fy;            // Nuke ty 向上为正
    } else if (d.mode === "rotate") {
      d.draft.rotate = hxdRotateDelta(d.startMouse, px, d.centerPx, d.start.rotate);
    } else {
      const dir = hxdHandleLocalDir(d.handle, d.start.rotate);
      const [lx, ly] = hxdUnrotate(fx, fy, d.start.rotate);
      const halfW = Math.max(1e-6, d.src.w * fw * d.start.sx / 2);
      const halfH = Math.max(1e-6, d.src.h * fh * d.start.sy / 2);
      const [kx, ky] = hxdScaleFactors(d.handle, lx, ly, dir, halfW, halfH);
      const isCorner = d.handle === "nw" || d.handle === "ne" || d.handle === "sw" || d.handle === "se";
      if (isCorner) {
        // 角把手等比：因子写进【总 scale】，scale_x/scale_y 原样不动 → 宽高比守恒。
        d.draft.scale = Math.max(0.001, Math.min(10, d.start.scale * kx));
        d.draft.scaleX = d.start.scaleX;
        d.draft.scaleY = d.start.scaleY;
      } else {
        // 边把手自由：因子写进对应轴的 scale_x/scale_y，总 scale 不动。
        d.draft.scale = d.start.scale;
        d.draft.scaleX = (d.handle === "e" || d.handle === "w")
          ? Math.max(0.001, Math.min(10, d.start.scaleX * kx)) : d.start.scaleX;
        d.draft.scaleY = (d.handle === "n" || d.handle === "s")
          ? Math.max(0.001, Math.min(10, d.start.scaleY * ky)) : d.start.scaleY;
      }
      // 预览用的有效总缩放仍 = scale×scale_x / scale×scale_y（与后端一致）
      d.draft.sx = d.draft.scale * d.draft.scaleX;
      d.draft.sy = d.draft.scale * d.draft.scaleY;
    }
    draw();
  });
  viewport.addEventListener("pointerup", (e) => { if (state.drag && e.pointerId === state.drag.pointerId) finish(true); });
  viewport.addEventListener("pointercancel", () => finish(false));
  viewport.addEventListener("lostpointercapture", () => finish(true));
  viewport.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });

  fitBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  fitBtn.title = "复位前景变换：H_Transform 平移/缩放归零，H_CornerPin 四角跟随源角";
  fitBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (foregroundKind(node) === "cornerpin") writeCornerPin(transformNode(), cpResetWidgets());
    else writeTransform(transformNode(), { tx: 0, ty: 0, scale: 1, scaleX: 1, scaleY: 1, rotate: 0 });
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
