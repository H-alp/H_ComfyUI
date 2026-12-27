// H_layoutBBox —— 在画布上画框、移动、八向缩放、编号、写描述的节点内嵌画板。
// 布局交互借鉴 ComfyUI-Pixaroma 的 LayoutBoxes（MIT 衍生，见
// licenses/ComfyUI-Pixaroma-LICENSE.txt），图源只被动接收：节点执行时后端按节点 id
// 存固定名源图并经 executed 回传，LoadImage / LoadImagePath 直连 URL；自动路径绝不重跑上游；
// 手动「重新加载」走局部执行（只跑本画板所在链，非全局 run）。
// 后端只消费框数据（hidden LayoutState），产出 boxes + 标注 preview。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
  resolvePanelSource, watchPanelSource, scheduleRefresh, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261227a";
import {
  CLASS, HIDDEN_INPUT, PROP, MAX_BOXES, MAX_DESC, MAX_TEXT, TYPES, DEFAULT_TYPE,
  colorOf, rgbaOf, inkOn, colorFor, rgbaFor, inkFor, parseColor, parseType,
  readState, writeState, injectedState, normRect, mergeRect,
  HANDLE, HANDLE_CURSOR, fitRect, boxPx, handlesOf, hitTest, dragRect,
} from "./hxd_shared/layout_bbox.mjs";

// JSON 导入解析：刻意内联在此、不从 layout_bbox.mjs 静态导入 jsonToBoxes。
// 原因：ESM 命名导入若在缓存的旧版 mjs 里找不到导出，会导致整块扩展脚本不执行
// （画板、按钮全消失）。这里只依赖旧版 mjs 早已存在的 normRect/parseColor/MAX_*，
// 所以新旧缓存都能加载。逻辑与 mjs 的 jsonToBoxes 保持逐字一致，测试锁定两者。
const IMPORT_KEYS = ["boxes", "elements", "layout", "layoutBoxes", "layout_boxes", "regions", "items"];
const _impNum = (v) => {
  if (typeof v === "boolean" || v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const _impText = (v, cap) => (typeof v === "string" ? v.slice(0, cap) : "");
const _impFirst = (obj, keys) => {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
};
function _decentral(v, size) { return (v + size / 2) / size; }
function _bboxToRect(b, unit, centralized = false, fmt = "", cw = 1024, ch = 1024) {
  if (!Array.isArray(b) || b.length < 4) return null;
  const a = _impNum(b[0]), bb = _impNum(b[1]), c = _impNum(b[2]), d = _impNum(b[3]);
  if ([a, bb, c, d].some((v) => v === null)) return null;
  let x0, y0, x1, y1;
  if (fmt === "xyxy" || fmt === "xyxy_pixel") { x0 = a; y0 = bb; x1 = c; y1 = d; }
  else { y0 = a; x0 = bb; y1 = c; x1 = d; }
  if (centralized) {
    x0 = _decentral(x0, cw); x1 = _decentral(x1, cw);
    y0 = _decentral(y0, ch); y1 = _decentral(y1, ch);
    return normRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  const k = 1 / unit;
  return normRect({ x: x0 * k, y: y0 * k, w: (x1 - x0) * k, h: (y1 - y0) * k });
}
function _boxToRect(o, unit, centralized = false, fmt = "", cw = 1024, ch = 1024) {
  const x = _impNum(_impFirst(o, ["x", "left"])), y = _impNum(_impFirst(o, ["y", "top"]));
  const w = _impNum(_impFirst(o, ["w", "width"])), h = _impNum(_impFirst(o, ["h", "height"]));
  if ([x, y, w, h].some((v) => v === null)) return null;
  if (centralized) {
    return normRect({ x: _decentral(x - w / 2, cw), y: _decentral(y - h / 2, ch),
                      w: w / cw, h: h / ch });
  }
  const k = 1 / unit;
  return normRect({ x: x * k, y: y * k, w: w * k, h: h * k });
}
function _coordUnit(list) {
  for (const v of list) {
    const n = _impNum(v);
    if (n !== null && Math.abs(n) > 1.5) return 1000;
  }
  return 1;
}
function jsonToBoxes(text, opts = {}) {
  const warnings = [];
  let data = text;
  if (typeof data === "string") {
    try { data = JSON.parse(data); }
    catch (_) { return { boxes: [], warnings: ["JSON 解析失败：不是合法的 JSON 文本"] }; }
  }
  // MOSSImageLayoutPrompt 输出带元信息：{summary,items,bbox_coord_space,bbox_format}。
  // 必须在提取数组前读标志，否则 abs_centralized 像素会被当 0..1000 缩到角落。
  let coordSpace = "", bboxFmt = "";
  if (data && !Array.isArray(data) && typeof data === "object") {
    coordSpace = typeof data.bbox_coord_space === "string" ? data.bbox_coord_space.toLowerCase() : "";
    bboxFmt = typeof data.bbox_format === "string" ? data.bbox_format.toLowerCase() : "";
    const key = IMPORT_KEYS.find((k) => Array.isArray(data[k]));
    const cd = key === undefined && data.compositional_deconstruction
      && typeof data.compositional_deconstruction === "object"
      && !Array.isArray(data.compositional_deconstruction)
      ? data.compositional_deconstruction : null;
    if (cd) {
      // Ideogram 4.6 text_to_image_v1 的框在 compositional_deconstruction.elements 内；
      // 仅当既有白名单未命中时才解包，MOSS 等格式完全走原路径。
      const cdKey = IMPORT_KEYS.find((k) => Array.isArray(cd[k]));
      data = cdKey ? cd[cdKey] : cd;
    } else if (key) data = data[key];
  }
  if (!Array.isArray(data)) return { boxes: [], warnings: ["未找到框数组（期望数组或 boxes/elements/layout 字段）"] };
  const centralized = coordSpace === "abs_centralized";
  const cw = _impNum(opts.imgW) > 0 ? _impNum(opts.imgW) : 1024;
  const ch = _impNum(opts.imgH) > 0 ? _impNum(opts.imgH) : 1024;
  const unitFor = (o) => centralized ? 1 : (Array.isArray(o.bbox) ? _coordUnit(o.bbox)
    : _coordUnit([o.x, o.y, o.w, o.h, o.left, o.top, o.width, o.height]));
  const boxes = [];
  const max = Number.isFinite(opts.max) && opts.max > 0 ? Math.floor(opts.max) : MAX_BOXES;
  for (const item of data) {
    if (boxes.length >= max) { warnings.push(`框数超过上限 ${max}，已截断`); break; }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const unit = unitFor(item);
    const rect = Array.isArray(item.bbox)
      ? _bboxToRect(item.bbox, unit, centralized, bboxFmt, cw, ch)
      : _boxToRect(item, unit, centralized, bboxFmt, cw, ch);
    if (!rect || rect.w <= 0 || rect.h <= 0) continue;
    const rawType = typeof item.type === "string" ? item.type.toLowerCase() : "";
    const label = typeof item.label === "string" ? item.label.toLowerCase() : "";
    let type = "object";
    if (rawType === "text" || label === "text") type = "text";
    else if (rawType === "character" || label === "character") type = "character";
    let color = "";
    const cp = item.color_palette || item.palette;
    if (Array.isArray(cp)) { for (const c of cp) { color = parseColor(c); if (color) break; } }
    if (!color) color = parseColor(_impFirst(item, ["color", "fill"]));
    boxes.push({
      x: rect.x, y: rect.y, w: rect.w, h: rect.h, type,
      desc: _impText(_impFirst(item, ["desc", "description", "caption"]), MAX_DESC),
      text: _impText(_impFirst(item, ["text", "content"]), MAX_TEXT),
      color,
    });
  }
  if (!boxes.length && !warnings.length) warnings.push("没有识别到有效的框（需 bbox 或 x/y/w/h）");
  return { boxes, warnings };
}

const NODE_TYPE = CLASS;
const W = "hxd_layout_bbox";
const WTYPE = "hxd_layout_bbox_ui";
const MIN_BOX_PX = 6;
const DEAD_PX = 3;
const GRAB = HANDLE / 2 + 3;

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

/* ---- 图源：与 InpaintCanvas / CropCanvas 同构的实时上游取图 ---- */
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
  const input = node.inputs?.find((item) => item.name === "background" || item.name === "图像" || item.name === "image");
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
/* ---- 画布尺寸：优先背景图比例，退化为 width/height widget ---- */
function canvasAspect(node, state) {
  if (state.iw > 0 && state.ih > 0) return state.iw / state.ih;
  const get = (name, dflt) => {
    const v = node.widgets?.find((item) => item.name === name)?.value;
    const f = Number(v);
    return Number.isFinite(f) && f > 0 ? f : dflt;
  };
  return get("width", 1024) / get("height", 1024);
}

function ellipsize(ctx, text, maxW) {
  const cap = Math.min(text.length, Math.ceil(maxW / 3) + 2);
  if (text.length <= cap && ctx.measureText(text).width <= maxW) return text;
  let lo = 1, hi = cap;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo).trimEnd() + "…";
}
function wrapLines(ctx, text, maxW, maxLines) {
  if (maxLines <= 0) return [];
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (let i = 0; i < words.length; i++) {
    const test = line ? line + " " + words[i] : words[i];
    if (line && ctx.measureText(test).width > maxW) {
      if (lines.length === maxLines - 1) return [...lines, ellipsize(ctx, words.slice(i).join(" "), maxW)];
      lines.push(line); line = words[i];
    } else line = test;
  }
  if (line) lines.push(lines.length === maxLines - 1 ? ellipsize(ctx, line, maxW) : line);
  return lines;
}

/* ---- 样式 ---- */
const CSS = `
.hxd-lb-canvas{position:relative;flex:1 1 0;min-height:0;box-sizing:border-box;pointer-events:auto;}
.hxd-lb-inner{position:absolute;inset:0;display:flex;flex-direction:column;gap:4px;padding:4px 6px 6px;
  box-sizing:border-box;overflow:hidden;font-family:system-ui,sans-serif;color:#ddd;pointer-events:auto;}
.hxd-lb-bar{display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:2px 0;flex:0 0 auto;}
.hxd-lb-bar button{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:3px;
  padding:2px 6px;font:10px system-ui,sans-serif;line-height:normal;cursor:pointer;box-sizing:border-box;}
.hxd-lb-bar button:hover{background:#3b414b;}
.hxd-lb-bar button.on{border-color:var(--primary);color:var(--primary);
  background:color-mix(in srgb,var(--primary) 12%,transparent);}
.hxd-lb-sep{width:1px;height:14px;background:#59616d;margin:0 2px;}
.hxd-lb-status{margin-left:auto;font-size:10px;color:#aaa;white-space:nowrap;}
/* 列表拖拽排序手柄（行最左）：顺序决定 id/<obj_N>/character_boxes 序号，故允许手动重排。 */
.hxd-lb-grip{flex:0 0 auto;width:12px;height:16px;line-height:16px;text-align:center;
  color:#8a929e;cursor:ns-resize;user-select:none;font-size:12px;touch-action:none;}
.hxd-lb-grip:hover{color:var(--primary);}
.hxd-lb-row.dragging{opacity:.42;}
.hxd-lb-row.drop-before{box-shadow:inset 0 2px 0 var(--primary);}
.hxd-lb-row.drop-after{box-shadow:inset 0 -2px 0 var(--primary);}
/* 视窗 / 列表分割条：上下拖动改列表高度，双击复位。 */
.hxd-lb-split{flex:0 0 auto;height:7px;cursor:ns-resize;touch-action:none;box-sizing:border-box;
  background:#2b2f37;border-top:1px solid #464e59;border-bottom:1px solid #464e59;position:relative;}
.hxd-lb-split::after{content:"";position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);
  width:28px;height:2px;border-radius:2px;background:#767f8c;}
.hxd-lb-split:hover::after,.hxd-lb-split.active::after{background:var(--primary);}
.hxd-lb-bar button.hxd-lb-apply{color:#8a929e;}
.hxd-lb-bar button.hxd-lb-apply.ready{color:#fff;border-color:var(--primary);
  background:color-mix(in srgb,var(--primary) 30%,transparent);}
.hxd-lb-viewport{position:relative;flex:1 1 0px;width:100%;min-height:200px;box-sizing:border-box;
  overflow:hidden;background:#20242b;border:1px solid #59616d;border-radius:4px;touch-action:none;}
.hxd-lb-viewport canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;}
.hxd-lb-list{flex:0 0 auto;height:110px;min-height:44px;overflow-y:auto;border:1px solid #59616d;border-radius:4px;
  background:#1c2026;box-sizing:border-box;padding:2px;}
.hxd-lb-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:1px 2px;font-size:10px;}
.hxd-lb-row.sel{background:color-mix(in srgb,var(--primary) 14%,transparent);border-radius:3px;}
/* 多选：Shift 加选的行用次级高亮，主框(最后点的)仍用 .sel 主高亮。 */
.hxd-lb-row.multi{background:color-mix(in srgb,var(--primary) 7%,transparent);border-radius:3px;}
.hxd-lb-row.multi.sel{background:color-mix(in srgb,var(--primary) 14%,transparent);}
/* 对齐菜单：点「对齐」按钮弹出，六个方向按选区外接框对齐。 */
.hxd-lb-align-pop{position:absolute;z-index:50;top:100%;left:0;display:grid;grid-template-columns:repeat(3,1fr);
  gap:3px;padding:5px;background:#24272d;border:1px solid #59616d;border-radius:4px;
  box-shadow:0 3px 10px rgba(0,0,0,.5);}
.hxd-lb-align{position:relative;}
.hxd-lb-type{flex:0 0 auto;background:#262b32;color:#ddd;border:1px solid #4a515c;border-radius:3px;
  font:10px system-ui,sans-serif;padding:1px 0;box-sizing:border-box;cursor:pointer;}
.hxd-lb-text{flex:1 1 100%;min-width:0;background:#22272e;color:#cfe8ff;border:1px solid #3d5a70;
  border-radius:3px;padding:1px 4px;font:10px system-ui,sans-serif;box-sizing:border-box;}
.hxd-lb-text::placeholder{color:#6c8294;}
.hxd-lb-badge{flex:0 0 auto;width:16px;height:16px;border-radius:50%;color:#111;font-weight:700;
  font-size:10px;text-align:center;line-height:16px;}
.hxd-lb-color{flex:0 0 auto;width:16px;height:16px;padding:0;border:1px solid #6a7280;border-radius:3px;
  background:transparent;cursor:pointer;box-sizing:border-box;}
.hxd-lb-color::-webkit-color-swatch-wrapper{padding:0;}
.hxd-lb-color::-webkit-color-swatch{border:none;border-radius:2px;}
.hxd-lb-color::-moz-color-swatch{border:none;border-radius:2px;}
.hxd-lb-row input[type=text]{flex:1 1 0;min-width:0;background:#262b32;color:#ddd;border:1px solid #4a515c;
  border-radius:3px;padding:1px 4px;font:10px system-ui,sans-serif;box-sizing:border-box;}
.hxd-lb-row button{background:transparent;color:#aaa;border:none;cursor:pointer;font-size:12px;padding:0 3px;}
.hxd-lb-row button:hover{color:#ff6b6b;}
.hxd-lb-empty{font-size:10px;color:#7a828e;padding:4px;text-align:center;}
.hxd-lb-import-mask{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10000;display:flex;align-items:center;justify-content:center;}
.hxd-lb-import-panel{width:min(560px,90vw);background:#22272e;border:1px solid #59616d;border-radius:8px;
  padding:12px;box-sizing:border-box;color:#ddd;font:12px system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.5);}
.hxd-lb-import-panel h4{margin:0 0 8px;font-size:13px;font-weight:600;color:#eaeaea;}
.hxd-lb-import-panel p{margin:2px 0 8px;font-size:10px;color:#9aa4b0;line-height:1.5;}
.hxd-lb-import-size{display:flex;align-items:center;gap:5px;margin:2px 0 8px;font-size:11px;color:#c8d0da;}
.hxd-lb-import-size input{width:72px;background:#16191e;color:#cfe8ff;border:1px solid #59616d;border-radius:3px;
  padding:3px 5px;font-size:11px;box-sizing:border-box;}
.hxd-lb-import-size-src{color:#e0b25a;font-size:10px;}
.hxd-lb-import-size-src.warn{color:#ff8a7a;font-weight:600;}
.hxd-lb-import-area{width:100%;height:220px;resize:vertical;box-sizing:border-box;background:#16191e;color:#cfe8ff;
  border:1px solid #3d5a70;border-radius:4px;padding:8px;font:11px/1.5 ui-monospace,monospace;}
.hxd-lb-import-msg{min-height:16px;margin:6px 0;font-size:11px;color:#e0b25a;}
.hxd-lb-import-msg.ok{color:#5ad08a;}
.hxd-lb-import-btns{display:flex;gap:6px;justify-content:flex-end;}
.hxd-lb-import-btns button{background:#30343c;color:#ddd;border:1px solid #59616d;border-radius:4px;
  padding:5px 12px;font:12px system-ui,sans-serif;cursor:pointer;}
.hxd-lb-import-btns button:hover{background:#3b414b;}
.hxd-lb-import-btns .go{background:var(--primary);border-color:var(--primary);color:#fff;}
`;
function injectCSS() {
  if (document.getElementById("hxd-layout-bbox-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-layout-bbox-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---- 主创建函数 ---- */
function createEditor(node) {
  if (node[W]) return node[W];
  const widget = node.widgets?.find((item) => item.name === "hxd_layout_state");
  const root = document.createElement("div"); root.className = "hxd-lb-canvas";
  const inner = document.createElement("div"); inner.className = "hxd-lb-inner";
  root.append(inner);
  const bar = document.createElement("div"); bar.className = "hxd-lb-bar";
  const viewport = document.createElement("div"); viewport.className = "hxd-lb-viewport";
  const canvas = document.createElement("canvas"); viewport.append(canvas);
  // 可拖动分割条：上下拖动改「画板 / 框列表」高度比，双击复位默认 110px。
  const split = document.createElement("div"); split.className = "hxd-lb-split";
  split.title = "上下拖动调整画板与框列表的高度（双击复位）";
  const list = document.createElement("div"); list.className = "hxd-lb-list";
  inner.append(bar, viewport, split, list);

  function button(label, title) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.title = title; return b;
  }
  // v0.7.6：导入 JSON 按钮暂时隐藏。
  // 根因：点导入时若画布尺寸不可信（width/height 接了上游且无执行回传），
  // ensureRealSize() → runWorkflowOnce() → app.queuePrompt({queueNodeIds: 下游所有输出节点})，
  // 会把画板下游的反推/生图等重型节点一路跑到最后一个输出节点。
  // 当前 partial execution 语义下无法"只取尺寸不跑下游"，故先隐藏；已有"接入 layout json 自动添加"路径可用。
  // 恢复方式：把下面改成 false（按钮创建/接线/弹层函数全部保留，随时可恢复）。
  const HIDE_IMPORT_BTN = true;
  const addBtn = button("＋ 框", "在画布中央新增一个框");
  const importBtn = button("导入 JSON", "粘贴 / 选择带布局的 JSON，自动生成框（官方 element 与本节点 boxes 都支持）");
  if (HIDE_IMPORT_BTN) importBtn.style.display = "none";
  const applyBtn = button("应用输入", "把上游连线输入的框写入画板（需先运行一次工作流）");
  const copyBtn = button("复制", "复制选中的框（含类型/描述/文字/颜色），紧跟其后插入并小幅错开");
  // 对齐：点按钮弹出六方向菜单，按选区外接框对齐（需 Shift/Ctrl 加选 ≥2 框）。
  const alignWrap = document.createElement("span"); alignWrap.className = "hxd-lb-align";
  const alignBtn = button("对齐 ▾", "把选中的框对齐到最先点的主框外边框（Shift/Ctrl 加选，主框不动）");
  const alignPop = document.createElement("div"); alignPop.className = "hxd-lb-align-pop";
  alignPop.style.display = "none";
  const ALIGN_MODES = [
    ["left", "左对齐"], ["hcenter", "水平居中"], ["right", "右对齐"],
    ["top", "顶对齐"], ["vcenter", "垂直居中"], ["bottom", "底对齐"],
  ];
  const alignTips = { left: "⬅", hcenter: "↔", right: "➡", top: "⬆", vcenter: "↕", bottom: "⬇" };
  for (const [mode, label] of ALIGN_MODES) {
    const ab = button(alignTips[mode], label);
    ab.addEventListener("pointerdown", (e) => e.stopPropagation());
    ab.addEventListener("click", (e) => {
      e.stopPropagation();
      const all = readState(node).boxes;
      if (state.multi.size < 2) { status.textContent = "先 Shift/Ctrl 加选至少 2 个框再对齐"; return; }
      writeState(node, alignBoxes(all, [...state.multi], mode, state.sel));
      alignPop.style.display = "none";
      markChanged();
      status.textContent = `${label}已应用（${state.multi.size} 框）`;
    });
    alignPop.append(ab);
  }
  alignWrap.append(alignBtn, alignPop);
  alignBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  alignBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    alignPop.style.display = alignPop.style.display === "none" ? "grid" : "none";
  });
  applyBtn.className = "hxd-lb-apply";
  const delBtn = button("删除", "删除选中的框");
  const clearBtn = button("清空", "删除所有框");
  const fitBtn = button("适应", "复位缩放");
  const reloadBtn = button("重新加载", "仅局部重跑画板所在链，让当前框与上游变化生效并刷新背景");
  const status = document.createElement("span"); status.className = "hxd-lb-status";
  bar.append(addBtn, copyBtn, alignWrap, importBtn, applyBtn, delBtn, clearBtn, Object.assign(document.createElement("span"), { className: "hxd-lb-sep" }), fitBtn, reloadBtn, status);

  const domWidget = node.addDOMWidget(W, WTYPE, root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 340,
  });
  domWidget.serialize = false;
  domWidget.computeLayoutSize = () => ({ minHeight: 340, minWidth: 1 });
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

  const state = {
    root, viewport, canvas, widget: domWidget, bar, list, split, status,
    listH: 110,  // 框列表当前像素高度，分割条拖动时更新
    img: null, iw: 0, ih: 0, zoom: 1, panX: 0, panY: 0,
    sel: -1, hover: -1, draft: null, drag: null, disposed: false,
    multi: new Set(),  // Shift 加选的索引集合；state.sel 恒为「主框」=最后点的那个（把手/字段编辑锚点）
    loaderKey: "", upstreamPreviewUrl: null, accent: systemAccent(), widgetRef: widget,
    incoming: null, incomingSig: "",  // 上游连线输入暂存的框；不自动写 properties
    appliedSig: "",  // 最近一次已写入画板的 incoming 签名：用于「应用输入」幂等，防重复点追加
    canvasW: 0, canvasH: 0,  // 后端 executed 回传的执行时画布尺寸（= width/height 入参，接上游时为真实值）
  };
  node[W] = state;
  // 输出口旁显示执行时真实画布宽高；只改 label 不改 name/type，连线与序列化零影响。
  // notify=false 供 draw() 每帧兜底：仅 label 真变化时才标脏，避免自激重绘。
  function syncPortLabels(notify = true) {
    const saved = node.properties?.hxdCanvasSize;
    const w = state.canvasW > 0 ? state.canvasW : (Number(saved?.w) || 0);
    const h = state.canvasH > 0 ? state.canvasH : (Number(saved?.h) || 0);
    const outs = node.outputs || [];
    const wOut = outs.find((o) => o.name === "width");
    const hOut = outs.find((o) => o.name === "height");
    const wl = w > 0 ? `${w} width` : "";
    const hl = h > 0 ? `${h} height` : "";
    let changed = false;
    if (wOut && wOut.label !== wl) { wOut.label = wl; changed = true; }
    if (hOut && hOut.label !== hl) { hOut.label = hl; changed = true; }
    if (changed && notify) node.setDirtyCanvas?.(true, true);
  }
  syncPortLabels();
  // 读回上次执行暂存的连线输入：框已随 workflow 序列化在画板里，故视为「已应用」不高亮，
  // 避免用户再点按钮重复追加。若之后清空了框，清空逻辑会把 appliedSig 清空并重新点亮按钮以便恢复。
  try {
    const cached = node.properties?.hxdIncoming;
    if (cached && Array.isArray(cached.boxes) && cached.boxes.length) {
      state.incoming = cached.boxes;
      state.incomingSig = cached.signature || "";
      state.appliedSig = cached.signature || "";  // 刷新即已应用，不再高亮、不再重复写入
      applyBtn.title = `清空框后可把上游输入的 ${cached.boxes.length} 个框写回画板`;
    }
  } catch (_) {}
  const ctx = canvas.getContext("2d");
  state.nodeRef = node;   // configure 延后回读用（onNodeCreated 早于 configure）
  state.renderList = () => renderList();

  /* ---- 列表排序纯函数（内联：绝不新增 mjs 静态导出，防旧缓存整块失效）----
   * from = 被拖框原索引，to = 目标索引（插入到该位）。顺序影响 id/<obj_N>/
   * character_boxes 序号，故拖动后必须 writeState + 重绘（编号与自动色都按新位置重排）。
   */
  function reorderBoxes(boxes, from, to) {
    const arr = (boxes || []).slice(0, MAX_BOXES);
    if (!Number.isFinite(from) || !Number.isFinite(to) ||
        from < 0 || from >= arr.length || to < 0 || to >= arr.length || from === to) return arr;
    const [moved] = arr.splice(from, 1);
    arr.splice(to, 0, moved);
    return arr;
  }
  state.reorderBoxes = reorderBoxes;

  /* ---- 复制框纯函数（同样内联，理由同上）----
   * 复制选中框：字段全保留（type/desc/text/color），紧跟其后插入，小幅错开以便看清。
   * 错开方向在溢出画布时反向；越界 / 满额时原样返回。不改入参。
   */
  function copyBoxAt(boxes, i, off) {
    const arr = (boxes || []).slice(0, MAX_BOXES);
    if (!Number.isFinite(i) || i < 0 || i >= arr.length || arr.length >= MAX_BOXES) return arr;
    const src = arr[i];
    const d = Number.isFinite(off) ? off : 0.04;
    let x = Math.max(0, src.x + d), y = Math.max(0, src.y + d);
    if (x + src.w > 1) x = Math.max(0, src.x - d);
    if (y + src.h > 1) y = Math.max(0, src.y - d);
    const dup = normRect({ x, y, w: src.w, h: src.h });
    dup.type = src.type; dup.desc = src.desc; dup.text = src.text; dup.color = src.color;
    const out = arr.slice();
    out.splice(i + 1, 0, dup);
    return out;
  }
  state.copyBoxAt = copyBoxAt;

  /* ---- 多选：对齐 / 批量复制 / 整体拖动 纯函数（同样内联，理由同上）----
   * indices 为选中索引数组；输入 boxes 一律不改（返回新数组/新几何）。
   */
  /** 选区外接框：{minX,minY,maxX,maxY}。indices 为空返回 null。 */
  function boundsOf(boxes, indices) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0;
    for (const i of indices) {
      const b = boxes[i];
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h); n++;
    }
    return n ? { minX, minY, maxX, maxY } : null;
  }
  /** 对齐到主框外边框：mode ∈ left/hcenter/right/top/vcenter/bottom。
   *  以 anchor（最先点选的主框）的边/中心为基准，其他选中框贴过去；anchor 自身不动。
   *  只改 x/y，保留 type/text/desc/color。 */
  function alignBoxes(boxes, indices, mode, anchor) {
    const out = (boxes || []).slice(0, MAX_BOXES).map((b) => ({ ...(b || {}) }));
    const ref = out[anchor];
    if (!ref || !Number.isFinite(ref.x) || !Number.isFinite(ref.y)) return out;
    const idx = new Set(indices);
    for (let i = 0; i < out.length; i++) {
      if (!idx.has(i) || i === anchor || !out[i] || !Number.isFinite(out[i].x)) continue;
      const b = out[i];
      if (mode === "left") b.x = ref.x;
      else if (mode === "hcenter") b.x = ref.x + ref.w / 2 - b.w / 2;
      else if (mode === "right") b.x = ref.x + ref.w - b.w;
      else if (mode === "top") b.y = ref.y;
      else if (mode === "vcenter") b.y = ref.y + ref.h / 2 - b.h / 2;
      else if (mode === "bottom") b.y = ref.y + ref.h - b.h;
      else continue;
      const r = normRect(b); b.x = r.x; b.y = r.y; b.w = r.w; b.h = r.h;
    }
    return out;
  }
  /** 批量复制：复制每个选中框，紧跟各自其后错开插入；满额停止。 */
  function copyBoxesMulti(boxes, indices) {
    let out = (boxes || []).slice(0, MAX_BOXES);
    // 必须从大到小：从小到大 splice 插入会让后续目标索引错位（真实 bug，测试锁定）。
    const idx = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0 && i < out.length)
      .sort((a, b) => b - a);
    for (const i of idx) {
      if (out.length >= MAX_BOXES) break;
      const src = out[i];
      const d = 0.04;
      let x = Math.max(0, src.x + d), y = Math.max(0, src.y + d);
      if (x + src.w > 1) x = Math.max(0, src.x - d);
      if (y + src.h > 1) y = Math.max(0, src.y - d);
      const dup = normRect({ x, y, w: src.w, h: src.h });
      dup.type = src.type; dup.desc = src.desc; dup.text = src.text; dup.color = src.color;
      dup._hxdDup = true;  // 临时标记：按钮据此定位新框；writeState 只挑固定字段，不会写入
      out.splice(i + 1, 0, dup);
    }
    return out;
  }
  /** 整体拖动：把主框的位移 (dx,dy) 应用到每个选中框，返回新几何数组（按索引）。 */
  function groupMove(boxes, indices, dx, dy) {
    return (boxes || []).map((b, i) => {
      if (!indices.includes(i) || !b) return b;
      // 只平移不改尺寸：x/y 钳到 [0, 1-w/h]，保证整框留在画布内。
      const w = Math.abs(b.w), h = Math.abs(b.h);
      const x = Math.min(1 - w, Math.max(0, b.x + dx));
      const y = Math.min(1 - h, Math.max(0, b.y + dy));
      return { ...b, x, y };
    });
  }
  Object.assign(state, { boundsOf, alignBoxes, copyBoxesMulti, groupMove });

  /* ---- 框列表 UI ---- */
  function renderList() {
    if (state.disposed) return;
    list.replaceChildren();
    const boxes = readState(node).boxes;
    reconcileSel(boxes.length);
    if (!boxes.length) {
      const e = document.createElement("div"); e.className = "hxd-lb-empty";
      e.textContent = "在画布空白处拖动画框，或点「＋ 框」新增"; list.append(e); return;
    }
    boxes.forEach((b, i) => {
      const row = document.createElement("div");
      row.className = "hxd-lb-row" + (state.multi.has(i) ? " multi" : "") + (i === state.sel ? " sel" : "");
      // 点行本体选中；按住 Shift/Ctrl/Cmd 加选。内部控件各自 stopPropagation，
      // 但也在自己的 click 里透传修饰键，避免「点到输入框就退回单选」。
      row.addEventListener("click", (e) => {
        select(i, addKey(e));
      });
      // 行首拖拽手柄：上下拖动改变框次序（影响 id / <obj_N> / character_boxes 序号）。
      const grip = document.createElement("span"); grip.className = "hxd-lb-grip";
      grip.textContent = "⋮⋮";
      grip.title = "按住上下拖动调整框次序（编号与角色序号随之改变）";
      grip.addEventListener("pointerdown", (e) => {
        e.stopPropagation(); e.preventDefault();
        if (e.button !== 0) return;
        row.classList.add("dragging");
        try { grip.setPointerCapture(e.pointerId); } catch (_) {}
        const clearMarks = () => list.querySelectorAll(".hxd-lb-row")
          .forEach((r) => r.classList.remove("drop-before", "drop-after"));
        const move = (ev) => {
          const rows = [...list.querySelectorAll(".hxd-lb-row")];
          let to = i;
          for (let k = 0; k < rows.length; k++) {
            const r = rows[k].getBoundingClientRect();
            if (ev.clientY <= r.bottom) { to = k; break; }
          }
          clearMarks();
          if (rows[to] && to !== i) {
            const rr = rows[to].getBoundingClientRect();
            rows[to].classList.add(ev.clientY < rr.top + rr.height / 2 ? "drop-before" : "drop-after");
          }
          state.listDropTo = to;
        };
        const up = () => {
          grip.removeEventListener("pointermove", move);
          grip.removeEventListener("pointerup", up);
          grip.removeEventListener("pointercancel", up);
          try { grip.releasePointerCapture(e.pointerId); } catch (_) {}
          clearMarks(); row.classList.remove("dragging");
          const to = state.listDropTo; state.listDropTo = null;
          if (!Number.isFinite(to) || to === i) return;
          const all = readState(node).boxes;
          if (all.length < 2) return;
          writeState(node, reorderBoxes(all, i, to));
          // 选中态跟随被拖的框：把整个多选集合的索引映射不随重排变（框内容跟随），这里仅主框定位。
          setSole(to); markChanged();
          status.textContent = `已调整次序：第 ${i + 1} → 第 ${to + 1} 框`;
        };
        grip.addEventListener("pointermove", move);
        grip.addEventListener("pointerup", up);
        grip.addEventListener("pointercancel", up);
      });
      const badge = document.createElement("span"); badge.className = "hxd-lb-badge";
      badge.style.background = rgbaFor(b, i); badge.style.color = inkFor(b, i);
      badge.textContent = String(i + 1);
      badge.title = `<obj_${i + 1}>`;
      // 类型下拉：object / character / text（对齐 MOSS 官方 label 语义）。
      const typeSel = document.createElement("select"); typeSel.className = "hxd-lb-type";
      const TYPE_LABELS = { object: "物体", character: "角色", text: "文字" };
      for (const t of TYPES) {
        const opt = document.createElement("option"); opt.value = t;
        opt.textContent = TYPE_LABELS[t] || t; typeSel.append(opt);
      }
      typeSel.value = parseType(b.type);
      typeSel.title = "框类型：物体 / 角色 / 文字（文字框会在框内渲染标注文字）";
      typeSel.addEventListener("pointerdown", (e) => e.stopPropagation());
      typeSel.addEventListener("click", (e) => { e.stopPropagation(); if (addKey(e)) select(i, true); });
      typeSel.addEventListener("change", () => {
        const all = readState(node).boxes;
        if (!all[i]) return;
        all[i].type = parseType(typeSel.value);
        writeState(node, all); markChanged();  // 重建列表以显示/隐藏文字输入框
      });
      // 原生存色器：空色显示自动调色板色作为预览，改动后写回该框（不重排列表）。
      const swatch = document.createElement("input"); swatch.type = "color";
      swatch.className = "hxd-lb-color";
      const rgbHex = (c) => "#" + c.map((n) => n.toString(16).padStart(2, "0")).join("");
      swatch.value = b.color || rgbHex(colorFor(b, i));
      swatch.title = "点击改本框颜色 · 双击恢复自动配色";
      swatch.addEventListener("pointerdown", (e) => e.stopPropagation());
      swatch.addEventListener("click", (e) => { e.stopPropagation(); if (addKey(e)) select(i, true); });
      swatch.addEventListener("input", () => {
        const all = readState(node).boxes;
        if (!all[i]) return;
        all[i].color = parseColor(swatch.value);
        writeState(node, all);
        // 只更新徽章与画布，避免重建 input 打断取色器交互。
        badge.style.background = rgbaFor(all[i], i); badge.style.color = inkFor(all[i], i);
        node.setDirtyCanvas?.(true, true); draw();
        try { app.graph?.change?.(); } catch (_) {}
      });
      swatch.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        const all = readState(node).boxes;
        if (!all[i]) return;
        all[i].color = "";
        writeState(node, all); markChanged();
      });
      const input = document.createElement("input"); input.type = "text";
      input.value = b.desc; input.placeholder = "描述 / 提示词…"; input.maxLength = MAX_DESC;
      input.addEventListener("pointerdown", (e) => e.stopPropagation());
      // 普通点击只定位光标打字，不 select（select 可能重建列表销毁本 input）；
      // 仅按住 Shift/Ctrl/Cmd 时才把这一行加选。
      input.addEventListener("click", (e) => { e.stopPropagation(); if (addKey(e)) select(i, true); });
      // input 事件实时写回：change 只在失焦时触发，画布 pointerdown 的 preventDefault
      // 会阻止输入框失焦，导致拖拽前输入的描述丢失。不重建列表以免打断连续输入。
      input.addEventListener("input", () => {
        const all = readState(node).boxes;
        if (!all[i]) return;
        all[i].desc = input.value;
        writeState(node, all); node.setDirtyCanvas?.(true, true); draw();
        try { app.graph?.change?.(); } catch (_) {}
      });
      const del = document.createElement("button"); del.textContent = "×"; del.title = "删除此框";
      del.addEventListener("pointerdown", (e) => e.stopPropagation());
      del.addEventListener("click", (e) => { e.stopPropagation(); removeBox(i); });
      row.addEventListener("pointerdown", (e) => e.stopPropagation());
      row.append(grip, badge, typeSel, swatch, input, del);
      // 文字框专属：要渲染/标注在框内的文字（与 desc 描述分开，对齐官方 text 字段）。
      if (parseType(b.type) === "text") {
        const textInput = document.createElement("input"); textInput.type = "text";
        textInput.className = "hxd-lb-text";
        textInput.value = b.text || ""; textInput.placeholder = "框内标注文字…"; textInput.maxLength = MAX_TEXT;
        textInput.addEventListener("pointerdown", (e) => e.stopPropagation());
        textInput.addEventListener("click", (e) => { e.stopPropagation(); if (addKey(e)) select(i, true); });
        // 同 desc：用 input 实时写回，防止拖拽画布时未失焦导致文字丢失。
        textInput.addEventListener("input", () => {
          const all = readState(node).boxes;
          if (!all[i]) return;
          all[i].text = textInput.value;
          writeState(node, all); node.setDirtyCanvas?.(true, true); draw();
          try { app.graph?.change?.(); } catch (_) {}
        });
        row.append(textInput);
      }
      list.append(row);
    });
  }
  function markChanged() {
    node.setDirtyCanvas?.(true, true);
    renderList(); draw();
    try { app.graph?.change?.(); } catch (_) {}
  }
  /** add=true：Shift/Ctrl/Cmd 加选（toggle 进 multi）；否则清空 multi 只选 i。
   *  主框 sel = 「最先点的那个框」：加选不让它漂移（对齐以它为基准），
   *  若取消的正是主框，则退到剩余里索引最小的框。 */
  function select(i, add) {
    const prevSel = state.sel, prevMulti = [...state.multi].sort().join(",");
    if (add) {
      if (i < 0) return;
      const had = state.multi.has(i);
      if (had) state.multi.delete(i); else state.multi.add(i);
      if (state.sel === i && had) {
        let first = Infinity;
        for (const k of state.multi) if (Number.isFinite(k) && k < first) first = k;
        state.sel = state.multi.size ? first : -1;
      } else if (state.sel < 0 && state.multi.size) {
        state.sel = [...state.multi][0];
      }
    } else {
      state.multi = new Set(i >= 0 ? [i] : []);
      state.sel = i;
    }
    // 选中状态没变就不重建列表：renderList 会 replaceChildren 销毁正在输入的
    // 描述框/文字框 input（点输入框会触发 select），导致光标丢失、打不了字。
    if (state.sel === prevSel && [...state.multi].sort().join(",") === prevMulti) {
      draw(); return;
    }
    renderList(); draw();
  }
  /** 设为单选（清多选），不改 render/draw —— 供增删导入等批量动作调用。 */
  function setSole(i) { state.sel = i; state.multi = new Set(i >= 0 ? [i] : []); }
  /** 每次状态变动后规整选中集合：剔除越界索引，保证 sel 在 multi 里（或为空）。 */
  function reconcileSel(len) {
    for (const i of [...state.multi]) if (i >= len) state.multi.delete(i);
    if (state.sel >= len) state.sel = state.multi.size ? [...state.multi].pop() : len - 1;
    if (!state.multi.size && state.sel >= 0 && state.sel < len) state.multi.add(state.sel);
  }
  function removeBox(i) {
    const all = readState(node).boxes;
    if (i < 0 || i >= all.length) return;
    // 若删的框在多选集合里，整组一起删；否则只删单个。
    const del = state.multi.has(i) && state.multi.size > 1 ? [...state.multi].sort((a, b) => b - a) : [i];
    for (const k of del) all.splice(k, 1);
    writeState(node, all);
    state.multi = new Set(); state.sel = Math.min(i, all.length - 1);
    reconcileSel(all.length); markChanged();
  }

  /* ---- 导入 JSON：粘贴/选文件 → jsonToBoxes → writeState ---- */
  function openImportDialog() {
    if (state.importDialog) return;
    const mask = document.createElement("div"); mask.className = "hxd-lb-import-mask";
    const panel = document.createElement("div"); panel.className = "hxd-lb-import-panel";
    const title = document.createElement("h4"); title.textContent = "导入布局 JSON";
    const help = document.createElement("p");
    help.textContent = "支持官方 element（bbox 0..1000）、本节点 boxes（x/y/w/h 0..1）、以及 {boxes/elements/layout:[...]} 包装。" +
      "位置、大小、类型、描述、文字、颜色会自动还原成框。导入为追加，不会删除已画的框。";
    // 还原画布尺寸：MOSS 的 abs_centralized 是中心化绝对像素，必须按生成时的画布宽高还原。
    // 默认值来源优先级：后端 executed 回传（执行时 width/height 真实入参，接上游连线也准）> widget。
    // 关键：背景图只是画框参考图（尺寸可能与生成画布完全不同），绝不作为还原基准。
    const sizeRow = document.createElement("div"); sizeRow.className = "hxd-lb-import-size";
    const sizeLabel = document.createElement("span");
    sizeLabel.textContent = "还原画布尺寸";
    const wInput = document.createElement("input"); wInput.type = "number"; wInput.min = "64"; wInput.max = "16384"; wInput.step = "8";
    const hInput = document.createElement("input"); hInput.type = "number"; hInput.min = "64"; hInput.max = "16384"; hInput.step = "8";
    wInput.title = "MOSS 输出 bbox 时用的画布宽（宽高比及绝对像素还原基准）";
    hInput.title = "MOSS 输出 bbox 时用的画布高";
    const mul = document.createElement("span"); mul.textContent = "×";
    const sizeSrc = document.createElement("span"); sizeSrc.className = "hxd-lb-import-size-src";
    // 尺寸来源优先级：本次执行回传 > node.properties 里上次执行存下的 > widget 残留值。
    // widget 接了上游连线后显示的是默认 1024，用它还原中心化坐标必变形，
    // 故这种情况必须醒目标红，提示先运行或手填。
    const saved = node.properties?.hxdCanvasSize;
    const widgetW = Number(node.widgets?.find((w) => w.name === "width")?.value) || 1024;
    const widgetH = Number(node.widgets?.find((w) => w.name === "height")?.value) || 1024;
    // width/height 接上游连线时，widget 只是残留 1024；此时 properties 里存下的尺寸
    // 也可能是上次用残留值导入时确认的错误值，绝不能当"可信执行尺寸"直接用于还原。
    const wiredDims = (node.inputs || []).some((i) =>
      (i.name === "width" || i.name === "height") && i.link != null);
    let defW, defH, srcText, reliable;
    if (state.canvasW > 0 && state.canvasH > 0) {
      defW = state.canvasW; defH = state.canvasH;
      srcText = "（本次执行画布尺寸，可改）"; reliable = true;
    } else if (saved && Number(saved.w) > 0 && Number(saved.h) > 0 && !wiredDims) {
      // 没接上游：widget/存下来的就是真实尺寸，可直接采信
      defW = Number(saved.w); defH = Number(saved.h);
      srcText = "（上次保存的画布尺寸，可改）"; reliable = true;
    } else if (saved && Number(saved.w) > 0 && Number(saved.h) > 0) {
      // 接了上游但只有上次存值：显示作参考，点导入时强制自动运行校准为执行尺寸
      defW = Number(saved.w); defH = Number(saved.h);
      srcText = "（上次值仅参考，导入时自动校准为执行画布尺寸）"; reliable = false;
    } else {
      defW = widgetW; defH = widgetH;
      if (wiredDims) {
        // 接上游却无执行回传也无存值：widget 是残留 1024，必须自动校准
        srcText = "⚠ width/height 接了上游，此处是残留 1024——导入时自动校准；也可手填真实尺寸";
        reliable = false;
      } else {
        // 没接上游：widget 值就是用户设的真实尺寸，可直接用
        srcText = "（width/height 输入值，可改）"; reliable = true;
      }
    }
    wInput.value = String(defW); hInput.value = String(defH);
    sizeSrc.textContent = srcText;
    if (!reliable) sizeSrc.classList.add("warn");
    wInput.addEventListener("pointerdown", (e) => e.stopPropagation());
    hInput.addEventListener("pointerdown", (e) => e.stopPropagation());
    sizeRow.append(sizeLabel, wInput, mul, hInput, sizeSrc);
    const area = document.createElement("textarea"); area.className = "hxd-lb-import-area";
    area.placeholder = '粘贴 JSON，例如：\n[{"type":"obj","bbox":[200,100,500,400],"desc":"左边的猫","label":"character"}]';
    area.spellcheck = false;
    const fileRow = document.createElement("div"); fileRow.className = "hxd-lb-import-btns";
    fileRow.style.justifyContent = "flex-start";
    const fileInput = document.createElement("input"); fileInput.type = "file"; fileInput.accept = ".json,application/json";
    fileInput.style.display = "none";
    const fileBtn = button("选 .json 文件", "从本地读取 UTF-8 JSON 文件填入文本框");
    fileBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => { area.value = String(reader.result || ""); msg.textContent = ""; msg.className = "hxd-lb-import-msg"; };
      reader.onerror = () => { msg.textContent = "文件读取失败"; msg.className = "hxd-lb-import-msg"; };
      reader.readAsText(f, "utf-8");
    });
    fileRow.append(fileBtn, fileInput);
    const msg = document.createElement("div"); msg.className = "hxd-lb-import-msg";
    const btns = document.createElement("div"); btns.className = "hxd-lb-import-btns";
    const cancelBtn = button("取消", "关闭");
    const goBtn = button("导入", "解析并追加到画板"); goBtn.className = "go";
    btns.append(cancelBtn, goBtn);
    panel.append(title, help, sizeRow, fileRow, area, msg, btns);
    mask.append(panel);
    document.body.append(mask);
    state.importDialog = mask;

    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const close = () => {
      document.removeEventListener("keydown", onKey, true);
      mask.remove(); state.importDialog = null;
    };
    mask.addEventListener("pointerdown", (e) => { e.stopPropagation(); if (e.target === mask) close(); });
    mask.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    panel.addEventListener("pointerdown", (e) => e.stopPropagation());
    area.addEventListener("pointerdown", (e) => e.stopPropagation());
    document.addEventListener("keydown", onKey, true);
    state.importDialog._cleanup = () => document.removeEventListener("keydown", onKey, true);

    cancelBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    cancelBtn.addEventListener("click", (e) => { e.stopPropagation(); close(); });
    goBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    let autoRunTried = false;  // 自动取尺寸只试一次，避免执行失败/未回传时反复自激
    let sizeWaiters = [];      // 等真实尺寸的回调队列（打开取尺寸/点导入都挂这里，取到后统一执行）
    // 把 executed 回传的真实画布宽高回填到输入框（接上游时 widget 是残留 1024，绝不用于还原）。
    const fillRealSize = () => {
      if (!(state.canvasW > 0 && state.canvasH > 0)) return false;
      wInput.value = String(state.canvasW);
      hInput.value = String(state.canvasH);
      sizeSrc.textContent = "（自动运行获取的执行画布尺寸，可改）";
      sizeSrc.classList.remove("warn");
      reliable = true;
      return true;
    };
    // 自动跑一次画板链取真实尺寸（只到画板输出 DisplayAny，不跑 LLM）。
    // 打开弹层时即触发并回填 —— 用户既不用手填，也不用先手动运行一次工作流。
    // onDone：尺寸就绪后执行的回调；若正在取尺寸则排队，取到后统一回调。
    const ensureRealSize = (onDone) => {
      if (state.disposed) return;
      if (reliable || fillRealSize()) { if (onDone) onDone(); return; }
      if (onDone) sizeWaiters.push(onDone);
      if (autoRunTried) return;  // 已在跑，等 afterRun 统一回调
      autoRunTried = true;
      msg.textContent = "画布尺寸未知，正在运行画板链获取真实尺寸…";
      msg.className = "hxd-lb-import-msg";
      void runWorkflowOnce(state, {
        node,
        beforeRun: () => writeState(node, readState(node).boxes),
        afterRun: () => {
          if (state.disposed) return;
          if (fillRealSize()) {
            const waiters = sizeWaiters; sizeWaiters = [];
            for (const cb of waiters) { try { cb(); } catch (_) { /* 单个回调失败不影响其他 */ } }
          } else {
            sizeWaiters = [];
            msg.textContent = "自动运行未拿到画布尺寸，请手填真实宽高（如 768×1536）后再导入";
            msg.className = "hxd-lb-import-msg";
          }
        },
        status: (m) => { if (!state.disposed) { msg.textContent = m; msg.className = "hxd-lb-import-msg"; } },
      });
    };
    goBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const raw = area.value.trim();
      if (!raw) { msg.textContent = "请先粘贴 JSON 或选择文件"; msg.className = "hxd-lb-import-msg"; return; }
      // 尺寸还没就绪（打开时的自动取尺寸仍在跑/刚失败）：挂起导入，取到真实尺寸后自动继续。
      if (!reliable && !(state.canvasW > 0 && state.canvasH > 0)) {
        ensureRealSize(() => { goBtn.click();  // 用回填的真实尺寸重走下面的导入逻辑
        });
        return;
      }
      // 中心化坐标（MOSS 输出）按导入弹层里的「还原画布尺寸」还原——用户可见可改。
      // 默认取后端 executed 回传的执行时画布尺寸（width/height 真实入参，接上游连线也准），
      // 未执行才取 widget。绝不取背景图尺寸：背景只是画框参考图，与生成画布可完全不同
      // （用背景尺寸还原框会缩到中间且比例错）。
      const imgW = Math.max(64, Math.min(16384, Number(wInput.value) || 1024));
      const imgH = Math.max(64, Math.min(16384, Number(hInput.value) || 1024));
      // 记住本次确认的画布尺寸（含用户手填的），下次导入优先用它。
      node.properties = node.properties || {};
      node.properties.hxdCanvasSize = { w: imgW, h: imgH };
      state.canvasW = imgW; state.canvasH = imgH;
      syncPortLabels();
      const { boxes, warnings } = jsonToBoxes(raw, {
        max: MAX_BOXES - readState(node).boxes.length, imgW, imgH,
      });
      if (!boxes.length) {
        msg.textContent = "未导入任何框：" + (warnings.join("；") || "无有效数据");
        msg.className = "hxd-lb-import-msg";
        return;
      }
      const all = readState(node).boxes;
      for (const b of boxes) { if (all.length >= MAX_BOXES) break; all.push(b); }
      writeState(node, all);
      setSole(all.length - 1);
      markChanged();
      const note = warnings.length ? "（" + warnings.join("；") + "）" : "";
      msg.textContent = `已导入 ${boxes.length} 个框` + note;
      msg.className = "hxd-lb-import-msg ok";
    });
    // 弹层一打开就自动取真实画布尺寸并回填宽高框——用户不用手填、也不用先手动运行一次。
    // 已有可信尺寸则不跑；接上游且只看得到残留 1024 时，自动局部执行一次拿真实回传。
    ensureRealSize();
    area.focus();
  }

  /* ---- 绘制 ---- */
  function draw() {
    if (state.disposed) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    const aspect = canvasAspect(node, state);
    const rect = fitRect(aspect, cw, ch);
    if (!rect.w || !rect.h) { status.textContent = "画布尺寸无效"; return; }
    state.rectInfo = rect;
    // 画布底
    if (state.img) {
      ctx.drawImage(state.img, rect.x, rect.y, rect.w, rect.h);
      ctx.fillStyle = "rgba(0,0,0,0.18)"; ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    } else {
      ctx.fillStyle = "#2a2a2a"; ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      ctx.strokeStyle = "rgba(255,255,255,0.07)"; ctx.lineWidth = 1;
      ctx.beginPath();
      for (const f of [1 / 3, 2 / 3]) {
        const gx = Math.round(rect.x + rect.w * f) + 0.5, gy = Math.round(rect.y + rect.h * f) + 0.5;
        ctx.moveTo(gx, rect.y); ctx.lineTo(gx, rect.y + rect.h);
        ctx.moveTo(rect.x, gy); ctx.lineTo(rect.x + rect.w, gy);
      }
      ctx.stroke();
    }
    ctx.strokeStyle = "rgba(255,255,255,0.22)"; ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(rect.x) + 0.5, Math.round(rect.y) + 0.5, Math.round(rect.w) - 1, Math.round(rect.h) - 1);

    const boxes = readState(node).boxes.map((b) => ({ ...b }));
    const d = state.draft;
    if (d && d.groupIndices && d.groupStart && d.startRect) {
      // 整组拖动预览：按主框位移量移动全部选中框（不改状态，仅画）。
      const dx = d.rect.x - d.startRect.x, dy = d.rect.y - d.startRect.y;
      const moved = groupMove(boxes, d.groupIndices, dx, dy);
      d.groupIndices.forEach((gi) => { if (boxes[gi]) Object.assign(boxes[gi], moved[gi]); });
    } else if (d && d.index >= 0 && boxes[d.index]) Object.assign(boxes[d.index], d.rect);

    ctx.save();
    ctx.beginPath(); ctx.rect(rect.x, rect.y, rect.w, rect.h); ctx.clip();
    boxes.forEach((b, i) => {
      const p = boxPx(b, rect);
      const hot = i === state.sel || state.multi.has(i) || i === state.hover;
      const type = parseType(b.type);
      ctx.fillStyle = rgbaFor(b, i, hot ? 0.26 : 0.16); ctx.fillRect(p.x, p.y, p.w, p.h);
      // 类型区分：object 实线 / character 双线 / text 虚线（对齐 MOSS label 语义）。
      ctx.strokeStyle = rgbaFor(b, i); ctx.lineWidth = (i === state.sel || state.multi.has(i)) ? 2.5 : 2;
      if (type === "text") ctx.setLineDash([7, 4]);
      ctx.strokeRect(p.x + 1, p.y + 1, Math.max(0, p.w - 2), Math.max(0, p.h - 2));
      if (type === "character") {
        ctx.lineWidth = 1;
        ctx.strokeRect(p.x + 4, p.y + 4, Math.max(0, p.w - 8), Math.max(0, p.h - 8));
      }
      ctx.setLineDash([]);
      const badgeR = 9, font = 11;
      if (b.desc && p.w > badgeR * 4 && p.h > badgeR * 2 + font + 6) {
        ctx.save();
        ctx.beginPath(); ctx.rect(p.x + 2, p.y + 2, p.w - 4, p.h - 4); ctx.clip();
        ctx.font = `600 ${font}px "Segoe UI", system-ui, sans-serif`; ctx.textBaseline = "top";
        const lineH = font + 3, top = p.y + badgeR * 2 + 8;
        const maxLines = Math.max(0, Math.floor((p.y + p.h - 4 - top) / lineH));
        ctx.lineWidth = 3; ctx.strokeStyle = "rgba(0,0,0,0.7)"; ctx.fillStyle = "#fff";
        wrapLines(ctx, b.desc, p.w - 12, maxLines).forEach((ln, k) => {
          ctx.strokeText(ln, p.x + 6, top + k * lineH); ctx.fillText(ln, p.x + 6, top + k * lineH);
        });
        ctx.restore();
      }
      // 文字框：居中画要标注/渲染的文字（官方 text 字段），醒目大字 + 描边。
      if (type === "text" && b.text && p.w > 20 && p.h > font + 8) {
        ctx.save();
        ctx.beginPath(); ctx.rect(p.x + 2, p.y + 2, p.w - 4, p.h - 4); ctx.clip();
        ctx.font = `700 ${Math.min(28, Math.max(13, Math.round(p.h / 3)))}px "Segoe UI", system-ui, sans-serif`;
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.lineWidth = 3; ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.fillStyle = "#fff";
        const midX = p.x + p.w / 2, midY = p.y + p.h / 2;
        ctx.strokeText(b.text, midX, midY); ctx.fillText(b.text, midX, midY);
        ctx.textAlign = "start"; ctx.restore();
      }
      const cx = p.x + badgeR + 4, cy = p.y + badgeR + 4;
      ctx.beginPath(); ctx.arc(cx, cy, badgeR, 0, Math.PI * 2);
      ctx.fillStyle = rgbaFor(b, i); ctx.fill();
      ctx.fillStyle = inkFor(b, i); ctx.font = `700 ${font}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(String(i + 1), cx, cy + 0.5);
      ctx.textAlign = "start";
      if (type !== "object") {
        ctx.fillStyle = rgbaFor(b, i); ctx.font = `700 9px "Segoe UI", system-ui, sans-serif`;
        ctx.textAlign = "left"; ctx.textBaseline = "middle";
        ctx.fillText(type === "text" ? "文" : "角", cx + badgeR + 3, cy);
        ctx.textAlign = "start";
      }
    });
    if (d && d.index < 0 && d.rect) {
      const p = boxPx(d.rect, rect), i = boxes.length;
      ctx.fillStyle = rgbaOf(i, 0.14); ctx.fillRect(p.x, p.y, p.w, p.h);
      ctx.setLineDash([6, 4]); ctx.strokeStyle = rgbaOf(i); ctx.lineWidth = 2;
      ctx.strokeRect(p.x + 1, p.y + 1, Math.max(0, p.w - 2), Math.max(0, p.h - 2)); ctx.setLineDash([]);
    }
    ctx.restore();

    const s = state.sel;
    if (s >= 0 && boxes[s] && !(d && d.index < 0)) {
      const p = boxPx(boxes[s], rect), c = colorFor(boxes[s], s);
      ctx.lineWidth = 1.5;
      for (const [, hx, hy] of handlesOf(p)) {
        ctx.fillStyle = "#fff"; ctx.fillRect(hx - HANDLE / 2, hy - HANDLE / 2, HANDLE, HANDLE);
        ctx.strokeStyle = `rgb(${c[0]},${c[1]},${c[2]})`; ctx.strokeRect(hx - HANDLE / 2, hy - HANDLE / 2, HANDLE, HANDLE);
      }
    }
    status.textContent = `${boxes.length}/${MAX_BOXES} 框 · ${state.img ? "实时背景" : "等待上游图像"}`;
    syncPortLabels(false);
  }
  function fitCanvas() {
    canvas.width = Math.max(1, viewport.clientWidth); canvas.height = Math.max(1, viewport.clientHeight);
    draw();
  }

  /* ---- 图源刷新 ---- */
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
        img.onload = () => { if (!state.disposed && request === state.refreshRequest) {
          state.img = img; state.iw = img.naturalWidth; state.ih = img.naturalHeight; fitCanvas();
        } resolve(); };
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
  // 把上游连线输入的框写入画板：onIncoming 收到新签名时自动调用（auto=true），
  // 手动「应用输入」按钮也复用同一逻辑（清空框后恢复）。返回写入数量。
  function applyIncomingBoxes(auto = false) {
    const inc = state.incoming;
    if (!inc?.length) { if (!auto) status.textContent = "上游未输入有效的框（先运行一次工作流）"; return 0; }
    // 幂等：同一批上游框已写入画板且画板未被清空 → 不再追加（防高亮按钮被再点导致重复框）。
    if (state.appliedSig && state.appliedSig === state.incomingSig && readState(node).boxes.length > 0) {
      if (!auto) status.textContent = "上游框已在画板中，未重复添加（清空框后可重新写入）";
      return 0;
    }
    const all = readState(node).boxes;
    let added = 0;
    // 后端 incoming box 已带完整 type/desc/text/color；normRect 只规范化几何（防反向框），
    // 绝不能直接 push normRect(b)——那会把内容字段全抹掉变成空白框。
    for (const b of inc) { if (all.length >= MAX_BOXES) break; all.push({ ...b, ...normRect(b) }); added++; }
    writeState(node, all);
    setSole(added ? all.length - 1 : state.sel);
    // 记住已应用签名 + 取消按钮高亮：同一批框不会因再点按钮重复写入。
    // 清空框时会把 appliedSig 清空并重新点亮按钮，以便把同批框恢复回来。
    state.appliedSig = state.incomingSig;
    applyBtn.classList.remove("ready");
    status.textContent = auto
      ? `已自动写入 ${added} 个上游输入框（无需再点应用输入）`
      : `已写入 ${added} 个输入框（清空框后可重新写入）`;
    renderList(); markChanged();
    return added;
  }
  // 官方 onExecuted 回调（与 hxd_image_compare 同路径）：即便全局 executed 事件漏收，
  // 也能及时拿到本节点执行时的真实 width/height 入参并标注输出口。
  const executed = node.onExecuted;
  node.onExecuted = function (message) {
    const result = executed?.apply(this, arguments);
    const c = (message?.hxd_layout_canvas || [])[0];
    if (c && Number(c.width) > 0 && Number(c.height) > 0) {
      state.canvasW = Number(c.width); state.canvasH = Number(c.height);
      node.properties = node.properties || {};
      node.properties.hxdCanvasSize = { w: state.canvasW, h: state.canvasH };
      syncPortLabels();
    }
    return result;
  };
  // 被动接收本节点执行结果里的源图 ref；不 POST、不重跑上游、其它节点执行一概忽略。
  state.unwatchSource = watchPanelSource(node, (url) => {
    if (state.disposed) return;
    state.upstreamPreviewUrl = url;
    const img = new Image();
    img.onload = () => { if (!state.disposed) { state.img = img; state.iw = img.naturalWidth; state.ih = img.naturalHeight; fitCanvas(); } };
    img.src = url;
  }, () => {
    // 上游（如换背景后的裁剪/加载节点）执行完成 → 自动重取图，零 POST。
    state.upstreamPreviewUrl = null;
    scheduleRefresh(state, () => state.refresh());
  }, ["background", "image", "图像", "背景"], (inc, canvas) => {
    // 画布尺寸随 executed 回传（值=执行时 width/height 入参，接上游连线时为真实值 768×1536，
    // 而非 widget 残留的 1024、也非背景图尺寸）。导入 JSON 还原中心化坐标必须用这个值。
    if (canvas && Number(canvas.width) > 0 && Number(canvas.height) > 0) {
      state.canvasW = Number(canvas.width); state.canvasH = Number(canvas.height);
      // 持久化到 properties（随工作流序列化）：刷新页面后 state 重置，但这里仍读得到，
      // 避免导入弹层退回 widget 残留的 1024 导致中心化坐标还原变形。
      node.properties = node.properties || {};
      node.properties.hxdCanvasSize = { w: state.canvasW, h: state.canvasH };
      syncPortLabels();
    }
    // 上游连线输入：新签名自动写入画板。签名相同且画板已有框 → 已应用过，跳过（防重跑重复追加）；
    // 签名相同但画板被清空 → 继续走自动应用，把同一批框恢复回来。
    if (state.disposed) return;
    if (!inc || !Array.isArray(inc.boxes)) return;
    const curCount = readState(node).boxes.length;
    if (inc.signature && inc.signature === state.incomingSig && state.incoming && curCount > 0) return;
    state.incoming = inc.boxes;
    state.incomingSig = inc.signature || "";
    // 持久化暂存（手动应用策略不变）：清空框 / 刷新页面后仍能再点「应用输入」恢复。
    try {
      node.properties = node.properties || {};
      node.properties.hxdIncoming = { boxes: inc.boxes, signature: state.incomingSig };
    } catch (_) {}
    const n = inc.boxes.length;
    applyBtn.title = n > 0 ? `清空框后可把上游输入的 ${n} 个框写回画板` : "上游未输入有效的框";
    // 自动应用：上游连线 JSON 运行一次后直接写入画板，无需再点「应用输入」。
    // 应用成功后 applyIncomingBoxes 会取消按钮高亮；签名去重（上方 return）防重跑重复追加。
    if (n > 0) applyIncomingBoxes(true);
    else { applyBtn.classList.remove("ready"); status.textContent = inc.warnings?.[0] || ""; }
  });

  /* ---- 画框交互（借鉴 Pixaroma input.mjs） ---- */
  const toArea = (e) => {
    const r = canvas.getBoundingClientRect();
    const k = r.width > 0 ? canvas.width / r.width : 1;
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k];
  };
  const toCanvas = (px) => {
    const rect = state.rectInfo;
    return rect && rect.w > 0 ? [(px[0] - rect.x) / rect.w, (px[1] - rect.y) / rect.h] : [0, 0];
  };
  const finish = (keep) => {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    if (d.pointerId != null) { try { viewport.releasePointerCapture(d.pointerId); } catch (_) {} }
    state.draft = null;
    if (!keep) { draw(); return; }
    if (d.mode === "draw") {
      const r = normRect(d.rect);
      if (r.w * (state.rectInfo?.w || 0) < MIN_BOX_PX || r.h * (state.rectInfo?.h || 0) < MIN_BOX_PX) {
        draw(); return;
      }
      const all = readState(node).boxes;
      if (all.length >= MAX_BOXES) { status.textContent = `最多 ${MAX_BOXES} 个框`; draw(); return; }
      all.push(r); writeState(node, all);
      setSole(all.length - 1); renderList(); markChanged(); return;
    }
    if (d.moved) {
      const all = readState(node).boxes;
      // 只覆盖几何，保留 type/text/desc/color —— 勿改回 normRect 整体替换（会抹掉文字与类型）。
      if (d.groupIndices && d.groupStart) {
        const dx = d.rect.x - d.startRect.x, dy = d.rect.y - d.startRect.y;
        const moved = groupMove(all, d.groupIndices, dx, dy);
        writeState(node, moved);
      } else if (all[d.index]) {
        all[d.index] = mergeRect(all[d.index], d.rect); writeState(node, all);
      }
    }
    if (d.groupIndices) { renderList(); draw(); try { app.graph?.change?.(); } catch (_) {} }
    else select(d.index);
    markChanged();
  };
  viewport.addEventListener("pointerdown", (e) => {
    alignPop.style.display = "none";
    if (e.button !== 0 || state.drag) return;
    const rect = state.rectInfo;
    if (!rect || !rect.w || !rect.h) return;
    e.stopPropagation(); e.preventDefault();
    const px = toArea(e), p = toCanvas(px);
    const boxes = readState(node).boxes;
    const hit = hitTest(boxes, state.sel, rect, px, GRAB);
    if (hit.kind === "none" && (p[0] < 0 || p[0] > 1 || p[1] < 0 || p[1] > 1)) {
      select(-1); return;
    }
    try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
    if (hit.kind === "none") {
      if (addKey(e)) return;  // 按住修饰键 + 空白：不加选也不画框
      select(-1);
      state.drag = { mode: "draw", index: -1, start: p,
        rect: { x: p[0], y: p[1], w: 0, h: 0 }, pointerId: e.pointerId };
    } else if (addKey(e)) {
      // Shift/Ctrl/Cmd + 点框：切换加选，不启动拖动。
      select(hit.index, true);
      return;
    } else {
      const b = boxes[hit.index];
      const mode = hit.kind === "handle" ? "resize" : "move";
      // 只在「移动」且点中的框已在多选里时整组拖动；缩放把手只作用于主框。
      const group = (mode === "move" && state.multi.has(hit.index) && state.multi.size > 1)
        ? [...state.multi] : null;
      // 主框恒为最先点的那个：整组拖动不改 sel；只有新起单选才重设主框。
      if (!group) state.sel = hit.index;
      renderList();
      state.drag = {
        mode, index: hit.index, handle: hit.handle,
        start: p, startPx: px, startRect: { x: b.x, y: b.y, w: b.w, h: b.h },
        rect: { x: b.x, y: b.y, w: b.w, h: b.h }, moved: false, pointerId: e.pointerId,
        groupIndices: group,
        groupStart: group ? group.map((i) => ({ x: boxes[i].x, y: boxes[i].y, w: boxes[i].w, h: boxes[i].h })) : null,
      };
    }
    state.draft = { index: state.drag.index, rect: state.drag.rect,
      groupIndices: state.drag.groupIndices, groupStart: state.drag.groupStart,
      startRect: state.drag.startRect }; draw();
  });
  viewport.addEventListener("pointermove", (e) => {
    if (!state.drag) {
      const rect = state.rectInfo;
      if (!rect || !rect.w) return;
      const hit = hitTest(readState(node).boxes, state.sel, rect, toArea(e), GRAB);
      viewport.style.cursor = hit.kind === "handle" ? HANDLE_CURSOR[hit.handle] : hit.kind === "box" ? "move" : "crosshair";
      const hv = hit.kind === "none" ? -1 : hit.index;
      if (state.hover !== hv) { state.hover = hv; draw(); }
      return;
    }
    if (e.pointerId !== state.drag.pointerId) return;
    if (!(e.buttons & 1)) { finish(true); return; }
    const px = toArea(e), p = toCanvas(px), d = state.drag;
    if (d.mode !== "draw" && !d.moved) {
      if (Math.hypot(px[0] - d.startPx[0], px[1] - d.startPx[1]) < DEAD_PX) return;
      d.moved = true;
    }
    d.rect = dragRect(d.mode, d.handle, d.start, d.startRect, p);
    state.draft = { index: d.index, rect: d.rect,
      groupIndices: d.groupIndices, groupStart: d.groupStart, startRect: d.startRect }; draw();
  });
  viewport.addEventListener("pointerup", (e) => { if (state.drag && e.pointerId === state.drag.pointerId) finish(true); });
  viewport.addEventListener("pointercancel", () => finish(false));
  viewport.addEventListener("lostpointercapture", () => finish(true));
  viewport.addEventListener("pointerleave", () => { if (!state.drag && state.hover !== -1) { state.hover = -1; draw(); } });
  viewport.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });

  /* ---- 列表 / 画板高度分割条：上下拖动，双击复位 ---- */
  const setListH = (h) => {
    // 上限：给画板视窗至少留 ~200px（CSS min-height:200 + 若干间隙）。
    const maxH = Math.max(44, inner.clientHeight - bar.offsetHeight - split.offsetHeight - 212);
    state.listH = Math.max(44, Math.min(maxH, Math.round(h)));
    list.style.height = state.listH + "px";
    fitCanvas();
  };
  list.style.height = state.listH + "px";
  split.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || state.disposed) return;
    e.stopPropagation(); e.preventDefault();
    split.classList.add("active");
    try { split.setPointerCapture(e.pointerId); } catch (_) {}
    const startY = e.clientY, startH = state.listH;
    const move = (ev) => setListH(startH - (ev.clientY - startY));  // 上拖=列表变高
    const up = () => {
      split.removeEventListener("pointermove", move);
      split.removeEventListener("pointerup", up);
      split.removeEventListener("pointercancel", up);
      try { split.releasePointerCapture(e.pointerId); } catch (_) {}
      split.classList.remove("active");
      try { app.graph?.change?.(); } catch (_) {}
    };
    split.addEventListener("pointermove", move);
    split.addEventListener("pointerup", up);
    split.addEventListener("pointercancel", up);
  });
  split.addEventListener("dblclick", (e) => { e.stopPropagation(); setListH(110); });

  /* ---- 按钮 ---- */
  for (const [btn, fn] of [
    [addBtn, () => {
      const all = readState(node).boxes;
      if (all.length >= MAX_BOXES) { status.textContent = `最多 ${MAX_BOXES} 个框`; return; }
      const w = 0.3, h = 0.3, x = Math.max(0, (1 - w) / 2), y = Math.max(0, (1 - h) / 2);
      all.push(normRect({ x, y, w, h })); writeState(node, all);
      setSole(all.length - 1); renderList(); markChanged();
    }],
    [importBtn, () => openImportDialog()],
    [applyBtn, () => { applyIncomingBoxes(false); }],
    [copyBtn, () => {
      const all = readState(node).boxes;
      if (state.sel < 0 || state.sel >= all.length) { status.textContent = "请先选中一个框再复制"; return; }
      const multi = state.multi.size > 1;
      const out = multi ? copyBoxesMulti(all, [...state.multi]) : copyBoxAt(all, state.sel);
      const added = out.length - all.length;
      if (added <= 0) { status.textContent = `最多 ${MAX_BOXES} 个框`; return; }
      if (multi) {
        // 用 _hxdDup 标记精确定位新框（紧跟其后插入会分散索引）。
        const created = [];
        out.forEach((b, k) => { if (b._hxdDup) created.push(k); });
        // 复制后保持整组选中（可直接整体移动/继续对齐），不 setSole 清成单选。
        state.multi = new Set(created);
        state.sel = created[0] ?? state.sel;  // 主框 = 第一个复制出的框
        renderList();
      } else setSole(state.sel + 1);  // 单选复制：选中紧跟其后的新框
      writeState(node, out);
      markChanged();
      status.textContent = `已复制 ${added} 个框（类型/描述/文字/颜色一并复制）`;
    }],
    [delBtn, () => removeBox(state.sel)],
    [clearBtn, () => {
      writeState(node, []); setSole(-1); markChanged();
      // 清空后允许把暂存的上游框重新写回：清 appliedSig + 有暂存则点亮按钮。
      state.appliedSig = "";
      const canRestore = !!state.incoming?.length;
      applyBtn.classList.toggle("ready", canRestore);
      status.textContent = canRestore ? `已清空（点「应用输入」可恢复 ${state.incoming.length} 个上游框）` : "已清空";
    }],
    [fitBtn, () => { state.zoom = 1; state.panX = state.panY = 0; draw(); }],
    [reloadBtn, () => {
      patchLoaderEvents(loaderInfo(node)?.node);
      state.upstreamPreviewUrl = null;
      void runWorkflowOnce(state, {
        node,
        beforeRun: () => writeState(node, readState(node).boxes),
        afterRun: () => state.refresh?.(),
        status: (msg) => { status.textContent = msg; },
      });
    }],
  ]) {
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
  }

  const originalConnections = node.onConnectionsChange;
  node.onConnectionsChange = function (type, index) {
    const result = originalConnections?.apply(this, arguments);
    if (type === 1) {
      state.upstreamPreviewUrl = null;
      patchLoaderEvents(loaderInfo(this)?.node); scheduleRefresh(state, () => state.refresh());
    }
    return result;
  };
  const originalRemoved = node.onRemoved;
  node.onRemoved = function () {
    if (state.disposed) return;
    state.disposed = true;
    clearTimeout(state.hxd_preview_refresh_timer);
    state.importDialog?._cleanup?.(); state.importDialog?.remove(); state.importDialog = null;
    state.unsubscribeLoader?.(); state.unwatchSource?.(); state.resizeObserver?.disconnect();
    root.remove(); canvas.width = canvas.height = 0;
    return originalRemoved?.apply(this, arguments);
  };
  const resizeObserver = new ResizeObserver(() => { if (!state.disposed) fitCanvas(); });
  resizeObserver.observe(viewport); state.resizeObserver = resizeObserver;
  fitCanvas();
  patchLoaderEvents(loaderInfo(node)?.node);
  scheduleRefresh(state, () => state.refresh());
  return state;
}

/* ---- 注册 ---- */
app.registerExtension({
  name: "HXD.LayoutBBox",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;
    console.log("[HXD.LayoutBBox] v2 已加载");
    injectCSS();
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      createEditor(this);
      this.setSize?.([420, 600]);
      return result;
    };
    // configure 晚于 onNodeCreated：框从 node.properties 恢复，延后一帧重建列表与背景。
    // 关键兜底：若 onNodeCreated 已错过（扩展注册晚于节点创建/旧标签残留），这里补建画板，
    // 否则节点只剩后端 schema 的 width/height 两个 widget。
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = configured?.apply(this, arguments);
      if (!this[W]) {
        try { createEditor(this); this.setSize?.([420, 600]); }
        catch (e) { console.warn("[HXD.LayoutBBox] 补建画板失败", e); }
      }
      const st = this[W];
      if (st && !st.disposed) queueMicrotask(() => {
        if (st.disposed) return;
        st.renderList?.(); st.refresh();
      });
      return result;
    };
  },
  // 兜底扫描：扩展注册完成后，给已存在但没画板的同类节点补建（覆盖 configure 也早于注册的情况）。
  setup() {
    const repair = () => {
      let count = 0;
      const walk = (graph) => {
        if (!graph) return;
        for (const n of graph._nodes || graph.nodes || []) {
          if (!n) continue;
          if ((n.comfyClass === CLASS || n.type === CLASS) && !n[W] && !n.disposed) {
            try { createEditor(n); if (!n.size || n.size[0] < 300) n.setSize?.([420, 600]); count++; }
            catch (e) { console.warn("[HXD.LayoutBBox] setup 补建失败", e); }
          }
          const inner = n.subgraph || n._graph;
          if (inner && inner !== graph) walk(inner);
        }
      };
      walk(app.graph);
      for (const sg of app.graph?.subgraphs?.values?.() || []) walk(sg);
      if (count) console.log(`[HXD.LayoutBBox] setup 补建了 ${count} 个画板`);
    };
    repair();
    // 工作流在扩展 setup 之后才加载的情况：延迟几轮再扫一次。
    for (const ms of [300, 1200, 3000]) setTimeout(repair, ms);
  },
});

// ── 加选修饰键：Shift / Ctrl / Cmd 任一即可；全局状态兜底防止修饰键标志在部分
//    交互路径（pointerdown 被 stopPropagation、input click 等）丢失。 ──
const modHeld = { shift: false, ctrl: false, meta: false };
const syncMod = (e) => {
  if (!e) return;
  modHeld.shift = !!e.shiftKey; modHeld.ctrl = !!e.ctrlKey; modHeld.meta = !!e.metaKey;
};
const addKey = (e) => !!(e && (e.shiftKey || e.ctrlKey || e.metaKey))
  || modHeld.shift || modHeld.ctrl || modHeld.meta;
window.addEventListener("keydown", syncMod, true);
window.addEventListener("keyup", syncMod, true);
window.addEventListener("blur", () => { modHeld.shift = modHeld.ctrl = modHeld.meta = false; }, true);

// ── graphToPrompt：把框注入 hidden LayoutState（只注入，不裁剪，导出 API 也带） ──
function buildIndex() {
  const index = new Map(), seen = new Set();
  const visit = (graph) => {
    if (!graph || seen.has(graph)) return;
    seen.add(graph);
    for (const n of graph._nodes || graph.nodes || []) {
      if (!n) continue;
      if (n.comfyClass === CLASS || n.type === CLASS) index.set(String(n.id), n);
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
const _origGraphToPrompt = app.graphToPrompt;
app.graphToPrompt = async function (...args) {
  const result = await _origGraphToPrompt.apply(this, args);
  try {
    const out = result?.output;
    if (out) {
      let index = null;
      for (const id in out) {
        const entry = out[id];
        if (!entry || entry.class_type !== CLASS) continue;
        if (!index) index = buildIndex();
        const node = findNode(index, id);
        if (!node) continue;
        entry.inputs = entry.inputs || {};
        entry.inputs[HIDDEN_INPUT] = JSON.stringify(injectedState(node));
      }
    }
  } catch (e) {
    console.error("[HXD.LayoutBBox] could not add boxes to the prompt", e);
  }
  return result;
};
