// HXD 素描画板（可视化）—— 节点内嵌标注画板。
// 自研：不依赖任何外部插件，不引入 GPL 依赖，零新增后端路由。
// 与旧弹窗版 hxd_sketch_editor.js 并存：本文件只服务 H_Painter 节点。
//
// 复用说明：
//   - 图源只被动接收：节点执行时后端按节点 id 存固定名源图并经 executed 回传；
//     LoadImage/LoadImagePath 直连 URL。自动路径绝不重跑上游；只有用户点「重新加载」
//     才手动提交一次局部执行（只跑画板所在链，非全局 run）。
//   - 标注工具、颜色/线宽、归一化坐标、渲染算法与 hxd_sketch_editor.js 完全一致，
//     hidden SketchState 契约不变，由本文件的 graphToPrompt 钩子注入。
//   - 状态即时写 node.properties.sketchState（无需"保存"按钮，也不用关闭面板）。
import { app } from "../../scripts/app.js";
import { hxdAttachRefineButton } from "./hxd_shared/refine_core.mjs?v=20261227a";
import { api } from "../../scripts/api.js";
import {
  resolvePanelSource, watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261227a";
import {
  BEZIER_TYPES, deriveBezier, sampleBezier, toCurveScreen, fromCurveScreen,
  hitBezierHandle, moveBezierHandle, ensureBezierHandles, parseBezier, transformBezier,
  fillPolygonPath,
} from "./hxd_shared/bezier_path.mjs?v=20261227b";
import {
  rotoFeatherRamp, rotoBBox, hxdRotoDrawCurve, hxdRotoDrawFeather,
  createRotoController,
} from "./hxd_shared/roto_core.mjs?v=20261227b";
import {
  handlesFromPivot, hitGizmoHandle, computeGizmoDrag, drawGizmoHandles,
} from "./hxd_shared/transform_gizmo.mjs?v=20261227a";
import {
  isPanStart, beginPan, panMove, endPan, computeView, wheelZoomAt,
} from "./hxd_shared/canvas_view.mjs?v=20261227a";

const NODE_TYPE = "H_Painter";
const W = "hxd_sketch_canvas";
// 独立的 widget TYPE：不能与 name 相同，也不能撞到任何已注册的 Vue widget
// 组件名，否则 Nodes 2.0 会用那个组件替掉我们的 DOM（Pixaroma 实测：registered
// Vue type would swallow the DOM），表现为图能画出来但整块画板收不到指针事件。
const WTYPE = "hxd_sketch_canvas_ui";
const HIDDEN_INPUT = "SketchState";
// 快速色标：红 蓝 绿 紫 黄 白 黑（顺序即界面顺序）
const COLORS = {
  red: "#ff2b2b", blue: "#2b7bff", green: "#16c35a", purple: "#a046ff",
  yellow: "#ffd21a", white: "#ffffff", black: "#111111",
};
const COLOR_NAMES = Object.keys(COLORS);
// 标注线宽档位（与下方 S/M/L/XL 快速画笔大小共用按钮）
const WIDTHS = { S: 0.003, M: 0.010, L: 0.016, XL: 0.030 };
// 连续线宽：占图长边比例，与后端 STROKE_MIN/STROKE_MAX 对齐
const STROKE_MIN = 0.001, STROKE_MAX = 0.05;
// S/M/L/XL 对应蒙版笔刷像素半径（点档位同时设标注线宽与此处像素大小）
const BRUSH_PRESETS = { S: 8, M: 24, L: 56, XL: 110 };
// 上方工具条：选择/变换 / 框 / 圆 / 自由(=蒙版画笔) / 箭头 / 文字 / 克隆 / 橡皮
const TOOLS = [
  ["select", "✥ 选择"], ["box", "▭ 框"], ["ellipse", "◯ 圆"], ["pen", "✎ 自由"],
  ["arrow", "→ 箭头"], ["text", "T 文字"], ["roto", "✎ Roto"], ["clone", "◈ 克隆"], ["erase", "⌫ 橡皮"],
];
// 走蒙版笔迹的工具：自由(pen)即画笔、克隆(clone)、橡皮(erase)；其余为标注工具。
// 旧工作流里的 pen 标注仍能被 validMark/drawMark/renderList 正常显示与删除。
const MARK_TYPES = ["box", "ellipse", "pen", "arrow", "text", "roto"];
const PAINT_TOOL_IDS = new Set(["pen", "erase", "clone"]);
const MAX_MARKS = 64;
/** Shift + 左键水平拖动调笔刷：向左缩小、向右放大，夹到 [2,120] 整数（与 InpaintCrop 同公式）。 */
export function brushSizeFromShiftDrag(base, deltaX, min = 2, max = 120) {
  const start = Number(base);
  const b = Number.isFinite(start) ? start : BRUSH_PRESETS.M;
  const d = Number(deltaX) || 0;
  return Math.max(min, Math.min(max, Math.round(b + d)));
}
/** Nuke RotoPaint Clone：由 Ctrl/Cmd 拖动会话求「源 − 目标」归一化偏移。
    mode='source'：起点锚定源，指针为目标（Ctrl/Cmd+从源拖到目标）；
    mode='target'：起点锚定目标，指针为源（Ctrl/Cmd+Shift+从目标拖到源）。 */
export function cloneOffsetFromSetting(setting) {
  if (!setting || !setting.anchor || !setting.cursor) return null;
  const a = setting.anchor, c = setting.cursor;
  return setting.mode === "target"
    ? [c[0] - a[0], c[1] - a[1]]
    : [a[0] - c[0], a[1] - c[1]];
}
/** 兼容旧笔迹的 src/origin 与新笔迹的 offset。 */
export function strokeCloneOffset(stroke) {
  if (!stroke) return [0, 0];
  if (Array.isArray(stroke.offset) && stroke.offset.length >= 2) return [stroke.offset[0], stroke.offset[1]];
  if (Array.isArray(stroke.src) && Array.isArray(stroke.origin)) {
    return [stroke.src[0] - stroke.origin[0], stroke.src[1] - stroke.origin[1]];
  }
  return [0, 0];
}
// 蒙版离屏画布上限：超过此尺寸按缩放比绘制（笔迹仍按归一化坐标存，导出的 mask 与目标图同尺寸）
const MASK_EXPORT_MAX = 2048;
// 十六进制 -> {r,g,b}（列表行颜色调节：把任意色吸附回语义色名，保 "red box" 提示词语义）
function hexRgb(hex) {
  const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(String(hex || ""));
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
}
function nearestColorName(hex) {
  const rgb = hexRgb(hex);
  if (!rgb) return null;
  let best = null, bestD = Infinity;
  for (const name of COLOR_NAMES) {
    const c = hexRgb(COLORS[name]);
    if (!c) continue;
    const d = (rgb[0] - c[0]) ** 2 + (rgb[1] - c[1]) ** 2 + (rgb[2] - c[2]) ** 2;
    if (d < bestD) { bestD = d; best = name; }
  }
  return best;
}

/* ---- 标注变换几何：全部内联（不新增 mjs 静态导出——旧缓存缺导出会让整块脚本不执行）。
   坐标约定与后端 sketch_engine.py 一致：pts 归一化 0..1，rot 弧度，绕标注自身
   bbox 中心旋转；canvas 的 y 向下，正角顺时针，公式 x'=c*x-s*y, y'=s*x+c*y。 */
const NUKE_MODE = { rot: "rotate", n: "scaleY", s: "scaleY", e: "scaleX", w: "scaleX", center: "move", diag: "scale", pivot: "pivot" };
function markCenter(m, iw, ih) {
  // pivot 与 H_Transform 的 center_x/y 同语义：显式轴心优先，缺省回退标注 bbox 中心
  if (m.pivot && m.pts.length >= 2) return [m.pivot[0] * iw, m.pivot[1] * ih];
  let pts = m.pts;
  if (m.curve && (BEZIER_TYPES.includes(m.type) || m.type === "roto")) {
    const parsed = parseBezier(m.curve);
    if (parsed) pts = sampleBezier(parsed);
  }
  const xs = pts.map((p) => p[0] * iw), ys = pts.map((p) => p[1] * ih);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}
function rotatePts(pts, cx, cy, ang, iw, ih) {
  if (!ang) return pts.map((p) => [p[0] * iw, p[1] * ih]);
  const c = Math.cos(ang), s = Math.sin(ang);
  return pts.map((p) => {
    const dx = p[0] * iw - cx, dy = p[1] * ih - cy;
    return [cx + dx * c - dy * s, cy + dx * s + dy * c];
  });
}
/** 标注在屏幕(画布内部)像素下的角点集合——含旋转。用于 hitTest 与变换框。 */
function markCorners(m, iw, ih, view) {
  const c = markCenter(m, iw, ih);
  const rp = rotatePts(m.pts, c[0], c[1], m.rot || 0, iw, ih);
  return rp.map((p) => toScreenPoint(p, view));
}
function toScreenPoint(p, view) {
  return [view.ox + p[0] * view.scale, view.oy + p[1] * view.scale];
}
/** 缩放：以 (cx,cy) 像素中心为锚，按比例缩放归一化 pts。返回新 pts（不改入参）。 */
function scalePts(pts, cx, cy, factorX, factorY, iw, ih) {
  return pts.map((p) => [
    Math.max(0, Math.min(1, (cx + (p[0] * iw - cx) * factorX) / iw)),
    Math.max(0, Math.min(1, (cy + (p[1] * ih - cy) * factorY) / ih)),
  ]);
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
function log(text) { console.log("[HXD H_Painter]", text); }
function validMark(m) {
  if (!m || typeof m !== "object" || !MARK_TYPES.includes(m.type)) return false;
  if (!COLORS[m.color] || !WIDTHS[m.w] || !Array.isArray(m.pts)) return false;
  // rot 可选：缺席或非法一律视为 0（旧工作流零回归）；有限值收进 [-2π,2π]。
  if (m.rot !== undefined && (typeof m.rot !== "number" || !isFinite(m.rot))) return false;
  if (m.stroke !== undefined && (typeof m.stroke !== "number" || !isFinite(m.stroke))) return false;
  if (m.outline !== undefined && typeof m.outline !== "boolean") return false;
  if (m.opacity !== undefined && (typeof m.opacity !== "number" || !isFinite(m.opacity))) return false;
  if (m.pivot !== undefined && (!Array.isArray(m.pivot) || m.pivot.length < 2 ||
      !isFinite(Number(m.pivot[0])) || !isFinite(Number(m.pivot[1])))) return false;
  if (m.type === "roto" && !m.curve) return false;
  if (m.pts.length < (m.type === "text" ? 1 : 2)) return false;
  return m.pts.every((p) => Array.isArray(p) && p.length >= 2 &&
    isFinite(Number(p[0])) && isFinite(Number(p[1])));
}
/** 连续线宽优先于 S/M/L/XL 档位；与后端 line_px 同口径。 */
function markWidthRatio(m) {
  const s = Number(m.stroke);
  return Number.isFinite(s) && s > 0 ? Math.max(STROKE_MIN, Math.min(STROKE_MAX, s)) : (WIDTHS[m.w] || WIDTHS.M);
}
/** 当前有效 Bezier：显式 curve 优先，否则按 type+pts 推导（框/圆/箭头）。 */
function markBezier(m) {
  if (!(BEZIER_TYPES.includes(m.type) || m.type === "roto")) return null;
  const parsed = m.curve ? parseBezier(m.curve) : null;
  if (parsed) return parsed;
  return m.type === "roto" ? null : deriveBezier(m.type, m.pts);
}
function readState(node) {
  try {
    const v = node.properties?.sketchState;
    return typeof v === "string" ? JSON.parse(v || "{}") : (v || null);
  } catch (_) { return null; }
}
function readPaint(node) {
  const raw = readState(node);
  const p = raw?.paint;
  if (!p || typeof p !== "object") return null;
  // 新前端写 rgb（透明底彩色笔迹），旧工作流写 mask（黑底白笔迹）——两者都认。
  const data = typeof p.rgb === "string" && p.rgb ? p.rgb
             : (typeof p.mask === "string" && p.mask ? p.mask : null);
  if (!data) return null;
  return {
    rgb: p.rgb && typeof p.rgb === "string" ? p.rgb.slice(0, 32 * 1024 * 1024) : undefined,
    mask: p.mask && typeof p.mask === "string" ? p.mask.slice(0, 32 * 1024 * 1024) : undefined,
    blur: Math.max(0, Math.min(64, Number(p.blur) || 0)),
    fillHoles: p.fillHoles === true,
    // 逐笔记录（前端列表用）；旧工作流无此字段时为 undefined，恢复时记为 legacy 整层。
    strokes: Array.isArray(p.strokes) ? p.strokes.slice(0, 64) : undefined,
    // source 固定 union：标注 mask ∪ 笔迹 mask，画了就输出遮罩。
  };
}
function injectedState(node) {
  const raw = readState(node);
  const marks = (Array.isArray(raw?.marks) ? raw.marks : []).filter(validMark).slice(0, MAX_MARKS);
  const out = { marks, removeMarks: raw?.removeMarks !== false, promptOn: raw?.promptOn === true };
  // 顶层 blur（矢量标注 MASK 羽化）独立透传：只在 state 真的存过时才写。
  // 老 state 无此字段 -> 后端 marks_blur=0（零回归），前端回读仍能回退 paint.blur。
  if (raw && typeof raw.blur === "number" && isFinite(raw.blur)) {
    out.blur = Math.max(0, Math.min(32, raw.blur));
  }
  // 顶层全局补洞：无笔迹时（仅框/圆/roto 闭环）也会写在这里，必须随状态一起回读。
  if (raw && raw.fillHoles === true) out.fillHoles = true;
  // roto 描边开关必须随 hidden SketchState 一起注入，否则后端始终按缺省 True 画描边环。
  if (raw && raw.rotoStroke === false) out.rotoStroke = false;
  const paint = readPaint(node);
  if (paint) out.paint = paint;
  return out;
}

/* ---- graphToPrompt 钩子：只处理 H_Painter；旧 Sketch 由 hxd_sketch_editor.js 负责 ---- */
function buildIndex() {
  const index = new Map(), seen = new Set();
  const visit = (graph) => {
    if (!graph || seen.has(graph)) return;
    seen.add(graph);
    for (const n of graph._nodes || graph.nodes || []) {
      if (!n) continue;
      if (n.comfyClass === NODE_TYPE || n.type === NODE_TYPE) index.set(String(n.id), n);
      const inner = n.subgraph || n._graph;
      if (inner && inner !== graph) visit(inner);
    }
  };
  visit(app.graph);
  for (const sg of app.graph?.subgraphs?.values?.() || []) visit(sg);
  return index;
}
function findNode(index, id) {
  const s = String(id);
  if (index.has(s)) return index.get(s);
  const tail = s.includes(":") ? s.slice(s.lastIndexOf(":") + 1) : null;
  return tail && index.has(tail) ? index.get(tail) : null;
}
function installPromptHook() {
  if (typeof app.graphToPrompt !== "function" || app._hxdHPainterPromptPatched) return;
  const original = app.graphToPrompt;
  app.graphToPrompt = async function (...args) {
    const result = await original.apply(this, args);
    try {
      const out = result?.output;
      if (out) {
        let index = null;
        for (const id in out) {
          const entry = out[id];
          if (!entry || entry.class_type !== NODE_TYPE) continue;
          if (!index) index = buildIndex();
          const node = findNode(index, id);
          if (!node) continue;
          entry.inputs = entry.inputs || {};
          entry.inputs[HIDDEN_INPUT] = JSON.stringify(injectedState(node));
        }
      }
    } catch (e) { console.error("[HXD H_Painter] prompt injection failed", e); }
    return result;
  };
  app._hxdHPainterPromptPatched = true;
  log("prompt hook active");
}

/* ---- 图源（与 OutpaintCanvas 同构） ---- */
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
    // 只订阅 loader 的 widget callback / configure 来重取直连 URL（零渲染）。
    // 绝不在此 POST /prompt 重跑上游；任意上游的源图由 watchPanelSource 被动接收
    // 本节点执行结果。要更新上游由用户自己按「运行工作流」。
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
    return {
      node: upstream, widget, key: `path|${value || ""}`, url: value
        ? api.apiURL(`/hxd/api/folders/preview?path=${encodeURIComponent(value)}&t=${Date.now()}`)
        : null,
    };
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
   不注入 .lg-node-widgets 的 grid-template-rows：Nodes 2.0 下 DOM widget 的
   root 挂在覆盖层、closest() 取不到该容器，变量从未赋值 → var() 失效 →
   Vue 网格行高崩坏，渲染窗口被裁、往下拉只拉开按钮间距。改为 Pixaroma
   验证过的 fill 方案：root 填行 + inner absolute 铺满 + computeLayoutSize 固定高度。 */
const CSS = `
/* root 只负责填满 ComfyUI 给的 widget 行；布局放在 inner，因为 ComfyUI 会接管
   root 的 display（经典/Nodes2 双渲染器都如此）。指针事件绑在 inner 内，root 不设
   display，避免被覆盖后整块 DOM 变成不可交互。 */
.hxd-sketch-canvas{position:relative;flex:1 1 0;min-height:0;box-sizing:border-box;pointer-events:auto;}
.hxd-sketch-inner{position:absolute;inset:0;display:flex;flex-direction:column;gap:4px;
  padding:4px 6px 6px;box-sizing:border-box;overflow:hidden;font-family:system-ui,sans-serif;color:#ddd;pointer-events:auto;}
.hxd-sk-bar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:3px 0;flex:0 0 auto;}
.hxd-sk-bar button{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:3px;
  padding:2px 6px;font:11px system-ui,sans-serif;line-height:normal;cursor:pointer;box-sizing:border-box;}
.hxd-sk-bar button:hover{background:#3b414b;}
.hxd-sk-bar button.hxd-sk-roto-tool{display:none;}
.hxd-sk-bar button.on{border-color:var(--primary);color:var(--primary);
  background:color-mix(in srgb,var(--primary) 12%,transparent);}
.hxd-sk-colors button{flex:0 0 20px;height:20px;padding:0;border-radius:50%;}
.hxd-sk-colors button.on{outline:2px solid var(--primary);outline-offset:1px;}
.hxd-sk-sep{width:1px;height:16px;background:#59616d;margin:0 2px;}
.hxd-sk-status{margin-left:auto;font-size:10px;color:#aaa;white-space:nowrap;}
.hxd-sk-viewport{position:relative;flex:1 1 0px;width:100%;min-height:110px;box-sizing:border-box;
  overflow:hidden;background:#20242b;border:1px solid #59616d;border-radius:4px;touch-action:none;}
.hxd-sk-viewport canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;}
/* 自由画笔/橡皮：跟随鼠标的圆形笔刷光标（直径=真实落笔范围），显示时隐藏原生十字光标 */
.hxd-sk-brush-cursor{position:absolute;left:0;top:0;z-index:3;pointer-events:none;
  border:1px solid #fff;border-radius:50%;box-sizing:border-box;transform:translate(-50%,-50%);
  display:none;box-shadow:0 0 0 1px rgba(0,0,0,.75), inset 0 0 0 1px rgba(0,0,0,.45);}
.hxd-sk-brush-cursor.on{display:block;}
.hxd-sk-viewport.hxd-sk-brush-on canvas{cursor:none;}
/* 顺序在后：Shift 期间即使圆形光标可见，原生光标仍显示 ew-resize 提示左右拖动 */
.hxd-sk-viewport.hxd-sk-shift canvas{cursor:ew-resize;}
/* Shift 调大小时圆形保留并高亮，直径随 brushSize 实时变化，下方挂当前 px 数值 */
.hxd-sk-brush-cursor.resizing{border:2px dashed #ffd24a;
  box-shadow:0 0 0 1px rgba(0,0,0,.85), inset 0 0 0 1px rgba(0,0,0,.35);}
.hxd-sk-brush-cursor.resizing::after{content:attr(data-size) " px";position:absolute;
  left:50%;top:100%;transform:translateX(-50%);margin-top:4px;padding:1px 4px;border-radius:3px;
  background:rgba(20,22,28,.92);color:#ffd24a;border:1px solid #ffd24a;
  font:10px system-ui,sans-serif;white-space:nowrap;}
/* 标注列表：照 H_layoutBBox 的行式样式——每行自带颜色调节 + 提示词输入 */
.hxd-sk-list{display:flex;flex-direction:column;gap:3px;overflow-y:auto;flex:0 1 auto;min-height:0;
  max-height:132px;padding-top:4px;}
.hxd-sk-row{display:flex;align-items:center;gap:4px;flex:0 0 auto;padding:2px 4px;font-size:10px;
  background:#2c313b;border:1px solid #454c58;border-radius:3px;cursor:pointer;}
.hxd-sk-row.sel{background:color-mix(in srgb,var(--primary) 14%,transparent);border-color:var(--primary);}
.hxd-sk-badge{flex:0 0 16px;height:16px;line-height:16px;text-align:center;border-radius:50%;
  color:#111;font-weight:700;font-size:9px;}
.hxd-sk-type{flex:0 0 26px;color:#bbb;font-size:9px;}
.hxd-sk-row input[type=color]{flex:0 0 18px;width:18px;height:18px;padding:0;border:1px solid #6a7280;
  border-radius:3px;cursor:pointer;background:transparent;}
.hxd-sk-row input[type=color]::-webkit-color-swatch-wrapper{padding:0;}
.hxd-sk-row input[type=color]::-webkit-color-swatch{border:none;border-radius:2px;}
.hxd-sk-row input[type=text]{flex:1 1 0;min-width:0;background:#262b32;color:#cfe8ff;
  border:1px solid #3d5a70;border-radius:3px;padding:2px 4px;font:10px system-ui,sans-serif;}
.hxd-sk-row input[type=text]::placeholder{color:#6c8294;}
/* 笔迹列表：与标注列表同款行式，单独一组（可逐笔删除） */
.hxd-sk-strokes{max-height:96px;}
.hxd-sk-stroke{display:flex;align-items:center;gap:5px;flex:0 0 auto;padding:2px 4px;font-size:10px;
  background:#2c313b;border:1px solid #454c58;border-radius:3px;}
.hxd-sk-stroke .hxd-sk-badge{background:transparent;border:2px solid #888;}
.hxd-sk-stroke .hxd-sk-type{color:#9fb4c8;}
.hxd-sk-stroke button{background:transparent;border:0;color:#e05252;padding:0 2px;cursor:pointer;font-size:10px;}
.hxd-sk-row button{background:transparent;color:#e05252;border:none;cursor:pointer;font-size:11px;padding:0 2px;}
.hxd-sk-row button.hxd-sk-mode{background:#333a44;color:#cfe8ff;border:1px solid #4a5563;border-radius:3px;font-size:10px;padding:0 4px;}
.hxd-sk-row button.hxd-sk-mode.on{border-color:var(--primary);color:var(--primary);}
.hxd-sk-row span.hxd-sk-op-label{flex:0 0 auto;color:#8b93a5;font-size:10px;}
.hxd-sk-row input.hxd-sk-op{flex:0 0 40px;width:40px;background:#262b32;color:#cfe8ff;border:1px solid #454e59;border-radius:3px;font-size:10px;padding:1px 2px;}
.hxd-sk-empty{font-size:10px;color:#7a828e;padding:4px;text-align:center;}
/* 像素蒙版层控件 */
.hxd-sk-paintbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:3px 0;flex:0 0 auto;
  border-top:1px solid #454c58;margin-top:2px;}
.hxd-sk-paintbar label{display:flex;align-items:center;gap:3px;font-size:10px;color:#bbb;white-space:nowrap;}
.hxd-sk-paintbar input[type=range]{width:64px;height:14px;cursor:pointer;}
.hxd-sk-paintbar input[type=checkbox]{cursor:pointer;width:13px;height:13px;}
.hxd-sk-paintbar select{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:3px;
  padding:1px 3px;font:10px system-ui,sans-serif;cursor:pointer;}
.hxd-sk-pv{font-size:9px;color:#8ab4f8;min-width:26px;text-align:right;font-variant-numeric:tabular-nums;}
`;
function injectCSS() {
  if (document.getElementById("hxd-sketch-canvas-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-sketch-canvas-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---- 主创建函数 ---- */
function createPreview(node) {
  if (node[W]) return node[W];
  const root = document.createElement("div");
  root.className = "hxd-sketch-canvas";
  // 布局在 inner 上；root 只填行，避免 ComfyUI 覆盖 root display 后 flex 失效。
  const inner = document.createElement("div"); inner.className = "hxd-sketch-inner";
  root.append(inner);

  const bar = document.createElement("div"); bar.className = "hxd-sk-bar";
  const viewport = document.createElement("div"); viewport.className = "hxd-sk-viewport";
  const canvas = document.createElement("canvas"); viewport.append(canvas);
  // 跟随鼠标的圆形笔刷光标：仅在 pen/erase 工具且鼠标在画板内时显示
  const brushCursor = document.createElement("div"); brushCursor.className = "hxd-sk-brush-cursor";
  viewport.append(brushCursor);
  const list = document.createElement("div"); list.className = "hxd-sk-list";
  const strokeList = document.createElement("div"); strokeList.className = "hxd-sk-list hxd-sk-strokes";
  const paintbar = document.createElement("div"); paintbar.className = "hxd-sk-paintbar";
  // 去掉原底部两输入框：提示词/文字内容改为列表行内直接编辑（对齐 H_layoutBBox）
  // 参数条放在画布与列表之前：节点高度固定时列表/画布先被压缩，描边/补洞等开关不会被挤出可视区。
  // 全屏精修用显式 grid-column/grid-row 定位，与 DOM 顺序无关。
  inner.append(bar, paintbar, viewport, list, strokeList);

  // 固定高度下限要容得下全部内容：bar(~30) + viewport(min 200) + inputs(~30)
  // + list(~30) + gap/padding(~30) ≈ 320。太小会让 viewport 撑破 inner 被裁。
  const widget = node.addDOMWidget(W, WTYPE, root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 340,
  });
  widget.serialize = false;
  // 让 computeLayoutSize 稳定返回固定下限（Pixaroma 的同款做法）：content-derived
  // 高度会在载入工作流时把已保存节点撑大。canvasOnly 用 live getter，双渲染器
  // 各自决定显示面，不硬编码 surfaces（硬编码会改变 widget 的渲染/组件选择路径）。
  widget.computeLayoutSize = () => ({ minHeight: 340, minWidth: 1 });
  try {
    Object.defineProperty(widget.options, "canvasOnly", {
      configurable: true, enumerable: true,
      get() { return !window.LiteGraph?.vueNodesMode; },
    });
  } catch (_) { widget.options.canvasOnly = !window.LiteGraph?.vueNodesMode; }
  // DomWidget.vue 用 widget.computedDisabled 决定整块 DOM 的 pointer-events：
  // 1.59 的 updateComputedDisabled() 每帧写入 (widget.disabled || connected)，
  // 一旦为 true，整块画板（含所有按钮）被设成 pointer-events:none —— 图能显示
  // 但按钮和画板都点不动。Pixaroma keepRowWhenWired 同款：getter 恒 false 覆盖。
  try {
    Object.defineProperty(widget, "computedDisabled", {
      configurable: true, enumerable: false,
      get() { return false; }, set() {},
    });
  } catch (_) { widget.computedDisabled = false; }

  const saved = injectedState(node);
  const state = {
    root, viewport, canvas, widget, list, strokeList, bar, paintbar,
    image: null, marks: saved.marks.map((m) => ({ ...m, pts: m.pts.map((p) => [Number(p[0]), Number(p[1])]) })),
    removeMarks: saved.removeMarks, promptOn: saved.promptOn, selected: -1,
    // 标注变换会话：{index, mode:'move'|'scale'|'rotate', handle, startRot, startPts,
    //   anchorPts, startMouse, centerPx}；仅 select 工具下产生。
    transform: null,
    // Bezier 控制点拖动会话：{index, kind, startCurve, startMouse, moved}
    bezierDrag: null,
    // 选中 roto 羽化拖动会话：{index, anchor:[stage x, stage y]}
    featherDrag: null,
    // 最近点选的锚点（E 扩羽化 / Shift+E 取消对象）：{mark, point}
    activeAnchor: null,
    // 手绘 Bezier roto 草稿：{ curve:{points,handles,closed}, drag:{index}|null }
    rotoPath: null, rotoHover: null,
    // 标注工具与蒙版工具平铺在同一工具条，统一用 state.tool；是否走笔迹看 PAINT_TOOL_IDS
    tool: "box", color: COLOR_NAMES[0], w: "M", stroke: null,
    cloneOffset: null, cloneSetting: null, cursorNorm: null, cloneStamp: null,
    draft: null, drawing: false, zoom: 1, panX: 0, panY: 0, colorCursor: 0,
    disposed: false, loaderKey: "", upstreamPreviewUrl: null,
    view: { scale: 1, ox: 0, oy: 0 },
    // 像素蒙版层（无 mode；paintbar 常驻；source 恒 union）
    brushSize: BRUSH_PRESETS.M, hardness: 100, shift: false, brushDrag: null,
    // 顶层 blur 优先；老 state 无顶层字段时回退 paint.blur（滑杆显示不漂移）
    blurRadius: Math.max(0, Math.min(32, Number(saved.blur ?? saved.paint?.blur ?? 0) || 0)),
    fillHoles: false,
    // roto 彩色轮廓描边显示开关（默认开，保持现有外观；按节点持久化，纯显示偏好）
    rotoStroke: node.properties?.hxdSketchOutline !== false,
    maskCanvas: null, mctx: null, maskDirty: false, srcCanvas: null, srcCtx: null,
    undoStack: [], redoStack: [], maxUndo: 24,
    paintDrawing: false, paintLast: null, paintRestoring: false,
    // 逐笔记录（仅供列表显示/单笔删除）：{tool,color,size,hardness,pts:[[x,y]...]}。
    // 旧工作流 savedPaint 有 rgb 但无 strokes → 恢复时记为一条 legacy 笔迹（整体可清、不可单笔删）。
    strokes: (saved.paint?.strokes || []).filter((s) => s && Array.isArray(s.pts)),
    currentStroke: null,
    savedPaint: saved.paint || null,
  };
  node[W] = state;

  /* ---- 工具条 ---- */
  function button(label, title, cls = "") {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label; b.title = title; b.className = cls;
    return b;
  }
  // 工具条：框 / 圆 / 自由(画笔) / 箭头 / 文字 / 橡皮 —— 一行平铺，点选即切换
  const toolBtns = TOOLS.map(([id, label]) => {
    const b = button(label, id === "roto"
      ? "手绘 Bezier roto：点击落锚点，按住拖出切线柄，点首点 / 双击 / Enter / 右键闭合，Esc 取消（精修面板）"
      : (PAINT_TOOL_IDS.has(id)
        ? (id === "pen" ? "自由画笔：涂抹蒙版"
          : (id === "clone" ? "Nuke 克隆：按住 Ctrl/Cmd 从源拖到目标设定偏移后再涂抹；Ctrl/Cmd+Shift 从目标拖到源"
            : "橡皮：擦除蒙版笔迹"))
        : `${id} 标注`), id === "roto" ? "hxd-sk-roto-tool" : "");
    b.dataset.tool = id; bar.append(b); return b;
  });
  bar.append(Object.assign(document.createElement("span"), { className: "hxd-sk-sep" }));
  // 快速色标：红 蓝 绿 紫 黄 白 黑
  const colorBtns = COLOR_NAMES.map((name) => {
    const b = button("", name, "hxd-sk-colors"); b.dataset.color = name;
    b.style.background = COLORS[name]; bar.append(b); return b;
  });
  bar.append(Object.assign(document.createElement("span"), { className: "hxd-sk-sep" }));
  // 快速画笔大小 S/M/L/XL：同时设标注线宽与蒙版笔刷像素，并同步下方滑杆
  const widthBtns = Object.keys(WIDTHS).map((name) => {
    const b = button(name, `画笔大小 ${name}（同时设标注线宽）`); b.dataset.w = name; bar.append(b); return b;
  });
  const promptBtn = button("提示词：关", "默认关闭，仅输出遮罩；开启后本节点 prompt 才输出标注提示词");
  const undoBtn = button("撤销", "撤销上一步（标注或笔迹统一，不随工具）");
  const redoBtn = button("重做", "重做上一次撤销");
  const clearBtn = button("清空", "一次清空所有标注与笔迹（含笔迹列表）");
  const loadBtn = button("重新加载", "仅局部重跑画板所在链，让当前参数与笔迹生效并刷新图像");
  bar.append(promptBtn, undoBtn, redoBtn, clearBtn, loadBtn);
  hxdAttachRefineButton(bar, loadBtn, node);
  const status = document.createElement("span"); status.className = "hxd-sk-status"; bar.append(status);

  /* ---- 像素蒙版参数条（常驻；工具已并入上方工具条） ---- */
  function mkSlider(label, min, max, val, step, onInput, fmt = (v) => String(v)) {
    const wrap = document.createElement("label");
    wrap.append(document.createTextNode(label));
    const input = document.createElement("input");
    input.type = "range"; input.min = min; input.max = max; input.step = step; input.value = val;
    const pv = document.createElement("span"); pv.className = "hxd-sk-pv"; pv.textContent = fmt(val);
    input.addEventListener("input", () => { pv.textContent = fmt(+input.value); onInput(+input.value); });
    wrap.append(input, pv); paintbar.append(wrap);
    return { input, pv, fmt };
  }
  /** 框/圆/箭头描边粗细直接跟随画笔大小：画笔直径(源像素) ÷ 图长边 = 线宽比例。 */
  function brushStrokeRatio() {
    const iw = state.image?.naturalWidth || 0, ih = state.image?.naturalHeight || 0;
    const long = Math.max(iw, ih) || 1024;
    return Math.max(STROKE_MIN, Math.min(STROKE_MAX, state.brushSize / long));
  }
  const sizeSlider = mkSlider("画笔", 2, 120, state.brushSize, 1, (v) => setBrushSize(v));
  sizeSlider.input.title = "画笔大小：同时决定自由画笔/橡皮/克隆直径与框/圆/箭头/roto 描边粗细；选中标注时实时改它；Shift + 左键在画布上左右拖动可直接调";
  function setBrushSize(v) {
    const n = Math.max(2, Math.min(120, Math.round(Number(v) || BRUSH_PRESETS.M)));
    state.brushSize = n;
    sizeSlider.input.value = String(n);
    sizeSlider.pv.textContent = String(n);
    // 画笔大小同时决定框/圆/箭头/roto 描边粗细（含已选中标注，画完仍可随时改）
    const r = brushStrokeRatio();
    state.stroke = r;
    const m = state.marks[state.selected];
    if (m) { m.stroke = r; commit(); }
    if (state.draft) state.draft.stroke = r;
    markTools(); draw();
    updateBrushCursor();
  }
  const hardSlider = mkSlider("硬度", 0, 100, state.hardness, 1, (v) => { state.hardness = v; }, (v) => v + "%");
  // 模糊/补洞是后端参数：改完必须写回 SketchState，并提示用户重新运行工作流才生效。
  // 之前 maskDirty=false 时 commit 会丢掉已有 paint，导致界面显示 0 但执行仍用旧 blur。
  const paramsChanged = () => {
    commit();
    if (state.strokes.length || state.maskDirty) status.textContent = "参数已更新，重新运行工作流后生效";
  };
  const blurSlider = mkSlider("模糊", 0, 32, state.blurRadius, 1, (v) => {
    state.blurRadius = v; paramsChanged();
  });
  const fillLabel = document.createElement("label");
  const fillCheck = document.createElement("input"); fillCheck.type = "checkbox"; fillCheck.checked = state.fillHoles;
  fillCheck.title = "补洞：把所有封闭区域填满（含仅描边的框/圆/roto 闭环与自由画笔闭环）";
  fillCheck.addEventListener("change", () => { state.fillHoles = fillCheck.checked; paramsChanged(); });
  fillLabel.append(fillCheck, document.createTextNode("补洞")); paintbar.append(fillLabel);
  const outlineLabel = document.createElement("label");
  const outlineCheck = document.createElement("input");
  outlineCheck.type = "checkbox"; outlineCheck.checked = state.rotoStroke;
  outlineCheck.className = "hxd-sk-outline";
  outlineCheck.title = "roto 描边：关闭后 roto 不再画彩色轮廓线与金色虚线引导，生成的蒙版也只保留填充区域、不画描边轮廓；即时作用于已画 roto";
  outlineLabel.title = outlineCheck.title;
  outlineLabel.append(outlineCheck, document.createTextNode("roto 描边")); paintbar.append(outlineLabel);
  outlineCheck.addEventListener("change", () => {
    state.rotoStroke = outlineCheck.checked;
    node.properties = node.properties || {};
    node.properties.hxdSketchOutline = outlineCheck.checked;
    commit();
    draw();
  });

  function markTools() {
    for (const b of toolBtns) b.classList.toggle("on", b.dataset.tool === state.tool);
    for (const b of colorBtns) b.classList.toggle("on", b.dataset.color === state.color);
    for (const b of widthBtns) b.classList.toggle("on", !state.stroke && b.dataset.w === state.w);
    promptBtn.textContent = "提示词：" + (state.promptOn ? "开" : "关");
    promptBtn.classList.toggle("on", state.promptOn);
  }
  function commit() {
    node.properties = node.properties || {};
    const marks = state.marks.slice(0, MAX_MARKS).filter(validMark).map((m) => {
      const clean = { ...m };
      if (clean.curve) {
        const parsed = parseBezier(clean.curve);
        if (parsed) clean.curve = parsed;
        else delete clean.curve;
      }
      if (clean.type === "roto") syncRotoBBox(clean);
      if (clean.outline !== true) delete clean.outline;
      if (clean.opacity !== undefined) {
        const op = Math.max(0, Math.min(1, Number(clean.opacity)));
        if (op >= 1) delete clean.opacity; else clean.opacity = op;
      }
      return clean;
    });
    const out = {
      marks,
      removeMarks: state.removeMarks, promptOn: state.promptOn,
      // 顶层 blur 独立于 paint：只有框/圆/箭头/文字（无笔迹）时也要羽化 MASK。
      blur: state.blurRadius,
      // 顶层补洞：无笔迹时（仅描边形状闭环等）也生效；同时保留在 paint 内兼容旧版。
      fillHoles: state.fillHoles,
      // roto 描边开关透传到后端：关闭后 roto 只写填充区域，不画描边环与轮廓外扩。
      rotoStroke: state.rotoStroke,
    };
    // 像素笔迹层：导出透明底彩色 RGBA PNG（rgb 字段）。后端合成到 image 并用 alpha 做蒙版。
    // 无笔迹时不写 paint（走旧路径）；source 恒 union。
    if (state.maskCanvas && state.maskDirty) {
      out.paint = {
        rgb: state.maskCanvas.toDataURL("image/png"),
        blur: state.blurRadius, fillHoles: state.fillHoles, source: "union",
        // strokes 仅供前端列表恢复/单笔删除，后端 parse_paint 忽略未知字段。
        strokes: state.strokes.slice(0, 64),
      };
    } else {
      // 只改模糊/补洞时 maskDirty=false，也必须保留已有笔迹图片并盖上新参数；
      // 否则 paint 整块丢失，界面显示新值但下游仍跑旧状态（或干脆没遮罩）。
      const prev = readPaint(node) || state.savedPaint;
      if (prev) out.paint = { ...prev, blur: state.blurRadius, fillHoles: state.fillHoles, source: "union" };
    }
    node.properties.sketchState = JSON.stringify(out);
    node.setDirtyCanvas?.(true, true);
    try { app.graph?.setDirtyCanvas?.(true, true); app.graph?.change?.(); } catch (_) {}
    // 画板状态写 properties 不触发 widget callback，统一通知公共实时刷新控制器。
    node._hxdLiveRefresh?.requestAutoRun?.();
  }
  function syncSelection() { /* 行内直接编辑，无需同步底部输入框 */ }
  // 行式标注列表（对齐 H_layoutBBox）：徽章 + 类型 + 颜色 + 提示词 + 文字内容 + 删除。
  // 颜色用原生取色器，吸附到最近语义色名（保 build_prompt 的 "red box" 语义）。
  function renderList() {
    if (state.disposed) return;
    list.replaceChildren();
    if (!state.marks.length) {
      const d = document.createElement("div"); d.className = "hxd-sk-empty";
      d.textContent = "在图上拖动即可标注；下面每一行可直接改颜色、提示词"; list.append(d); return;
    }
    const TYPE_LABEL = { box: "框", ellipse: "圆", pen: "自由", arrow: "箭头", text: "文字", roto: "Roto" };
    state.marks.forEach((m, i) => {
      const row = document.createElement("div");
      row.className = "hxd-sk-row" + (i === state.selected ? " sel" : "");
      const badge = document.createElement("span"); badge.className = "hxd-sk-badge";
      badge.style.background = COLORS[m.color] || COLORS.red;
      badge.textContent = String(i + 1); badge.title = `<obj_${i + 1}>`;
      const type = document.createElement("span"); type.className = "hxd-sk-type";
      type.textContent = TYPE_LABEL[m.type] || m.type;
      // 颜色取色器：显示语义色，改动后吸附回语义色名（不重建列表，避免打断取色）
      const swatch = document.createElement("input"); swatch.type = "color";
      swatch.value = COLORS[m.color] || COLORS.red;
      swatch.title = "改本标注颜色（自动吸附到最近语义色，保持提示词语义）";
      swatch.addEventListener("pointerdown", (e) => e.stopPropagation());
      swatch.addEventListener("click", (e) => e.stopPropagation());
      swatch.addEventListener("input", () => {
        const name = nearestColorName(swatch.value) || m.color;
        m.color = name; badge.style.background = COLORS[name];
        commit(); draw();
        try { app.graph?.change?.(); } catch (_) {}
      });
      // 提示词输入（对应 mark.note）：实时写回
      const note = document.createElement("input"); note.type = "text";
      note.value = m.note || ""; note.placeholder = "描述 / 提示词…"; note.maxLength = 400;
      note.addEventListener("pointerdown", (e) => e.stopPropagation());
      note.addEventListener("click", (e) => { e.stopPropagation(); state.selected = i; markTools(); draw(); });
      note.addEventListener("input", () => { m.note = note.value; commit(); });
      // roto 只写蒙版：无颜色/提示词语义，行内只留编号、类型、描边/透明度与删除
      const parts = m.type === "roto" ? [badge, type] : [badge, type, swatch, note];
      // 框/圆/roto：填充/描边切换 + 蒙版不透明度（画完仍可改）
      if (m.type === "box" || m.type === "ellipse" || m.type === "roto") {
        const mode = document.createElement("button"); mode.type = "button";
        mode.className = "hxd-sk-mode" + (m.outline ? " on" : "");
        mode.textContent = m.outline ? "边" : "填";
        mode.title = "填充 / 描边切换：描边只画轮廓（线宽跟随画笔大小），内部不填充；开启补洞后闭环自动填满";
        mode.addEventListener("pointerdown", (e) => e.stopPropagation());
        mode.addEventListener("click", (e) => {
          e.stopPropagation(); pushUndo();
          if (m.outline) delete m.outline; else m.outline = true;
          renderList(); commit(); draw();
        });
        parts.push(mode);
        const opLabel = document.createElement("span");
        opLabel.className = "hxd-sk-op-label"; opLabel.textContent = "透明";
        opLabel.title = "不透明度 0–100%：同时作用于蒙版强度与画布/标注显示";
        const op = document.createElement("input"); op.type = "number";
        op.className = "hxd-sk-op"; op.min = "0"; op.max = "100"; op.step = "5";
        op.value = String(Math.round((m.opacity == null ? 1 : m.opacity) * 100));
        op.title = "不透明度 0–100%：同时作用于蒙版强度与画布/标注显示";
        op.addEventListener("pointerdown", (e) => { e.stopPropagation(); pushUndo(); });
        op.addEventListener("click", (e) => e.stopPropagation());
        op.addEventListener("input", () => {
          let v = Math.round(Number(op.value));
          if (!Number.isFinite(v)) v = 100;
          v = Math.max(0, Math.min(100, v));
          if (v >= 100) delete m.opacity; else m.opacity = v / 100;
          commit(); draw();
        });
        parts.push(opLabel, op);
      }
      // 文字标注额外给一个输入框改画布上显示的文字
      if (m.type === "text") {
        const text = document.createElement("input"); text.type = "text";
        text.value = m.text || ""; text.placeholder = "图上文字"; text.maxLength = 60;
        text.addEventListener("pointerdown", (e) => e.stopPropagation());
        text.addEventListener("click", (e) => e.stopPropagation());
        text.addEventListener("input", () => { m.text = text.value; commit(); draw(); });
        parts.push(text);
      }
      const del = document.createElement("button"); del.textContent = "✕"; del.title = "删除此标注";
      del.addEventListener("pointerdown", (e) => e.stopPropagation());
      del.addEventListener("click", (e) => {
        e.stopPropagation(); pushUndo(); state.marks.splice(i, 1); state.selected = -1;
        renderList(); commit(); draw();
      });
      parts.push(del);
      row.addEventListener("pointerdown", (e) => e.stopPropagation());
      row.addEventListener("click", (e) => { e.stopPropagation(); state.selected = i; renderList(); markTools(); draw(); });
      row.append(...parts); list.append(row);
    });
  }

  /* ---- 绘制 ---- */
  const ctx = canvas.getContext("2d");
  function fitCanvas() {
    canvas.width = Math.max(1, viewport.clientWidth);
    canvas.height = Math.max(1, viewport.clientHeight);
    draw();
  }
  // 精修全屏与节点内嵌共用同一画布与视图状态：关闭精修回到节点后必须复位缩放/平移，
  // 否则小画布会沿用全屏视图（放大偏移或图像移出视口，看起来歪掉/空白）。
  state.resetView = () => { state.zoom = 1; state.panX = 0; state.panY = 0; fitCanvas(); };

  /* ---- 像素笔迹层：离屏画布（透明底 + 彩色笔迹），尺寸跟随原图 ----
     笔迹用当前色标颜色画在透明底上：alpha 既做 RGB 合成的权重，也做蒙版强度。 */
  function maskSize() {
    const iw = state.image?.naturalWidth || 512, ih = state.image?.naturalHeight || 512;
    const scale = Math.min(1, MASK_EXPORT_MAX / Math.max(iw, ih));
    return [Math.max(1, Math.round(iw * scale)), Math.max(1, Math.round(ih * scale)), scale];
  }
  function ensureMaskCanvas() {
    if (!state.image) return false;
    const [w, h] = maskSize();
    if (state.maskCanvas && state.maskCanvas.width === w && state.maskCanvas.height === h) return true;
    const old = state.maskCanvas;
    const mc = document.createElement("canvas"); mc.width = w; mc.height = h;
    const mctx = mc.getContext("2d", { willReadFrequently: true });
    // 透明底（不填黑）：笔迹 RGBA 直接合成到上游图像
    if (old && old.width > 0) {
      // 换图时保留笔迹（按比例缩放旧层）
      try { mctx.drawImage(old, 0, 0, w, h); } catch (_) {}
    }
    state.maskCanvas = mc; state.mctx = mctx;
    // 克隆采样源画布：与笔迹层同尺寸，保存未叠加标注/笔迹的上游图像
    const sc = document.createElement("canvas"); sc.width = w; sc.height = h;
    state.srcCanvas = sc; state.srcCtx = sc.getContext("2d", { willReadFrequently: true });
    return true;
  }
  // 完整快照：imageData（像素层，含 legacy）+ marks + strokes，三者同步，撤销不会让列表与画布打架。
  function takeSnapshot() {
    let image = null;
    try { if (state.maskCanvas) image = state.mctx.getImageData(0, 0, state.maskCanvas.width, state.maskCanvas.height); } catch (_) {}
    return { image, marks: JSON.parse(JSON.stringify(state.marks)), strokes: JSON.parse(JSON.stringify(state.strokes)) };
  }
  function pushUndo() {
    try {
      state.undoStack.push(takeSnapshot());
      if (state.undoStack.length > state.maxUndo) state.undoStack.shift();
      state.redoStack.length = 0;
    } catch (_) {}
  }
  function restoreMask(snap) {
    if (!snap) return;
    try {
      if (snap.image && state.mctx) {
        state.maskCanvas.width = snap.image.width; state.maskCanvas.height = snap.image.height;
        state.mctx.putImageData(snap.image, 0, 0);
      }
    } catch (_) {}
    state.marks = JSON.parse(JSON.stringify(snap.marks || []));
    state.strokes = JSON.parse(JSON.stringify(snap.strokes || []));
    state.selected = -1;
    renderList(); renderStrokeList();
  }
  // 撤销/重做对标注与笔迹统一生效。
  function undo() {
    const prev = state.undoStack.pop();
    if (!prev) { status.textContent = "没有可撤销的操作"; return; }
    state.redoStack.push(takeSnapshot());
    restoreMask(prev); state.maskDirty = true; commit(); draw();
  }
  function redo() {
    const next = state.redoStack.pop();
    if (!next) { status.textContent = "没有可重做的操作"; return; }
    state.undoStack.push(takeSnapshot());
    restoreMask(next); state.maskDirty = true; commit(); draw();
  }
  // 清空：标注与笔迹一次全清，不随工具分流。
  // 只清当前有内容的部分；两者都空时给出提示。
  function clearCurrent() {
    const hasMarks = state.marks.length > 0;
    const hasStrokes = state.strokes.length > 0 || state.maskDirty === true;
    if (!hasMarks && !hasStrokes) { status.textContent = "画布已是空的"; return; }
    pushUndo();
    if (hasMarks) { state.marks = []; state.selected = -1; renderList(); }
    if (hasStrokes || state.strokes.length) {
      if (state.maskCanvas) state.mctx.clearRect(0, 0, state.maskCanvas.width, state.maskCanvas.height);
      state.strokes = []; state.currentStroke = null; renderStrokeList();
      state.maskDirty = true;
    }
    commit(); draw(); status.textContent = "已清空标注与笔迹";
  }
  // 单点落笔绘制（paintAt 与 rebuildMask 共用）：归一化坐标 -> 离屏画布像素。
  function strokeDot(p, tool, color, size, hardness, stroke) {
    const ctx = state.mctx;
    if (!ctx || !state.maskCanvas) return;
    const [mw, mh] = [state.maskCanvas.width, state.maskCanvas.height];
    const x = p[0] * mw, y = p[1] * mh;
    const r = Math.max(1, size / 2 * (mw / (state.image?.naturalWidth || 512)));
    if (tool === "clone") {
      // Nuke RotoPaint Clone：把源图（上游原图）按固定偏移的整块像素复制到笔刷位置，
      // 笔刷仅提供羽化 alpha，不是单点取色涂抹；不采样已写笔迹，避免自我反馈。
      if (!state.srcCanvas) return;
      const off = strokeCloneOffset(stroke);
      const sp = [p[0] + off[0], p[1] + off[1]];
      if (sp[0] < 0 || sp[0] > 1 || sp[1] < 0 || sp[1] > 1) return;
      const d = Math.max(2, Math.ceil(r * 2));
      let stamp = state.cloneStamp;
      if (!stamp) { stamp = document.createElement("canvas"); state.cloneStamp = stamp; }
      if (stamp.width !== d || stamp.height !== d) { stamp.width = d; stamp.height = d; }
      const sctx = stamp.getContext("2d");
      sctx.clearRect(0, 0, d, d);
      sctx.globalCompositeOperation = "source-over";
      const sx = sp[0] * state.srcCanvas.width, sy = sp[1] * state.srcCanvas.height;
      sctx.drawImage(state.srcCanvas, sx - r, sy - r, d, d, 0, 0, d, d);
      sctx.globalCompositeOperation = "destination-in";
      const hard = Math.max(0, Math.min(1, hardness / 100));
      const grad = sctx.createRadialGradient(r, r, r * hard, r, r, r);
      grad.addColorStop(0, "rgba(0,0,0,1)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      sctx.fillStyle = hard >= 1 ? "#000" : grad;
      sctx.beginPath(); sctx.arc(r, r, r, 0, Math.PI * 2); sctx.fill();
      sctx.globalCompositeOperation = "source-over";
      ctx.drawImage(stamp, x - r, y - r);
      return;
    }
    if (tool === "erase") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      ctx.globalCompositeOperation = "source-over";
    } else {
      // 用当前色标颜色画（红/蓝/绿/紫/黄/白/黑）；alpha 权重同时决定 RGB 覆盖与蒙版强度。
      // 硬度只控制边缘羽化：hardness=100 实心，越低边缘渐变得越宽。
      const hard = Math.max(0, Math.min(1, hardness / 100));
      const rgb = hexRgb(COLORS[color] || COLORS.red) || [255, 0, 0];
      const rgba = `${rgb[0]},${rgb[1]},${rgb[2]}`;
      const grad = ctx.createRadialGradient(x, y, r * hard, x, y, r);
      grad.addColorStop(0, `rgba(${rgba},1)`);
      grad.addColorStop(1, `rgba(${rgba},0)`);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = hard >= 1 ? `rgb(${rgba})` : grad;
      ctx.beginPath(); ctx.arc(x, y, Math.max(1, r), 0, Math.PI * 2); ctx.fill();
    }
  }
  // 像素笔迹：落一点 + 记录到当前笔（若传入）。
  function paintAt(p, stroke) {
    if (!state.maskCanvas || !state.mctx) return;
    strokeDot(p, state.tool, state.color, state.brushSize, state.hardness, stroke);
    if (stroke) stroke.pts.push([p[0], p[1]]);
    state.maskDirty = true;
    requestDraw();
  }
  // 从 strokes 重建整层（删除某笔/撤销后调用）：清空透明底，按序重放每笔的点。
  function rebuildMask() {
    if (!state.maskCanvas || !state.mctx) return;
    state.mctx.clearRect(0, 0, state.maskCanvas.width, state.maskCanvas.height);
    for (const s of state.strokes) {
      if (s.legacy) continue;  // legacy 整层无法逐点重放，删除时由调用方整体清空
      const pts = s.pts;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (i > 0) {
          // 与实时绘制一致的插值，避免重建后笔迹断裂
          const a = pts[i - 1], dist = Math.hypot(p[0] - a[0], p[1] - a[1]);
          const step = Math.max(0.0005, s.size / 4000);
          const n = Math.min(64, Math.max(1, Math.ceil(dist / step)));
          for (let k = 1; k < n; k++) {
            strokeDot([a[0] + (p[0] - a[0]) * k / n, a[1] + (p[1] - a[1]) * k / n], s.tool, s.color, s.size, s.hardness, s);
          }
        }
        strokeDot(p, s.tool, s.color, s.size, s.hardness, s);
      }
    }
    state.maskDirty = true;
  }
  // 笔迹行列表（与标注列表同款）：颜色徽章 + 工具 + 删除。
  function renderStrokeList() {
    if (state.disposed) return;
    strokeList.replaceChildren();
    if (!state.strokes.length) return;
    state.strokes.forEach((s, i) => {
      const row = document.createElement("div"); row.className = "hxd-sk-stroke";
      const badge = document.createElement("span"); badge.className = "hxd-sk-badge";
      if (s.color && COLORS[s.color]) badge.style.borderColor = COLORS[s.color];
      const type = document.createElement("span"); type.className = "hxd-sk-type";
      type.textContent = s.legacy ? "历史笔迹" : (s.tool === "erase" ? "橡皮" : (s.tool === "clone" ? "克隆" : "笔迹"));
      const del = document.createElement("button"); del.textContent = "✕"; del.title = "删除这一笔";
      del.addEventListener("pointerdown", (e) => e.stopPropagation());
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        pushUndo();
        const wasLegacy = s.legacy;
        state.strokes.splice(i, 1);
        if (wasLegacy && state.maskCanvas) state.mctx.clearRect(0, 0, state.maskCanvas.width, state.maskCanvas.height);
        rebuildMask(); renderStrokeList(); commit(); draw();
      });
      row.append(badge, type, del); strokeList.append(row);
    });
  }
  function toScreen(p) {
    return [state.view.ox + p[0] * (state.image?.naturalWidth || 1) * state.view.scale,
            state.view.oy + p[1] * (state.image?.naturalHeight || 1) * state.view.scale];
  }
  function drawMark(m, index, isDraft) {
    const stroke = m.type === "roto" ? (COLORS[state.color] || COLORS.red) : (COLORS[m.color] || COLORS.red);
    const lw = Math.max(2, markWidthRatio(m) * Math.max(state.image?.naturalWidth || 1, state.image?.naturalHeight || 1) * state.view.scale);
    ctx.save();
    ctx.strokeStyle = stroke; ctx.fillStyle = stroke;
    ctx.lineWidth = lw; ctx.lineCap = "round"; ctx.lineJoin = "round";
    const markOp = m.opacity == null ? 1 : Math.max(0, Math.min(1, Number(m.opacity)));
    ctx.globalAlpha = (isDraft ? 0.65 : 1) * markOp;
    const ang = m.rot || 0;
    if (ang) {
      // 绕标注自身 bbox 中心旋转；与后端 sketch_engine._rotated_px 同公式
      // （canvas y 向下，正角顺时针）。
      const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
      const c = markCenter(m, iw, ih);
      const sx = state.view.ox + c[0] * state.view.scale;
      const sy = state.view.oy + c[1] * state.view.scale;
      ctx.translate(sx, sy); ctx.rotate(ang); ctx.translate(-sx, -sy);
    }
    const bez = markBezier(m);
    const pts = bez ? sampleBezier(bez, m.type === "roto" ? 16 : 12).map(toScreen) : m.pts.map(toScreen);
    if (bez && pts.length >= 2) {
      if (m.type === "roto") {
        // roto 只写蒙版：填充模式半透明白填充（有羽化则叠出软边渐变）、描边模式只画轮廓环；金色虚边标边界
        // 彩色轮廓描边受「roto 描边」开关控制，可随时关闭
        const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
        ctx.save();
        const markAlpha = ctx.globalAlpha;
        const curved = parseBezier(m.curve);
        const ramp = curved && curved.closed && !m.outline
          ? rotoFeatherRamp(curved, iw, ih) : null;
        if (ramp) {
          const toS = (pt) => toScreen([pt[0] / iw, pt[1] / ih]);
          ctx.fillStyle = "rgba(255,255,255,.32)";
          for (const layer of ramp) {
            ctx.globalAlpha = markAlpha * layer.alpha;
            fillPolygonPath(ctx, layer.poly.map(toS));
          }
          ctx.globalAlpha = markAlpha;
          // 羽化外沿（青色虚线）
          ctx.beginPath();
          const outer = ramp[0].poly.map(toS);
          ctx.moveTo(outer[0][0], outer[0][1]);
          for (let i = 1; i < outer.length; i++) ctx.lineTo(outer[i][0], outer[i][1]);
          ctx.closePath();
          ctx.strokeStyle = "rgba(80,200,255,.9)"; ctx.lineWidth = 1.2;
          ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]);
        }
        ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath();
        // 与框/圆同构：填充模式叠一层淡色内部，切「边」后仅留轮廓；金色虚线是编辑引导。
        if (!m.outline && !ramp) {
          ctx.fillStyle = "rgba(255,255,255,.22)"; ctx.globalAlpha = markAlpha * 0.6; ctx.fill();
          ctx.globalAlpha = markAlpha;
        }
        if (state.rotoStroke) {
          ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.lineJoin = "round"; ctx.stroke();
          ctx.strokeStyle = "rgba(255,210,26,.9)"; ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]); ctx.stroke();
        }
        ctx.restore();
      } else if (m.type === "arrow") {
        const a = pts[pts.length - 2], b = pts[pts.length - 1];
        ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.stroke();
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const head = Math.max(6, lw * 4.2), half = 0.45;
        ctx.beginPath(); ctx.moveTo(b[0], b[1]);
        ctx.lineTo(b[0] - head * Math.cos(ang - half), b[1] - head * Math.sin(ang - half));
        ctx.lineTo(b[0] - head * Math.cos(ang + half), b[1] - head * Math.sin(ang + half));
        ctx.closePath(); ctx.fill();
      } else {
        ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        if (bez.closed) ctx.closePath();
        // 框/圆填充模式叠一层淡色内部（与 roto 同构），描边模式只留轮廓——开关可见
        if (bez.closed && !m.outline && (m.type === "box" || m.type === "ellipse")) {
          const a = ctx.globalAlpha;
          ctx.fillStyle = "rgba(255,255,255,.22)"; ctx.globalAlpha = a * 0.6; ctx.fill();
          ctx.globalAlpha = a; ctx.fillStyle = stroke;
        }
        ctx.stroke();
      }
    } else if (m.type === "box" && pts.length >= 2) {
      const [a, b] = pts;
      const rx0 = Math.min(a[0], b[0]), ry0 = Math.min(a[1], b[1]);
      const rw = Math.abs(b[0] - a[0]), rh = Math.abs(b[1] - a[1]);
      if (!m.outline) {
        const a0 = ctx.globalAlpha;
        ctx.fillStyle = "rgba(255,255,255,.22)"; ctx.globalAlpha = a0 * 0.6; ctx.fillRect(rx0, ry0, rw, rh);
        ctx.globalAlpha = a0; ctx.fillStyle = stroke;
      }
      ctx.strokeRect(rx0, ry0, rw, rh);
    } else if (m.type === "ellipse" && pts.length >= 2) {
      const [a, b] = pts;
      ctx.beginPath();
      ctx.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2,
        Math.max(1, Math.abs(b[0] - a[0]) / 2), Math.max(1, Math.abs(b[1] - a[1]) / 2), 0, 0, Math.PI * 2);
      if (!m.outline) {
        const a0 = ctx.globalAlpha;
        ctx.fillStyle = "rgba(255,255,255,.22)"; ctx.globalAlpha = a0 * 0.6; ctx.fill();
        ctx.globalAlpha = a0; ctx.fillStyle = stroke;
      }
      ctx.stroke();
    } else if (m.type === "pen" && pts.length >= 2) {
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      if (m.closed) ctx.closePath();
      ctx.stroke();
    } else if (m.type === "arrow" && pts.length >= 2) {
      const [a, b] = pts;
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const head = Math.max(6, lw * 4.2), half = 0.45;
      ctx.beginPath(); ctx.moveTo(b[0], b[1]);
      ctx.lineTo(b[0] - head * Math.cos(ang - half), b[1] - head * Math.sin(ang - half));
      ctx.lineTo(b[0] - head * Math.cos(ang + half), b[1] - head * Math.sin(ang + half));
      ctx.closePath(); ctx.fill();
    } else if (m.type === "text" && pts.length >= 1) {
      const size = Math.max(8, lw * 5.2);
      ctx.font = `600 ${size}px system-ui, sans-serif`; ctx.textBaseline = "middle";
      ctx.fillText(m.text || "", pts[0][0], pts[0][1] + size * 0.35);
    }
    if (!isDraft && typeof index === "number") {
      const badgePt = (m.type === "roto" && bez && bez.points?.length) ? bez.points[0] : m.pts[0];
      const anchor = toScreen(badgePt), r = Math.max(9, lw * 1.2);
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(anchor[0], anchor[1], r, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,.7)"; ctx.fill();
      ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.fillStyle = "#fff"; ctx.font = `${Math.round(r * 1.1)}px system-ui, sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(String(index + 1), anchor[0], anchor[1] + 0.5);
    }
    ctx.restore();
  }
  /** 选中标注的公共 Nuke 圆环操作器：中心为标注轴心（缺省 bbox 中心），尺寸按屏幕固定。 */
  const uiScale = () => canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  function transformMap(m, iw, ih) {
    const [x, y] = toScreenPoint(markCenter(m, iw, ih), state.view);
    return handlesFromPivot(x, y, 40 * uiScale());
  }
  function drawTransformBox(m, iw, ih) {
    const map = transformMap(m, iw, ih);
    drawGizmoHandles(ctx, map, { active: state.transform?.mode, hover: state.hoverGizmo });
  }
  /** 选中框/圆/箭头时的可编辑 Bezier 锚点（白）与黄色切线柄。 */
  function editableCurve(m) {
    if (!(BEZIER_TYPES.includes(m.type) || m.type === "roto")) return null;
    const bez = m.curve ? parseBezier(m.curve) : markBezier(m);
    return bez ? ensureBezierHandles(bez) : null;
  }
  function drawBezierHandles(m, iw, ih) {
    const bez = editableCurve(m);
    if (!bez) return;
    ctx.save();
    bez.points.forEach((p, i) => {
      const s = toCurveScreen(p, state.view, iw, ih);
      const h = bez.handles[i];
      if (h) {
        for (const k of [0, 1]) {
          const hs = toCurveScreen(h[k], state.view, iw, ih);
          ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(hs[0], hs[1]);
          ctx.strokeStyle = "#ffd21a"; ctx.lineWidth = 1; ctx.stroke();
          ctx.beginPath(); ctx.arc(hs[0], hs[1], 4, 0, Math.PI * 2);
          ctx.fillStyle = "#ffd21a"; ctx.strokeStyle = "#111"; ctx.lineWidth = 1;
          ctx.fill(); ctx.stroke();
        }
      }
      ctx.beginPath(); ctx.arc(s[0], s[1], 4.5, 0, Math.PI * 2);
      ctx.fillStyle = "#fff"; ctx.strokeStyle = "#0b8ce9"; ctx.lineWidth = 1.5;
      ctx.fill(); ctx.stroke();
    });
    // roto 羽化把手：小空心蓝圈标出每个锚点拉出的羽化位置
    if (m.type === "roto") {
      hxdRotoDrawFeather(ctx, bez, {
        iw, ih, view: state.view,
        normToStage: (p) => toCurveScreen(p, state.view, iw, ih),
      });
    }
    ctx.restore();
  }
  /** 选择命中：先测 Bezier 控制点/锚点，再测变换把手，最后测标注本体（后画的优先）。 */
  function hitSelect(sp) {
    const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
    const tol = 9 * (canvas.width / Math.max(1, canvas.getBoundingClientRect().width));
    if (state.selected >= 0 && state.marks[state.selected]) {
      const m = state.marks[state.selected];
      const bez = editableCurve(m);
      if (bez) {
        const b = hitBezierHandle(bez, sp, state.view, iw, ih, tol);
        if (b) return { index: state.selected, bezier: b };
      }
      const map = transformMap(m, iw, ih);
      const h = hitGizmoHandle(map, sp.x, sp.y, tol, !!sp.ctrlKey);
      if (h) return { index: state.selected, handle: h };
    }
    const radius = 10 * (canvas.width / Math.max(1, canvas.getBoundingClientRect().width));
    for (let i = state.marks.length - 1; i >= 0; i--) {
      const m = state.marks[i];
      const corners = markCorners(m, iw, ih, state.view);
      // 点在旋转 bbox 内即命中（含少量余量）；细线/文字也按 bbox 命中，够用。
      const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1]);
      if (sp.x >= Math.min(...xs) - radius && sp.x <= Math.max(...xs) + radius &&
          sp.y >= Math.min(...ys) - radius && sp.y <= Math.max(...ys) + radius) {
        return { index: i, handle: null };
      }
    }
    return null;
  }
  function startBezierDrag(hit, sp, altKey) {
    const m = state.marks[hit.index];
    state.activeAnchor = { mark: hit.index, point: hit.bezier.index };
    pushUndo();
    state.bezierDrag = {
      index: hit.index, kind: hit.bezier.kind, handleIndex: hit.bezier.index,
      mirror: !altKey, startCurve: editableCurve(m),
      startMouse: [sp.x, sp.y], moved: false,
    };
  }
  function applyBezierDrag(sp) {
    const t = state.bezierDrag;
    if (!t || !state.marks[t.index]) return;
    if (Math.hypot(sp.x - t.startMouse[0], sp.y - t.startMouse[1]) > 0.5) t.moved = true;
    const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
    const pos = fromCurveScreen(sp, state.view, iw, ih);
    state.marks[t.index].curve = moveBezierHandle(t.startCurve, t.handleIndex, t.kind, pos, t.mirror);
    requestDraw();
  }
  function finishBezierDrag() {
    const t = state.bezierDrag;
    state.bezierDrag = null;
    if (!t) return;
    if (!t.moved) state.undoStack.pop();
    else {
      if (state.marks[t.index]?.type === "roto") syncRotoBBox(state.marks[t.index]);
      commit(); renderList();
    }
    draw();
  }
  /** 由 roto.curve 重算归一化 bbox 写回 pts（供选择框 / 命中 / 变换与旧字段兼容）。 */
  function syncRotoBBox(m) {
    if (!m || m.type !== "roto" || !m.curve) return;
    const bbox = rotoBBox(m.curve);
    if (bbox) m.pts = bbox;
  }
  function startTransform(hit, sp) {
    const m = state.marks[hit.index];
    const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
    const c = markCenter(m, iw, ih);
    state.transform = {
      index: hit.index, handle: hit.handle || "center",
      mode: NUKE_MODE[hit.handle] || "move",
      startPts: m.pts.map((p) => [p[0], p[1]]),
      startCurve: m.curve ? parseBezier(m.curve) : null,
      startRot: m.rot || 0,
      startPivot: m.pivot ? [m.pivot[0], m.pivot[1]] : [c[0] / iw, c[1] / ih],
      centerPx: c, centerScreen: toScreenPoint(c, state.view),
      startMouse: [sp.x, sp.y], startPx: [sp.x, sp.y],
      viewScale: state.view.scale,
      // 公共操作器的线性部分按 rotate 计算；标注 rot 顺时针正，故取反传入，
      // Ctrl 拖轴心时公共 pivot 分支的 A @ Δc = (fx, fy) 才与标注实际旋转同向。
      start: {
        tx: 0, ty: 0, rotate: -(m.rot || 0) * 180 / Math.PI,
        scale: 1, scaleX: 1, scaleY: 1, centerX: 0, centerY: 0,
      },
    };
  }
  /** 拖动变换：复用公共 Nuke 操作器算出 draft，再映射到标注的 pts / curve / rot。 */
  function applyTransform(sp) {
    const t = state.transform;
    if (!t || !state.marks[t.index]) return;
    if (Math.hypot(sp.x - t.startMouse[0], sp.y - t.startMouse[1]) > 0.5) t.moved = true;
    const m = state.marks[t.index];
    const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const d = computeGizmoDrag({ ...t, centerPx: t.centerScreen }, [sp.x, sp.y]);
    if (t.mode === "pivot") {
      // 与 H_Transform 的 Ctrl 轴心同语义：十字跟随指针，画面保持静止。
      // 公共分支解出轴心位移 Δc（A @ Δc = 指针位移）；标注没有 tx/ty，
      // 故令 pts 平移 ΔP = (I - R^-1) @ Δc，使 c' + R@(P+ΔP-c') = c + R@(P-c)。
      const dcx = d.centerX, dcy = d.centerY;
      const cc = Math.cos(t.startRot || 0), ss = Math.sin(t.startRot || 0);
      const ux = (dcx - (cc * dcx + ss * dcy)) / iw;
      const uy = (dcy - (-ss * dcx + cc * dcy)) / ih;
      m.pts = t.startPts.map(([x, y]) => [clamp(x + ux), clamp(y + uy)]);
      if (t.startCurve) m.curve = transformBezier(t.startCurve, ([x, y]) => [clamp(x + ux), clamp(y + uy)]);
      const pv = t.startPivot;
      m.pivot = [
        Math.max(-2, Math.min(3, pv[0] + dcx / iw)),
        Math.max(-2, Math.min(3, pv[1] + dcy / ih)),
      ];
    } else if (t.mode === "move") {
      const dx = d.tx / iw, dy = -d.ty / ih;
      m.pts = t.startPts.map(([x, y]) => [clamp(x + dx), clamp(y + dy)]);
      if (t.startCurve) m.curve = transformBezier(t.startCurve, ([x, y]) => [clamp(x + dx), clamp(y + dy)]);
    } else if (t.mode === "rotate") {
      // 标注 rot 为屏幕顺时针正，公共操作器 rotate 为逆时针正，故取相对增量并取反
      const delta = -(d.rotate - t.start.rotate) * Math.PI / 180;
      m.rot = Math.max(-2 * Math.PI, Math.min(2 * Math.PI, t.startRot + delta));
      if (t.startCurve && delta) {
        const cxn = t.centerPx[0] / iw, cyn = t.centerPx[1] / ih;
        const cc = Math.cos(delta), ss = Math.sin(delta);
        m.curve = transformBezier(t.startCurve, ([x, y]) => {
          const px = (x - cxn) * iw, py = (y - cyn) * ih;
          return [clamp(cxn + (px * cc - py * ss) / iw), clamp(cyn + (px * ss + py * cc) / ih)];
        });
      }
    } else {
      // 单点标注（文字）没有可缩放的 bbox：改用线宽档位缩放字号。
      if (t.startPts.length < 2) {
        const order = Object.keys(WIDTHS);
        const dir = (sp.x - t.startMouse[0]) + (sp.y - t.startMouse[1]);
        const step = dir > 8 ? 1 : (dir < -8 ? -1 : 0);
        if (step) {
          const idx = Math.max(0, Math.min(order.length - 1, order.indexOf(m.w) + step));
          m.w = order[idx];
        }
        draw(); return;
      }
      const fx = d.scale * d.scaleX, fy = d.scale * d.scaleY;
      m.pts = scalePts(t.startPts, t.centerPx[0], t.centerPx[1], fx, fy, iw, ih);
      if (t.startCurve) {
        const cxn = t.centerPx[0] / iw, cyn = t.centerPx[1] / ih;
        m.curve = transformBezier(t.startCurve, ([x, y]) =>
          [clamp(cxn + (x - cxn) * fx), clamp(cyn + (y - cyn) * fy)]);
      }
    }
    requestDraw();
  }
  function finishTransform() {
    if (!state.transform) return;
    const t = state.transform;
    state.transform = null;
    if (t.moved) pushUndo();  // 纯点选（未拖动）不产生空撤销步
    commit(); renderList(); draw();
  }
  // 高频交互（笔迹移动 / 拖动标注 / 平移缩放）合并到每帧一次重绘：
  // pointermove 可达 125–1000Hz，逐事件全画布重绘（底图 + 笔迹层 + 标注）会让精修窗口明显卡顿。
  let _drawQueued = false;
  function requestDraw() {
    if (state.disposed || _drawQueued) return;
    _drawQueued = true;
    const flush = () => { _drawQueued = false; draw(); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
    else flush();
  }
  function setStatus(t) { if (status.textContent !== t) status.textContent = t; }
  const roto = createRotoController({
    state,
    size: () => [state.image?.naturalWidth || 1, state.image?.naturalHeight || 1],
    view: () => state.view,
    norm: (e) => normPos(e),
    stage: (e) => stagePos(e),
    cssScale: () => canvas.width / Math.max(1, canvas.getBoundingClientRect().width),
    toStage: (pt) => {
      const v = state.view;
      return [v.ox + pt[0] * (state.image?.naturalWidth || 1) * v.scale,
              v.oy + pt[1] * (state.image?.naturalHeight || 1) * v.scale];
    },
    setStatus, requestDraw, pushUndo,
    commit: () => {
      const m = state.marks[state.selected];
      if (m && m.type === "roto") syncRotoBBox(m);
      commit(); renderList();
    },
    capture: (id) => viewport.setPointerCapture?.(id),
    markCount: () => state.marks.length,
    maxMarks: () => MAX_MARKS,
    selectedCurve: () => {
      const m = state.marks[state.selected];
      return m && m.type === "roto" && m.curve ? m.curve : null;
    },
    setSelectedCurve: (curve) => {
      const m = state.marks[state.selected];
      if (m && m.type === "roto") m.curve = curve;
    },
    activeAnchorIndex: () => state.activeAnchor && state.activeAnchor.mark === state.selected
      ? state.activeAnchor.point : -1,
    setActiveAnchor: (index) => { state.activeAnchor = { mark: state.selected, point: index }; },
    addClosedRoto: (curve) => {
      const bbox = rotoBBox(curve);
      const m = {
        type: "roto", color: "white", w: state.w,
        pts: bbox || [[0, 0], [0, 0]],
        curve, note: "",
      };
      if (state.stroke != null) m.stroke = state.stroke;
      pushUndo();
      state.marks.push(m);
      state.selected = state.marks.length - 1;
      state.tool = "select";
      state.transform = null;
      markTools(); renderList(); commit();
    },
  });
  function draw() {
    if (state.disposed) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    if (!state.image) {
      ctx.fillStyle = "#888"; ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("连接图像输入后自动显示；或点「重新加载」", cw / 2, ch / 2);
      setStatus("源：等待上游图像");
      updateBrushCursor();
      return;
    }
    const iw = state.image.naturalWidth, ih = state.image.naturalHeight;
    const { scale, ox, oy } = computeView(cw, ch, iw, ih, state.zoom, state.panX, state.panY);
    state.view.scale = scale; state.view.ox = ox; state.view.oy = oy;
    ctx.drawImage(state.image, ox, oy, iw * scale, ih * scale);
    state.marks.forEach((m, i) => drawMark(m, i, false));
    if (state.draft) drawMark(state.draft, -1, true);
    // 叠加彩色笔迹层：用当前色标颜色画的内容直接显示在图上（不是红膜）。
    if (state.maskCanvas) ctx.drawImage(state.maskCanvas, ox, oy, iw * scale, ih * scale);
    if (state.selected >= 0 && state.marks[state.selected]) {
      const m = state.marks[state.selected];
      if (state.tool === "select") {
        drawTransformBox(m, iw, ih);
        drawBezierHandles(m, iw, ih);
      } else {
        const xs = m.pts.map((p) => toScreen(p)[0]), ys = m.pts.map((p) => toScreen(p)[1]);
        ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = "#fff"; ctx.lineWidth = 1;
        ctx.strokeRect(Math.min(...xs) - 8, Math.min(...ys) - 8,
          Math.max(...xs) - Math.min(...xs) + 16, Math.max(...ys) - Math.min(...ys) + 16);
        ctx.restore();
      }
    }
    if (state.rotoPath) {
      hxdRotoDrawCurve(ctx, state.rotoPath.curve, {
        normToStage: (pt) => [state.view.ox + pt[0] * iw * state.view.scale,
                              state.view.oy + pt[1] * ih * state.view.scale],
        accent: "#0b8ce9", active: true, hover: state.rotoHover,
        iw, ih, view: state.view,
      });
    }
    setStatus(`标注 ${state.marks.length} · ${Math.round(state.zoom * 100)}% · ${iw}×${ih}`);
    const rotoStatus = roto.statusText(state.tool);
    if (rotoStatus) setStatus(rotoStatus);
    if (state.tool === "clone") {
      const off = state.cloneSetting ? cloneOffsetFromSetting(state.cloneSetting) : state.cloneOffset;
      setStatus(off
        ? `克隆偏移 (${Math.round(off[0] * iw)}, ${Math.round(off[1] * ih)})px · 黄十字=源 / 青圈=目标`
        : "克隆：按住 Ctrl/Cmd 从源拖到目标设定偏移");
    }
    drawCloneOverlay();
    updateBrushCursor();
  }

  /* ---- 自由画笔圆形光标：直径 = 落笔直径 brushSize × 图像显示缩放（与 strokeDot 的落笔范围一致） ----
     落笔半径(源图像素)=brushSize/2；显示时图像按 view.scale 缩放，故屏幕(画布内部)直径=brushSize*view.scale；
     stagePos 已按 canvas.width/rect.width 换算，这里乘回去得到 CSS 像素直径，跟随鼠标。 */
  function paintCursorDiameter() {
    // brushSize(源图像素) × view.scale(buffer 像素/源图像素) = buffer 像素 = CSS 布局像素直径。
    // 圆点挂在 DOM overlay 内，随 ComfyUI 画布 transform:scale 一起缩放到屏幕，落笔同理，
    // 故不能再乘 cssPerBuf（rect.width/canvas.width）——那会重复放大一个 scale 倍，
    // 使圆点直径与真实落笔范围不符（缩放画布后尤其明显）。
    return Math.max(4, state.brushSize * (state.view.scale || 1));
  }
  let _bcKey = "";
  function updateBrushCursor() {
    const shifting = !!(state.shift || state.brushDrag);
    // Shift 调大小时圆形光标不隐藏：随 brushSize 实时缩放，用户能看到真实笔刷范围
    const on = PAINT_TOOL_IDS.has(state.tool) && !!state.image && !!state.cursorInside;
    const d = on ? paintCursorDiameter() : 0;
    // 状态不变就不碰 DOM（draw 每帧都会调它，重复写 style/class 会触发样式重算）
    const key = `${shifting}|${on}|${state.tool}|${state.brushSize}|${state.shift}|${d.toFixed(2)}`;
    if (key === _bcKey) return;
    _bcKey = key;
    viewport.classList.toggle("hxd-sk-shift", shifting);
    brushCursor.classList.toggle("on", on);
    brushCursor.classList.toggle("resizing", on && shifting);
    viewport.classList.toggle("hxd-sk-brush-on", on);
    if (!on) return;
    brushCursor.style.width = `${d}px`;
    brushCursor.style.height = `${d}px`;
    if (shifting) brushCursor.dataset.size = String(state.brushSize);
  }

  /* ---- 画标注（事件全部限制在 viewport 内，不干扰画布拖节点） ---- */
  function stagePos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
  }
  /* ---- Nuke Clone 指针覆盖层：黄圈十字=源，青圈=目标，虚线示偏移；
       按住 Ctrl/Cmd 拖动设定偏移时同样实时显示，明确哪个是采样源。 ---- */
  function cloneOverlayPoints() {
    if (state.cloneSetting) {
      const s = state.cloneSetting;
      return s.mode === "target"
        ? { src: s.cursor, dst: s.anchor }
        : { src: s.anchor, dst: s.cursor };
    }
    if (!state.cloneOffset || !state.cursorNorm) return null;
    const dst = state.cursorNorm, off = state.cloneOffset;
    return { src: [dst[0] + off[0], dst[1] + off[1]], dst };
  }
  function drawCloneOverlay() {
    if (state.tool !== "clone" || !state.image) return;
    const pts = cloneOverlayPoints();
    if (!pts) return;
    const toPx = (n) => [state.view.ox + n[0] * state.image.naturalWidth * state.view.scale,
                         state.view.oy + n[1] * state.image.naturalHeight * state.view.scale];
    const src = toPx(pts.src), dst = toPx(pts.dst);
    const r = Math.max(2, state.brushSize * state.view.scale / 2);
    ctx.save();
    ctx.setLineDash([4, 3]); ctx.strokeStyle = "rgba(69,224,255,.75)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(src[0], src[1]); ctx.lineTo(dst[0], dst[1]); ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = "#45e0ff"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(dst[0], dst[1], r, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = "#ffd24a";
    ctx.beginPath(); ctx.arc(src[0], src[1], r, 0, Math.PI * 2); ctx.stroke();
    const k = Math.min(r * 0.55, 8);
    ctx.beginPath();
    ctx.moveTo(src[0] - k, src[1]); ctx.lineTo(src[0] + k, src[1]);
    ctx.moveTo(src[0], src[1] - k); ctx.lineTo(src[0], src[1] + k);
    ctx.stroke();
    ctx.restore();
  }
  function positionBrushCursor(e) {
    if (!state.cursorInside) return;
    // 必须复用 stagePos 的 buffer 坐标（canvas.width/rect.width 换算）。
    // 直接用 clientX-rect.left 是屏幕像素：ComfyUI 画布缩放时 DOM overlay 带 transform:scale，
    // 屏幕像素 ≠ CSS 布局像素，圆点会与落笔点差一个 scale 倍（"画的位置与圆点错位"根因）。
    const p = stagePos(e);
    state.cursorNorm = normPos(e);
    brushCursor.style.left = `${p.x}px`;
    brushCursor.style.top = `${p.y}px`;
  }
  viewport.addEventListener("pointerenter", (e) => {
    state.cursorInside = true; state.shift = !!e.shiftKey;
    positionBrushCursor(e); updateBrushCursor();
  });
  viewport.addEventListener("pointerleave", () => {
    state.cursorInside = false; updateBrushCursor();
  });
  function normPos(e) {
    const p = stagePos(e), v = state.view;
    const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
    return [Math.max(0, Math.min(1, (p.x - v.ox) / (iw * v.scale))),
            Math.max(0, Math.min(1, (p.y - v.oy) / (ih * v.scale)))];
  }
  function finishMark() {
    if (!state.drawing || !state.draft) { state.drawing = false; state.draft = null; return; }
    const m = state.draft;
    const enough = m.type === "pen"
      ? m.pts.length >= 2
      : m.pts.length >= 2 && Math.hypot(m.pts[1][0] - m.pts[0][0], m.pts[1][1] - m.pts[0][1]) > 0.004;
    if (enough && state.marks.length < MAX_MARKS) {
      // 框/圆/箭头在精修中统一为可编辑 Bezier 状态；旧工作流无 curve 时仍走原路径
      if (BEZIER_TYPES.includes(m.type)) m.curve = deriveBezier(m.type, m.pts);
      if (m.type === "pen") {
        const a = m.pts[0], b = m.pts[m.pts.length - 1];
        m.closed = Math.hypot(a[0] - b[0], a[1] - b[1]) < WIDTHS[m.w] * 5;
      }
      pushUndo();
      state.marks.push(m); state.selected = state.marks.length - 1;
      state.colorCursor = (COLOR_NAMES.indexOf(m.color) + 1) % COLOR_NAMES.length;
      state.color = COLOR_NAMES[state.colorCursor];
      markTools(); syncSelection(); renderList(); commit();
    }
    state.draft = null; state.drawing = false; draw();
  }
  viewport.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (!state.image) return;
    // 选中 roto 时：Ctrl/Cmd+Alt 点边线插锚点、Ctrl/Cmd 按锚点拖出羽化（优先于 Ctrl 平移）
    if (state.tool === "select" && (e.ctrlKey || e.metaKey) && e.button === 0 && state.selected >= 0) {
      if (roto.ctrlDown(e)) { e.preventDefault(); return; }
    }
    // Ctrl 点中公共操作器时不再拦截为平移视图（走与 H_Transform 一致的轴心拖动）
    let ctrlOnGizmo = false;
    if (state.tool === "select" && (e.ctrlKey || e.metaKey) && e.button === 0 && state.selected >= 0 && state.marks[state.selected]) {
      const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
      const sp = stagePos(e), tol = 9 * uiScale();
      ctrlOnGizmo = !!hitGizmoHandle(transformMap(state.marks[state.selected], iw, ih), sp.x, sp.y, tol, true);
    }
    if (isPanStart(e, { space: e.code === "Space", alt: e.altKey, ctrl: e.ctrlKey && !ctrlOnGizmo && state.tool !== "clone" })) {
      e.preventDefault(); beginPan(state, e);
      viewport.setPointerCapture?.(e.pointerId);
      return;
    }
    if (e.button === 2) {
      if (state.tool === "roto" && state.rotoPath) { e.preventDefault(); roto.closeDraft(); }
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    // Shift + 左键水平拖动调画笔大小：向左缩小、向右放大，优先级高于落笔与标注。
    if ((e.shiftKey || state.shift) && state.tool !== "roto") {
      // Nuke Ctrl/Cmd+Shift+拖动：起点锚定目标、指针为源（优先于 Shift 调笔刷大小）
      if (state.tool === "clone" && (e.ctrlKey || e.metaKey)) {
        const a = normPos(e);
        state.cloneSetting = { mode: "target", anchor: a, cursor: [a[0], a[1]] };
        viewport.setPointerCapture?.(e.pointerId);
        draw();
        return;
      }
      if (state.marks[state.selected]) pushUndo();
      state.brushDrag = { base: state.brushSize, startX: e.clientX };
      viewport.setPointerCapture?.(e.pointerId);
      updateBrushCursor();
      status.textContent = "Shift + 左右拖动调画笔大小（左缩小 / 右放大）";
      return;
    }
    const p = normPos(e);
    // Nuke Ctrl/Cmd+拖动：起点锚定源、指针为目标，松开即确定克隆偏移
    if (state.tool === "clone" && (e.ctrlKey || e.metaKey)) {
      state.cloneSetting = { mode: "source", anchor: p, cursor: [p[0], p[1]] };
      viewport.setPointerCapture?.(e.pointerId);
      draw();
      return;
    }
    // 手绘 Bezier roto：点击落锚点、按住拖出切线柄；点首点 / 双击 / Enter / 右键闭合，Esc 取消
    if (state.tool === "roto") { if (roto.draftDown(e, e.pointerId)) return; }
    // 选择/变换工具：命中已有标注 -> 选中并起变换；点空白 -> 取消选中。
    if (state.tool === "select") {
      const sp = stagePos(e);
      sp.ctrlKey = !!(e.ctrlKey || e.metaKey);
      const hit = hitSelect(sp);
      if (!hit) { state.selected = -1; renderList(); draw(); return; }
      state.selected = hit.index; renderList();
      if (hit.bezier) {
        startBezierDrag(hit, sp, e.altKey);
        viewport.setPointerCapture?.(e.pointerId);
        draw();
        return;
      }
      startTransform(hit, sp);
      viewport.setPointerCapture?.(e.pointerId);
      draw();
      return;
    }
    // 蒙版笔迹工具：自由(画笔) / 克隆 / 橡皮（按当前工具分流，无模式切换）
    if (PAINT_TOOL_IDS.has(state.tool)) {
      if (!ensureMaskCanvas()) return;
      pushUndo();
      state.paintDrawing = true; state.paintLast = p;
      // 逐笔记录：legacy 恢复的整层笔迹在用户画第一笔时清掉（旧笔迹不可单笔删）
      if (state.strokes.length === 1 && state.strokes[0].legacy) state.strokes = [];
      state.currentStroke = {
        tool: state.tool, color: state.color, size: state.brushSize,
        hardness: state.hardness, pts: [[p[0], p[1]]],
      };
      if (state.tool === "clone") {
        state.currentStroke.offset = [...(state.cloneOffset || [0, 0])];
      }
      paintAt(p, state.currentStroke);
      viewport.setPointerCapture?.(e.pointerId);
      return;
    }
    if (state.tool === "text") {
      if (state.marks.length >= MAX_MARKS) { status.textContent = `最多 ${MAX_MARKS} 个标注`; return; }
      // 点一下放置文字标注，内容在下方列表行内直接改（不再依赖独立输入框）
      pushUndo();
      const textMark = { type: "text", color: state.color, w: state.w, pts: [p], text: "文字", note: "" };
      textMark.stroke = state.stroke ?? brushStrokeRatio();
      state.marks.push(textMark);
      state.selected = state.marks.length - 1;
      state.colorCursor = (COLOR_NAMES.indexOf(state.color) + 1) % COLOR_NAMES.length;
      state.color = COLOR_NAMES[state.colorCursor];
      markTools(); renderList(); commit(); draw();
      status.textContent = "文字已放置，在下方行内改内容/提示词";
      return;
    }
    const draft = { type: state.tool, color: state.color, w: state.w, pts: [p, p], note: "" };
    draft.stroke = state.stroke ?? brushStrokeRatio();
    state.draft = draft;
    state.drawing = true;
    viewport.setPointerCapture?.(e.pointerId);
  });
  viewport.addEventListener("pointermove", (e) => {
    e.stopPropagation();
    // 加载时鼠标可能已在画板内（pointerenter 未触发），move 时一并置位以激活光标
    state.cursorInside = true;
    { positionBrushCursor(e); updateBrushCursor(); }
    // 平移视图优先于任何工具手势（公共 canvas_view 负责）：roto 草稿不能吞掉 pointermove
    if (panMove(state, e)) { requestDraw(); return; }
    if (state.cloneSetting) {
      state.cloneSetting.cursor = normPos(e);
      requestDraw();
      return;
    }
    if (state.tool === "select" && !state.transform && !state.bezierDrag && state.selected >= 0 && state.marks[state.selected]) {
      const iw = state.image?.naturalWidth || 1, ih = state.image?.naturalHeight || 1;
      const sp = stagePos(e), tol = 9 * uiScale();
      const h = hitGizmoHandle(transformMap(state.marks[state.selected], iw, ih), sp.x, sp.y, tol, !!(e.ctrlKey || e.metaKey));
      const nextHover = h || "";
      if (nextHover !== (state.hoverGizmo || "")) { state.hoverGizmo = nextHover; requestDraw(); }
    }
    if (state.tool === "clone" && state.cloneOffset) requestDraw();
    if (state.brushDrag) {
      e.preventDefault();
      setBrushSize(brushSizeFromShiftDrag(state.brushDrag.base, e.clientX - state.brushDrag.startX));
      return;
    }
    if (state.featherDrag) { roto.moveFeather(e); e.preventDefault?.(); return; }
    if (state.tool === "roto") { if (roto.draftMove(e)) return; }
    if (state.bezierDrag) { applyBezierDrag(stagePos(e)); return; }
    if (state.transform) { applyTransform(stagePos(e)); return; }
    if (state.paintDrawing && state.paintLast) {
      const p = normPos(e);
      const a = state.paintLast;
      const dist = Math.hypot(p[0] - a[0], p[1] - a[1]);
      // 按笔刷半径插值，避免快速拖动时笔迹断裂
      const step = Math.max(0.0005, state.brushSize / 4000);
      const n = Math.min(64, Math.max(1, Math.ceil(dist / step)));
      for (let i = 1; i <= n; i++) {
        paintAt([a[0] + (p[0] - a[0]) * i / n, a[1] + (p[1] - a[1]) * i / n], state.currentStroke);
      }
      state.paintLast = p;
      return;
    }
    if (state.drawing && state.draft) {
      const p = normPos(e);
      if (state.draft.type === "pen") {
        const last = state.draft.pts[state.draft.pts.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.003) state.draft.pts.push(p);
      } else state.draft.pts[1] = p;
      requestDraw();
    }
  });
  function finishPaint() {
    if (!state.paintDrawing) return;
    state.paintDrawing = false; state.paintLast = null;
    if (state.currentStroke) {
      if (state.currentStroke.pts.length) state.strokes.push(state.currentStroke);
      state.currentStroke = null;
      renderStrokeList();
    }
    commit();
  }
  function finishCloneSetting(e) {
    if (!state.cloneSetting) return false;
    const off = cloneOffsetFromSetting(state.cloneSetting);
    if (off) state.cloneOffset = off;
    state.cloneSetting = null;
    try { viewport.releasePointerCapture?.(e?.pointerId); } catch (_) {}
    draw();
    return true;
  }
  viewport.addEventListener("pointerup", (e) => {
    e.stopPropagation();
    roto.draftUp();
    if (finishCloneSetting(e)) return;
    if (state.brushDrag) {
      state.brushDrag = null;
      viewport.releasePointerCapture?.(e.pointerId);
      updateBrushCursor(); draw();
      return;
    }
    if (state.featherDrag) { roto.endFeather(); return; }
    if (state.bezierDrag) { finishBezierDrag(); endPan(state); return; }
    if (state.transform) { finishTransform(); endPan(state); return; }
    finishPaint();
    finishMark(); endPan(state);
  });
  viewport.addEventListener("pointercancel", (e) => {
    roto.draftUp();
    if (finishCloneSetting(e)) return;
    if (state.brushDrag) { state.brushDrag = null; updateBrushCursor(); draw(); return; }
    if (state.featherDrag) { roto.endFeather(); return; }
    if (state.bezierDrag) { finishBezierDrag(); endPan(state); return; }
    if (state.transform) { finishTransform(); endPan(state); return; }
    finishPaint();
    finishMark(); endPan(state);
  });
  viewport.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
  viewport.addEventListener("dblclick", (e) => {
    if (state.tool !== "roto" || !state.rotoPath) return;
    e.preventDefault?.(); e.stopPropagation?.();
    roto.closeDraft();
  });
  viewport.addEventListener("wheel", (e) => {
    if (!state.image) return;
    e.preventDefault(); e.stopPropagation();
    const p = stagePos(e);
    wheelZoomAt(state, e, {
      x: p.x, y: p.y, cw: canvas.width, ch: canvas.height,
      iw: state.image.naturalWidth, ih: state.image.naturalHeight,
      min: 0.1, max: 12, draw,
    });
  }, { passive: false });
  // 不要在 canvas 上再绑 stopPropagation：canvas 铺满 viewport（inset:0），
  // 点击目标是 canvas，若在这里 stopPropagation 事件就冒泡不到 viewport 的
  // pointerdown/move/up 绘图 handler —— 表现就是"图能显示但画不了"。
  // viewport 的 handler 已自带 stopPropagation，能阻止事件泄漏到 LiteGraph 画布。

  /* ---- 控件 ----
     动作按钮一律用 click：ComfyUI 的 DOM widget overlay 在 capture 阶段处理
     pointerdown 并可能转发给画布，pointerdown 驱动的按钮在双渲染器下会失灵；
     Pixaroma 原版素描也是全部用 click。仅用 pointerdown 做 stopPropagation 防止拖动节点。 */
  for (const b of [promptBtn, ...toolBtns, undoBtn, redoBtn, clearBtn, loadBtn]) {
    b.addEventListener("pointerdown", (e) => e.stopPropagation());
  }
  for (const b of toolBtns) {
    b.addEventListener("click", (e) => {
      e.stopPropagation(); state.tool = b.dataset.tool;
      if (state.tool !== "select") state.transform = null;
      if (state.tool !== "roto") state.rotoPath = null;
      // 切到蒙版笔迹工具时确保离屏画布就绪
      if (PAINT_TOOL_IDS.has(state.tool)) ensureMaskCanvas();
      markTools(); draw(); updateBrushCursor();
    });
  }
  for (const b of colorBtns) {
    b.addEventListener("click", (e) => {
      e.stopPropagation(); state.color = b.dataset.color; state.colorCursor = COLOR_NAMES.indexOf(state.color); markTools(); draw();
    });
  }
  for (const b of widthBtns) {
    b.addEventListener("click", (e) => {
      e.stopPropagation(); state.w = b.dataset.w; state.stroke = null;
      const sel = state.marks[state.selected];
      if (sel) { delete sel.stroke; commit(); }
      if (state.draft) delete state.draft.stroke;
      // S/M/L/XL 同时设蒙版笔刷像素与下方「画笔」滑杆
      setBrushSize(BRUSH_PRESETS[state.w] ?? state.brushSize);
      markTools(); draw();
    });
  }
  for (const [btn, fn] of [
    [promptBtn, () => { state.promptOn = !state.promptOn; markTools(); commit(); }],
    [undoBtn, undo], [redoBtn, redo], [clearBtn, clearCurrent],
  ]) {
    btn.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
  }
  // paintbar 内的滑块/勾选不要触发节点拖动
  for (const el of paintbar.querySelectorAll("input")) {
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
  }

  /* ---- 图源刷新 ---- */
  async function setImage(src) {
    if (state.disposed || !src) return;
    state.cancelImage?.();
    const img = new Image();
    await new Promise((resolve) => {
      img.onload = () => {
        if (!state.disposed) {
          // 实时刷新/重跑回传同尺寸图只换像素：保持当前缩放与平移，否则调细节途中一刷新
          // 就跳回适应视图。仅首次载入或图像尺寸变化时复位视图。
          const sameSize = !!state.image
            && state.image.naturalWidth === img.naturalWidth
            && state.image.naturalHeight === img.naturalHeight;
          state.image = img;
          if (!sameSize) { state.zoom = 1; state.panX = state.panY = 0; }
          ensureMaskCanvas();
          try {
            if (state.srcCtx && state.srcCanvas) {
              state.srcCtx.clearRect(0, 0, state.srcCanvas.width, state.srcCanvas.height);
              state.srcCtx.drawImage(img, 0, 0, state.srcCanvas.width, state.srcCanvas.height);
            }
          } catch (_) {}
          // 恢复已保存的笔迹（configure 时 savedPaint 已读入，但画布要等图像尺寸知道后才能建）
          const savedLayer = state.savedPaint?.rgb || state.savedPaint?.mask;
          if (savedLayer && state.maskCanvas && !state.maskRestored) {
            const probe = new Image();
            probe.onload = () => {
              if (!state.disposed && state.mctx) {
                const w = state.maskCanvas.width, h = state.maskCanvas.height;
                try {
                  if (state.savedPaint?.rgb) {
                    // 新格式：彩色 RGBA，直接画
                    state.mctx.drawImage(probe, 0, 0, w, h);
                  } else {
                    // 旧格式：黑底白笔迹灰度图 -> 灰度当 alpha 的白色笔迹（避免黑底遮罩）
                    const tmp = document.createElement("canvas"); tmp.width = w; tmp.height = h;
                    const tc = tmp.getContext("2d", { willReadFrequently: true });
                    tc.drawImage(probe, 0, 0, w, h);
                    const im = tc.getImageData(0, 0, w, h);
                    for (let i = 0; i < im.data.length; i += 4) {
                      const g = (im.data[i] + im.data[i + 1] + im.data[i + 2]) / 3;
                      im.data[i] = 255; im.data[i + 1] = 255; im.data[i + 2] = 255; im.data[i + 3] = g;
                    }
                    state.mctx.putImageData(im, 0, 0);
                  }
                } catch (_) {}
                // 旧工作流（无逐笔 strokes）在列表里显示一条"历史笔迹"，可整体清空
                if (!state.strokes.length) state.strokes = [{ tool: "pen", legacy: true, pts: [] }];
                renderStrokeList();
                state.maskRestored = true; state.maskDirty = true; draw();
              }
            };
            probe.src = savedLayer;
          }
          draw();
        }
        resolve();
      };
      img.onerror = () => { if (!state.disposed) status.textContent = "图像预览加载失败"; resolve(); };
      img.src = src;
    });
  }
  state.refresh = async () => {
    if (state.disposed) return;
    const request = state.refreshRequest = (state.refreshRequest || 0) + 1;
    try {
      // 只取已存在的图：LoadImage 直连 URL 或后端按节点 id 存的固定名源图。
      // 绝不 POST /prompt 重跑上游；没图就提示用户自己运行工作流。
      const url = await resolvePanelSource(node, loaderFor);
      if (state.disposed || request !== state.refreshRequest) return;
      if (!url) { status.textContent = "请运行工作流以加载上游图像"; return; }
      state.upstreamPreviewUrl = url;
      await setImage(url); draw();
    } catch (error) {
      if (!state.disposed && request === state.refreshRequest) status.textContent = error.message;
    }
  };
  function patchLoaderEvents(loader) {
    state.unsubscribeLoader?.();
    state.loaderNode = loader;
    // loader widget 变化只重取直连 URL（零渲染）；任意上游靠下方 watchPanelSource 被动接收。
    state.unsubscribeLoader = subscribeLoader(loader, () => scheduleRefresh(state, () => state.refresh()));
  }
  patchLoaderEvents(loaderInfo(node)?.node);
  // 被动接收本节点执行完成时后端回传的源图：不 POST、不重跑上游、其它节点执行一概忽略。
  state.unwatchSource = watchPanelSource(node, (url) => {
    if (state.disposed) return;
    state.upstreamPreviewUrl = url;
    setImage(url).then(draw);
  }, () => {
    // 上游（如 InpaintCrop）执行完成 → 自动重取其输出图，零 POST。
    state.upstreamPreviewUrl = null;
    scheduleRefresh(state, () => state.refresh());
  }, ["image", "图像"]);
  loadBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  loadBtn.addEventListener("click", (e) => {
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
  const onKeyDown = (e) => {
    if (e.key === "Shift") { state.shift = true; updateBrushCursor(); }
    if (roto.handleKeyDown(e)) return;
  };
  const onKeyUp = (e) => { if (e.key === "Shift") { state.shift = false; state.brushDrag = null; updateBrushCursor(); } };
  const onBlur = () => { state.shift = false; state.brushDrag = null; updateBrushCursor(); };
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);

  const originalConnections = node.onConnectionsChange;
  const originalRemoved = node.onRemoved;
  node.onConnectionsChange = function (type, index) {
    const result = originalConnections?.apply(this, arguments);
    if (type !== 1 || !["图像", "image"].includes(this.inputs?.[index]?.name)) return result;
    state.upstreamPreviewUrl = null;
    patchLoaderEvents(loaderInfo(this)?.node);
    scheduleRefresh(state, () => state.refresh());
    return result;
  };
  const resizeObserver = new ResizeObserver(() => { if (!state.disposed) fitCanvas(); });
  resizeObserver.observe(viewport);
  state.resizeObserver = resizeObserver;
  node.onRemoved = function () {
    if (state.disposed) return;
    state.disposed = true;
    clearTimeout(state.hxd_preview_refresh_timer);
    state.unsubscribeLoader?.(); state.unwatchSource?.();
    state.resizeObserver?.disconnect();
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
    root.remove(); canvas.width = canvas.height = 0;
    return originalRemoved?.apply(this, arguments);
  };

  // 回填模糊/补洞参数：createPreview 与 onConfigure 共用同一函数，保证界面滑杆/数值
  // 与内部 state.blurRadius 永不漂移（否则重启后界面显示 0、执行却用旧模糊值）。
  // 顶层 blur 优先，老 state 回退 paint.blur（后端零回归不受影响）。
  function syncPaintParams(src) {
    state.blurRadius = Math.max(0, Math.min(32, Number(src?.blur ?? state.savedPaint?.blur ?? 0) || 0));
    blurSlider.input.value = String(state.blurRadius);
    blurSlider.pv.textContent = String(state.blurRadius);
    // 顶层 fillHoles 与 paint.fillHoles 任一为真即勾选，避免无笔迹时关闭精修后补洞被重置。
    state.fillHoles = src?.fillHoles === true || state.savedPaint?.fillHoles === true;
    fillCheck.checked = state.fillHoles;
  }
  // roto 描边开关（节点级偏好存 node.properties，同时透传 SketchState.rotoStroke 供后端去描边）
  function syncRotoStroke(owner) {
    state.rotoStroke = owner?.properties?.hxdSketchOutline !== false;
    outlineCheck.checked = state.rotoStroke;
    // 旧工作流只持久化了 hxdSketchOutline=false，补齐 SketchState 使后端 MASK 立即一致
    if (state.rotoStroke === false && readState(node)?.rotoStroke !== false) commit();
  }
  syncPaintParams(saved);
  state.syncPaintParams = syncPaintParams;
  syncRotoStroke(node);
  state.syncRotoStroke = syncRotoStroke;
  state.renderList = renderList; state.renderStrokeList = renderStrokeList;
  state.markTools = markTools; state.commit = commit;
  state.undo = undo; state.redo = redo; state.clearCurrent = clearCurrent; state.draw = draw;
  markTools(); syncSelection(); renderList(); renderStrokeList(); fitCanvas(); scheduleRefresh(state, () => state.refresh());
  log("canvas ready + 选择/变换（移动·缩放·旋转）");
  return state;
}

/* ---- 注册 ---- */
installPromptHook();
app.registerExtension({
  name: "HXD.HPainter",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;
    injectCSS();
    const created = nodeType.prototype.onNodeCreated;
    const computeSize = nodeType.prototype.computeSize;
    nodeType.prototype.computeSize = function () {
      const size = computeSize?.apply(this, arguments) || [360, 520];
      size[0] = Math.max(size[0], 320);
      size[1] = Math.max(size[1], 420);
      return size;
    };
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      createPreview(this); this.setSize([380, 540]);
      return result;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = configured?.apply(this, arguments);
      const s = createPreview(this);
      if (s) {
        const restored = injectedState(this);
        s.marks = restored.marks; s.removeMarks = restored.removeMarks; s.promptOn = restored.promptOn;
        s.savedPaint = restored.paint || null;
        // 同步内部值与模糊/补洞界面（顶层 blur 优先，老 state 回退 paint.blur）
        s.syncPaintParams(restored);
        s.syncRotoStroke?.(this);
        if (s.savedPaint) {
          s.maskRestored = false;   // 允许图像加载后重新载入笔迹
        }
        s.strokes = (restored.paint?.strokes || []).filter((x) => x && Array.isArray(x.pts));
        s.selected = -1; s.renderList?.(); s.renderStrokeList?.(); s.markTools?.();
        if (s.image) { s.refresh(); s.draw?.(); }
      }
      return result;
    };
    const resized = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function () { const result = resized?.apply(this, arguments); this.setDirtyCanvas?.(true, true); return result; };
  },
});
