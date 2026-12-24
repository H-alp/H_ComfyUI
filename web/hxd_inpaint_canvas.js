// HXD 局部重绘裁剪画板（节点内嵌）—— InpaintCrop 节点的蒙版改造版。
// 自研：不依赖任何外部插件、不新增后端路由。旧弹窗 hxd_inpaint_editor.js 已删除。
// 保持节点注册名 InpaintCrop 与 hxd_mask_path widget 契约不变，旧工作流无需重建；
// 图源只被动接收（节点执行时后端按 id 存固定名源图 + LoadImage 直连），自动路径绝不重跑上游；
// 手动「重新加载」走局部执行（只跑本画板所在链，非全局 run）；
// 蒙版停笔后防抖覆盖写入 input/MaskTemp/hxd_mask_<节点id>.png。
//
// 蒙版状态是前端画布本身的：透明底 + 白色笔迹，多笔叠加，只有「清除」才清空。
// 保存只是把当前画布同步到磁盘的固定文件（overwrite），不重建画布、不重置视图，
// 因此不会出现「画一笔存一个文件然后清空再画」的循环。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
  resolvePanelSource, watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261224c";

const NODE_TYPE = "InpaintCrop";
const W = "hxd_inpaint_canvas";
// 独立 widget TYPE，不能与 name 相同、也不能撞已注册的 Vue 组件名，否则
// Nodes 2.0 会用那个组件替掉 DOM，导致图能画出来但整块画板收不到指针事件。
const WTYPE = "hxd_inpaint_canvas_ui";
const WIDGET_NAME = "hxd_mask_path";
const SUBMIT_DELAY = 700;
// 用户指定：蒙版缓存固定放 input/MaskTemp，不再散落到 temp 根。
const MASK_SUBFOLDER = "MaskTemp";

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
function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

/* ---- 图源（与 CropCanvas 同构） ---- */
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
    // 不订阅 onExecuted：任何执行都会广播 executed，据此 refresh(true) 会反复 POST
    // /prompt 提交局部预览并写 temp 图，形成「执行→预览→再执行」自激风暴。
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
/* ---- 裁切框几何 ----
   1:1 镜像 nodes/helpers/inpaint_geom.py 的 compute_region（参考 Pixaroma
   js/inpaint_crop/geometry.mjs）。bbox 只在蒙版变化时扫描一次；参数
   （context_px / mask_grow / target / multiple / size_mode / softness）
   变化只重算 region，不重扫像素。绘制与后端实际裁剪保持同一套取整规则
   （Python round 是 half-to-even，不能用 Math.round）。 */
const GEO_DEFAULTS = {
  size_mode: "keep", target: 1024, target_w: 1024, target_h: 1024,
  multiple: 8, context_px: 24, context_pct: 10, mask_grow: 4, mask_blur: 4,
  blend: 16, min_size: 256, max_size: 2048, allow_upscale: true,
  // 四边独立上下文子参数：-1 = 跟随 context_px（默认等比例外扩）
  ctx_top: -1, ctx_bottom: -1, ctx_left: -1, ctx_right: -1,
};
/** 单边有效上下文：<0 跟随全局 context_px，>=0 用本边值；都与 blend 取 max。
    1:1 镜像 nodes/helpers/inpaint_geom.py::resolve_side_context。可离线测试。 */
export function resolveSideContext(globalPx, sidePx, blend) {
  const base = Number(sidePx) < 0 ? Number(globalPx) : Number(sidePx);
  return Math.max(Math.round(base), Math.round(blend));
}

/* ---- widget 顺序迁移 ----
   required 段把 size_mode/target/multiple 从 index 1..3 挪到末尾 7..9。
   LiteGraph 加载旧工作流时按「当前顺序」把 widgets_values 写进 widget.value，
   于是旧值错位：widget[1]=context_px 收到字符串 size_mode。
   检测信号：widget[1]（当前应为 context_px，数字）若为 size_mode 枚举字符串，
   即判定为旧工作流，把 required 前 10 项按旧→新映射重排。
   纯函数，可离线测试（test_inpaint_widget_order.mjs）。 */
export const OLD_REQ_ORDER = ["image", "size_mode", "target", "multiple", "context_px",
  "mask_grow", "mask_blur", "softness", "blend_mode", "invert_mask"];
export const NEW_REQ_ORDER = ["image", "context_px", "mask_grow", "mask_blur", "softness",
  "blend_mode", "invert_mask", "size_mode", "target", "multiple"];
// 新顺序第 i 项的值，来自旧顺序的第 map[i] 项；image 是输入口不占 widget，
// 但 LiteGraph 的 widgets_values 只含 widget（不含 image），故映射按「无 image」处理。
// 旧 widget 值序: [size_mode,target,multiple,context_px,mask_grow,mask_blur,softness,blend_mode,invert_mask]
// 新 widget 值序: [context_px,mask_grow,mask_blur,softness,blend_mode,invert_mask,size_mode,target,multiple]
const WIDGET_REORDER = [3, 4, 5, 6, 7, 8, 0, 1, 2];
const SIZE_MODE_ENUM = ["保持比例(长边)", "强制尺寸(方形)", "自由(仅取整)"];
/**
 * @param {Array} values 当前（按新顺序）读到的 widget 值数组
 * @returns {{changed:boolean, values:Array}} changed=true 表示已迁移
 */
export function migrateLegacyWidgetsValues(values) {
  if (!Array.isArray(values)) return { changed: false, values };
  // 旧工作流：当前 index 0（context_px）落在了 size_mode 字符串上
  if (!SIZE_MODE_ENUM.includes(values[0])) return { changed: false, values };
  // index 9 当前为 multiple，旧工作流此处是 invert_mask（布尔）—— 长度需 >= 9
  if (values.length < 9) return { changed: false, values };
  const out = values.slice();
  for (let i = 0; i < WIDGET_REORDER.length; i++) {
    out[i] = values[WIDGET_REORDER[i]];
  }
  return { changed: true, values: out };
}
/* ---- 视口拖动调上下文 ----
   裁切区域框（蓝虚线四角把手）可直接用鼠标拖动四边改对应 ctx_* 像素，
   不必再点「上下文 ▾」用上下箭头。命中/光标/数值都是纯函数，可离线测试。
   注意：这是「拖动外框手柄 → 改上下文」，与画笔绘制互斥（命中外框时不落笔）。 */
/** 命中裁切框手柄：返回 'l'/'r'/'t'/'b'/四角组合 或 null。
    px,py 为 stage 坐标；rx,ry,rw,rh 为框在 stage 的坐标；tol 命中容差像素。 */
export function hitCtxHandle(px, py, rx, ry, rw, rh, tol = 8) {
  const x0 = rx, y0 = ry, x1 = rx + rw, y1 = ry + rh;
  const nearL = Math.abs(px - x0) <= tol, nearR = Math.abs(px - x1) <= tol;
  const nearT = Math.abs(py - y0) <= tol, nearB = Math.abs(py - y1) <= tol;
  // 边(line)：命中该边且投影落在框范围（含容差）内
  const inX = px >= x0 - tol && px <= x1 + tol;
  const inY = py >= y0 - tol && py <= y1 + tol;
  const vert = (nearL || nearR) && inY;
  const horz = (nearT || nearB) && inX;
  if (!vert && !horz) return null;
  const h = [];
  if (nearL && inY) h.push("l"); else if (nearR && inY) h.push("r");
  if (nearT && inX) h.push("t"); else if (nearB && inX) h.push("b");
  return h.length ? h.join("") : null;
}
/** 手柄 → CSS 光标（左右箭头 / 上下箭头 / 对角箭头）。 */
export function ctxHandleCursor(handle) {
  if (!handle) return "crosshair";
  if (handle === "l" || handle === "r") return "ew-resize";
  if (handle === "t" || handle === "b") return "ns-resize";
  // hitCtxHandle 返回顺序：先横(l/r)后纵(t/b)，故角是 lt/rt/lb/rb
  if (handle === "lt" || handle === "rb") return "nwse-resize";
  if (handle === "rt" || handle === "lb") return "nesw-resize";
  return "crosshair";
}
/** 拖手柄后某边的 ctx 新值（像素，源图坐标）。
    base 为该边当前有效 ctx（>=0），delta 为源图坐标位移；
    「左/上」边向外拖（delta<0）增大 ctx，「右/下」边向外拖（delta>0）增大 ctx。
    结果 clamp 到 >=0（0 表示无额外上下文；-1 的「跟随全局」由调用方按需保留）。 */
export function ctxDragValue(base, delta, handle) {
  if (!handle) return base;
  const out = String(handle).includes("l") || String(handle).includes("t")
    ? base - delta : base + delta;
  return Math.max(0, Math.round(out));
}
/** Shift + 左键水平拖动调笔刷：向左缩小、向右放大，夹到 [2,160] 整数。 */
export function brushSizeFromShiftDrag(base, deltaX, min = 2, max = 160) {
  const start = Number(base);
  const b = Number.isFinite(start) ? start : 28;
  const d = Number(deltaX) || 0;
  return Math.max(min, Math.min(max, Math.round(b + d)));
}
const SIZE_MODE_LABELS = {
  "保持比例(长边)": "keep", "强制尺寸(方形)": "force", "自由(仅取整)": "free",
};
function roundHalfEven(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}
function roundMult(v, m) {
  m = Math.max(1, Math.round(m));
  return Math.max(m, roundHalfEven(v / m) * m);
}
function clampi(v, lo, hi) { return Math.max(lo, Math.min(hi, roundHalfEven(v))); }
function computeRegion(bbox, W, H, params) {
  const p = { ...GEO_DEFAULTS, ...(params || {}) };
  W = Math.round(W); H = Math.round(H);
  let x0, y0, x1, y1;
  if (!bbox) { x0 = 0; y0 = 0; x1 = W; y1 = H; } else { [x0, y0, x1, y1] = bbox; }
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  // 四边各自上下文（<0 跟随全局 context_px，>=0 独立值，均与 blend 取 max），
  // 再叠加 bbox 的 10% 百分比余量。全 -1 时与旧对称公式逐位一致。
  const ctxL = resolveSideContext(p.context_px, p.ctx_left, p.blend || 0);
  const ctxR = resolveSideContext(p.context_px, p.ctx_right, p.blend || 0);
  const ctxT = resolveSideContext(p.context_px, p.ctx_top, p.blend || 0);
  const ctxB = resolveSideContext(p.context_px, p.ctx_bottom, p.blend || 0);
  let rw = bw + ctxL + ctxR + bw * p.context_pct / 100;
  let rh = bh + ctxT + ctxB + bh * p.context_pct / 100;
  const mult = p.multiple, mode = p.size_mode;
  let tw = 0, th = 0;
  if (mode === "force") {
    tw = Math.max(mult, roundMult(p.target_w, mult));
    th = Math.max(mult, roundMult(p.target_h, mult));
    const ta = tw / th;
    if (rw / rh < ta) rw = rh * ta; else rh = rw / ta;
  }
  let rw_i = Math.max(1, Math.min(roundHalfEven(rw), W));
  let rh_i = Math.max(1, Math.min(roundHalfEven(rh), H));
  if (mode === "force") {
    const aspect = tw / th;
    if (rw_i > rh_i * aspect) rw_i = Math.max(1, roundHalfEven(rh_i * aspect));
    else rh_i = Math.max(1, roundHalfEven(rw_i / aspect));
  }
  // 按 (右-左)/2、(下-上)/2 平移，让每边拿到自己的上下文；全相等时平移为 0。
  const rx = clampi(cx - rw_i / 2 + (ctxR - ctxL) / 2, 0, W - rw_i);
  const ry = clampi(cy - rh_i / 2 + (ctxB - ctxT) / 2, 0, H - rh_i);
  let out_w, out_h;
  if (mode === "force") {
    out_w = tw; out_h = th;
  } else if (mode === "free") {
    let ow = rw_i, oh = rh_i;
    const big = Math.max(ow, oh);
    if (big > p.max_size) { const k = p.max_size / big; ow *= k; oh *= k; }
    out_w = roundMult(ow, mult); out_h = roundMult(oh, mult);
  } else {
    const long = Math.max(rw_i, rh_i);
    let s = long > 0 ? p.target / long : 1;
    if (!p.allow_upscale) s = Math.min(s, 1);
    let ow = rw_i * s, oh = rh_i * s;
    const small = Math.min(ow, oh);
    if (small < p.min_size) { const k = p.min_size / small; ow *= k; oh *= k; }
    const big = Math.max(ow, oh);
    if (big > p.max_size) { const k = p.max_size / big; ow *= k; oh *= k; }
    out_w = roundMult(ow, mult); out_h = roundMult(oh, mult);
  }
  out_w = Math.max(mult, Math.round(out_w));
  out_h = Math.max(mult, Math.round(out_h));
  return { rx, ry, rw: rw_i, rh: rh_i, out_w, out_h };
}
function maskBBoxFromAlpha(data, w, h, thresh = 127) {
  let x0 = w, y0 = h, x1 = 0, y1 = 0, found = false;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (data[row + x * 4 + 3] > thresh) {
        found = true;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return found ? [x0, y0, x1 + 1, y1 + 1] : null;
}
function growBBox(bbox, px, W, H) {
  if (!bbox) return null;
  return [Math.max(0, bbox[0] - px), Math.max(0, bbox[1] - px),
    Math.min(W, bbox[2] + px), Math.min(H, bbox[3] + px)];
}
function cropParams(node) {
  const get = (name, fallback) => node.widgets?.find((item) => item.name === name)?.value ?? fallback;
  const num = (name, fallback) => {
    const v = Number(get(name, fallback));
    return Number.isFinite(v) ? v : fallback;
  };
  const target = Math.max(1, Math.round(num("target", 1024)));
  return {
    size_mode: SIZE_MODE_LABELS[String(get("size_mode", "保持比例(长边)"))] || "keep",
    target, target_w: target, target_h: target,
    multiple: Math.max(1, Math.round(num("multiple", 8))),
    context_px: Math.max(0, Math.round(num("context_px", 24))),
    ctx_top: Math.round(num("ctx_top", -1)),
    ctx_bottom: Math.round(num("ctx_bottom", -1)),
    ctx_left: Math.round(num("ctx_left", -1)),
    ctx_right: Math.round(num("ctx_right", -1)),
    mask_grow: Math.max(0, Math.round(num("mask_grow", 4))),
    blend: Math.max(0, Math.min(150, Math.round(num("softness", 16)))),
  };
}

/* ---- 样式 ----
   不注入 .lg-node-widgets 的 grid-template-rows：Nodes 2.0 下 root 挂在覆盖层、
   closest() 取不到该容器，变量从未赋值 → var() 失效 → Vue 网格行高崩坏，
   渲染窗口被裁、往下拉只拉开按钮间距。改用 Pixaroma 验证过的 fill 方案。 */
const CSS = `
/* root 只填 ComfyUI 给的 widget 行，布局放 inner：ComfyUI 会接管 root 的 display。 */
.hxd-inpaint-canvas{position:relative;flex:1 1 0;min-height:0;box-sizing:border-box;pointer-events:auto;}
.hxd-inpaint-inner{position:absolute;inset:0;display:flex;flex-direction:column;gap:4px;
  padding:4px 6px 6px;box-sizing:border-box;overflow:hidden;font-family:system-ui,sans-serif;color:#ddd;pointer-events:auto;}
.hxd-ipc-bar{display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:3px 0;flex:0 0 auto;}
.hxd-ipc-bar button{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:3px;
  padding:2px 6px;font:10px system-ui,sans-serif;line-height:normal;cursor:pointer;box-sizing:border-box;}
.hxd-ipc-bar button:hover{background:#3b414b;}
.hxd-ipc-bar button.on{border-color:var(--primary);color:var(--primary);
  background:color-mix(in srgb,var(--primary) 12%,transparent);}
.hxd-ipc-bar input[type=range]{width:76px;accent-color:var(--primary);}
.hxd-ipc-sep{width:1px;height:14px;background:#59616d;margin:0 2px;}
.hxd-ipc-status{margin-left:auto;font-size:10px;color:#aaa;white-space:nowrap;}
/* 上下文像素四边折叠面板：按钮在 bar，展开后 4 个输入框并排，收起时整块不占高。 */
.hxd-ipc-ctxbtn{border-color:#59616d;}
.hxd-ipc-ctxbtn.on{border-color:var(--primary);color:var(--primary);
  background:color-mix(in srgb,var(--primary) 12%,transparent);}
.hxd-ipc-ctxpanel{display:none;gap:4px;align-items:center;flex-wrap:wrap;flex:0 0 auto;
  padding:3px 4px;box-sizing:border-box;border:1px solid #59616d;border-radius:4px;background:#262b32;}
.hxd-ipc-ctxpanel.open{display:flex;}
.hxd-ipc-ctxpanel label{font-size:10px;color:#bbb;display:flex;align-items:center;gap:2px;}
.hxd-ipc-ctxpanel input{width:48px;background:#1c2026;color:#ddd;border:1px solid #59616d;
  border-radius:3px;padding:1px 3px;font:10px system-ui,sans-serif;box-sizing:border-box;}
.hxd-ipc-ctxhint{font-size:9px;color:#8a9099;flex-basis:100%;}
.hxd-ipc-viewport{position:relative;flex:1 1 0px;width:100%;min-height:220px;box-sizing:border-box;
  overflow:hidden;background:#20242b;border:1px solid #59616d;border-radius:4px;touch-action:none;cursor:crosshair;}
/* canvas 是视口最上层元素：若这里写死 cursor:crosshair，会盖掉父级 viewport
   的内联光标（resize 箭头永远出不来）。继承父级，JS 同时显式写两层。 */
.hxd-ipc-viewport canvas{position:absolute;inset:0;width:100%;height:100%;cursor:inherit;}
`;
function injectCSS() {
  if (document.getElementById("hxd-inpaint-canvas-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-inpaint-canvas-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---- 主创建函数 ---- */
function createPreview(node) {
  if (node[W]) return node[W];
  const widget = node.widgets?.find((item) => item.name === WIDGET_NAME);
  const root = document.createElement("div");
  root.className = "hxd-inpaint-canvas";
  const inner = document.createElement("div"); inner.className = "hxd-inpaint-inner";
  root.append(inner);
  const bar = document.createElement("div"); bar.className = "hxd-ipc-bar";
  const viewport = document.createElement("div"); viewport.className = "hxd-ipc-viewport";
  const canvas = document.createElement("canvas"); viewport.append(canvas);
  inner.append(bar, viewport);

  function button(label, title) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.title = title; return b;
  }
  const paintBtn = button("画笔", "左键绘制蒙版"); paintBtn.dataset.tool = "paint";
  const eraseBtn = button("橡皮", "右键也可临时擦除"); eraseBtn.dataset.tool = "erase";
  const brushLabel = document.createElement("span"); brushLabel.textContent = "笔刷";
  const brush = document.createElement("input"); brush.type = "range"; brush.min = "2"; brush.max = "160"; brush.value = "28";
  brush.title = "Shift + 左键在画布上左右拖动可直接调笔刷大小";
  const brushSize = document.createElement("span"); brushSize.textContent = "28"; brushSize.style.fontSize = "10px";
  const zout = button("−", "缩小"); const fit = button("适应", "复位缩放"); const zin = button("+", "放大");
  const clear = button("清除", "清空蒙版"); const invert = button("反相", "黑白反转"); const fallback = button("回退上游", "清空路径，使用上游 MASK");
  const reload = button("重新加载", "仅局部重跑画板所在链，让当前蒙版与参数生效并刷新图像");
  bar.append(paintBtn, eraseBtn, Object.assign(document.createElement("span"), { className: "hxd-ipc-sep" }),
    brushLabel, brush, brushSize, Object.assign(document.createElement("span"), { className: "hxd-ipc-sep" }),
    zout, fit, zin, clear, invert, fallback, reload);
  const status = document.createElement("span"); status.className = "hxd-ipc-status"; bar.append(status);

  // --- 上下文像素四边折叠面板 ---
  // 后端 InpaintCrop 的 ctx_top/bottom/left/right 四个 INT widget（-1=跟随全局），
  // 默认折叠隐藏（widget.hidden），在此用 DOM 折叠按钮展开四个输入框写回它们。
  const CTX_NAMES = ["ctx_top", "ctx_bottom", "ctx_left", "ctx_right"];
  const CTX_LABELS = { ctx_top: "上", ctx_bottom: "下", ctx_left: "左", ctx_right: "右" };
  const ctxWidgets = {};
  for (const n of CTX_NAMES) {
    const w = node.widgets?.find((item) => item.name === n);
    if (w) { ctxWidgets[n] = w; w.hidden = true; }
  }
  const ctxBtn = button("上下文 ▸", "展开/收起四边上下文像素（默认四边等扩）");
  ctxBtn.classList.add("hxd-ipc-ctxbtn");
  const ctxPanel = document.createElement("div"); ctxPanel.className = "hxd-ipc-ctxpanel";
  const ctxInputs = {};
  for (const n of CTX_NAMES) {
    const label = document.createElement("label");
    label.append(document.createTextNode(CTX_LABELS[n]));
    const input = document.createElement("input");
    input.type = "number"; input.min = "-1"; input.max = "1024"; input.step = "1";
    const w = ctxWidgets[n];
    input.value = String(w?.value ?? -1);
    input.title = "-1 = 跟随全局上下文像素；>=0 = 本边独立像素";
    input.addEventListener("pointerdown", (e) => e.stopPropagation());
    input.addEventListener("click", (e) => e.stopPropagation());
    const commit = () => {
      let v = Number(input.value);
      if (!Number.isFinite(v)) v = -1;
      v = Math.max(-1, Math.min(1024, Math.round(v)));
      input.value = String(v);
      if (w) setWidgetValue(w, node, v);
      node.setDirtyCanvas?.(true, true);
      draw();
    };
    input.addEventListener("change", commit);
    ctxInputs[n] = input;
    label.append(input); ctxPanel.append(label);
  }
  const ctxHint = document.createElement("span");
  ctxHint.className = "hxd-ipc-status";
  ctxHint.textContent = "-1 = 跟随全局（四边等扩）";
  ctxPanel.append(ctxHint);
  // 展开按钮放在 status 之前，面板插在 bar 与 viewport 之间。
  bar.insertBefore(ctxBtn, status);
  inner.insertBefore(ctxPanel, viewport);
  let ctxExpanded = false;
  const setCtxExpanded = (on) => {
    ctxExpanded = on;
    ctxPanel.style.display = on ? "flex" : "none";
    ctxBtn.textContent = on ? "上下文 ▾" : "上下文 ▸";
    ctxBtn.classList.toggle("on", on);
    if (on) syncCtxInputs();          // 工作流 configure 可能晚于创建：展开时按当前 widget 值刷新
    node._widgetSlotsDirty = true;   // hidden 不变，但保险触发一次重排
    node.setDirtyCanvas?.(true, true);
  };
  setCtxExpanded(false);
  ctxBtn.addEventListener("click", (e) => { e.stopPropagation(); setCtxExpanded(!ctxExpanded); });
  // 工作流加载后 widget 值由 configure 回填：每次展开时刷新输入框。
  function syncCtxInputs() {
    for (const n of CTX_NAMES) {
      const w = ctxWidgets[n], input = ctxInputs[n];
      if (w && input) input.value = String(Math.round(Number(w.value ?? -1)));
    }
  }

  // 高度下限要容得下 bar(加了"上下文"按钮，可能两行 ~50) + 展开的 ctx 面板(~34)
  // + viewport(min 220) + gap/padding(~30) ≈ 334，太小会让 viewport 撑破 inner 被裁
  // （Nodes 2.0 下最明显）。收起时 viewport 只是更高（flex:1），不浪费空白。
  const domWidget = node.addDOMWidget(W, WTYPE, root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 340,
  });
  domWidget.serialize = false;
  // 固定 computeLayoutSize + canvasOnly live getter，不硬编码 surfaces。
  domWidget.computeLayoutSize = () => ({ minHeight: 340, minWidth: 1 });
  try {
    Object.defineProperty(domWidget.options, "canvasOnly", {
      configurable: true, enumerable: true,
      get() { return !window.LiteGraph?.vueNodesMode; },
    });
  } catch (_) { domWidget.options.canvasOnly = !window.LiteGraph?.vueNodesMode; }
  // DomWidget.vue 用 computedDisabled 决定整块 DOM 的 pointer-events。1.59 每帧
  // 写入 (widget.disabled || connected)，为 true 则整块画板变 pointer-events:none
  // —— 图能显示但按钮/画板都点不动。Pixaroma keepRowWhenWired 同款 getter 覆盖。
  try {
    Object.defineProperty(domWidget, "computedDisabled", {
      configurable: true, enumerable: false,
      get() { return false; }, set() {},
    });
  } catch (_) { domWidget.computedDisabled = false; }

  const state = {
    root, viewport, canvas, widget: domWidget, bar, status, maskWidget: widget,
    img: null, iw: 0, ih: 0, zoom: 1, panX: 0, panY: 0,
    brush: 28, tool: "paint", hover: null, hoverHandle: null, drawing: false, panning: false,
    space: false, shift: false, inside: false, last: null, lastPan: null,
    brushDrag: null, lastStage: null,
    maskCanvas: null, mctx: null, tintCanvas: null, tctx: null, dirtyTint: true,
    hasDrawn: false, // 只有真正涂过才显示红色；加载旧文件也会置 true
    disposed: false, loaderKey: "", upstreamPreviewUrl: null, submitting: false,
    view: { scale: 1, ox: 0, oy: 0 },
    bbox: null, region: null, guideKey: "", accent: systemAccent(),
    ctxDrag: null, // 拖动裁切框手柄改上下文：{handle, startSrc, baseCtx, widget}
    ctxPanel: { panel: ctxPanel, inputs: ctxInputs, sync: syncCtxInputs },
  };
  node[W] = state;
  const ctx = canvas.getContext("2d");

  function makeLayers() {
    state.maskCanvas = document.createElement("canvas");
    state.maskCanvas.width = state.iw; state.maskCanvas.height = state.ih;
    state.mctx = state.maskCanvas.getContext("2d", { willReadFrequently: true });
    // 透明底！黑色不透明会让 source-in 把整张图染红（旧版「默认全红」的根因）。
    // 现在只有画过的地方 alpha>0，红色只出现在笔迹上。
    state.mctx.clearRect(0, 0, state.iw, state.ih);
    state.tintCanvas = document.createElement("canvas");
    state.tintCanvas.width = state.iw; state.tintCanvas.height = state.ih;
    state.tctx = state.tintCanvas.getContext("2d");
    state.dirtyTint = true;
  }
  function updateTint() {
    const t = state.tctx;
    if (!t || !state.maskCanvas) return;
    t.clearRect(0, 0, state.iw, state.ih);
    t.globalCompositeOperation = "source-over"; t.drawImage(state.maskCanvas, 0, 0);
    t.globalCompositeOperation = "source-in"; t.fillStyle = "rgba(255,64,64,0.92)"; t.fillRect(0, 0, state.iw, state.ih);
    t.globalCompositeOperation = "source-over";
  }
  // forceScan = true 时重扫蒙版像素（停笔/清除/反相/换图才做，全图扫描较贵）；
  // 参数变化只重算 region，跟随 context_px 等 widget 实时更新。
  function syncCropGuides(forceScan = false) {
    if (!state.img || !state.maskCanvas || !state.mctx) {
      state.bbox = null; state.region = null; state.guideKey = ""; return;
    }
    if (forceScan) {
      const data = state.mctx.getImageData(0, 0, state.iw, state.ih);
      state.bbox = maskBBoxFromAlpha(data.data, state.iw, state.ih);
    }
    const params = cropParams(node);
    const key = JSON.stringify(params) + "|" + (state.bbox ? state.bbox.join(",") : "-");
    if (key !== state.guideKey) {
      state.guideKey = key;
      state.region = computeRegion(growBBox(state.bbox, params.mask_grow, state.iw, state.ih),
        state.iw, state.ih, params);
    }
  }
  function draw() {
    if (state.disposed) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    if (!state.img) {
      ctx.fillStyle = "#888"; ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("连接图像后自动显示并涂蒙版", cw / 2, ch / 2);
      status.textContent = "源：等待上游图像"; return;
    }
    syncCropGuides();
    const base = Math.min(cw / state.iw, ch / state.ih), scale = base * state.zoom;
    const ox = (cw - state.iw * scale) / 2 + state.panX, oy = (ch - state.ih * scale) / 2 + state.panY;
    state.view.scale = scale; state.view.ox = ox; state.view.oy = oy;
    ctx.drawImage(state.img, ox, oy, state.iw * scale, state.ih * scale);
    if (state.dirtyTint) { updateTint(); state.dirtyTint = false; }
    ctx.save(); ctx.globalAlpha = 0.62; ctx.drawImage(state.tintCanvas, ox, oy, state.iw * scale, state.ih * scale); ctx.restore();

    // 裁切框标线：白色细虚线 = 蒙版紧致 bbox；系统蓝粗虚线 + 四角把手 =
    // 按 context_px / softness / mask_grow 等参数算出的实际裁切区域，
    // 标签为后端输出尺寸（宽 × 高），与 InpaintCrop 真正裁剪的矩形一致。
    if (state.bbox) {
      const [x0, y0, x1, y1] = state.bbox;
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,0.55)"; ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(ox + x0 * scale + 0.5, oy + y0 * scale + 0.5,
        (x1 - x0) * scale, (y1 - y0) * scale);
      ctx.restore();
    }
    if (state.region) {
      const r = state.region;
      const rx = ox + r.rx * scale, ry = oy + r.ry * scale;
      const rw = r.rw * scale, rh = r.rh * scale;
      ctx.save();
      ctx.strokeStyle = state.accent; ctx.lineWidth = 2; ctx.setLineDash([7, 5]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
      ctx.fillStyle = state.accent;
      for (const [hx, hy] of [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]]) {
        ctx.fillRect(hx - 4, hy - 4, 8, 8);
      }
      const label = `${r.out_w} × ${r.out_h}`;
      ctx.font = "bold 12px system-ui, sans-serif";
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      const tw = ctx.measureText(label).width + 12;
      const by = Math.max(10, ry - 11);
      ctx.fillStyle = state.accent;
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(rx, by - 9, tw, 18, 3); ctx.fill(); }
      else ctx.fillRect(rx, by - 9, tw, 18);
      ctx.fillStyle = "#fff"; ctx.fillText(label, rx + 6, by);
      ctx.restore();
    }
    // 命中裁切把手（或正在拖把手）时不画笔刷圈：否则看上去光标仍是画笔圆形，
    // 掩盖了 resize 箭头，也容易误以为拖的是蒙版。
    if (state.hover && !state.hoverHandle && !state.ctxDrag) {
      ctx.beginPath(); ctx.arc(ox + state.hover.sx * scale, oy + state.hover.sy * scale,
        Math.max(2, state.brush), 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,.85)"; ctx.lineWidth = 1; ctx.stroke();
    }
    status.textContent = `${Math.round(state.zoom * 100)}% · 笔刷 ${state.brush}px（源图约 ${Math.max(1, Math.round(state.brush / scale))}px）`;
  }
  function fitCanvas() {
    canvas.width = Math.max(1, viewport.clientWidth); canvas.height = Math.max(1, viewport.clientHeight);
    draw();
  }
  function maskFileName() { return `hxd_mask_${node.id}.png`; }
  function maskWidgetValue() { return `${MASK_SUBFOLDER}/${maskFileName()}`; }
  function loadExistingMask() {
    const raw = state.maskWidget?.value;
    if (typeof raw !== "string" || !raw || !state.maskCanvas || state.hasDrawn) return;
    // 兼容两种写法：MaskTemp/xxx.png（新）与裸文件名（旧 temp 根目录）。
    const name = String(raw).split(/[\\/]/).pop();
    const url = raw === name ? imageUrl(name, "temp", "") : imageUrl(name, "input", MASK_SUBFOLDER);
    const img = new Image();
    img.onload = () => {
      // 异步回来时用户可能已经落笔了，绝不覆盖他的笔迹。
      if (state.disposed || !state.mctx || state.hasDrawn) return;
      // 黑白 mask 统一转成「白色 + 亮度作 alpha」，和透明底画布语义一致；
      // 旧版黑底不透明 PNG 因此不会再把整张图染红。
      const tmp = document.createElement("canvas");
      tmp.width = state.iw; tmp.height = state.ih;
      const tc = tmp.getContext("2d", { willReadFrequently: true });
      tc.drawImage(img, 0, 0, state.iw, state.ih);
      const data = tc.getImageData(0, 0, state.iw, state.ih);
      const d = data.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        d[i] = d[i + 1] = d[i + 2] = 255;
        d[i + 3] = Math.round(lum);
      }
      state.mctx.clearRect(0, 0, state.iw, state.ih);
      state.mctx.putImageData(data, 0, 0);
      state.hasDrawn = true; state.dirtyTint = true;
      syncCropGuides(true); draw();
    };
    img.onerror = () => { /* 文件被清掉就当作没有蒙版，不影响继续绘制 */ };
    img.src = url;
  }
  function setImage(img) {
    const sameSize = !!state.img && state.iw === img.naturalWidth && state.ih === img.naturalHeight;
    state.img = img; state.iw = img.naturalWidth; state.ih = img.naturalHeight;
    if (!sameSize) {
      // 只有图尺寸真的变了才重建蒙版；上游刷新同一张图时保留用户已画的笔迹。
      makeLayers(); state.hasDrawn = false;
      state.zoom = 1; state.panX = state.panY = 0;
      state.bbox = null; state.region = null; state.guideKey = "";
    }
    state.hover = null;
    syncCropGuides(true);
    fitCanvas();
    if (!sameSize) loadExistingMask();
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

  /* ---- 蒙版同步（固定文件覆盖；只同步磁盘，前端画布绝不重置） ---- */
  function scheduleSubmit() {
    clearTimeout(state.submitTimer);
    // 停笔才重扫 bbox（全图 getImageData 较贵），框随本次笔迹更新。
    syncCropGuides(true); draw();
    status.textContent = "蒙版绘制中…";
    state.submitTimer = setTimeout(() => { void submit(); }, SUBMIT_DELAY);
  }
  async function submit() {
    if (state.disposed || !state.img || !state.maskCanvas || state.submitting) return;
    state.submitting = true;
    try {
      // 导出标准黑白 mask：黑底 + 白色笔迹。透明画布直接存会让部分查看器
      // 看起来「全黑」，合成黑底后与后端 convert("L") 语义完全一致。
      const exp = document.createElement("canvas");
      exp.width = state.iw; exp.height = state.ih;
      const ec = exp.getContext("2d");
      ec.fillStyle = "#000"; ec.fillRect(0, 0, state.iw, state.ih);
      ec.drawImage(state.maskCanvas, 0, 0);
      const blob = await new Promise((resolve) => {
        if (typeof exp.toBlob === "function") exp.toBlob((b) => resolve(b), "image/png");
        else fetch(exp.toDataURL("image/png")).then((r) => r.blob()).then(resolve);
      });
      if (!blob) throw new Error("mask PNG 生成失败");
      const name = maskFileName();
      const fd = new FormData();
      fd.append("image", blob, name);
      fd.append("type", "input");
      fd.append("subfolder", MASK_SUBFOLDER);
      fd.append("overwrite", "true");
      const resp = await api.fetchApi("/upload/image", { method: "POST", body: fd });
      if (!resp.ok) throw new Error(`上传失败 HTTP ${resp.status}`);
      const data = await resp.json();
      if (!data?.name) throw new Error("上传返回缺少 name");
      // 文件名固定，后续每一笔只是覆盖同一文件；widget 不变就不触发 graph.change，
      // 避免上游刷新把画布重建。后端执行时读磁盘上的最新版本即可。
      const value = maskWidgetValue();
      if (state.maskWidget?.value !== value) {
        setWidgetValue(state.maskWidget, node, value);
        node.setDirtyCanvas?.(true, true);
        try { app.graph?.change?.(); } catch (_) {}
      }
      if (!state.disposed) status.textContent = `蒙版已同步 · input/${MASK_SUBFOLDER}/${name}（继续绘制会叠加）`;
    } catch (error) {
      console.warn("[HXD InpaintCanvas] submit failed", error);
      if (!state.disposed) status.textContent = "蒙版保存失败：" + (error?.message || error);
    } finally { state.submitting = false; }
  }

  /* ---- 交互 ---- */
  function stagePos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
  }
  function srcPos(e) {
    const p = stagePos(e), v = state.view;
    return { sx: (p.x - v.ox) / v.scale, sy: (p.y - v.oy) / v.scale };
  }
  // 裁切 region 的 stage 坐标（与 draw() 里画框同一套 ox/oy/scale）
  function regionStageRect() {
    if (!state.region) return null;
    const r = state.region, v = state.view;
    return { x: v.ox + r.rx * v.scale, y: v.oy + r.ry * v.scale,
             w: r.rw * v.scale, h: r.rh * v.scale };
  }
  // 某边当前有效 ctx 值（像素）：-1 跟随全局时取 context_px，且与 blend 取 max
  function activeCtx(side) {
    const p = cropParams(node);
    const raw = side === "l" ? p.ctx_left : side === "r" ? p.ctx_right
              : side === "t" ? p.ctx_top : p.ctx_bottom;
    return resolveSideContext(p.context_px, raw, p.blend || 0);
  }
  // 把手命中的边 → 对应 ctx widget 名
  const CTX_WIDGET_OF = { l: "ctx_left", r: "ctx_right", t: "ctx_top", b: "ctx_bottom" };
  // 光标必须同时写在 viewport 与 canvas 上：canvas 覆盖整个视口且位于最上层，
  // 只写父级会被 canvas 自身的 cursor 规则吞掉（见 CSS 注释）。
  function applyCursor(handle, e) {
    const cur = ((state.shift && state.inside) || state.brushDrag) ? "ew-resize" : ctxHandleCursor(handle);
    viewport.style.cursor = cur;
    canvas.style.cursor = cur;
    state.hoverHandle = handle || null;
    if (e) state.hover = srcPos(e);
  }
  function setBrush(v) {
    const n = brushSizeFromShiftDrag(v, 0);
    state.brush = n;
    brush.value = String(n);
    brushSize.textContent = String(n);
    draw();
  }
  function paintSegment(a, b, erase) {
    const m = state.mctx;
    if (!m) return;
    m.save();
    // destination-out 把笔迹擦回透明，source-over 叠白色笔迹；
    // 绝不再用不透明黑色去「擦」，那会让 source-in 染红整图。
    m.globalCompositeOperation = erase ? "destination-out" : "source-over";
    m.strokeStyle = "rgba(255,255,255,1)"; m.fillStyle = m.strokeStyle;
    m.lineWidth = Math.max(2, 2 * state.brush / state.view.scale);
    m.lineCap = "round"; m.lineJoin = "round";
    m.beginPath(); m.moveTo(a.sx, a.sy); m.lineTo(b.sx, b.sy); m.stroke();
    if (a.sx === b.sx && a.sy === b.sy) { m.beginPath(); m.arc(b.sx, b.sy, state.brush / state.view.scale, 0, Math.PI * 2); m.fill(); }
    m.restore(); state.dirtyTint = true; state.hasDrawn = true;
  }
  viewport.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (e.button === 1 || (e.button === 0 && state.space)) {
      e.preventDefault(); state.panning = true; state.lastPan = { x: e.clientX, y: e.clientY };
      viewport.setPointerCapture?.(e.pointerId); return;
    }
    // Shift + 左键：按住左右拖动直接调笔刷（左缩小 / 右放大），优先于裁切框把手与绘制。
    if (e.button === 0 && (e.shiftKey || state.shift)) {
      e.preventDefault();
      applyCursor(null, e);
      state.brushDrag = { startX: e.clientX, base: state.brush };
      viewport.setPointerCapture?.(e.pointerId);
      return;
    }
    if (!state.img || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    // 视口拖动调上下文：左键命中裁切框把手 → 进入 ctxDrag，不落笔（与画笔互斥）
    if (e.button === 0 && !state.space) {
      const sp = stagePos(e), rect = regionStageRect();
      const handle = rect ? hitCtxHandle(sp.x, sp.y, rect.x, rect.y, rect.w, rect.h) : null;
      if (handle) {
        const src = srcPos(e);
        applyCursor(handle, e); // 按下即锁定 resize 光标，拖动全程保持
        state.ctxDrag = { handle, startSrc: src, startRect: rect,
          base: { l: activeCtx("l"), r: activeCtx("r"), t: activeCtx("t"), b: activeCtx("b") } };
        viewport.setPointerCapture?.(e.pointerId);
        return;
      }
    }
    const p = srcPos(e), erase = e.button === 2 || state.tool === "erase";
    state.drawing = true; state.last = { sx: p.sx, sy: p.sy, erase };
    paintSegment(p, p, erase); draw();
    viewport.setPointerCapture?.(e.pointerId);
  });
  viewport.addEventListener("pointermove", (e) => {
    e.stopPropagation();
    if (state.panning && state.lastPan) {
      state.panX += e.clientX - state.lastPan.x; state.panY += e.clientY - state.lastPan.y;
      state.lastPan = { x: e.clientX, y: e.clientY }; draw(); return;
    }
    if (state.brushDrag) {
      const d = state.brushDrag;
      setBrush(brushSizeFromShiftDrag(d.base, e.clientX - d.startX));
      return;
    }
    if (!state.img) return;
    const p = srcPos(e); state.hover = p; state.lastStage = stagePos(e);
    // 拖动把手改上下文：位移换算成源图像素，写回对应 ctx_* widget
    if (state.ctxDrag) {
      const d = state.ctxDrag;
      const dx = p.sx - d.startSrc.sx, dy = p.sy - d.startSrc.sy;
      for (const side of ["l", "r", "t", "b"]) {
        if (!d.handle.includes(side)) continue;
        const w = node.widgets?.find((it) => it.name === CTX_WIDGET_OF[side]);
        if (!w) continue;
        const delta = (side === "l" || side === "r") ? dx : dy;
        const val = ctxDragValue(d.base[side], delta, side);
        if (Number(w.value) !== val) {
          setWidgetValue(w, node, val);
          const inp = ctxInputs?.[CTX_WIDGET_OF[side]];
          if (inp) inp.value = String(val);
        }
      }
      draw(); return;
    }
    if (state.drawing && state.last) {
      paintSegment(state.last, p, state.last.erase);
      state.last = { sx: p.sx, sy: p.sy, erase: state.last.erase };
    } else {
      // hover 命中把手 → 箭头光标提示可调尺寸；否则画笔准星。
      // 必须写在 canvas 上：它盖在 viewport 之上，父级光标会被它的 CSS 规则吞掉。
      const sp = stagePos(e), rect = regionStageRect();
      const handle = rect ? hitCtxHandle(sp.x, sp.y, rect.x, rect.y, rect.w, rect.h) : null;
      applyCursor(handle);
    }
    draw();
  });
  const finish = (e) => {
    e?.stopPropagation?.();
    if (state.drawing) { state.drawing = false; state.last = null; scheduleSubmit(); }
    if (state.brushDrag) {
      state.brushDrag = null;
      if (e) {
        const sp = stagePos(e), rect = regionStageRect();
        applyCursor(rect ? hitCtxHandle(sp.x, sp.y, rect.x, rect.y, rect.w, rect.h) : null, e);
      }
      node.setDirtyCanvas?.(true, true);
    }
    if (state.ctxDrag) {
      state.ctxDrag = null;
      // 松手后按当前位置重算光标：仍在把手上保持 resize，离开则回画笔准星。
      if (e) {
        const sp = stagePos(e), rect = regionStageRect();
        applyCursor(rect ? hitCtxHandle(sp.x, sp.y, rect.x, rect.y, rect.w, rect.h) : null, e);
      }
      // ctx widget 已写回；标线随参数实时重算，无需 POST。和「上下文」面板一致。
      node.setDirtyCanvas?.(true, true);
    }
    state.panning = false; state.lastPan = null;
  };
  viewport.addEventListener("pointerup", finish);
  viewport.addEventListener("pointercancel", finish);
  viewport.addEventListener("pointerenter", (e) => {
    state.inside = true; state.shift = !!e.shiftKey; applyCursor(state.hoverHandle);
  });
  viewport.addEventListener("pointerleave", () => {
    if (state.brushDrag) return;
    state.inside = false; state.hover = null; applyCursor(null); draw();
  });
  viewport.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
  viewport.addEventListener("wheel", (e) => {
    if (!state.img) return;
    e.preventDefault(); e.stopPropagation();
    const p = stagePos(e), v = state.view;
    const sx = (p.x - v.ox) / v.scale, sy = (p.y - v.oy) / v.scale;
    state.zoom = Math.max(0.15, Math.min(8, state.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    draw();
    state.panX = p.x - sx * v.scale - (canvas.width - state.iw * v.scale) / 2;
    state.panY = p.y - sy * v.scale - (canvas.height - state.ih * v.scale) / 2;
    draw();
  }, { passive: false });
  const isShift = (e) => e.key === "Shift" || e.code === "ShiftLeft" || e.code === "ShiftRight";
  const onKeyDown = (e) => {
    if (e.code === "Space" && state.inside) { e.preventDefault(); state.space = true; }
    if (isShift(e) && state.inside) { state.shift = true; applyCursor(state.hoverHandle); }
  };
  const onKeyUp = (e) => {
    if (e.code === "Space") state.space = false;
    if (isShift(e)) {
      state.shift = false;
      const rect = regionStageRect(), sp = state.lastStage;
      applyCursor(sp && rect ? hitCtxHandle(sp.x, sp.y, rect.x, rect.y, rect.w, rect.h) : null);
    }
  };
  const onBlur = () => {
    state.shift = false; state.space = false;
    if (!state.brushDrag) applyCursor(state.hoverHandle);
  };
  document.addEventListener("keydown", onKeyDown); document.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);

  /* 动作按钮一律用 click：pointerdown 会被 DOM widget overlay 在 capture 阶段
     拦截/转发给画布，双渲染器下按钮会失灵。pointerdown 只用于阻止拖动节点。 */
  for (const [btn, fn] of [
    ...[paintBtn, eraseBtn].map((b) => [b, () => {
      state.tool = b.dataset.tool;
      paintBtn.classList.toggle("on", state.tool === "paint"); eraseBtn.classList.toggle("on", state.tool === "erase");
    }]),
    [zout, () => { state.zoom = Math.max(0.15, state.zoom / 1.2); draw(); }],
    [zin, () => { state.zoom = Math.min(8, state.zoom * 1.2); draw(); }],
    [fit, () => { state.zoom = 1; state.panX = state.panY = 0; draw(); }],
    [clear, () => {
      if (!state.mctx) return;
      clearTimeout(state.submitTimer);
      state.mctx.clearRect(0, 0, state.iw, state.ih);
      state.hasDrawn = false; state.dirtyTint = true;
      syncCropGuides(true); draw();
      // 清空 = 没有蒙版：widget 置空，执行时回退上游 MASK。
      if (state.maskWidget?.value) {
        setWidgetValue(state.maskWidget, node, "");
        node.setDirtyCanvas?.(true, true);
        try { app.graph?.change?.(); } catch (_) {}
      }
      status.textContent = "已清空蒙版（回退上游 MASK）";
    }],
    [invert, () => {
      if (!state.mctx) return;
      const im = state.mctx.getImageData(0, 0, state.iw, state.ih), d = im.data;
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        d[i] = d[i + 1] = d[i + 2] = 255;
        d[i + 3] = 255 - a;
      }
      state.mctx.putImageData(im, 0, 0);
      state.hasDrawn = true; state.dirtyTint = true; draw(); scheduleSubmit();
    }],
    [fallback, () => {
      clearTimeout(state.submitTimer);
      if (state.maskWidget?.value) {
        setWidgetValue(state.maskWidget, node, "");
        node.setDirtyCanvas?.(true, true);
        try { app.graph?.change?.(); } catch (_) {}
      }
      if (state.mctx) {
        state.mctx.clearRect(0, 0, state.iw, state.ih);
        state.hasDrawn = false; state.dirtyTint = true;
        syncCropGuides(true); draw();
      }
      status.textContent = "已回退上游 MASK";
    }],
    [reload, () => {
      // 与 H_layoutBBox 重新加载一致：重绑 loader 事件 + 清图源缓存，再局部执行。
      patchLoaderEvents(loaderInfo(node)?.node);
      state.upstreamPreviewUrl = null;
      void runWorkflowOnce(state, {
        node,
        beforeRun: async () => { clearTimeout(state.submitTimer); await submit(); },
        afterRun: () => state.refresh?.(),
        status: (msg) => { status.textContent = msg; },
      });
    }],
  ]) {
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
  }
  brush.addEventListener("pointerdown", (e) => e.stopPropagation());
  brush.addEventListener("input", () => setBrush(brush.value));

  paintBtn.classList.add("on");
  // 参数 widget 变化立即重绘标线：draw() 内按参数签名只重算 region，不重扫蒙版像素。
  const GUIDE_WIDGETS = new Set(["size_mode", "target", "multiple", "context_px", "mask_grow", "softness",
    "ctx_top", "ctx_bottom", "ctx_left", "ctx_right"]);
  const guideHooks = [];
  for (const gw of node.widgets || []) {
    if (!GUIDE_WIDGETS.has(gw.name)) continue;
    const orig = gw.callback;
    const wrapped = function () { const r = orig?.apply(this, arguments); draw(); return r; };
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
    state.disposed = true;
    clearTimeout(state.submitTimer); state.unsubscribeLoader?.(); state.unwatchSource?.();
    state.resizeObserver?.disconnect();
    for (const { gw, orig, wrapped } of guideHooks) if (gw.callback === wrapped) gw.callback = orig;
    document.removeEventListener("keydown", onKeyDown); document.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
    root.remove(); canvas.width = canvas.height = 0;
    return originalRemoved?.apply(this, arguments);
  };
  const resizeObserver = new ResizeObserver(() => { if (!state.disposed) fitCanvas(); });
  resizeObserver.observe(viewport); state.resizeObserver = resizeObserver;
  fitCanvas(); scheduleRefresh(state, () => state.refresh());
  return state;
}

/* ---- 注册 ---- */
app.registerExtension({
  name: "HXD.InpaintCanvas",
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
    // 工作流失活恢复：configure 晚于 onNodeCreated，widget 值此刻才写入，
    // 延后一帧把四边子参数值刷进折叠面板输入框（面板默认收起，展开时也会再刷）。
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      // 旧工作流 required 顺序迁移。configure 已把 widgets_values
      // 按「当前顺序」写进 widget.value（旧值错位），这里读前 9 个 required widget
      // 值，检测并迁移后写回。新工作流 index0 是 context_px 数字，不触发。
      try {
        const reqWidgets = (this.widgets || []).slice(0, 9);
        const cur = reqWidgets.map((w) => w.value);
        const mig = migrateLegacyWidgetsValues(cur);
        if (mig.changed) {
          reqWidgets.forEach((w, i) => { w.value = mig.values[i]; });
          console.info("[HXD InpaintCanvas] migrated legacy widget order");
        }
      } catch (e) { console.warn("[HXD InpaintCanvas] widget migrate skipped", e); }
      const result = configured?.apply(this, arguments);
      const st = this[W];
      if (st && !st.disposed) queueMicrotask(() => {
        if (st.disposed) return;
        st.ctxPanel?.sync?.();
        st.guideKey = "";   // 参数值可能已变，下一帧 draw() 重算裁切框
      });
      return result;
    };
    const resized = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function () { const result = resized?.apply(this, arguments); this.setDirtyCanvas?.(true, true); return result; };
  },
});
