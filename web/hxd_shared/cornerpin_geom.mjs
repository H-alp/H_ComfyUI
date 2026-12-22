// H_CornerPin 四角手柄几何纯函数（无 import，node 可直接测）。
// 坐标约定：与后端 cornerpin_geom.py / H_Merge 画板一致。
//   * widget 存 format 画布像素坐标（左上原点，y 向下），-1=跟随对应源角。
//   * 这里统一在 format 比例空间 0..1 工作，四角顺序固定 TL,TR,BR,BL 不可交换。
//   * 源四角 = 源图居中贴入 format 后的四角（自动获取，无需手输）。

export const CORNER_IDS = ["tl", "tr", "br", "bl"];

const num = (v, d = 0) => {
  const f = Number(v);
  return Number.isFinite(f) ? f : d;
};

/** 源图 sw×sh 居中贴入 format fw×fh 后的四角（format 比例 0..1）。与后端 centered_src_quad 逐字一致。 */
export function srcQuad(sw, sh, fw, fh) {
  if (!(sw > 0 && sh > 0 && fw > 0 && fh > 0)) return [[0, 0], [1, 0], [1, 1], [0, 1]];
  const ox = (fw - sw) / 2, oy = (fh - sh) / 2;
  return [
    [ox / fw, oy / fh],
    [(ox + sw) / fw, oy / fh],
    [(ox + sw) / fw, (oy + sh) / fh],
    [ox / fw, (oy + sh) / fh],
  ];
}

/** 从 8 个 widget 像素值读目标四角（format 比例）；分量 <0 跟随对应源角（默认 identity）。 */
export function targetQuad(src, vals, fw, fh) {
  const out = src.map((p) => [p[0], p[1]]);
  if (!Array.isArray(vals)) return out;
  for (let i = 0; i < 4; i++) {
    for (let k = 0; k < 2; k++) {
      const v = num(vals[i * 2 + k], -1);
      if (v >= 0 && fw > 0 && fh > 0) out[i][k] = v / (k === 0 ? fw : fh);
    }
  }
  return out;
}

/** 四角（format 比例）是否仍为凸四边形（顺序固定 TL,TR,BR,BL，防自交/翻面）。 */
export function isConvex(quad, eps = 1e-9) {
  if (!Array.isArray(quad) || quad.length !== 4) return false;
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  let pos = 0, neg = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(quad[i], quad[(i + 1) % 4], quad[(i + 2) % 4]);
    if (c > eps) pos++; else if (c < -eps) neg++;
  }
  return pos === 0 || neg === 0;
}

/** 命中四角手柄：返回命中索引 0..3，-1=未命中。quadPx 为 4 个画布像素点。 */
export function hitCorner(quadPx, px, grab) {
  let best = -1, bd = grab;
  for (let i = 0; i < 4; i++) {
    const p = quadPx[i];
    if (!p) continue;
    const d = Math.hypot(px[0] - p[0], px[1] - p[1]);
    if (d <= bd) { bd = d; best = i; }
  }
  return best;
}

/** 拖动第 idx 个角到 format 比例点 p，其余三角固定；若破坏凸性则拒绝（返回原 quad）。 */
export function dragCorner(quad, idx, p) {
  if (!(idx >= 0 && idx < 4)) return quad;
  const out = quad.map((q) => [q[0], q[1]]);
  out[idx] = [p[0], p[1]];
  return isConvex(out) ? out : quad;
}

/** 四角（format 比例）经 aBox、rect 映射到画布像素点。 */
export function quadPx(quad, aBox, rect) {
  return quad.map(([x, y]) => [
    rect.x + (aBox.x + x * aBox.w) * rect.w,
    rect.y + (aBox.y + y * aBox.h) * rect.h,
  ]);
}

/** quadPx 的逆：画布像素 -> format 比例点。 */
export function toQuadSpace(px, aBox, rect) {
  if (!(rect && rect.w > 0 && rect.h > 0 && aBox && aBox.w > 0 && aBox.h > 0)) return [0, 0];
  const cx = (px[0] - rect.x) / rect.w, cy = (px[1] - rect.y) / rect.h;
  return [(cx - aBox.x) / aBox.w, (cy - aBox.y) / aBox.h];
}

/** 四角（format 比例）-> 8 个 widget 像素值 [tl_x,tl_y,tr_x,tr_y,br_x,br_y,bl_x,bl_y]。 */
export function quadToWidgets(quad, fw, fh) {
  const out = [];
  for (const [x, y] of quad) out.push(x * fw, y * fh);
  return out;
}

/** 复位值：8 个 -1（全部跟随源角 = identity）。 */
export function resetWidgets() {
  return [-1, -1, -1, -1, -1, -1, -1, -1];
}
