// 全局公共 Nuke Transform 风格 2D 变换操作器（圆环 + 十字 + 单轴/等比/旋转/轴心）。
// 坐标与矩阵契约与 nodes/h_transform.py::build_matrix 完全一致：
//   M = T(cx+tx, cy-ty) @ R @ SK @ S @ T(-cx, -cy)，其中 R=[[cos,sin],[-sin,cos]]（逆时针为正），ty 向上为正。
// 把手语义与 Nuke Transform 一致：
//   圆环与十字交点的上下把手=垂直单轴缩放、左右把手=水平单轴缩放、圆环 45° 方向=等比缩放；
//   右侧长臂末端=旋转（水平/垂直方向带 90° 吸附）；圆心十字区域=移动；
//   按住 Ctrl 拖动=移动变换轴心 center_x/center_y。
// 纯函数模块，不导入 DOM / app，供所有 Transform 界面复用并便于前后端数值对拍与离线单测。

export const NUKE_GIZMO_RADIUS = 40;
export const GIZMO_HANDLES = ["rot", "n", "s", "e", "w", "center", "diag"];
export const BOX_HANDLES = ["boxE", "boxS", "boxSE"];
export const GIZMO_CURSOR = {
  rot: "grab", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize",
  center: "move", diag: "nwse-resize", pivot: "crosshair",
  boxE: "ew-resize", boxS: "ns-resize", boxSE: "nwse-resize",
};

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 行主序 2x3 仿射 [m00, m01, m02, m10, m11, m12] 相乘：R = A @ B。
function mul3(A, B) {
  return [
    A[0] * B[0] + A[1] * B[3],
    A[0] * B[1] + A[1] * B[4],
    A[0] * B[2] + A[1] * B[5] + A[2],
    A[3] * B[0] + A[4] * B[3],
    A[3] * B[1] + A[4] * B[4],
    A[3] * B[2] + A[4] * B[5] + A[5],
  ];
}

/** 线性部分 A = R @ SK @ S（行主序 2x2：[a, b, c, d]），与后端 build_matrix 同序。 */
function linearPartOf(t = {}) {
  const sx = num(t.scale, 1) * num(t.scaleX, 1);
  const sy = num(t.scale, 1) * num(t.scaleY, 1);
  const rad = num(t.rotate, 0) * Math.PI / 180;
  const skx = num(t.skewX, 0) * Math.PI / 180, sky = num(t.skewY, 0) * Math.PI / 180;
  const s = [sx, 0, 0, 0, sy, 0];
  const skxM = [1, Math.tan(skx), 0, 0, 1, 0];
  const skyM = [1, 0, 0, Math.tan(sky), 1, 0];
  const sk = t.skewOrder === "YX" ? mul3(skxM, skyM) : mul3(skyM, skxM);
  const c = Math.cos(rad), sn = Math.sin(rad);
  const r = [c, sn, 0, -sn, c, 0];
  const A = mul3(r, mul3(sk, s));
  return [A[0], A[1], A[3], A[4]];
}

/** 与后端 h_transform.build_matrix(..., invert=False) 逐式对应的 2D 正向矩阵。 */
export function buildFormatMatrix(t = {}, fw = 1, fh = 1) {
  const cx = num(t.centerX, -1) >= 0 ? num(t.centerX, -1) : fw / 2;
  const cy = num(t.centerY, -1) >= 0 ? num(t.centerY, -1) : fh / 2;
  const tx = num(t.tx, 0), ty = num(t.ty, 0);
  const [a, b, c, d] = linearPartOf(t);
  const t1 = [1, 0, -cx, 0, 1, -cy];
  const t2 = [1, 0, cx + tx, 0, 1, cy - ty];
  return mul3(t2, mul3([a, b, 0, c, d, 0], t1));
}

/** 2x3 仿射求逆（用于把指针位置反解到文字层局部坐标）。 */
export function invertAffine(M) {
  const a = M[0], b = M[1], c = M[3], d = M[4];
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0];
  const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
  return [ia, ib, -(ia * M[2] + ib * M[5]), ic, id, -(ic * M[2] + id * M[5])];
}

/** 与后端 _format_size 完全对应的 format 画布宽高（手填 width/height 优先，其次背景，最后文字+平移扩边）。 */
export function formatSize(get, bgW, bgH, iw, ih, tx, ty) {
  const wRaw = num(get("width", 0), 0), hRaw = num(get("height", 0), 0);
  let fw = bgW > 0 ? bgW : 0, fh = bgH > 0 ? bgH : 0;
  if (wRaw > 0) fw = wRaw;
  else if (fw <= 0) fw = Math.max(1, iw + 2 * Math.abs(num(tx, 0)));
  if (hRaw > 0) fh = hRaw;
  else if (fh <= 0) fh = Math.max(1, ih + 2 * Math.abs(num(ty, 0)));
  return { fw: Math.min(8192, Math.max(1, fw)), fh: Math.min(8192, Math.max(1, fh)) };
}

/** 由 widget 读取器构造当前模型（sw/sh 为未变换文字层像素宽高）。 */
export function modelFromWidgets(get, fw, fh, sw, sh) {
  const scale = num(get("scale", 1), 1), scaleX = num(get("scale_x", 1), 1), scaleY = num(get("scale_y", 1), 1);
  return {
    fw, fh, sw, sh,
    ox: Math.floor((fw - sw) / 2), oy: Math.floor((fh - sh) / 2), // 后端 paste_centered 的 // 2（向下取整）
    tx: num(get("translate_x", 0), 0), ty: num(get("translate_y", 0), 0),
    scale, scaleX, scaleY, sx: scale * scaleX, sy: scale * scaleY,
    centerX: num(get("center_x", -1), -1), centerY: num(get("center_y", -1), -1),
    rotate: num(get("rotate", 0), 0),
    skewX: num(get("skew_x", 0), 0), skewY: num(get("skew_y", 0), 0), skewOrder: String(get("skew_order", "XY")),
  };
}

/** 解析有效轴心（center_x/y < 0 表示画布中心，与后端一致）。 */
export function pivotOf(m) {
  return {
    cx: num(m.centerX, -1) >= 0 ? num(m.centerX, -1) : m.fw / 2,
    cy: num(m.centerY, -1) >= 0 ? num(m.centerY, -1) : m.fh / 2,
  };
}

/** 操作器显示中心 = 变换后轴心（轴心 + translate，ty 向上为正），随图层平移一起走。 */
export function gizmoCenterOf(m) {
  const p = pivotOf(m);
  return { cx: p.cx + num(m.tx, 0), cy: p.cy - num(m.ty, 0) };
}

/** 从 RGBA 像素求非透明内容包围盒（局部像素坐标）；全透明时退回整层。 */
export function alphaBoundsFromPixels(pixels, w, h, threshold = 8) {
  if (!pixels || !(w > 0) || !(h > 0)) return { x0: 0, y0: 0, x1: w, y1: h };
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4 + 3;
    for (let x = 0; x < w; x++) {
      if (pixels[row + x * 4] > threshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? { x0: 0, y0: 0, x1: w, y1: h } : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** 变换后可见内容四角：只映射 alpha 包围盒，透明边距不算越界。 */
export function visibleCornersFormat(m, bounds, draft = null) {
  const b = bounds || { x0: 0, y0: 0, x1: m.sw, y1: m.sh };
  const d = draft || {};
  const merged = {
    ...m,
    tx: num(d.tx, m.tx), ty: num(d.ty, m.ty), rotate: num(d.rotate, m.rotate),
    scale: num(d.scale, m.scale), scaleX: num(d.scaleX, m.scaleX), scaleY: num(d.scaleY, m.scaleY),
    centerX: num(d.centerX, m.centerX), centerY: num(d.centerY, m.centerY),
  };
  const M = buildFormatMatrix(merged, m.fw, m.fh);
  return [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]]
    .map(([u, v]) => mapLocalPoint(M, m.ox, m.oy, u, v));
}

/** 变换后文字层四角（format 像素坐标，含斜切与轴心变化）：直接由 buildFormatMatrix 映射局部四角。 */
export function cornersFormat(m, draft = null) {
  return visibleCornersFormat(m, null, draft);
}

/** 把文字层局部点 (u,v) 经矩阵 M 与居中偏移 (ox,oy) 映射到 format 像素坐标。 */
export function mapLocalPoint(M, ox, oy, u, v) {
  const x = u + ox, y = v + oy;
  return [M[0] * x + M[1] * y + M[2], M[3] * x + M[4] * y + M[5]];
}

/** 文字层局部点直接画到 format 画布的 ctx.transform(a,b,c,d,e,f) 参数。 */
export function canvasTransformArgs(M, ox, oy) {
  return [
    M[0], M[3], M[1], M[4],
    M[0] * ox + M[1] * oy + M[2],
    M[3] * ox + M[4] * oy + M[5],
  ];
}

/** 按钮坐标集合（视图 CSS / 画布像素）：十字圆环 + 右侧长臂旋转柄。 */
export function handlesFromPivot(cx, cy, radius = NUKE_GIZMO_RADIUS) {
  const r = Math.max(14, num(radius, NUKE_GIZMO_RADIUS));
  const d = r / Math.SQRT2;
  return {
    cx, cy, radius: r,
    armLeft: r * 1.45, armRight: r * 1.95, armTop: r * 1.35, armBottom: r * 1.35,
    n: [cx, cy - r], s: [cx, cy + r], e: [cx + r, cy], w: [cx - r, cy],
    diag: [cx + d, cy - d],
    rot: [cx + r * 1.95, cy],
    center: [cx, cy],
  };
}

/** 命中 Nuke 操作器；ctrl=true 时整个操作器区域都转为轴心拖动。 */
export function hitGizmoHandle(map, px, py, radius = 8, ctrl = false) {
  if (!map) return null;
  const { cx, cy } = map;
  const inRegion = px >= cx - map.armLeft - 6 && px <= cx + map.armRight + 6
    && py >= cy - map.armTop - 6 && py <= cy + map.armBottom + 6;
  if (ctrl && inRegion) return "pivot";
  const dist = (h) => Math.hypot(px - map[h][0], py - map[h][1]);
  if (dist("rot") <= radius + 3) return "rot";
  for (const name of ["n", "s", "e", "w"]) if (dist(name) <= radius) return name;
  if (dist("center") <= radius + 2) return "center";
  if (Math.abs(Math.hypot(px - cx, py - cy) - map.radius) <= 7) return "diag";
  return null;
}

/** 轴对齐四边形命中（用于点文字内部直接移动，map.box={x0,y0,x1,y1}）。 */
export function pointInGizmoBox(map, px, py, pad = 3) {
  if (!map?.box) return false;
  const b = map.box;
  return px >= b.x0 - pad && px <= b.x1 + pad && py >= b.y0 - pad && py <= b.y1 + pad;
}

/** 由排版框四角（左上、右上、右下、左下，屏幕坐标）算出主题蓝色宽高把手。 */
export function boxHandlesFromQuad(pts) {
  if (!pts || pts.length < 4) return null;
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  return { boxE: mid(pts[1], pts[2]), boxS: mid(pts[2], pts[3]), boxSE: pts[2] };
}

export function hitBoxHandle(map, px, py, radius = 8) {
  if (!map) return null;
  for (const name of BOX_HANDLES) {
    const h = map[name];
    if (h && Math.hypot(px - h[0], py - h[1]) <= radius) return name;
  }
  return null;
}

/** 旋转吸附：接近水平/垂直方向（每 90°）时吸住。 */
export function snapRotateAngle(deg, snapDeg = 5) {
  const a = clamp(num(deg, 0), -360, 360);
  const target = Math.round(a / 90) * 90;
  return Math.abs(a - target) <= snapDeg && target >= -360 && target <= 360
    ? target : Math.round(a * 10) / 10;
}

/**
 * 纯函数：给定拖动会话 drag 与当前指针坐标 (px, py)，返回新的 draft。
 * drag = { mode:"move"|"rotate"|"scale"|"scaleX"|"scaleY"|"pivot",
 *          handle, startPx:[x,y], centerPx:[x,y], viewScale,
 *          start:{ tx,ty,scale,scaleX,scaleY,sx,sy,rotate,centerX,centerY } }
 */
export function computeGizmoDrag(drag, pt) {
  const px = pt[0], py = pt[1];
  const s = drag.start, v = Math.max(1e-6, drag.viewScale || 1);
  const fx = (px - drag.startPx[0]) / v, fy = (py - drag.startPx[1]) / v;
  const cx = drag.centerPx[0], cy = drag.centerPx[1];
  const next = { ...s };
  if (drag.mode === "pivot") {
    // M = T(c+tx) @ A @ T(-c)。只改轴心 c 会让画面整体漂移：
    // 令屏幕十字中心跟随指针 (fx, fy)，即 A @ Δc = (fx, fy)，再由
    // Δtx = fx - Δcx、Δty = Δcy - fy 抵消轴心变化，保证图层画面完全静止。
    const [a, b, c, d] = linearPartOf(s);
    const inv = invertAffine([a, b, 0, c, d, 0]);
    const dcx = inv[0] * fx + inv[1] * fy;
    const dcy = inv[3] * fx + inv[4] * fy;
    next.centerX = s.centerX + dcx;
    next.centerY = s.centerY + dcy;
    next.tx = s.tx + (fx - dcx);
    next.ty = s.ty + (dcy - fy);
    next.pivotChanged = true;
  } else if (drag.mode === "move") {
    next.tx = s.tx + fx;
    next.ty = s.ty - fy; // Nuke ty 向上为正
  } else if (drag.mode === "rotate") {
    const a0 = Math.atan2(drag.startPx[1] - cy, drag.startPx[0] - cx);
    const a1 = Math.atan2(py - cy, px - cx);
    let d = a1 - a0;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    next.rotate = snapRotateAngle(s.rotate - d * 180 / Math.PI);
  } else if (drag.mode === "scaleX") {
    const denom = Math.max(1e-6, Math.abs(drag.startPx[0] - cx));
    const kx = clamp(Math.abs(px - cx) / denom, 0.01, 20);
    next.scaleX = clamp(s.scaleX * kx, 0.001, 10);
    next.sx = next.scale * next.scaleX;
  } else if (drag.mode === "scaleY") {
    const denom = Math.max(1e-6, Math.abs(drag.startPx[1] - cy));
    const ky = clamp(Math.abs(py - cy) / denom, 0.01, 20);
    next.scaleY = clamp(s.scaleY * ky, 0.001, 10);
    next.sy = next.scale * next.scaleY;
  } else if (drag.mode === "scale") {
    const denom = Math.max(1e-6, Math.hypot(drag.startPx[0] - cx, drag.startPx[1] - cy));
    const k = clamp(Math.hypot(px - cx, py - cy) / denom, 0.01, 20);
    next.scale = clamp(s.scale * k, 0.001, 10);
    next.sx = next.scale * next.scaleX;
    next.sy = next.scale * next.scaleY;
  }
  return next;
}

/**
 * 排版框把手拖动：指针反解到文字层局部坐标，得出 box_width / box_height。
 * drag = { mode:"boxW"|"boxH"|"boxWH", invM, off:[offX,offY], vs, extra, start:{boxW,boxH} }
 */
export function computeBoxDrag(drag, pt) {
  const inv = drag.invM, off = drag.off, v = Math.max(1e-6, drag.vs || 1);
  const fx = (pt[0] - off[0]) / v, fy = (pt[1] - off[1]) / v;
  const u = inv[0] * fx + inv[1] * fy + inv[2] - (drag.extra || 0);
  const w = inv[3] * fx + inv[4] * fy + inv[5] - (drag.extra || 0);
  const next = { ...drag.start };
  if (drag.mode === "boxW" || drag.mode === "boxWH") next.boxW = clamp(Math.round(u), 0, 8192);
  if (drag.mode === "boxH" || drag.mode === "boxWH") next.boxH = clamp(Math.round(w), 0, 8192);
  return next;
}

/** 松手写回 widget 的干净数值（避免长浮点）；仅在真正拖过轴心时输出 center_x/center_y。 */
export function cleanGizmoValues(d) {
  const fin = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  const out = {
    translate_x: Math.round(fin(d.tx, 0) * 10) / 10,
    translate_y: Math.round(fin(d.ty, 0) * 10) / 10,
    scale: Math.round(fin(d.scale, 1) * 1000) / 1000,
    scale_x: Math.round(fin(d.scaleX, 1) * 1000) / 1000,
    scale_y: Math.round(fin(d.scaleY, 1) * 1000) / 1000,
    rotate: Math.round(fin(d.rotate, 0) * 10) / 10,
  };
  if (d.pivotChanged) {
    out.center_x = Math.round(fin(d.centerX, -1) * 10) / 10;
    out.center_y = Math.round(fin(d.centerY, -1) * 10) / 10;
  }
  return out;
}

/** 绘制 Nuke 圆环十字操作器（ctx 已设置 DPR 变换，坐标为 CSS / 画布像素）。 */
export function drawGizmoHandles(ctx, map, opts = {}) {
  if (!ctx || !map) return;
  const { cx, cy, radius: r } = map;
  const active = opts.active || "";
  const hover = opts.hover || "";
  const tint = (name) => (name && (active === name || hover === name));
  ctx.save();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = "rgba(232,236,243,.85)";
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(cx - map.armLeft, cy);
  ctx.lineTo(cx + map.armRight, cy);
  ctx.moveTo(cx, cy - map.armTop);
  ctx.lineTo(cx, cy + map.armBottom);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  // 45° 斜向短刻痕：提示圆环非正交段为等比缩放区
  const d = r / Math.SQRT2, tick = 4;
  ctx.strokeStyle = "rgba(232,236,243,.55)";
  for (const [sx, sy] of [[1, -1], [1, 1], [-1, 1], [-1, -1]]) {
    ctx.beginPath();
    ctx.moveTo(cx + sx * (d - tick / 2), cy + sy * (d - tick / 2));
    ctx.lineTo(cx + sx * (d + tick / 2), cy + sy * (d + tick / 2));
    ctx.stroke();
  }

  // 正交把手（上下=垂直单轴缩放，左右=水平单轴缩放）
  for (const name of ["n", "s", "e", "w"]) {
    const [x, y] = map[name];
    const hi = tint(name);
    ctx.fillStyle = hi ? "#38bdf8" : "#f8fafc";
    ctx.strokeStyle = hi ? "#0284c7" : "rgba(10,14,22,.85)";
    ctx.lineWidth = 1;
    ctx.fillRect(x - 3, y - 3, 6, 6);
    ctx.strokeRect(x - 3, y - 3, 6, 6);
  }

  // 中心十字：轴心拖动锚点 / 框内移动区
  ctx.strokeStyle = tint("center") || tint("pivot") ? "#38bdf8" : "rgba(248,250,252,.9)";
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.moveTo(cx - 5, cy); ctx.lineTo(cx + 5, cy);
  ctx.moveTo(cx, cy - 5); ctx.lineTo(cx, cy + 5);
  ctx.stroke();

  // 右侧长臂末端：旋转柄（比左臂更长的横臂 + 竖短杠）
  const [rx, ry] = map.rot;
  const hi = tint("rot");
  ctx.strokeStyle = hi ? "#38bdf8" : "rgba(248,250,252,.95)";
  ctx.fillStyle = hi ? "#38bdf8" : "#f8fafc";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(rx, ry - 6); ctx.lineTo(rx, ry + 6);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(rx, ry, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
