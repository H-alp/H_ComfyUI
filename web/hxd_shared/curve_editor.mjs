// HXD 通用控制点曲线编辑器 —— 平滑贝塞尔曲线（分段三次 Hermite 等价形式），支持多曲线叠加。
// 曲线语义：x∈[0,1] 为亮度，y∈[0,1] 为权重；控制点按 x 排序存储；
// 每段三次贝塞尔的控制柄由端点切线决定：P1=(x0+dx/3, y0+m0·dx/3)，P2=(x1-dx/3, y1-m1·dx/3)。
// 切线以中心差分为基础，再乘 Fritsch-Carlson 单调限制因子，使陡降/平台交界处不过冲、不鼓包、不下探；
// 三条互补曲线共享同一组限制因子，保持插值对 y 的线性 ⇒ 任意 x 处三者和恒为 1。
// 前端 canvas 采样绘制、后端 torch 同公式求值，两者完全一致（所见即所算）。
// 值与后端 h_color_correct.py 的 parse_curve_points / eval_curve_scalar 对齐：
//   JSON [[x,y],...]，按 x 排序、同 x 取最后、x/y 夹到 [0,1]。
//   三曲线互补模式首尾 x 固定 0/1；独立调色模式首尾 x 可移动（黑白点按直方图裁剪）。
//
// .mjs 为 import-only（ComfyUI 只自动加载 .js，不会误注册扩展）。
// 纯函数全部可离线 node 测试；createCurveEditor 只构建 DOM + 交互，不挂载 widget。
// Ctrl/Command + 左键复位默认由全局扩展通过 data-hxd-reset-default / hxd-reset-default
// 协议驱动；删点手势保留 Alt + 左键与右键，避免与全局复位冲突。

const DOM_RESET_ATTR = "data-hxd-reset-default";
const DOM_RESET_EVENT = "hxd-reset-default";
const EPS = 1e-6;
const DEFAULT_HANDLE_LEN = 0.12; // 默认欧氏半长（归一化坐标），不随曲率自动变长
const MIN_HANDLE_LEN = 0.02;
const MAX_HANDLE_LEN = 0.35;
const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
};
const clampLen = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(MAX_HANDLE_LEN, Math.max(MIN_HANDLE_LEN, n)) : DEFAULT_HANDLE_LEN;
};
/** 控制柄半长：未手动拉过时用默认值，手动拉长后记住用户长度。 */
export function handleLength(pt) {
  return pt && Number.isFinite(pt[3]) ? clampLen(pt[3]) : DEFAULT_HANDLE_LEN;
}

/**
 * 解析 JSON 字符串为归一化控制点；非法 → fallback 深拷贝。与后端语义一致。
 * 点格式 [x, y] / [x, y, m] / [x, y, m, len]：
 * m 为可选的显式贝塞尔切线斜率（由控制柄拖出），len 为可选的手动控制柄半长（仅编辑器显示）。
 * 省略 m 时边缘/端点水平、中间点取曲率切线；三条曲线同锚点 m 之和为 0 ⇒ 三者和恒为 1。
 */
export function parseCurvePoints(text, fallback) {
  const fb = (fallback || []).map((p) => p.slice(0, 4));
  if (typeof text !== "string") return fb;
  let data;
  try { data = JSON.parse(text); } catch (_) { return fb; }
  if (!Array.isArray(data)) return fb;
  const merged = new Map();
  for (const item of data) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = Number(item[0]); const y = Number(item[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const m = item.length >= 3 ? Number(item[2]) : undefined;
    const len = item.length >= 4 && Number.isFinite(item[3]) ? clampLen(item[3]) : undefined;
    merged.set(Math.round(clamp01(x) * 1e6), [
      clamp01(y),
      Number.isFinite(m) ? Math.max(-40, Math.min(40, m)) : undefined,
      len,
    ]);
  }
  if (merged.size < 2) return fb;
  const xs = [...merged.keys()].sort((a, b) => a - b);
  return xs.map((k) => {
    const [y, m, len] = merged.get(k);
    const out = [k / 1e6, y];
    if (m !== undefined) { out.push(m); if (len !== undefined) out.push(len); }
    return out;
  });
}

/** 基础切线：互补权重模式贴边水平；独立调色模式端点单边差分、中间中心差分。 */
function catmullTangents(pts, flatEdges = true) {
  const n = pts.length;
  if (n < 2) return [];
  const m = new Array(n);
  for (let i = 0; i < n; i++) {
    const y = pts[i][1];
    if (flatEdges && (i === 0 || i === n - 1 || y <= EPS || y >= 1 - EPS)) {
      m[i] = 0; // 权重曲线贴边水平
    } else if (i === 0) {
      const dx = pts[1][0] - pts[0][0];
      m[i] = dx > EPS ? (pts[1][1] - pts[0][1]) / dx : 0;
    } else if (i === n - 1) {
      const dx = pts[n - 1][0] - pts[n - 2][0];
      m[i] = dx > EPS ? (pts[n - 1][1] - pts[n - 2][1]) / dx : 0;
    } else {
      const dx = pts[i + 1][0] - pts[i - 1][0];
      m[i] = dx > EPS ? (pts[i + 1][1] - pts[i - 1][1]) / dx : 0;
    }
  }
  return m;
}

/**
 * Fritsch-Carlson 单调限制因子 α∈[0,1]（可选严格模式）：局部极值点为 0（水平切线），
 * 否则 α=min(1, 3·min(|d左|,|d右|)/|m|)。默认曲线不使用，以免把中间点黄杆压平。
 */
export function monotoneScales(pts) {
  const n = pts?.length || 0;
  if (n < 3) return new Array(n).fill(1);
  const base = catmullTangents(pts);
  const a = new Array(n).fill(1);
  for (let i = 1; i < n - 1; i++) {
    const d0 = (pts[i][1] - pts[i - 1][1]) / Math.max(pts[i][0] - pts[i - 1][0], EPS);
    const d1 = (pts[i + 1][1] - pts[i][1]) / Math.max(pts[i + 1][0] - pts[i][0], EPS);
    if (d0 * d1 <= 0) { a[i] = 0; continue; }
    const mm = Math.abs(base[i]);
    if (mm > EPS) a[i] = Math.min(1, 3 * Math.min(Math.abs(d0), Math.abs(d1)) / mm);
  }
  return a;
}

/**
 * 三条互补曲线共享的切线缩放因子：默认恒为 1（保留曲率切线，不压缩中间点）。
 * 三曲线共享锚点且切线对 y 线性 ⇒ 任意 x 处三者和恒为 1。
 */
export function sharedTangentScales(curves) {
  if (!Array.isArray(curves) || curves.length !== 3) return null;
  const n = Math.max(...curves.map((c) => c?.length || 0));
  return new Array(n).fill(1);
}

/**
 * 三条互补曲线共享切线表：先按「边缘/端点水平，中间点曲率或显式 m」求基础切线，
 * 再逐锚点把三者和归零（差额按权重分给非边缘点，边缘点始终 0）。
 * 这样既保证边缘点水平、中间点跟随曲率，又保证三条曲线任意 x 处之和恒为 1。
 * @returns {number[][]} [shadow切线数组, midtone切线数组, highlight切线数组]
 */
export function sharedTangents(curves) {
  if (!Array.isArray(curves) || curves.length !== 3) return null;
  const out = curves.map((c) => curveTangents(c));
  const n = Math.max(...out.map((a) => a.length));
  for (let i = 0; i < n; i++) {
    const sum = [0, 1, 2].reduce((a, k) => a + (out[k]?.[i] ?? 0), 0);
    if (Math.abs(sum) < 1e-9) continue;
    const free = [0, 1, 2].filter((k) => {
      const p = curves[k]?.[i];
      return p && i > 0 && i < curves[k].length - 1 && p[1] > EPS && p[1] < 1 - EPS;
    });
    if (!free.length) continue;
    const ws = free.map((k) => Math.abs(out[k][i]) + 0.25);
    const total = ws.reduce((a, b) => a + b, 0);
    free.forEach((k, j) => { out[k][i] -= sum * (ws[j] / total); });
  }
  return out;
}

/** 从共享切线表取指定曲线的切线数组；非切线表时退回 curveTangents。 */
function tangentsFor(pts, shared, curveIdx, flatEdges = true) {
  if (Array.isArray(shared?.[0]) && shared[curveIdx]) return shared[curveIdx];
  return curveTangents(pts, shared, flatEdges);
}

/** 各控制点切线（三次贝塞尔控制柄斜率）：显式 m 优先；flatEdges=false 用于独立调色曲线。 */
export function curveTangents(pts, scales, flatEdges = true) {
  const m = catmullTangents(pts, flatEdges);
  for (let i = 0; i < m.length; i++) {
    const y = pts[i]?.[1];
    if (flatEdges && (i === 0 || i === m.length - 1 || y <= EPS || y >= 1 - EPS)) { m[i] = 0; continue; }
    const explicit = pts[i]?.[2];
    m[i] = Number.isFinite(explicit) ? explicit : m[i] * (scales?.[i] ?? 1);
  }
  return m;
}

/**
 * 平滑求值核心（分段三次贝塞尔 / 曲率切线 Hermite）。
 * @param clamp 是否把结果夹到 [0,1]。绘制/联动校验用 false（0 点处平滑过渡、不硬钳成折角），
 *              后端出图用 clamp=true（与 h_color_correct.py 的 eval_curve_scalar 一致）。
 * @param scales 可选：三条曲线共享的切线缩放因子（默认恒为 1，保持曲率）。
 */
function evalCurveCore(pts, x, clamp, scales, curveIdx, flatEdges = true) {
  if (!pts || pts.length < 2) return 0;
  const q = clamp01(x);
  if (q <= pts[0][0]) return pts[0][1];
  if (q >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  const m = tangentsFor(pts, scales, curveIdx, flatEdges);
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i]; const [x1, y1] = pts[i + 1];
    if (q >= x0 && q <= x1) {
      const dx = Math.max(x1 - x0, EPS);
      const t = (q - x0) / dx;
      const t2 = t * t; const t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      const v = h00 * y0 + h10 * dx * m[i] + h01 * y1 + h11 * dx * m[i + 1];
      return clamp ? Math.min(1, Math.max(0, v)) : v;
    }
  }
  return pts[pts.length - 1][1];
}

/** 平滑求值（夹 [0,1]），与后端 eval_curve_scalar 一致——用于最终权重语义。 */
export function evalCurve(pts, x, scales, curveIdx, flatEdges = true) {
  return evalCurveCore(pts, x, true, scales, curveIdx, flatEdges);
}

/** 不钳制的平滑求值——用于编辑器绘制与联动互补校验，保持三曲线逐点互补的线性关系。 */
export function evalCurveRaw(pts, x, scales, curveIdx, flatEdges = true) {
  return evalCurveCore(pts, x, false, scales, curveIdx, flatEdges);
}

/** 序列化控制点为 JSON 字符串（保留 3 位小数，避免浮点噪声；显式切线 m 与手动杆长 len 一并保留）。 */
export function pointsToJson(pts) {
  const r = (v) => Math.round(clamp01(v) * 1000) / 1000;
  const rm = (v) => Math.round(v * 1000) / 1000;
  return JSON.stringify(pts.map((p) => {
    const base = [r(p[0]), r(p[1])];
    if (p.length >= 3 && Number.isFinite(p[2])) base.push(rm(p[2]));
    if (p.length >= 4 && Number.isFinite(p[3])) base.push(rm(clampLen(p[3])));
    return base;
  }));
}

/**
 * 插入一个点并按 x 排序、同 x 取最后。
 * lockEnds=true（三曲线互补模式）首尾 x 锁死 0/1；
 * lockEnds=false（独立调色模式）保留黑白点的可移动 x——中间加 gamma 点不应把裁剪点重置。
 */
export function insertPoint(pts, x, y, lockEnds = true) {
  const q = clamp01(x);
  const next = pts.map((p) => p.slice());
  const firstX = next[0]?.[0] ?? 0;
  const lastX = next[next.length - 1]?.[0] ?? 1;
  const settle = () => {
    const out = normalizePoints(next);
    if (lockEnds) return out;
    // 用原首尾 x 覆盖归一化结果；中间点仍按 x 排序归一化。
    if (out.length >= 2 && next.length >= 2) {
      out[0][0] = firstX;
      out[out.length - 1][0] = lastX;
    }
    return out;
  };
  // 独立调色：只在黑白场之间加 gamma 点，端点本身由拖端点控制，不被误加点改 y。
  if (!lockEnds && (q <= firstX + EPS || q >= lastX - EPS)) return settle();
  if (q <= EPS) { next[0][1] = clamp01(y); return settle(); }
  if (q >= 1 - EPS) { next[next.length - 1][1] = clamp01(y); return settle(); }
  next.push([q, clamp01(y)]);
  return settle();
}

/** 拖动第 idx 个点：中间点 x 夹在相邻点之间（留 EPS 间隙），首尾点 x 锁死；显式切线 m 保留。 */
export function movePoint(pts, idx, x, y) {
  if (idx < 0 || idx >= pts.length) return pts.map((p) => p.slice());
  const next = pts.map((p) => p.slice());
  const yy = clamp01(y);
  if (idx === 0) next[0] = [0, yy, ...next[0].slice(2)];
  else if (idx === pts.length - 1) next[idx] = [1, yy, ...next[idx].slice(2)];
  else {
    const lo = pts[idx - 1][0] + EPS;
    const hi = pts[idx + 1][0] - EPS;
    const xx = Math.min(hi, Math.max(lo, clamp01(x)));
    next[idx] = [xx, yy, ...next[idx].slice(2)];
  }
  return next;
}

/** 删除第 idx 个点；首尾点不可删、总数不少于 2。 */
export function removePoint(pts, idx) {
  if (pts.length <= 2 || idx <= 0 || idx >= pts.length - 1) {
    return pts.map((p) => p.slice());
  }
  return pts.filter((_, i) => i !== idx);
}

/** 归一化：按 x 排序 + 同 x 取最后 + 首尾 x 锁 0/1；保留显式切线 m 与手动杆长 len。 */
export function normalizePoints(pts) {
  const merged = new Map();
  for (const p of pts) {
    const entry = [
      clamp01(p[1]),
      p.length >= 3 && Number.isFinite(p[2]) ? p[2] : undefined,
      p.length >= 4 && Number.isFinite(p[3]) ? clampLen(p[3]) : undefined,
    ];
    merged.set(Math.round(clamp01(p[0]) * 1e6), entry);
  }
  if (merged.size < 2) return [[0, 1], [1, 0]];
  const xs = [...merged.keys()].sort((a, b) => a - b);
  const out = xs.map((k) => {
    const [y, m, len] = merged.get(k);
    const row = [k / 1e6, y];
    if (m !== undefined) { row.push(m); if (len !== undefined) row.push(len); }
    return row;
  });
  out[0][0] = 0;
  out[out.length - 1][0] = 1;
  return out;
}

/**
 * 联动：相邻一对一互补。给定活动曲线索引与"邻接"语义，返回联动曲线索引。
 * - shadow(0) ↔ midtone(1)
 * - highlight(2) ↔ midtone(1)
 * - midtone(1) → 按 x 位置选：x<0.5 联动 shadow(0)，x>=0.5 联动 highlight(2)
 * 三条曲线编号固定为 [shadow, midtone, highlight]，超出返回 -1（不联动）。
 */
export function linkPartner(activeIdx, x) {
  if (activeIdx === 0 || activeIdx === 2) return 1;
  if (activeIdx === 1) return clamp01(x) < 0.5 ? 0 : 2;
  return -1;
}

/**
 * 在曲线 pts 上"找到或插入"x 处的控制点，并把它的 y 设为 wantY（夹 [0,1]）。
 * - 若已有同 x 点（1e-5 容差）：直接改 y。
 * - 否则插入一个 [x, wantY] 并按 x 排序归一化（首尾点 x 锁 0/1）。
 * 用于联动：保证联动曲线在活动点同 x 处有精确互补的点。
 */
export function setPointAtX(pts, x, wantY) {
  const q = clamp01(x);
  const next = pts.map((p) => p.slice());
  let hit = -1;
  for (let i = 0; i < next.length; i++) {
    if (Math.abs(next[i][0] - q) < 1e-5) { hit = i; break; }
  }
  if (hit >= 0) next[hit][1] = clamp01(wantY);
  else next.push([q, clamp01(wantY)]);
  return normalizePoints(next);
}

/**
 * 联动移动：三条曲线共享同一组锚点 x，活动曲线第 idx 个点移到 (x,y) 时，
 * 另外两条曲线的同索引锚点同步移到同一 x（绝不新增点），联动伙伴的 y 补成 1-y-thirdY。
 * 这样任意 x 处三者和恒为 1，且拖一个点只会带动对应点一起走，不会越拖点越多。
 * @param {number[][][]} curves 三条曲线点集 [shadow, midtone, highlight]
 * @param {number} activeIdx 活动曲线索引
 * @param {number} idx 活动点索引
 * @param {number} x 新 x
 * @param {number} y 新 y
 * @returns {number[][][]} 三条更新后的点集（新数组，不改入参）
 */
export function linkMove(curves, activeIdx, idx, x, y) {
  const out = curves.map((c) => c.map((p) => p.slice()));
  if (!out[activeIdx] || activeIdx < 0 || activeIdx >= curves.length) return out;
  const n = out[activeIdx].length;
  if (idx < 0 || idx >= n) return out;
  const q = clamp01(x);
  const partner = curves.length === 3 ? linkPartner(activeIdx, q) : -1;
  const third = [0, 1, 2].find((k) => k !== activeIdx && k !== partner);
  // 三曲线共享锚点取最紧区间；独立调色曲线只受自身相邻锚点约束。
  const sources = curves.length === 3 ? out : [out[activeIdx]];
  let lo = 0, hi = 1;
  if (idx > 0) lo = Math.max(...sources.map((c) => c[Math.min(idx - 1, c.length - 1)][0])) + EPS;
  if (idx < n - 1) hi = Math.min(...sources.map((c) => c[Math.min(idx + 1, c.length - 1)][0])) - EPS;
  const px = Math.min(hi, Math.max(lo, q));
  const py = clamp01(y);
  const withTail = (p, nx, ny) => [nx, ny, ...p.slice(2)];
  out[activeIdx][idx] = withTail(out[activeIdx][idx], px, py);
  if (curves.length === 3) {
    for (let k = 0; k < out.length; k++) {
      if (k === activeIdx || !out[k]?.[idx]) continue;
      out[k][idx] = withTail(out[k][idx], px, out[k][idx][1]);
    }
  }
  if (partner >= 0 && out[partner]?.[idx]) {
    const thirdY = third === undefined ? 0 : (out[third]?.[idx]?.[1] ?? 0);
    out[partner][idx] = withTail(out[partner][idx], px, clamp01(1 - py - thirdY));
  }
  return out;
}

/**
 * 贝塞尔控制柄端点：左右柄共线（同一斜率 m ⇒ C1 连续），对应 Nuke 的一条贯穿黄色控制杆。
 * 杆长由 pts[i][3] 决定（未手动拉过时为默认 0.12），斜率变化时只绕锚点旋转、不会自动变长；
 * 人手拖柄端可同时改曲率与杆长。
 * @param {number[][]} pts 单条曲线点集
 * @param {number} i 锚点索引
 * @param {number[]} [scales] 三曲线共享的切线表（可选）
 */
export function handlePoints(pts, i, scales, curveIdx, flatEdges = true) {
  const n = pts?.length || 0;
  if (i < 0 || i >= n) return null;
  const [x, y] = pts[i];
  const m = tangentsFor(pts, scales, curveIdx, flatEdges)[i] ?? 0;
  const len = handleLength(pts[i]);
  const dx = len / Math.sqrt(1 + m * m);
  const dy = m * dx;
  return {
    slope: m,
    length: len,
    left: [x - dx, y - dy],
    right: [x + dx, y + dy],
  };
}

/** 命中控制柄末端方框，返回 {idx, side} 或 null。 */
export function hitTestHandle(pts, px, py, radius, scales, curveIdx, flatEdges = true) {
  let best = null; let bestD = radius * radius;
  for (let i = 0; i < (pts?.length || 0); i++) {
    const h = handlePoints(pts, i, scales, curveIdx, flatEdges);
    if (!h) continue;
    for (const side of ["left", "right"]) {
      const hx = h[side][0];
      if (hx < -0.08 || hx > 1.08) continue; // 画布外的杆端不可见，不参与命中
      const dx = hx - px; const dy = h[side][1] - py;
      const d = dx * dx + dy * dy;
      if (d <= bestD) { bestD = d; best = { idx: i, side }; }
    }
  }
  return best;
}

/**
 * 联动拖动贝塞尔杆：激活曲线第 idx 锚点斜率设为 slope，可选写入手动杆长 handleLen，
 * 另两条曲线同索引锚点固化当前斜率并令三者之和为 0 ⇒ 任意 x 处三曲线和恒为 1。
 */
export function linkSlope(curves, activeIdx, idx, slope, handleLen, flatEdges = true) {
  const out = curves.map((c) => c.map((p) => p.slice()));
  if (!out[activeIdx]?.[idx]) return out;
  const st = sharedTangents(out);
  const ms = st
    ? [0, 1, 2].map((k) => st[k][idx] ?? 0)
    : out.map((c) => curveTangents(c, null, flatEdges)[idx] ?? 0);
  const atEdge = (k) => {
    const p = out[k]?.[idx];
    return !p || (curves.length === 3
      && (idx === 0 || idx === out[k].length - 1 || p[1] <= EPS || p[1] >= 1 - EPS));
  };
  const partner = curves.length === 3 ? linkPartner(activeIdx, out[activeIdx][idx][0]) : -1;
  const third = [0, 1, 2].find((k) => k !== activeIdx && k !== partner);
  const m = atEdge(activeIdx) ? 0 : Math.max(-40, Math.min(40, Number(slope) || 0));
  ms[activeIdx] = m;
  // 边缘点强制水平；由一条非边缘的联动伙伴吸收补偿，保证三曲线切线之和为 0
  if (curves.length === 3 && !atEdge(activeIdx)) {
    const target = [partner, third].find((k) => k !== undefined && k !== activeIdx && !atEdge(k));
    if (target !== undefined) {
      const others = [0, 1, 2]
        .filter((k) => k !== target && !atEdge(k))
        .reduce((a, k) => a + (k === activeIdx ? m : ms[k]), 0);
      ms[target] = -others;
    }
  }
  for (let k = 0; k < out.length; k++) {
    const p = out[k]?.[idx];
    if (!p) continue;
    if (curves.length !== 3 && k !== activeIdx) continue; // 独立调色：不写其他通道
    const base = [p[0], p[1]];
    const lenPart = p.length >= 4 && Number.isFinite(p[3]) ? [clampLen(p[3])] : [];
    const wantLen = k === activeIdx && Number.isFinite(handleLen) ? [clampLen(handleLen)] : lenPart;
    out[k][idx] = atEdge(k)
      ? (wantLen.length ? [...base, 0, ...wantLen] : base)
      : [...base, ms[k], ...wantLen];
  }
  return out;
}

/** 由拖动的柄端位置反算切线斜率：m = (hy - y) / (hx - x)。 */
export function slopeFromHandle(pt, side, hx, hy) {
  const [x, y] = pt;
  const dx = (side === "left" ? x - hx : hx - x);
  const dy = (side === "left" ? y - hy : hy - y);
  if (dx < 1e-4) return dy >= 0 ? 40 : -40;
  const m = dy / dx;
  return Number.isFinite(m) ? Math.max(-40, Math.min(40, m)) : 0;
}

/** 由拖动的柄端位置反算手动杆长（欧氏半长），人手可拉长/缩短。 */
export function handleLengthFromDrag(pt, side, hx, hy) {
  const dx = side === "left" ? pt[0] - hx : hx - pt[0];
  const dy = side === "left" ? pt[1] - hy : hy - pt[1];
  return clampLen(Math.hypot(dx, dy));
}

/**
 * 联动加点：活动曲线在 (x,y) 加点，联动曲线在同 x 处补 1-y。
 */
export function linkInsert(curves, activeIdx, x, y) {
  const out = curves.map((c) => c.map((p) => p.slice()));
  if (!out[activeIdx] || activeIdx < 0 || activeIdx >= curves.length) return out;
  const q = clamp01(x);
  // 独立调色：保留已拖动的黑白场 x，只加一个 gamma 中间点。
  if (curves.length !== 3) { out[activeIdx] = insertPoint(out[activeIdx], q, y, false); return out; }
  const partner = linkPartner(activeIdx, q);
  const third = [0, 1, 2].find((k) => k !== activeIdx && k !== partner);
  // 关键：三条曲线都在同一 x 处插点（共享锚点），否则非共享锚点间插值会过冲、三者和偏离 1。
  const st = sharedTangents(out);
  const thirdY = third === undefined ? 0 : evalCurveRaw(out[third], q, st, third);
  if (third !== undefined) out[third] = setPointAtX(out[third], q, thirdY); // 钉住第三条当前值
  out[activeIdx] = insertPoint(out[activeIdx], q, y);
  for (let it = 0; it < 3; it++) {
    const st2 = sharedTangents(out);
    const ty = third === undefined ? 0 : evalCurveRaw(out[third], q, st2, third);
    const ay = evalCurveRaw(out[activeIdx], q, st2, activeIdx);
    if (partner >= 0) out[partner] = setPointAtX(out[partner], q, 1 - ay - ty);
  }
  return out;
}

/**
 * 联动删点：活动曲线删第 idx 个点，联动曲线删同 x 的点（若有，且非首尾/总数>2）。
 */
export function linkRemove(curves, activeIdx, idx) {
  const out = curves.map((c) => c.map((p) => p.slice()));
  if (!out[activeIdx] || activeIdx < 0 || activeIdx >= curves.length) return out;
  if (curves.length !== 3) { out[activeIdx] = removePoint(out[activeIdx], idx); return out; }
  const removedX = out[activeIdx][idx]?.[0];
  if (removedX === undefined) return out;
  out[activeIdx] = removePoint(out[activeIdx], idx);
  // 三条曲线共享锚点：删活动点时，另两条曲线的同 x 点也删（非首尾），
  // 避免某条曲线残留该 x 导致相邻段插值过冲、三者和偏离 1。
  for (let k = 0; k < 3; k++) {
    if (k === activeIdx) continue;
    const pidx = out[k].findIndex((p) => Math.abs(p[0] - removedX) < 1e-5);
    if (pidx > 0 && pidx < out[k].length - 1) out[k] = removePoint(out[k], pidx);
  }
  return out;
}

/**
 * 达芬奇式通道链接：master(Y) 的编辑单向同步到 R/G/B（截图里的 🔗 Y R G B）。
 * 只在「链接开启 + 当前编辑 master + 四条独立调色曲线」时生效；
 * 单色通道之间仍互不联动，保留单独微调的能力。
 * 解决 master 白点左移后单色通道白点还在原位、三路映射不对齐的问题。
 * @param {number[][][]} curves 四条曲线点集 [master,red,green,blue]
 * @param {boolean} enabled 链接开关
 * @param {number} activeIdx 当前编辑的曲线索引
 * @returns {number[][][]} 新数组，不改入参
 */
export function applyMasterLink(curves, enabled, activeIdx) {
  const out = curves.map((c) => c.map((p) => p.slice()));
  if (!enabled || activeIdx !== 0 || out.length !== 4) return out;
  const master = out[0].map((p) => p.slice());
  for (let i = 1; i < 4; i++) out[i] = master.map((p) => p.slice());
  return out;
}

/**
 * 用当前曲线即时预测调色后的直方图（master 先作用于全部通道，随后各单色曲线）。
 * 曲线面板背景据此在拖动时就反映调色结果，不必等后端执行完再读输出图；
 * 后端真实输出图到达后覆盖本预测值。
 * @param {{r:number[],g:number[],b:number[],y:number[],peak:number}} data 输入图直方图
 * @param {number[][][]} curves 四条已解析曲线点集
 * @returns {object|null} 预测直方图（与原数据同 bin 数）
 */
export function applyCurvesToHistogram(data, curves) {
  if (!data?.peak || !Array.isArray(curves) || curves.length < 4) return null;
  const master = curves[0];
  if (!Array.isArray(master)) return null;
  const out = { r: [], g: [], b: [], y: [], peak: 0 };
  const singles = { r: curves[1], g: curves[2], b: curves[3] };
  for (const name of ["r", "g", "b", "y"]) {
    const bins = data[name];
    if (!bins?.length) continue;
    const n = bins.length;
    const dst = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const v0 = i / (n - 1);
      const v1 = evalCurve(master, v0, null, 0, false);
      // Y 是亮度分量，只过 master；单色分量再过各自的通道曲线。
      const v2 = name === "y" ? v1 : evalCurve(singles[name], v1, null, 1, false);
      dst[Math.min(n - 1, Math.max(0, Math.round(v2 * (n - 1))))] += bins[i];
    }
    out[name] = dst;
    for (const v of dst) if (v > out.peak) out.peak = v;
  }
  return out;
}

/** 命中测试：返回距 (px,py) 最近且在 radius 内的控制点索引，否则 -1。 */
export function hitTestPoint(pts, px, py, radius) {
  let best = -1; let bestD = radius * radius;
  for (let i = 0; i < pts.length; i++) {
    const dx = pts[i][0] - px; const dy = pts[i][1] - py;
    const d = dx * dx + dy * dy;
    if (d <= bestD) { bestD = d; best = i; }
  }
  return best;
}

const CSS = `
.hxd-ce{font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:4px 6px 6px;}
.hxd-ce-head{display:flex;align-items:center;gap:6px;margin-bottom:3px;}
.hxd-ce-title{font-weight:600;color:var(--primary,#0b8ce9);}
.hxd-ce-hint{opacity:.6;font-size:10px;}
.hxd-ce-legend{display:flex;gap:4px;margin-bottom:3px;}
.hxd-ce-lg{border:1px solid #444;background:#222;color:#ddd;border-radius:3px;padding:1px 6px;font-size:10px;cursor:pointer;}
.hxd-ce-lg.on{border-color:#fff;color:#fff;font-weight:600;}
.hxd-ce-lg .dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:3px;vertical-align:middle;}
.hxd-ce-lg.dot-only{display:inline-flex;align-items:center;justify-content:center;padding:1px 5px;min-width:16px;line-height:1;}
.hxd-ce-lg.dot-only .dot{width:9px;height:9px;margin-right:0;}
.hxd-ce-link{border:1px solid #555;background:#222;color:#999;border-radius:3px;padding:1px 5px;font-size:11px;line-height:1;cursor:pointer;user-select:none;}
.hxd-ce-link.on{border-color:#ffd24a;color:#ffd24a;background:#2b2618;}
.hxd-ce-actions{margin-left:auto;display:inline-flex;align-items:center;gap:5px;}
.hxd-ce-histsrc{display:inline-flex;align-items:center;gap:3px;font-size:10px;opacity:.85;}
.hxd-ce-histsrc select{border:1px solid #444;background:#222;color:#ddd;border-radius:3px;padding:1px 3px;font-size:10px;cursor:pointer;}
.hxd-ce-reset{border:1px solid #444;background:#222;color:#ddd;border-radius:3px;padding:1px 6px;font-size:10px;cursor:pointer;}
.hxd-ce-reset:hover{border-color:#fff;color:#fff;}
.hxd-ce-handle{stroke:#ffd24a;stroke-width:1.2;opacity:.9;}
.hxd-ce-canvas{display:block;width:100%;aspect-ratio:3/2;cursor:crosshair;
  border:1px solid var(--primary,#0b8ce9);border-radius:3px;touch-action:none;background:#1b1d22;}
`;

let cssInjected = false;
function ensureCSS() {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const s = document.createElement("style");
  s.id = "hxd-curve-editor-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

function setWidgetValue(widget, node, value) {
  if (!widget) return;
  if (typeof widget.setValue === "function") {
    const canvas = globalThis.app?.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

/**
 * 构建多曲线编辑器 UI（不挂载到节点）。图例切换当前编辑曲线；三条曲线叠加显示。
 * @param {object} opts
 * @param {*} opts.node 节点实例
 * @param {Array<{name:string,title:string,color:string,fallback:number[][]}>} opts.curves 曲线定义
 * @param {string} [opts.title] 标题
 * @param {()=>void} [opts.onReset] 复位默认后的可选回调（如触发节点实时刷新）
 * @param {boolean} [opts.independent] 独立调色模式：各通道互不联动、端点不强制水平（默认按曲线数≠3 判定）
 * @param {string} [opts.hintText] 覆盖画布上方提示文字
 * @param {{label:string, value:string, title?:string}[]} [opts.histogramSources] 直方图源选项；传入则在复位按钮左侧渲染下拉
 * @param {string} [opts.histogramSource] 当前直方图源 value
 * @param {(value:string)=>void} [opts.onHistogramSource] 直方图源切换回调
 * @param {boolean} [opts.linkEnabled] 四通道独立调色时的「链接」开关（master→R/G/B），默认 false
 * @param {(enabled:boolean)=>void} [opts.onLinkChange] 链接开关变化回调（用于持久化）
 * @param {()=>void} [opts.onCurveChange] 曲线点写回后的回调（用于即时预测调色后直方图）
 * @param {boolean} [opts.legendDotsOnly] 图例只显示通道色点、隐藏文字（名称保留在 title 提示中）
 * @returns {{root:HTMLElement, sync:()=>void, resetDefault:()=>boolean, setHistogram:(data:object|null)=>void, getHeight:()=>number, onResize:(cb:Function)=>Function, dispose:()=>void}}
 */
export function createCurveEditor({ node, curves, title, onReset, independent = false, hintText,
  histogramSources, histogramSource, onHistogramSource, linkEnabled = false, onLinkChange, onCurveChange,
  legendDotsOnly = false } = {}) {
  ensureCSS();
  const defs = curves || [];
  const solo = independent || defs.length !== 3;
  const flatEdges = !solo;
  const root = document.createElement("div");
  root.className = "hxd-ce";
  const head = document.createElement("div");
  head.className = "hxd-ce-head";
  const titleEl = document.createElement("span");
  titleEl.className = "hxd-ce-title";
  titleEl.textContent = title || "Ranges 曲线";
  const hint = document.createElement("span");
  hint.className = "hxd-ce-hint";
  hint.textContent = hintText || "图例切换曲线 · 拖点/拖黄杆调曲率与长度/空白加点/右键删点";
  head.append(titleEl, hint);
  const legend = document.createElement("div");
  legend.className = "hxd-ce-legend";
  const canvas = document.createElement("canvas");
  canvas.className = "hxd-ce-canvas";
  canvas.width = 360; canvas.height = 240;

  let active = 0;
  // 链接开关（达芬奇 🔗 Y R G B）：仅四通道独立调色模式提供，链接时 master 的编辑同步到 R/G/B。
  const canLink = solo && defs.length === 4;
  let linkOn = canLink && !!linkEnabled;
  let linkBtn = null;
  if (canLink) {
    linkBtn = document.createElement("button");
    linkBtn.className = "hxd-ce-link" + (linkOn ? " on" : "");
    linkBtn.type = "button";
    linkBtn.textContent = "🔗";
    linkBtn.title = "链接：master 曲线的调整同步到 R/G/B（达芬奇 🔗 Y R G B）";
    linkBtn.addEventListener("click", () => {
      linkOn = !linkOn;
      linkBtn.classList.toggle("on", linkOn);
      // 开启链接时立即把当前 master 曲线同步到 R/G/B，
      // 否则「先调完 master 再开链接」三路仍错位，映射依旧出错。
      if (linkOn) {
        const all = readAll();
        const synced = applyMasterLink(all, true, 0);
        for (let i = 0; i < defs.length; i++) writePts(i, synced[i]);
        try { onCurveChange?.(synced, active); } catch (_) {}
      }
      try { onLinkChange?.(linkOn); } catch (_) {}
    });
    legend.appendChild(linkBtn);
  }
  const lgBtns = defs.map((d, i) => {
    const b = document.createElement("button");
    b.className = "hxd-ce-lg" + (legendDotsOnly ? " dot-only" : "") + (i === 0 ? " on" : "");
    b.type = "button";
    const label = d.title || d.name;
    b.title = label;
    b.setAttribute("aria-label", label);
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.background = d.color || "#4aa8ff";
    b.append(dot);
    if (!legendDotsOnly) b.append(document.createTextNode(label));
    b.addEventListener("click", () => {
      active = i;
      lgBtns.forEach((x, j) => x.classList.toggle("on", j === i));
      draw();
    });
    legend.appendChild(b);
    return b;
  });
  // 直方图源下拉（可选）：放在复位按钮左侧，切换背景直方图为输入/输出。
  // 仅当调用方传入 histogramSources 时渲染，H_ColorCorrect 三曲线模式不受影响。
  let sourceSelect = null;
  if (Array.isArray(histogramSources) && histogramSources.length) {
    const wrap = document.createElement("span");
    wrap.className = "hxd-ce-histsrc";
    sourceSelect = document.createElement("select");
    sourceSelect.title = "背景直方图来源：输入=处理前，输出=实时刷新后的处理结果";
    for (const opt of histogramSources) {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.title) o.title = opt.title;
      sourceSelect.appendChild(o);
    }
    if (histogramSource !== undefined) sourceSelect.value = histogramSource;
    sourceSelect.addEventListener("change", () => {
      try { onHistogramSource?.(sourceSelect.value); } catch (_) {}
    });
    wrap.appendChild(sourceSelect);
    legend.appendChild(wrap);
  }
  // 曲线专用复位按钮：放在最后一个图例（highlight）右侧，只复位曲线，不动其他参数。
  const resetBtn = document.createElement("button");
  resetBtn.className = "hxd-ce-reset";
  resetBtn.type = "button";
  resetBtn.textContent = "复位";
  resetBtn.title = "曲线恢复默认（Ctrl/Command + 左键点击曲线面板同效）";
  legend.appendChild(resetBtn);
  root.append(head, legend, canvas);

  let W = canvas.width; let H = canvas.height;
  const PAD = 14;
  // 画布内部分辨率跟随 CSS 尺寸：拉宽节点时 canvas 同步变宽，高度按 aspect-ratio 等比跟随。
  // 关键：只读 clientWidth/clientHeight（未缩放的布局尺寸），不能用 getBoundingClientRect——
  // 它会带上 litegraph 画布的 zoom 缩放，中键滚轮缩放时把面板高度误报成缩放后的值，
  // 节点高度被压小 → 曲线面板盖住上方参数 widget。
  const resizeCanvas = () => {
    const cw = Math.max(1, Math.round(canvas.clientWidth || W));
    const ch = Math.max(1, Math.round(canvas.clientHeight || H));
    if (!canvas.clientWidth) return false; // 隐藏时不改内部尺寸
    if (canvas.width === cw && canvas.height === ch) return false;
    canvas.width = cw; canvas.height = ch;
    W = cw; H = ch;
    return true;
  };
  // 坐标映射不夹取 x：拉长的杆端可越过画布边缘被裁切，画布内部分仍可见可抓
  const sx = (x) => PAD + x * (W - 2 * PAD);
  const sy = (y) => H - PAD - clamp01(y) * (H - 2 * PAD);
  // 绘制曲线/控制柄用：允许超界（-0.45~1.45）显示平滑下探与拉长的拉杆，不硬钳成折角
  const syCurve = (y) => H - PAD - Math.min(1.45, Math.max(-0.45, Number(y) || 0)) * (H - 2 * PAD);
  const invX = (px) => (px - PAD) / (W - 2 * PAD);
  const invY = (py) => (H - PAD - py) / (H - 2 * PAD);
  const ctx = canvas.getContext("2d");
  let hist = null;
  /** 设置曲线背景直方图 {r:[],g:[],b:[],peak}；独立调色模式按当前通道显示对应分量。 */
  const setHistogram = (data) => { hist = data || null; draw(); };

  const fbOf = (d) => d.fallback || [[0, 1], [1, 0]];
  function readPts(i) {
    const w = node?.widgets?.find((q) => q.name === defs[i].name);
    return parseCurvePoints(w?.value, fbOf(defs[i]));
  }
  function writePts(i, pts) {
    const w = node?.widgets?.find((q) => q.name === defs[i].name);
    setWidgetValue(w, node, pointsToJson(pts));
    draw();
  }
  // 联动读写：三条互补曲线一起取、一起写，保证拖动后三者和=1；
  // 四通道独立调色：默认各写各的，若「链接」开启且当前编辑 master，则 R/G/B 同步复制 master。
  function readAll() { return defs.map((_, i) => readPts(i)); }
  function writeAll(curves) {
    const out = applyMasterLink(curves, linkOn && active === 0, active);
    for (let i = 0; i < defs.length; i++) writePts(i, out[i]);
    try { onCurveChange?.(out, active); } catch (_) {}
  }
  function drawCurve(pts, color, alpha, width, shared, ci) {
    if (!ctx || pts.length < 2) return;
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = width;
    ctx.beginPath();
    let first = true;
    for (let seg = 0; seg < pts.length - 1; seg++) {
      const x0 = pts[seg][0]; const x1 = pts[seg + 1][0];
      const steps = 16;
      for (let s = 0; s <= steps; s++) {
        const x = x0 + (x1 - x0) * (s / steps);
        const y = evalCurveRaw(pts, x, shared, ci, flatEdges);
        if (first) { ctx.moveTo(sx(x), syCurve(y)); first = false; }
        else ctx.lineTo(sx(x), syCurve(y));
      }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  function drawHistogram() {
    if (!hist?.peak) return;
    const rgb = [["r", "#ff5f5f"], ["g", "#5fd65f"], ["b", "#5f9dff"]];
    // 独立调色：master 叠加三通道，单色通道只显示自己的分量；互补权重曲线仍叠加三通道
    const rows = !solo || active === 0 ? rgb : (active >= 1 && active <= 3 ? [rgb[active - 1]] : rgb);
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD, PAD, W - 2 * PAD, H - 2 * PAD);
    ctx.clip();
    ctx.globalCompositeOperation = "lighter";
    for (const [name, colour] of rows) {
      const bins = hist[name];
      if (!bins?.length) continue;
      ctx.fillStyle = colour;
      ctx.globalAlpha = rows.length > 1 ? 0.22 : 0.32;
      ctx.beginPath();
      ctx.moveTo(PAD, H - PAD);
      for (let i = 0; i < bins.length; i++) {
        const x = PAD + (i / (bins.length - 1)) * (W - 2 * PAD);
        const up = (Math.max(0, bins[i]) / hist.peak) * (H - 2 * PAD) * 0.62;
        ctx.lineTo(x, H - PAD - up);
      }
      ctx.lineTo(W - PAD, H - PAD);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function draw() {
    resizeCanvas();
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#1b1d22";
    ctx.fillRect(0, 0, W, H);
    drawHistogram();
    ctx.strokeStyle = "rgba(255,255,255,.10)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const gx = PAD + (i / 4) * (W - 2 * PAD);
      const gy = PAD + (i / 4) * (H - 2 * PAD);
      ctx.beginPath(); ctx.moveTo(gx, PAD); ctx.lineTo(gx, H - PAD); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(PAD, gy); ctx.lineTo(W - PAD, gy); ctx.stroke();
    }
    // 三条曲线共享切线表（边缘水平 + 平衡互补），绘制形态与联动互补、后端求值完全一致
    const all = readAll();
    const shared = sharedTangents(all);
    // 非激活曲线先画（淡），激活曲线后画（亮）
    for (let ci = 0; ci < defs.length; ci++) {
      if (ci === active) continue;
      drawCurve(all[ci], defs[ci].color || "#4aa8ff", 0.35, 1.5, shared, ci);
    }
    if (defs[active]) drawCurve(all[active], defs[active].color || "#4aa8ff", 1, 2.5, shared, active);
    const ap = readPts(active);
    // 激活曲线的 Bezier 控制柄：贯穿锚点的黄色直杆 + 两端可拖方块（对标 Nuke）
    for (let i = 0; i < ap.length; i++) {
      const h = handlePoints(ap, i, shared, active, flatEdges);
      if (!h) continue;
      ctx.strokeStyle = "#ffd24a";
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(sx(h.left[0]), syCurve(h.left[1]));
      ctx.lineTo(sx(h.right[0]), syCurve(h.right[1]));
      ctx.stroke();
      ctx.globalAlpha = 1;
      for (const side of ["left", "right"]) {
        const [hx, hy] = h[side];
        if (hx < -0.08 || hx > 1.08) continue;
        ctx.fillStyle = "#ffd24a";
        ctx.fillRect?.(sx(hx) - 3, syCurve(hy) - 3, 6, 6);
        ctx.strokeStyle = "#000"; ctx.lineWidth = 1;
        ctx.strokeRect?.(sx(hx) - 3, syCurve(hy) - 3, 6, 6);
      }
    }
    for (const [x, y] of ap) {
      ctx.fillStyle = "#fff";
      ctx.beginPath(); ctx.arc(sx(x), sy(y), 4, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#000"; ctx.lineWidth = 1; ctx.stroke();
    }
  }

  function toLocal(ev) {
    const rect = canvas.getBoundingClientRect();
    const px = (ev.clientX - rect.left) * (W / (rect.width || 1));
    const py = (ev.clientY - rect.top) * (H / (rect.height || 1));
    return [invX(px), invY(py)];
  }

  let dragging = null;
  const onDown = (ev) => {
    const [x, y] = toLocal(ev);
    const all = readAll();
    const pts = all[active];
    const idx = hitTestPoint(pts, x, y, 0.06);
    if (ev.button === 2 || ev.altKey) {
      if (idx >= 0) writeAll(linkRemove(all, active, idx));
      ev.preventDefault();
      return;
    }
    // 优先命中黄色控制柄：拖动后转为显式斜率，三条曲线联动保持和为 1。
    const h = hitTestHandle(pts, x, y, 0.045, sharedTangents(all), active, flatEdges);
    if (h) {
      dragging = { kind: "handle", idx: h.idx, side: h.side };
      try { canvas.setPointerCapture?.(ev.pointerId); } catch (_) {}
    } else if (idx >= 0) {
      dragging = { kind: "point", idx };
      try { canvas.setPointerCapture?.(ev.pointerId); } catch (_) {}
    } else {
      const next = linkInsert(all, active, x, y);
      const nidx = next[active].findIndex((p) => Math.abs(p[0] - clamp01(x)) < 1e-5);
      dragging = nidx >= 0 ? { kind: "point", idx: nidx } : null;
      writeAll(next);
    }
    ev.preventDefault();
  };
  const onMove = (ev) => {
    if (!dragging) return;
    const [x, y] = toLocal(ev);
    if (dragging.kind === "handle") {
      const all = readAll();
      const pt = all[active]?.[dragging.idx];
      if (!pt) return;
      writeAll(linkSlope(all, active, dragging.idx,
        slopeFromHandle(pt, dragging.side, x, y),
        handleLengthFromDrag(pt, dragging.side, x, y), flatEdges));
    } else {
      writeAll(linkMove(readAll(), active, dragging.idx, x, y));
    }
  };
  const onUp = () => { dragging = null; };
  const onContext = (ev) => ev.preventDefault();

  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("contextmenu", onContext);

  // 尺寸变化通知（节点侧据此同步调整 DOMWidget 占位与节点高度）
  const resizeListeners = new Set();
  // 同上：offsetHeight 是未缩放的布局高度；getBoundingClientRect().height 会被画布 zoom 缩放，
  // 缩放节点时它会让 getMinHeight / node.setSize 取到错误高度，造成面板覆盖上方参数。
  const getHeight = () => Math.ceil(root.offsetHeight || 0);
  let ro = null;
  let lastHeight = 0;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      const changed = resizeCanvas();
      if (changed) draw();
      const rh = getHeight();
      if (rh > 0 && rh !== lastHeight) {
        lastHeight = rh;
        for (const cb of resizeListeners) { try { cb(rh); } catch (_) {} }
      }
    });
    ro.observe(root);
    ro.observe(canvas);
  }
  const onResize = (cb) => {
    if (typeof cb === "function") resizeListeners.add(cb);
    return () => resizeListeners.delete(cb);
  };

  const sync = () => draw();
  // 全局 Ctrl/Command + 左键复位：按后端声明的 default 写回全部曲线，无 default 时退回控件 fallback。
  function resetDefault() {
    const specs = node?.constructor?.__hxdResetSpecs || node?.__hxdResetSpecs || {};
    let changed = false;
    for (const d of defs) {
      const spec = specs[d.name];
      const def = spec?.hasDefault && spec.default !== undefined
        ? spec.default
        : Array.isArray(d.fallback) ? pointsToJson(d.fallback) : undefined;
      if (def === undefined) continue;
      const w = node?.widgets?.find((q) => q.name === d.name);
      if (!w) continue;
      setWidgetValue(w, node, def);
      changed = true;
    }
    if (!changed) return false;
    draw();
    try { node?.setDirtyCanvas?.(true, true); } catch (_) {}
    try { onCurveChange?.(readAll(), active); } catch (_) {}
    try { onReset?.(); } catch (_) {}
    return true;
  }
  const onDomReset = (ev) => {
    if (resetDefault()) ev.preventDefault();
  };
  const onResetClick = (ev) => {
    ev.stopPropagation();
    resetDefault();
  };
  root.setAttribute?.(DOM_RESET_ATTR, "");
  root.addEventListener(DOM_RESET_EVENT, onDomReset);
  resetBtn.addEventListener("click", onResetClick);

  const getHistogramSource = () => sourceSelect?.value ?? null;
  const setHistogramSource = (value) => {
    if (sourceSelect && value !== undefined && value !== null) sourceSelect.value = String(value);
  };
  const getLinkEnabled = () => linkOn;
  const setLinkEnabled = (value) => {
    if (!canLink) return;
    linkOn = !!value;
    linkBtn?.classList.toggle("on", linkOn);
  };
  const dispose = () => {
    canvas.removeEventListener("pointerdown", onDown);
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerup", onUp);
    canvas.removeEventListener("pointercancel", onUp);
    canvas.removeEventListener("contextmenu", onContext);
    root.removeEventListener(DOM_RESET_EVENT, onDomReset);
    resetBtn.removeEventListener("click", onResetClick);
    ro?.disconnect();
    resizeListeners.clear();
  };
  sync();
  return { root, sync, resetDefault, setHistogram, getHeight, onResize, getHistogramSource, setHistogramSource, getLinkEnabled, setLinkEnabled, dispose };
}
