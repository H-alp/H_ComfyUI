// H_layoutBBox 的纯状态/几何函数（无 import，node 可直接跑）。
// 借鉴 ComfyUI-Pixaroma js/layout_boxes/core.mjs + draw.mjs 的状态契约与
// 八向缩放几何（MIT 衍生，见 licenses/ComfyUI-Pixaroma-LICENSE.txt）。
// 框存 node.properties.layoutBoxes（OBJECT，非 JSON 字符串），经
// graphToPrompt 注入 hidden LayoutState。坐标是画布比例 0..1。

export const CLASS = "H_layoutBBox";
export const HIDDEN_INPUT = "LayoutState";
export const PROP = "layoutBoxes";

export const MAX_BOXES = 64;
export const MAX_DESC = 2000;
export const MAX_TEXT = 500;

// 框类型对齐 MOSS 官方 label 语义：object / character / text。
// 官方 element.type 只有 obj/text（character 由 character_boxes 序号标记），
// 本节点把三者直接存进每框，boxes 输出里 type 用官方 label 名，便于下游拼提示词。
export const TYPES = ["object", "character", "text"];
export const DEFAULT_TYPE = "object";
export function parseType(v) {
  return TYPES.includes(v) ? v : DEFAULT_TYPE;
}
/** 官方 element.type：text 框 -> "text"，其余 -> "obj"（character 归 obj）。 */
export function elementType(box) {
  return box?.type === "text" ? "text" : "obj";
}

// 与 nodes/helpers/layout_bbox.py 的 COLORS 必须逐字一致。
export const COLORS = [
  [255, 72, 72],
  [56, 132, 255],
  [34, 197, 94],
  [168, 85, 247],
  [250, 204, 21],
  [6, 182, 212],
  [236, 72, 153],
  [249, 115, 22],
];
export const colorOf = (i) => COLORS[((i % COLORS.length) + COLORS.length) % COLORS.length];
export function rgbaOf(i, a = 1) {
  const c = colorOf(i);
  return a >= 1 ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${a})`;
}
export function inkOn(i) {
  const c = colorOf(i);
  return c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114 > 150 ? "#111" : "#fff";
}

// 每框自选颜色（可选）。color 是 "#RRGGBB"（小写归一）；空 / 非法 = 自动按编号取色板。
const HEX6 = /^#[0-9a-f]{6}$/i;
/** 严格解析 #RRGGBB -> 小写 hex；非法一律返回 ""（自动色），不抛异常。 */
export function parseColor(v) {
  return typeof v === "string" && HEX6.test(v.trim()) ? v.trim().toLowerCase() : "";
}
/** 把 hex 拆成 RGB 三元组；无效返回 null。 */
export function hexRgb(hex) {
  const h = parseColor(hex);
  return h ? [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)] : null;
}
/** 框 N 的实际颜色：有自选色用自选，否则回退调色板 COLORS[N % 8]。 */
export function colorFor(box, i) {
  return hexRgb(box?.color) || colorOf(i);
}
/** rgbaFor / inkFor：与 rgbaOf / inkOn 同形，但接受整框对象以取自选色。 */
export function rgbaFor(box, i, a = 1) {
  const c = colorFor(box, i);
  return a >= 1 ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${a})`;
}
export function inkFor(box, i) {
  const c = colorFor(box, i);
  return c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114 > 150 ? "#111" : "#fff";
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const num = (v) => {
  if (typeof v === "boolean" || v === null || v === undefined || v === "") return null;
  const f = Number(v);
  return Number.isFinite(f) ? f : null;
};
/** 清洗一条框记录；坐标必须是有限数，否则丢弃。 */
export function cleanBox(b) {
  if (!b || typeof b !== "object") return null;
  const x = num(b.x), y = num(b.y), w = num(b.w), h = num(b.h);
  if (x == null || y == null || w == null || h == null) return null;
  return { x, y, w, h,
    type: parseType(b.type),
    desc: typeof b.desc === "string" ? b.desc.slice(0, MAX_DESC) : "",
    text: typeof b.text === "string" ? b.text.slice(0, MAX_TEXT) : "",
    color: parseColor(b.color) };
}
/** 从 node.properties 读回一份 heal 过的 COPY；任何路径都不写入。 */
export function readState(node) {
  let raw = node?.properties?.[PROP];
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  if (!raw || typeof raw !== "object") raw = {};
  const boxes = [];
  if (Array.isArray(raw.boxes)) {
    for (const b of raw.boxes.slice(0, MAX_BOXES)) {
      const c = cleanBox(b);
      if (c) boxes.push(c);
    }
  }
  return { boxes };
}
/** 唯一的写入口；只从用户动作调用，绝不从加载路径调用。 */
export function writeState(node, boxes) {
  if (!node) return;
  node.properties = node.properties || {};
  node.properties[PROP] = {
    v: 1,
    boxes: (boxes || []).slice(0, MAX_BOXES).map((b) => ({
      x: b.x, y: b.y, w: b.w, h: b.h, desc: b.desc || "",
      type: parseType(b.type), text: typeof b.text === "string" ? b.text.slice(0, MAX_TEXT) : "",
      color: parseColor(b.color),
    })),
  };
}
/** 注入 hidden LayoutState 的载荷：直接给后端 parse_state 的结构。 */
export function injectedState(node) {
  return { v: 1, boxes: readState(node).boxes.map((b) => ({
    x: b.x, y: b.y, w: b.w, h: b.h, desc: b.desc, type: b.type, text: b.text, color: b.color,
  })) };
}
/** 正矩形（宽高为正、留在画布内）。 */
export function normRect(r) {
  let x0 = Math.min(r.x, r.x + r.w), x1 = Math.max(r.x, r.x + r.w);
  let y0 = Math.min(r.y, r.y + r.h), y1 = Math.max(r.y, r.y + r.h);
  x0 = clamp01(x0); x1 = clamp01(x1); y0 = clamp01(y0); y1 = clamp01(y1);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
/**
 * 把新几何（rect，可能是反向框）合并进现有框，只覆盖 x/y/w/h，
 * 保留 type / text / desc / color。resize/move 落盘必须走这里——
 * 直接 `box = normRect(rect)` 会抹掉类型与文字（历史 bug）。
 */
export function mergeRect(box, rect) {
  return { ...(box || {}), ...normRect(rect) };
}

export const HANDLE = 7;
export const HANDLE_CURSOR = {
  nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
  n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize",
};
const MARGIN = 8;

/** 画布（比例 aspect = w/h）在区域里的 contain 矩形，CSS px。 */
export function fitRect(aspect, cw, ch) {
  const aw = cw - 2 * MARGIN, ah = ch - 2 * MARGIN;
  if (!(aspect > 0 && aw > 0 && ah > 0)) return { x: 0, y: 0, w: 0, h: 0 };
  let w = aw, h = aw / aspect;
  if (h > ah) { h = ah; w = ah * aspect; }
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}
/** 一条框（比例）在区域里的 CSS px 矩形。 */
export function boxPx(b, rect) {
  const x0 = rect.x + Math.min(b.x, b.x + b.w) * rect.w;
  const y0 = rect.y + Math.min(b.y, b.y + b.h) * rect.h;
  return { x: x0, y: y0, w: Math.abs(b.w) * rect.w, h: Math.abs(b.h) * rect.h };
}
/** 选中框的八个把手 [id, cx, cy]。 */
export function handlesOf(p) {
  const { x, y, w, h } = p;
  return [
    ["nw", x, y], ["n", x + w / 2, y], ["ne", x + w, y], ["e", x + w, y + h / 2],
    ["se", x + w, y + h], ["s", x + w / 2, y + h], ["sw", x, y + h], ["w", x, y + h / 2],
  ];
}
/** 指针命中：选中框把手优先 → 顶层框 → 空。 */
export function hitTest(boxes, sel, rect, px, grab) {
  if (sel >= 0 && boxes[sel]) {
    for (const [id, hx, hy] of handlesOf(boxPx(boxes[sel], rect))) {
      if (Math.abs(px[0] - hx) <= grab && Math.abs(px[1] - hy) <= grab) {
        return { kind: "handle", index: sel, handle: id };
      }
    }
  }
  for (let i = boxes.length - 1; i >= 0; i--) {
    const p = boxPx(boxes[i], rect);
    if (px[0] >= p.x && px[0] <= p.x + p.w && px[1] >= p.y && px[1] <= p.y + p.h) {
      return { kind: "box", index: i };
    }
  }
  return { kind: "none" };
}
/**
 * 拖动几何：给定起始状态与当前比例坐标，算出本次 rect。
 * mode: draw / move / resize；resize 的 hd 含 n/s/e/w。
 */
export function dragRect(mode, hd, start, startRect, p) {
  if (mode === "draw") {
    const bx = clamp01(p[0]), by = clamp01(p[1]);
    return { x: Math.min(start[0], bx), y: Math.min(start[1], by),
             w: Math.abs(bx - start[0]), h: Math.abs(by - start[1]) };
  }
  if (mode === "move") {
    const dx = p[0] - start[0], dy = p[1] - start[1];
    return { x: Math.min(1 - startRect.w, Math.max(0, startRect.x + dx)),
             y: Math.min(1 - startRect.h, Math.max(0, startRect.y + dy)),
             w: startRect.w, h: startRect.h };
  }
  let x0 = startRect.x, y0 = startRect.y;
  let x1 = startRect.x + startRect.w, y1 = startRect.y + startRect.h;
  if (hd.includes("w")) x0 = clamp01(p[0]);
  if (hd.includes("e")) x1 = clamp01(p[0]);
  if (hd.includes("n")) y0 = clamp01(p[1]);
  if (hd.includes("s")) y1 = clamp01(p[1]);
  return { x: Math.min(x0, x1), y: Math.min(y0, y1),
           w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
}

/* ---- JSON 导入：把带布局的 JSON 反序列化成框（无 import，node 可直接测） ----
 * 全格式兼容：① 本节点 boxes（0..1，含盒子数组或 {boxes:[...]}）；
 * ② 官方 element（bbox 0..1000 [y0,x0,y1,x1]，type obj/text，label character，
 *    color_palette/text/desc）；③ 常见包装 {elements:[...]} / {layout:[...]} 等。
 * 坐标量级自动判定：数组里所有值 <=1.5 视作 0..1 比例，否则视作 0..1000 网格。
 * 永不抛异常：任何脏输入返回 { boxes: [], warnings: [...] }，供 UI 提示。
 */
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

/** 中心化像素 -> 0..1：官方存 px - size//2，原点在画布中心。 */
function _decentral(v, size) { return (v + size / 2) / size; }

/** 官方 bbox=[y0,x0,y1,x1]（yxyx），本节点是 x/y/w/h 0..1。统一到 0..1 正矩形。 */
function bboxToRect(b, unit, centralized = false, fmt = "", cw = 1024, ch = 1024) {
  if (!Array.isArray(b) || b.length < 4) return null;
  const a = _impNum(b[0]), bb = _impNum(b[1]), c = _impNum(b[2]), d = _impNum(b[3]);
  if ([a, bb, c, d].some((v) => v === null)) return null;
  let x0, y0, x1, y1;
  if (fmt === "xyxy" || fmt === "xyxy_pixel") { x0 = a; y0 = bb; x1 = c; y1 = d; }
  else { y0 = a; x0 = bb; y1 = c; x1 = d; }  // yxyx（官方默认）
  if (centralized) {
    x0 = _decentral(x0, cw); x1 = _decentral(x1, cw);
    y0 = _decentral(y0, ch); y1 = _decentral(y1, ch);
    return normRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  const k = 1 / unit;
  return normRect({ x: x0 * k, y: y0 * k, w: (x1 - x0) * k, h: (y1 - y0) * k });
}
function boxToRect(o, unit, centralized = false, fmt = "", cw = 1024, ch = 1024) {
  const x = _impNum(_impFirst(o, ["x", "left"])), y = _impNum(_impFirst(o, ["y", "top"]));
  const w = _impNum(_impFirst(o, ["w", "width"])), h = _impNum(_impFirst(o, ["h", "height"]));
  if ([x, y, w, h].some((v) => v === null)) return null;
  if (centralized) {
    // 中心化很少配 x/y/w/h；若出现，x/y 是中心点偏移，w/h 仍是尺寸。
    return normRect({ x: _decentral(x - w / 2, cw), y: _decentral(y - h / 2, ch),
                      w: w / cw, h: h / ch });
  }
  const k = 1 / unit;
  return normRect({ x: x * k, y: y * k, w: w * k, h: h * k });
}
/** 先按数值范围定单位：全部 |v|<=1.5 当作比例，否则当作 0..1000 网格。 */
function coordUnit(list) {
  let grid = false;
  for (const v of list) {
    const n = _impNum(v);
    if (n !== null && Math.abs(n) > 1.5) { grid = true; break; }
  }
  return grid ? 1000 : 1;
}

/**
 * jsonToBoxes(text, opts) -> { boxes, warnings }
 * text: JSON 字符串或已解析对象/数组。opts.append=false 时返回全部导入框；
 * opts.max=MAX_BOXES 限额；opts.imgW/imgH 为画板当前图的真实像素尺寸，
 * 用于还原 MOSSImageLayoutPrompt 的 abs_centralized 中心化像素坐标（缺省 1024）。
 * 永不抛异常。
 */
export function jsonToBoxes(text, opts = {}) {
  const warnings = [];
  let data = text;
  if (typeof data === "string") {
    try { data = JSON.parse(data); }
    catch (_) { return { boxes: [], warnings: ["JSON 解析失败：不是合法的 JSON 文本"] }; }
  }
  // MOSSImageLayoutPrompt 的输出是带元信息的对象：{summary,items,bbox_coord_space,bbox_format}。
  // 必须在提取数组之前读走标志，否则 bbox 会被当成普通 0..1000 网格而缩到角落。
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

  // abs_centralized：官方按 (px - size//2) 存，原点在画布中心，可为负。
  // 用生成时的画布尺寸还原到 0..1；画板图尺寸通过 opts 传入，缺省 1024（官方默认）。
  const centralized = coordSpace === "abs_centralized";
  const cw = _impNum(opts.imgW) > 0 ? _impNum(opts.imgW) : 1024;
  const ch = _impNum(opts.imgH) > 0 ? _impNum(opts.imgH) : 1024;
  const unitFor = (o) => centralized ? 1 : (Array.isArray(o.bbox) ? coordUnit(o.bbox)
    : coordUnit([o.x, o.y, o.w, o.h, o.left, o.top, o.width, o.height]));
  const boxes = [];
  const max = Number.isFinite(opts.max) && opts.max > 0 ? Math.floor(opts.max) : MAX_BOXES;
  for (const item of data) {
    if (boxes.length >= max) { warnings.push(`框数超过上限 ${max}，已截断`); break; }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const unit = unitFor(item);
    // yxyx（官方默认）=[y0,x0,y1,x1]；xyxy=[x0,y0,x1,y1]。中心化时先加半画布再除画布。
    const rect = Array.isArray(item.bbox)
      ? bboxToRect(item.bbox, unit, centralized, bboxFmt, cw, ch)
      : boxToRect(item, unit, centralized, bboxFmt, cw, ch);
    if (!rect || rect.w <= 0 || rect.h <= 0) continue;

    // 类型：官方 element.type=obj/text；label:character 或 type=character → 角色。
    const rawType = typeof item.type === "string" ? item.type.toLowerCase() : "";
    const label = typeof item.label === "string" ? item.label.toLowerCase() : "";
    let type = "object";
    if (rawType === "text" || label === "text") type = "text";
    else if (rawType === "character" || label === "character") type = "character";

    // 官方 color_palette 是颜色列表，取第一个合法 hex；也兼容直接写的 color。
    let color = "";
    const cp = item.color_palette || item.palette;
    if (Array.isArray(cp)) { for (const c of cp) { color = parseColor(c); if (color) break; } }
    if (!color) color = parseColor(_impFirst(item, ["color", "fill"]));

    boxes.push({
      x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      type,
      desc: _impText(_impFirst(item, ["desc", "description", "caption"]), MAX_DESC),
      text: _impText(_impFirst(item, ["text", "content"]), MAX_TEXT),
      color,
    });
  }
  if (!boxes.length && !warnings.length) warnings.push("没有识别到有效的框（需 bbox 或 x/y/w/h）");
  return { boxes, warnings };
}
