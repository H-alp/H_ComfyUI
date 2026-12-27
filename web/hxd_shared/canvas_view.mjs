// HXD 画布视图手势共用内核 —— H_Painter / InpaintCrop 两份画布共用。
// 平移起始判定、平移累加、视图缩放与居中计算、滚轮锚点缩放只在此处维护：
// 两份画布的 pointerdown / pointermove / pointerup / wheel 一律调用这里，
// 禁止各自再写一套（否则「平移优先于工具手势」这类顺序规则会各自漂移）。

export const VIEW_ZOOM_STEP = 1.12;

/**
 * 平移起始判定：中键恒平移；左键（或其它键）是否平移由调用方按自身工具语义传入。
 * 调用方必须在工具分支之前调用并 return，保证平移永远最优先。
 */
export function isPanStart(e, { space = false, alt = false, ctrl = false } = {}) {
  if (e.button === 1) return true;
  return !!(space || alt || ctrl);
}

/** 记录平移起点（须与 setPointerCapture 配合）。 */
export function beginPan(state, e) {
  state.panning = true;
  state.lastPan = { x: e.clientX, y: e.clientY };
}

/** 平移拖动：返回 true 表示本事件已作为平移消费，调用方立刻 requestDraw 并 return。 */
export function panMove(state, e) {
  if (!state.panning || !state.lastPan) return false;
  state.panX += e.clientX - state.lastPan.x;
  state.panY += e.clientY - state.lastPan.y;
  state.lastPan = { x: e.clientX, y: e.clientY };
  return true;
}

/** 结束平移（pointerup / pointercancel）。 */
export function endPan(state) {
  state.panning = false;
  state.lastPan = null;
}

/** 视图居中 + 平移 + 缩放：返回 { scale, ox, oy }，调用方写回 state.view。 */
export function computeView(cw, ch, iw, ih, zoom, panX, panY) {
  const base = Math.min(cw / iw, ch / ih);
  const scale = base * zoom;
  return {
    scale,
    ox: (cw - iw * scale) / 2 + panX,
    oy: (ch - ih * scale) / 2 + panY,
  };
}

/**
 * 滚轮以指针位置为锚点缩放一步（缩放区间由调用方传入，保持各自原有手感）。
 * draw 会按新的 state.zoom 重算 state.view；缩放后反算 panX/panY 让指针下的源点不动。
 */
export function wheelZoomAt(state, e, { x, y, cw, ch, iw, ih, min, max, draw }) {
  const v = state.view;
  const sx = (x - v.ox) / v.scale, sy = (y - v.oy) / v.scale;
  const step = e.deltaY < 0 ? VIEW_ZOOM_STEP : 1 / VIEW_ZOOM_STEP;
  state.zoom = Math.max(min, Math.min(max, state.zoom * step));
  draw();
  state.panX = x - sx * v.scale - (cw - iw * v.scale) / 2;
  state.panY = y - sy * v.scale - (ch - ih * v.scale) / 2;
  draw();
}
