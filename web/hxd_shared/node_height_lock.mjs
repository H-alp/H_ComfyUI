// HXD 通用节点高度锁：高级折叠收起后压回 node.size，消除底部虚高空白。
// 独立模块 URL 避免旧缓存 .mjs 缺导出导致依赖它的扩展整块加载失败。

/**
 * 纯函数：按节点当前可见 widget 计算真实内容高度。
 * litegraph 布局只允许 contentHeight 撑高 node.size、收起后不会缩回，旧 size 残留成底部空白。
 * 若 _arrangeWidgets 已给出 widget.y，直接取最后一个可见行底边（含标题与输入槽偏移）；
 * 否则按可见行 computeSize 求和并补标题/输入槽开销（Vue/Nodes 2.0 首帧兜底）。
 */
export function hxdVisibleNodeHeight(node, opts = {}) {
  const visible = (node?.widgets || []).filter((w) => !w.hidden);
  const width = Number(node?.size?.[0]) || 260;
  const gap = opts.gap ?? 4;
  const rowHeight = opts.rowHeight ?? 24;
  let bottom = 0, hasPos = false;
  for (const w of visible) {
    let h = Number(w.computedHeight);
    if (!Number.isFinite(h) || h <= 0) h = Number(w.height);
    if (!Number.isFinite(h) || h <= 0) {
      try { h = Number(w.computeSize?.(width)?.[1]) || 0; } catch (_) {}
    }
    if (!Number.isFinite(h) || h <= 0) h = rowHeight;
    const y = Number(w.y);
    if (Number.isFinite(y)) {
      hasPos = true;
      bottom = Math.max(bottom, y + h);
    } else {
      bottom += h + gap;
    }
  }
  // _arrangeWidgets 的 contentHeight = widgets_start_y + 可见行高之和，已含标题与输入槽偏移。
  const chrome = hasPos
    ? (opts.bottomPad ?? 2)
    : (opts.chrome ?? 30) + (node?.inputs?.length || 0) * 20;
  return Math.max(opts.minHeight ?? 60, Math.round(bottom + chrome));
}

/**
 * 公共控件：给高级折叠节点装每帧锁高，收起时能压回 node.size、展开时自动放行。
 * 关键点：setSize / computeSize 在 contentHeight < bodyHeight 时不会被调用，
 * 所以必须在每帧必经的 arrange / onDraw 后直接写 node.size[1]。
 */
export function hxdAttachNodeHeightLock(node, opts = {}) {
  if (!node || node.__hxdNodeHeightLock) return node?.__hxdNodeHeightLock || null;
  const target = () => hxdVisibleNodeHeight(node, opts);
  const forceHeight = () => {
    const h = target();
    if (Math.abs(Number(node.size?.[1]) - h) > 1) {
      node.size = node.size || [260, h];
      node.size[1] = h;
    }
  };
  const origComputeSize = node.computeSize?.bind(node);
  if (origComputeSize) {
    node.computeSize = function (...args) {
      const sz = origComputeSize(...args);
      return Array.isArray(sz) ? [sz[0], target()] : sz;
    };
  }
  const origArrange = node.arrange?.bind(node);
  if (origArrange) node.arrange = function () { const r = origArrange(); forceHeight(); return r; };
  const origOnDraw = node.onDraw?.bind(node);
  node.onDraw = function (...args) { forceHeight(); return origOnDraw?.(...args); };
  const lock = {
    forceHeight,
    target,
    detach() {
      if (origComputeSize) node.computeSize = origComputeSize;
      if (origArrange) node.arrange = origArrange;
      node.onDraw = origOnDraw;
      delete node.__hxdNodeHeightLock;
    },
  };
  node.__hxdNodeHeightLock = lock;
  forceHeight();
  return lock;
}
