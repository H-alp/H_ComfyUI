// HXD 二维三次贝塞尔路径内核 —— H_Painter / InpaintCrop 精修中的 roto 与框/圆/箭头曲线。
// 与 nodes/helpers/bezier_path.py 同构：归一化 0..1 坐标、12 段采样、同样默认值。
// mark.curve = { points:[[x,y],...], handles:[[[in],[out]]|null,...], closed:bool,
//                feather?:[f0,f1,...] }
// feather 可选：逐锚点羽化半径（占图长边比例 0..0.5），缺省或全 0 不写入（旧数据零回归）。
// 无 curve 的旧标注完全走原几何分支（逐位零回归）；曲线只改几何，不改 mark.type/prompt。

export const KAPPA = 0.5522847498307936;
export const BEZIER_TYPES = ["box", "ellipse", "arrow"];
export const MAX_ANCHORS = 64;
export const FEATHER_MAX = 0.5;
const MAX_STEPS = 24;

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const clampF = (v) => Math.max(0, Math.min(FEATHER_MAX, Number(v) || 0));
const normPt = (p) => (Array.isArray(p) && p.length >= 2 &&
  Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
  ? [clamp01(p[0]), clamp01(p[1])] : null;

/** 校验并规范化外部 curve；非法返回 null（退回原几何，绝不抛异常）。 */
export function parseBezier(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.points)) return null;
  if (raw.points.length < 2 || raw.points.length > MAX_ANCHORS) return null;
  const points = raw.points.map(normPt);
  if (points.some((p) => !p)) return null;
  let handles;
  if (raw.handles == null) {
    handles = points.map(() => null);
  } else if (Array.isArray(raw.handles) && raw.handles.length === points.length) {
    handles = raw.handles.map((h) => {
      if (h == null) return null;
      if (!Array.isArray(h) || h.length < 2) return "__bad__";
      const a = normPt(h[0]), b = normPt(h[1]);
      return a && b ? [a, b] : "__bad__";
    });
    if (handles.includes("__bad__")) return null;
  } else return null;
  const out = { points, handles, closed: raw.closed === true };
  // feather 为可选逐点数组；长度或类型不合法时整组忽略（不影响曲线本身）。
  if (Array.isArray(raw.feather) && raw.feather.length === points.length) {
    let ok = true;
    const feather = raw.feather.map((v) => {
      if (v == null) return 0;
      const n = Number(v);
      if (!Number.isFinite(n)) { ok = false; return 0; }
      return clampF(n);
    });
    if (ok && feather.some((v) => v > 0)) out.feather = feather;
  }
  return out;
}

/** 按类型与两对角/端点推导默认 Bezier。 */
export function deriveBezier(type, pts) {
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const a = normPt(pts[0]), b = normPt(pts[1]);
  if (!a || !b) return null;
  if (type === "arrow") {
    return { points: [a, b], handles: [null, null], closed: false };
  }
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
  const y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
  if (type === "box") {
    return {
      points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
      handles: [null, null, null, null],
      closed: true,
    };
  }
  if (type === "ellipse") {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
    const kx = rx * KAPPA, ky = ry * KAPPA;
    return {
      points: [[cx, y0], [x1, cy], [cx, y1], [x0, cy]],
      handles: [
        [[cx - kx, y0], [cx + kx, y0]],
        [[x1, cy - ky], [x1, cy + ky]],
        [[cx + kx, y1], [cx - kx, y1]],
        [[x0, cy + ky], [x0, cy - ky]],
      ],
      closed: true,
    };
  }
  return null;
}

/** 采样为归一化折线；每段固定 steps 步（默认 12，与后端 sample_bezier 一致）。 */
export function sampleBezier(curve, steps = 12) {
  if (!curve || !Array.isArray(curve.points) || curve.points.length < 2) return [];
  const { points, handles = [], closed = false } = curve;
  const n = points.length;
  const segments = closed ? n : n - 1;
  const s = Math.max(2, Math.min(MAX_STEPS, Math.floor(Number(steps) || 12)));
  const out = [points[0]];
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % n;
    const p0 = points[i], p3 = points[j];
    const h1 = handles[i], h2 = handles[j];
    const p1 = h1 ? h1[1] : p0;
    const p2 = h2 ? h2[0] : p3;
    for (let k = 1; k <= s; k++) {
      const t = k / s, u = 1 - t;
      const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
      out.push([
        a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
        a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
      ]);
    }
  }
  return out;
}

/** 逐锚点羽化数组（长度与 points 一致，缺省补 0）。 */
export function curveFeather(curve) {
  const n = curve && Array.isArray(curve.points) ? curve.points.length : 0;
  const raw = curve && Array.isArray(curve.feather) ? curve.feather : [];
  const out = [];
  for (let i = 0; i < n; i++) out.push(clampF(raw[i]));
  return out;
}

export function hasFeather(curve) {
  return curveFeather(curve).some((v) => v > 0);
}

/** 采样为 [x, y, f]：沿段做 feather 线性插值（与 sampleBezier 采样点一一对应）。 */
export function sampleBezierWithFeather(curve, steps = 12) {
  if (!curve || !Array.isArray(curve.points) || curve.points.length < 2) return [];
  const { points, handles = [], closed = false } = curve;
  const f = curveFeather(curve);
  const n = points.length;
  const segments = closed ? n : n - 1;
  const s = Math.max(2, Math.min(MAX_STEPS, Math.floor(Number(steps) || 12)));
  const out = [[points[0][0], points[0][1], f[0]]];
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % n;
    const p0 = points[i], p3 = points[j];
    const h1 = handles[i], h2 = handles[j];
    const p1 = h1 ? h1[1] : p0;
    const p2 = h2 ? h2[0] : p3;
    const f0 = f[i], f1 = f[j];
    for (let k = 1; k <= s; k++) {
      const t = k / s, u = 1 - t;
      const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
      out.push([
        a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
        a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
        f0 + (f1 - f0) * t,
      ]);
    }
  }
  return out;
}

/** 闭合折线（像素坐标）每个顶点的向外法线；退化点给 [0,0]。 */
function outwardNormals(pts) {
  const n = pts.length;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    area += a[0] * b[1] - b[0] * a[1];
  }
  const sign = area >= 0 ? 1 : -1;
  const normals = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n], next = pts[(i + 1) % n];
    const tx = next[0] - prev[0], ty = next[1] - prev[1];
    const len = Math.hypot(tx, ty);
    normals.push(len > 1e-6 ? [sign * ty / len, -sign * tx / len] : [0, 0]);
  }
  return normals;
}

/** 闭合曲线采样成像素顶点 + 羽化像素半径（去掉闭合重复的末点）。 */
function sampledFeatherPx(curve, W, H, steps = 16) {
  const c = parseBezier(curve);
  if (!c || !c.closed) return null;
  const longSide = Math.max(W, H);
  const raw = sampleBezierWithFeather(c, steps).map(([x, y, f]) => [x * W, y * H, f * longSide]);
  if (raw.length < 3) return null;
  const first = raw[0], last = raw[raw.length - 1];
  if (raw.length > 1 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6) raw.pop();
  if (raw.length < 3) return null;
  return raw;
}

/** 逐锚点羽化后的外沿像素坐标（每个锚点按自身法线偏移 feather 距离）。 */
export function featherAnchors(curve, W, H, steps = 16) {
  const c = parseBezier(curve);
  if (!c) return null;
  const raw = sampledFeatherPx(c, W, H, steps);
  if (!raw) return null;
  const pts = raw.map(([x, y]) => [x, y]);
  const normals = outwardNormals(pts);
  const f = curveFeather(c);
  const s = Math.max(2, Math.min(MAX_STEPS, Math.floor(Number(steps) || 16)));
  return c.points.map((_, i) => {
    const idx = Math.min(pts.length - 1, i * s);
    const len = (f[i] || 0) * Math.max(W, H);
    return [pts[idx][0] + normals[idx][0] * len, pts[idx][1] + normals[idx][1] * len];
  });
}

/**
 * 羽化渐变多边形层（像素坐标，外→内）：按 alpha 由外到内叠加即得线性羽化。
 * 仅支持闭合且含 feather 的曲线；返回 [{poly:[[x,y]...], alpha}] 或 null。
 * 推导：第 k 层（向外偏移 k/K·f，k 由大到小）以 alpha=1/(k+1) source-over 叠加，
 * 叠加后该处 alpha = 1 - k/K，与「距边 d 处 1 - d/f」逐层一致；最内层 alpha=1。
 */
export function featherRampPolygons(curve, W, H, steps = 16, K = 12) {
  const raw = sampledFeatherPx(curve, W, H, steps);
  if (!raw) return null;
  if (!raw.some((p) => p[2] > 0.4)) return null;
  const pts = raw.map(([x, y]) => [x, y]);
  const radii = raw.map((p) => p[2]);
  const normals = outwardNormals(pts);
  const layers = [];
  const kk = Math.max(2, Math.min(64, Math.floor(K)));
  for (let k = kk - 1; k >= 1; k--) {
    const s = k / kk;
    const poly = pts.map((p, i) => [
      p[0] + normals[i][0] * radii[i] * s,
      p[1] + normals[i][1] * radii[i] * s,
    ]);
    layers.push({ poly, alpha: 1 / (k + 1) });
  }
  layers.push({ poly: pts, alpha: 1 });
  return layers;
}

/** 把像素折线画成闭合路径并填充（供画布渲染羽化层）。 */
export function fillPolygonPath(ctx, poly) {
  if (!poly || poly.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(poly[0][0], poly[0][1]);
  for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
  ctx.closePath();
  ctx.fill();
}

/** 更新单个锚点的羽化（归一化 0..0.5）；全 0 时移除 feather 字段。 */
export function setFeather(curve, index, value) {
  const c = parseBezier(curve);
  if (!c || index < 0 || index >= c.points.length) return curve;
  const f = curveFeather(c);
  f[index] = clampF(value);
  const out = { points: c.points, handles: c.handles, closed: c.closed };
  if (f.some((v) => v > 0)) out.feather = f;
  return out;
}

/** 清空整条曲线羽化。 */
export function clearFeather(curve) {
  const c = parseBezier(curve);
  if (!c) return curve;
  return { points: c.points, handles: c.handles, closed: c.closed };
}

/**
 * 在曲线上离点击点最近处插入锚点（de Casteljau 分裂，形状不变）。
 * nx/ny 为归一化坐标；tolPx 为源图像素容差；返回 {curve, index} 或 null。
 */
export function insertBezierPoint(curve, nx, ny, W, H, tolPx = 12) {
  const c = parseBezier(curve);
  if (!c) return null;
  const n = c.points.length;
  if (n >= MAX_ANCHORS) return null;
  const closed = c.closed === true;
  const segments = closed ? n : n - 1;
  if (segments < 1) return null;
  const mx = nx * W, my = ny * H;
  const SUB = 32;
  let best = null;
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % n;
    const p0 = c.points[i], p3 = c.points[j];
    const h1 = c.handles[i], h2 = c.handles[j];
    const p1 = h1 ? h1[1] : p0;
    const p2 = h2 ? h2[0] : p3;
    const at = (t) => {
      const u = 1 - t;
      const a = u * u * u, b = 3 * u * u * t, cc = 3 * u * t * t, d = t * t * t;
      return [(a * p0[0] + b * p1[0] + cc * p2[0] + d * p3[0]) * W,
              (a * p0[1] + b * p1[1] + cc * p2[1] + d * p3[1]) * H];
    };
    let prev = at(0);
    for (let k = 1; k <= SUB; k++) {
      const cur = at(k / SUB);
      const vx = cur[0] - prev[0], vy = cur[1] - prev[1];
      const L2 = vx * vx + vy * vy;
      let tt = L2 > 1e-12 ? ((mx - prev[0]) * vx + (my - prev[1]) * vy) / L2 : 0;
      tt = Math.max(0, Math.min(1, tt));
      const dx = mx - (prev[0] + vx * tt), dy = my - (prev[1] + vy * tt);
      const dist = Math.hypot(dx, dy);
      if (!best || dist < best.dist) {
        best = { dist, seg: i, t: (k - 1 + tt) / SUB };
      }
      prev = cur;
    }
  }
  if (!best || best.dist > tolPx) return null;
  const i = best.seg, j = (i + 1) % n;
  const t = Math.max(0.02, Math.min(0.98, best.t));
  const p0 = c.points[i], p3 = c.points[j];
  const hi = c.handles[i], hj = c.handles[j];
  const p1 = hi ? hi[1] : p0, p2 = hj ? hj[0] : p3;
  const lerp = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  const c1 = lerp(p0, p1, t), c2 = lerp(p1, p2, t), c3 = lerp(p2, p3, t);
  const d1 = lerp(c1, c2, t), d2 = lerp(c2, c3, t);
  const mid = lerp(d1, d2, t);
  const points = c.points.map((p) => [p[0], p[1]]);
  const handles = c.handles.map((h) => (h ? [[h[0][0], h[0][1]], [h[1][0], h[1][1]]] : null));
  const f = curveFeather(c);
  const fmid = f[i] + (f[j] - f[i]) * t;
  points.splice(i + 1, 0, [clamp01(mid[0]), clamp01(mid[1])]);
  handles.splice(i + 1, 0, [d1, d2]);
  f.splice(i + 1, 0, fmid);
  const j2 = j > i ? j + 1 : j;
  if (hi) handles[i] = [hi[0], c1];
  if (hj) handles[j2] = [c3, hj[1]];
  const out = { points, handles, closed };
  if (f.some((v) => v > 0)) out.feather = f;
  return { curve: out, index: i + 1 };
}

/**
 * 删除第 index 个锚点（同步删该点的切线柄与逐点羽化）；至少保留 3 个锚点，
 * 否则返回 null（调用方不删，避免把曲线删成无效几何）。
 */
export function deleteBezierPoint(curve, index) {
  const c = parseBezier(curve);
  if (!c) return null;
  const n = c.points.length;
  if (n <= 3 || index < 0 || index >= n) return null;
  const points = c.points.filter((_, i) => i !== index);
  const handles = c.handles.filter((_, i) => i !== index);
  const out = { points, handles, closed: c.closed };
  if (c.feather) {
    const f = curveFeather(c);
    f.splice(index, 1);
    if (f.some((v) => v > 0)) out.feather = f;
  }
  return out;
}

export function toCurveScreen(p, view, iw, ih) {
  return [view.ox + p[0] * iw * view.scale, view.oy + p[1] * ih * view.scale];
}

export function fromCurveScreen(sp, view, iw, ih) {
  return [
    clamp01((sp.x - view.ox) / Math.max(1e-6, iw * view.scale)),
    clamp01((sp.y - view.oy) / Math.max(1e-6, ih * view.scale)),
  ];
}

/** 命中选中曲线的锚点或控制柄：锚点优先，其次柄。 */
export function hitBezierHandle(curve, sp, view, iw, ih, tol = 9) {
  if (!curve || !Array.isArray(curve.points)) return null;
  const handles = curve.handles || [];
  const dist = (p) => {
    const s = toCurveScreen(p, view, iw, ih);
    return Math.hypot(sp.x - s[0], sp.y - s[1]);
  };
  for (let i = 0; i < curve.points.length; i++) {
    if (dist(curve.points[i]) <= tol) return { kind: "anchor", index: i };
  }
  for (let i = 0; i < curve.points.length; i++) {
    const h = handles[i];
    if (!h) continue;
    if (dist(h[0]) <= tol) return { kind: "in", index: i };
    if (dist(h[1]) <= tol) return { kind: "out", index: i };
  }
  return null;
}

/** 不可变地移动锚点或柄；mirror=true 时入/出柄保持共线等长（Nuke RotoPaint 手感）。 */
export function moveBezierHandle(curve, index, kind, pos, mirror = true) {
  if (!curve || !Array.isArray(curve.points) || index < 0 || index >= curve.points.length) return curve;
  const p = normPt(pos);
  if (!p) return curve;
  const points = curve.points.map((q) => [q[0], q[1]]);
  const handles = (curve.handles || points.map(() => null)).map((h) =>
    h ? [[h[0][0], h[0][1]], [h[1][0], h[1][1]]] : null);
  if (kind === "anchor") {
    const old = points[index];
    const dx = p[0] - old[0], dy = p[1] - old[1];
    points[index] = p;
    if (handles[index]) {
      handles[index] = handles[index].map((h) => [clamp01(h[0] + dx), clamp01(h[1] + dy)]);
    }
  } else {
    if (!handles[index]) handles[index] = [p, p];
    const other = kind === "in" ? 1 : 0;
    const self = kind === "in" ? 0 : 1;
    handles[index][self] = p;
    if (mirror) {
      const a = points[index];
      const dx = p[0] - a[0], dy = p[1] - a[1];
      handles[index][other] = [clamp01(a[0] - dx), clamp01(a[1] - dy)];
    }
  }
  const out = { points, handles, closed: curve.closed === true };
  if (curve.feather) out.feather = curve.feather.map(clampF);
  return out;
}

/** 给已有 curve 的每个锚点补出默认柄（选中后第一次拖柄或转为可编辑 Bezier 时用）。 */
export function ensureBezierHandles(curve) {
  if (!curve || !Array.isArray(curve.points)) return curve;
  const out = {
    points: curve.points.map((p) => [p[0], p[1]]),
    handles: (curve.handles || []).map((h, i) => h || [curve.points[i].slice(), curve.points[i].slice()]),
    closed: curve.closed === true,
  };
  if (curve.feather) out.feather = curve.feather.map(clampF);
  return out;
}

/** 对 points 与 handles 的每个点施加同一变换（move / scale / rotate 同步曲线）。 */
export function transformBezier(curve, fn) {
  if (!curve || !Array.isArray(curve.points)) return curve;
  const out = {
    points: curve.points.map((p) => fn(p)),
    handles: (curve.handles || []).map((h) => (h ? [fn(h[0]), fn(h[1])] : null)),
    closed: curve.closed === true,
  };
  if (curve.feather) out.feather = curve.feather.map(clampF);
  return out;
}
