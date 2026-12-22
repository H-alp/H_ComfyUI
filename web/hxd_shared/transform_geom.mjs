// H_Transform / H_Merge 手柄几何纯函数（无 import，node 可直接测）。
// 坐标约定：画布=format（B 的尺寸），矩形 x/y/w/h 为 0..1 画布比例。
//   H_Transform 把源图居中放进 format 后，以 center 为轴做 scale，再平移：
//     out = center + (src - center) * scale + translate
//   Nuke 的 translate_y 向上为正，画布 y 向下，故画布位移 = (tx, -ty)。
// 第一版手柄只驱动 translate + scale（等比/独立），rotate/skew 仍由参数面板控制。

export const HANDLE = 7;
export const HANDLE_CURSOR = {
  nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
  n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize",
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, d = 0) => {
  const f = Number(v);
  return Number.isFinite(f) ? f : d;
};

/** 源图 sw×sh 居中放进 format fw×fh 后的画布比例矩形。 */
export function sourceRect(sw, sh, fw, fh) {
  if (!(sw > 0 && sh > 0 && fw > 0 && fh > 0)) return { x: 0, y: 0, w: 0, h: 0 };
  const ox = (fw - sw) / 2, oy = (fh - sh) / 2;
  return {
    x: clamp(ox / fw, 0, 1), y: clamp(oy / fh, 0, 1),
    w: Math.min(sw / fw, 1), h: Math.min(sh / fh, 1),
  };
}

/** 把源比例矩形经 (cx,cy 比例) scale(sx,sy) / translate(Nuke tx,ty 像素) 变换成输出比例矩形。 */
export function transformRect(src, cx, cy, sx, sy, tx, ty, fw, fh) {
  if (!src || !src.w || !src.h || !(fw > 0) || !(fh > 0)) return { x: 0, y: 0, w: 0, h: 0 };
  const dx = tx / fw, dy = -ty / fh;  // Nuke y 向上 -> 画布 y 向下
  const ox = cx + (src.x - cx) * sx + dx;
  const oy = cy + (src.y - cy) * sy + dy;
  return { x: ox, y: oy, w: src.w * sx, h: src.h * sy };
}

/** 反解：已知输出比例矩形，求保持 center 的 scale 与 Nuke 像素 translate。 */
export function inverseTransform(src, out, cx, cy, fw, fh) {
  if (!src || !src.w || !out || !(fw > 0) || !(fh > 0)) return null;
  const sx = out.w / src.w;
  const sy = out.h / src.h;
  if (!(sx > 0 && sy > 0)) return null;
  const dx = out.x - (cx + (src.x - cx) * sx);
  const dy = out.y - (cy + (src.y - cy) * sy);
  return { sx, sy, tx: dx * fw, ty: -dy * fh };
}

/** 等比约束：给定拖动后的矩形与起始比例，锁定长宽比（按角落锚点）。 */
export function keepAspect(out, startRect, fixed = "corner") {
  if (!out || !startRect || !startRect.w || !startRect.h) return out;
  const aspect = startRect.w / startRect.h;
  let { x, y, w, h } = out;
  if (fixed === "corner") {
    // 以右下角为锚（拖 nw 时），或左上角为锚（拖 se 时）——由 resize 函数已固定对边，
    // 这里仅按高度反推宽度，保持左上锚点。
    w = h * aspect;
  }
  return { x, y, w, h };
}

/** 八个把手在容器 px 坐标下的位置 [id, x, y]。rect=fitRect 的画布 px 矩形。 */
export function handlesOf(canvasRect) {
  const { x, y, w, h } = canvasRect;
  return [
    ["nw", x, y], ["n", x + w / 2, y], ["ne", x + w, y], ["e", x + w, y + h / 2],
    ["se", x + w, y + h], ["s", x + w / 2, y + h], ["sw", x, y + h], ["w", x, y + h / 2],
  ];
}

/** 比例矩形 -> 画布 px 矩形（与 layout_bbox.boxPx 同形）。 */
export function rectPx(box, canvasRect) {
  const x0 = canvasRect.x + Math.min(box.x, box.x + box.w) * canvasRect.w;
  const y0 = canvasRect.y + Math.min(box.y, box.y + box.h) * canvasRect.h;
  return { x: x0, y: y0, w: Math.abs(box.w) * canvasRect.w, h: Math.abs(box.h) * canvasRect.h };
}

/** 命中：把手优先 -> 框内 -> 空。 */
export function hitTest(box, sel, canvasRect, px, grab) {
  if (sel && box) {
    for (const [id, hx, hy] of handlesOf(rectPx(box, canvasRect))) {
      if (Math.abs(px[0] - hx) <= grab && Math.abs(px[1] - hy) <= grab) {
        return { kind: "handle", handle: id };
      }
    }
  }
  if (box) {
    const p = rectPx(box, canvasRect);
    if (px[0] >= p.x && px[0] <= p.x + p.w && px[1] >= p.y && px[1] <= p.y + p.h) {
      return { kind: "box" };
    }
  }
  return { kind: "none" };
}

/** 拖动几何（0..1 比例）：move 平移，resize 八向。返回新比例矩形。 */
export function dragRect(mode, hd, start, startRect, p) {
  if (mode === "move") {
    const dx = p[0] - start[0], dy = p[1] - start[1];
    return { x: startRect.x + dx, y: startRect.y + dy, w: startRect.w, h: startRect.h };
  }
  let x0 = startRect.x, y0 = startRect.y;
  let x1 = startRect.x + startRect.w, y1 = startRect.y + startRect.h;
  if (hd.includes("w")) x0 = p[0];
  if (hd.includes("e")) x1 = p[0];
  if (hd.includes("n")) y0 = p[1];
  if (hd.includes("s")) y1 = p[1];
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
}

/** 内层（A format）居中贴入外层（B 画布）的比例矩形，保持内层宽高比、不拉伸。 */
export function centerFitRect(innerAspect, outerAspect) {
  if (!(innerAspect > 0 && outerAspect > 0)) return { x: 0, y: 0, w: 1, h: 1 };
  if (innerAspect >= outerAspect) {
    const h = outerAspect / innerAspect;
    return { x: 0, y: (1 - h) / 2, w: 1, h };
  }
  const w = innerAspect / outerAspect;
  return { x: (1 - w) / 2, y: 0, w, h: 1 };
}

/**
 * A 以【原始像素尺寸】居中贴入 B 画布的比例矩形——与后端 h_merge._fit_foreground 逐字一致。
 * 与 centerFitRect 的区别：不缩放、只居中。A 小于 B 时不撑满（例：512×512 贴进
 * 1280×1920 → x=0.3,y≈0.367,w=0.4,h≈0.267）；A 大于 B 时允许负坐标/w,h>1，
 * 交给前端 clip 裁掉超出部分（后端 _fit_foreground 同样裁切）。
 * fw/fh=A 的 format 真实像素宽高；bw/bh=B 的真实像素宽高。
 */
export function centerPlaceRect(fw, fh, bw, bh) {
  if (!(fw > 0 && fh > 0 && bw > 0 && bh > 0)) return { x: 0, y: 0, w: 1, h: 1 };
  return { x: (bw - fw) / (2 * bw), y: (bh - fh) / (2 * bh), w: fw / bw, h: fh / bh };
}

/** 等比缩放：角把手锁对角、边把手锁中心；uniform=true 或按住 Shift 时替代 dragRect。 */
export function dragRectUniform(hd, start, startRect, p) {
  const free = dragRect("resize", hd, start, startRect, p);
  const aspect = startRect.w / startRect.h;
  if (!(aspect > 0) || !startRect.w || !startRect.h) return free;
  let k;
  if (hd.length === 2) {
    k = Math.max(Math.abs(free.w / startRect.w), Math.abs(free.h / startRect.h));
  } else if (hd === "e" || hd === "w") {
    k = Math.abs(free.w / startRect.w);
  } else {
    k = Math.abs(free.h / startRect.h);
  }
  if (!Number.isFinite(k) || k <= 0) k = 1;
  const w = startRect.w * k, h = startRect.h * k;
  if (hd.length === 2) {
    const ax = hd.includes("w") ? startRect.x + startRect.w : startRect.x;
    const ay = hd.includes("n") ? startRect.y + startRect.h : startRect.y;
    return { x: hd.includes("w") ? ax - w : ax, y: hd.includes("n") ? ay - h : ay, w, h };
  }
  const cx = startRect.x + startRect.w / 2, cy = startRect.y + startRect.h / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** 从 H_Transform 的 widget 值组装中心比例坐标（center -1 = format 中心）。 */
export function centerOf(centerX, centerY, fw, fh) {
  const cx = centerX == null || num(centerX, -1) < 0 ? 0.5 : num(centerX) / fw;
  const cy = centerY == null || num(centerY, -1) < 0 ? 0.5 : num(centerY) / fh;
  return { cx, cy };
}
