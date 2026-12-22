// H_ManualAlign 纯函数：状态读写、坐标变换、缩放锚点、JSON 输出。
// 与后端 nodes/h_manual_align.py 的 parse_points_state 形状逐字对应。
export const CLASS = "H_ManualAlign";
export const HIDDEN_INPUT = "PointsState";
export const PROP = "manualAlignPairs";
export const PROP_STACK = "manualAlignStack";
export const MAX_PAIRS = 64;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function cleanPoint(v) {
  if (!Array.isArray(v) || v.length < 2) return null;
  const x = num(v[0]), y = num(v[1]);
  if (x === null || y === null || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) return null;
  return [x, y];
}

export function cleanPair(v) {
  if (!v || typeof v !== "object") return null;
  let ref = null, tgt = null;
  if (Array.isArray(v)) {
    if (v.length < 2) return null;
    ref = cleanPoint(v[0]); tgt = cleanPoint(v[1]);
  } else {
    ref = cleanPoint(v.ref); tgt = cleanPoint(v.tgt);
  }
  return ref && tgt ? { ref, tgt } : null;
}

export function readState(node) {
  let raw = node?.properties?.[PROP];
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch (_) { raw = null; }
  }
  if (!raw || typeof raw !== "object") raw = {};
  const list = Array.isArray(raw.pairs) ? raw.pairs : [];
  const pairs = [];
  for (const item of list.slice(0, MAX_PAIRS)) {
    const p = cleanPair(item);
    if (p) pairs.push(p);
  }
  return { pairs };
}

/** 唯一写入口：只从用户动作调用，绝不从加载路径调用（防 configure 覆盖用户数据）。 */
export function writeState(node, pairs) {
  if (!node) return;
  node.properties = node.properties || {};
  node.properties[PROP] = {
    v: 1,
    pairs: (pairs || []).slice(0, MAX_PAIRS).map((p) => ({
      ref: cleanPoint(p.ref), tgt: cleanPoint(p.tgt),
    })).filter((p) => p.ref && p.tgt),
  };
}

/** 注入 hidden PointsState 的载荷：与后端 parse_points_state 完全同形。 */
export function injectedState(node) {
  return {
    v: 1,
    pairs: readState(node).pairs.map((p) => [p.ref, p.tgt]),
  };
}

export function fitScale(iw, ih, cw, ch) {
  if (!(iw > 0 && ih > 0 && cw > 0 && ch > 0)) return 1;
  return Math.min(cw / iw, ch / ih);
}

/**
 * 在某侧画板上命中一个已有点，返回 pair 索引；未命中返回 -1。
 * radius 单位为 canvas 内部像素，调用方按 DPR 缩放后传入。
 */
export function hitTestPoint(view, cw, ch, pairs, side, sx, sy, radius = 12) {
  let best = -1, bestD = radius;
  for (let i = 0; i < (pairs || []).length; i++) {
    const pt = side === "ref" ? pairs[i].ref : pairs[i].tgt;
    if (!pt) continue;
    const [px, py] = imageToScreen(view, cw, ch, pt[0], pt[1]);
    const d = Math.hypot(px - sx, py - sy);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/** 逐像素微调某个点；返回新数组（不改入参），越界索引原样返回。 */
export function nudgePoint(pairs, index, side, dx, dy) {
  const out = (pairs || []).map((p) => ({ ref: [...p.ref], tgt: [...p.tgt] }));
  const p = out[index];
  if (!p || (side !== "ref" && side !== "tgt")) return out;
  p[side] = [p[side][0] + dx, p[side][1] + dy];
  return out;
}

/**
 * 客户端坐标 -> canvas 内部像素坐标。
 * canvas 属性尺寸（width/height）与 CSS 显示尺寸可能不同（浏览器缩放、DPR、
 * flex 布局），鼠标 clientX/Y 是 CSS 像素，必须按 rect 比例换算后才能用于绘制
 * 十字、放大镜和落点，否则视觉上与鼠标错位。
 */
export function clientToCanvas(rect, clientX, clientY, cw, ch) {
  const kx = rect && rect.width > 0 ? cw / rect.width : 1;
  const ky = rect && rect.height > 0 ? ch / rect.height : 1;
  return [(clientX - (rect?.left ?? 0)) * kx, (clientY - (rect?.top ?? 0)) * ky];
}

/** 图像像素 -> 画布像素（zoom 以画布中心为锚，pan 为额外平移）。 */
export function imageToScreen(view, cw, ch, ix, iy) {
  const s = fitScale(view.iw, view.ih, cw, ch) * view.zoom;
  return [cw / 2 + (ix - view.iw / 2) * s + view.panX,
          ch / 2 + (iy - view.ih / 2) * s + view.panY];
}

/** 画布像素 -> 图像像素；越界返回负/超界值，由调用方决定是否采纳。 */
export function screenToImage(view, cw, ch, sx, sy) {
  const s = fitScale(view.iw, view.ih, cw, ch) * view.zoom;
  if (!(s > 0)) return [0, 0];
  return [(sx - cw / 2 - view.panX) / s + view.iw / 2,
          (sy - ch / 2 - view.panY) / s + view.ih / 2];
}

/** 以光标为锚缩放：光标下的图像点保持不动。 */
export function zoomAt(view, cw, ch, sx, sy, factor) {
  const before = screenToImage(view, cw, ch, sx, sy);
  const zoom = Math.max(0.1, Math.min(32, view.zoom * factor));
  const s = fitScale(view.iw, view.ih, cw, ch) * zoom;
  return {
    ...view,
    zoom,
    panX: sx - cw / 2 - (before[0] - view.iw / 2) * s,
    panY: sy - ch / 2 - (before[1] - view.ih / 2) * s,
  };
}

export function resetView(view) {
  return { ...view, zoom: 1, panX: 0, panY: 0 };
}

/**
 * 放大镜在画板内的落点：贴在光标附近但保持 gap 距离（不盖住落点），四边钳制
 * 在画布内，绝不随缩放跑出视野。优先放光标右下，空间不够翻到左上；再 clamp。
 * 返回 [bx, by]（canvas 内部像素坐标）。
 */
export function lensPlacement(cw, ch, mx, my, bw, bh, gap = 20, margin = 8) {
  const maxX = Math.max(margin, cw - bw - margin);
  const maxY = Math.max(margin, ch - bh - margin);
  let x = mx + gap, y = my + gap;
  if (x + bw > cw - margin) x = mx - gap - bw;
  if (y + bh > ch - margin) y = my - gap - bh;
  x = Math.min(Math.max(x, margin), maxX);
  y = Math.min(Math.max(y, margin), maxY);
  return [Math.round(x), Math.round(y)];
}

/**
 * 放大镜的采样中心（图像像素）：优先当前画板侧被选中的点，便于核对同名点是
 * 否精确对上；没有选中点时退回光标反查的图像点，方便找点。
 */
export function lensFocus(side, pairs, sel, mouseImageXY) {
  if (sel >= 0 && pairs && pairs[sel]) {
    const pt = side === "ref" ? pairs[sel].ref : pairs[sel].tgt;
    if (pt) return pt;
  }
  return mouseImageXY;
}

/* ---- stack 模式：整叠 batch 两两翻页打点，累积多条边 ---- */

const MODE_WIDGET = "input_mode";

function modeWidget(node) {
  return node?.widgets?.find((w) => w && w.name === MODE_WIDGET) || null;
}

/**
 * 当前画板模式（pair/stack）。
 * 后端只认 ComfyUI 的 input_mode widget，所以 widget 存在时以它为准；
 * node.properties 仅作为 widget 尚未创建时的兜底（载入工作流早期）。
 */
export function readMode(node) {
  const w = modeWidget(node);
  if (w && typeof w.value === "string") return w.value === "stack" ? "stack" : "pair";
  return node?.properties?.manualAlignMode === "stack" ? "stack" : "pair";
}

/**
 * 写模式：必须同步写回 input_mode widget，否则画板注入 stack hidden、
 * 后端却仍按 pair 执行，edges_json 永远为空。
 * 不主动调 widget.callback，避免和 hxd_manual_align.js 里包装的回调互相递归；
 * 回调链只负责“用户改下拉框 → 更新画板 UI”这一个方向。
 */
export function writeMode(node, mode) {
  if (!node) return;
  const next = mode === "stack" ? "stack" : "pair";
  node.properties = node.properties || {};
  node.properties.manualAlignMode = next;
  const w = modeWidget(node);
  if (w) w.value = next;
  node.setDirtyCanvas?.(true, true);
}

/** 读 stack 状态 -> {edges:[{a,b,pairs:[{ref,tgt}]}]}；与后端 parse_stack_state 同形。 */
export function readStack(node) {
  let raw = node?.properties?.[PROP_STACK];
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch (_) { raw = null; }
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.edges)) return { edges: [] };
  const edges = [];
  for (const item of raw.edges.slice(0, MAX_PAIRS)) {
    if (!item || typeof item !== "object") continue;
    const a = Number(item.a) | 0, b = Number(item.b) | 0;
    if (a < 1 || b < 1 || a === b) continue;
    const pairs = [];
    for (const p of (Array.isArray(item.pairs) ? item.pairs : []).slice(0, MAX_PAIRS)) {
      const cp = cleanPair(p);
      if (cp) {
        // auto=true 的是「自动补点」（已由后端 SIFT+手打点约束 RANSAC 剔除错配），
        // 仅用于画板区分颜色/可单独删除；求解时与手打点一视同仁。
        if (p && typeof p === "object" && p.auto === true) cp.auto = true;
        pairs.push(cp);
      }
    }
    if (pairs.length) edges.push({ a, b, pairs });
  }
  return { edges };
}

/** 唯一写入口：只从用户动作调用。 */
export function writeStack(node, edges) {
  if (!node) return;
  node.properties = node.properties || {};
  node.properties[PROP_STACK] = {
    v: 2,
    edges: (edges || []).slice(0, MAX_PAIRS).map((e) => ({
      a: e.a | 0, b: e.b | 0,
      pairs: (e.pairs || []).slice(0, MAX_PAIRS).map((p) => {
        const out = { ref: cleanPoint(p.ref), tgt: cleanPoint(p.tgt) };
        if (p.auto === true) out.auto = true;
        return out;
      }).filter((p) => p.ref && p.tgt),
    })).filter((e) => e.a >= 1 && e.b >= 1 && e.a !== e.b && e.pairs.length),
  };
}

/** stack 模式 hidden PointsState 载荷：与后端 parse_stack_state 完全同形。 */
export function injectedStackState(node) {
  return {
    v: 2,
    edges: readStack(node).edges.map((e) => ({
      a: e.a, b: e.b, pairs: e.pairs.map((p) => [p.ref, p.tgt]),
    })),
  };
}

/** 供界面显示的 edge JSON（与后端 build_edges_json 一致）。 */
export function edgesJson(stack, reference = 1) {
  const ref = Number(reference) >= 1 ? (Number(reference) | 0) : 1;
  const edges = (stack?.edges || []).map((e) => ({
    a: e.a, b: e.b,
    src: e.pairs.map((p) => p.tgt),  // 图 b 的点
    dst: e.pairs.map((p) => p.ref),  // 图 a 的点
  })).filter((e) => e.src.length >= 4);
  return JSON.stringify({ reference: ref, edges }, null, 2);
}

/**
 * 在帧对 (a,b) 上追加一对同名点，返回新的 edges 数组与活动边索引。
 *
 * 关键：writeStack 会过滤 pairs 为空的边，所以"先写空边再补点"会让边丢失——
 * 这正是"参考图点完点，翻到帧2点第二下，参考图点消失"的根因。这里把建边与
 * 首对点合并成一次写入，边落盘时已带点对，绝不会被过滤。
 *
 * 已有同帧对边则复用（追加）；否则新建。索引按返回值为准。
 */
export function ensureEdgeWithPair(edges, a, b, pair) {
  const out = (edges || []).map((e) => ({
    a: e.a | 0, b: e.b | 0,
    pairs: (e.pairs || []).map((p) => ({ ref: p.ref, tgt: p.tgt })),
  }));
  let index = out.findIndex((e) => e.a === (a | 0) && e.b === (b | 0));
  if (index < 0) {
    out.push({ a: a | 0, b: b | 0, pairs: [] });
    index = out.length - 1;
  }
  out[index].pairs.push({ ref: pair.ref, tgt: pair.tgt });
  return { edges: out, index };
}

/** 供界面显示的 points JSON（与后端 build_points_json 一致）。 */
export function pointsJson(pairs) {
  const list = (pairs || []).map((p) => ({ ref: p.ref, tgt: p.tgt }));
  return JSON.stringify({
    "2": { src: list.map((p) => p.tgt), dst: list.map((p) => p.ref) },
  }, null, 2);
}
