// 自建 H_Backdrop 背板与画布对齐工具（Line up / Snap into line）之间的桥接。
// hxd_backdrop.js 在启动时注册实现；未加载背板时所有方法安全空转，
// 让 hxd_line_up.js / hxd_snap_lines.js 无需感知背板内部数据结构。

export const backdropBridge = {
  _impl: null,

  install(impl) {
    this._impl = impl || null;
  },

  isBackdrop(item) {
    return !!(this._impl && item && this._impl.isBackdrop?.(item));
  },

  all() {
    return this._impl ? this._impl.all() : [];
  },

  selected() {
    return this._impl ? this._impl.selected() : [];
  },

  rectOf(g) {
    return this._impl ? this._impl.rectOf(g) : null;
  },

  /** 背板成员节点（折叠态走 foldNodes），供 Line up 避免与背板重复移动。 */
  membersOf(g) {
    return this._impl ? this._impl.membersOf(g) : [];
  },

  /** 背板内嵌子背板，供 Line up 避免重复移动。 */
  childrenOf(g) {
    return this._impl ? this._impl.childrenOf(g) : [];
  },

  isPinned(g) {
    return !!(this._impl && this._impl.isPinned?.(g));
  },

  minSize(g) {
    return this._impl?.minSize?.(g) || { w: 180, h: 120 };
  },

  /** 把背板移到 (x, y)，同时带走成员节点与子背板。 */
  moveTo(g, x, y) {
    return !!(this._impl && this._impl.moveTo?.(g, x, y));
  },

  /** 仅改宽高（左/上锚点不变）。 */
  resizeTo(g, w, h) {
    return !!(this._impl && this._impl.resizeTo?.(g, w, h));
  },

  /** 按完整矩形应用角点缩放结果（含 x/y 变化）。 */
  applyResize(g, rect) {
    return !!(this._impl && this._impl.applyResize?.(g, rect));
  },

  /** 当前正在进行的背板角点拖拽，供 Snap into line 吸附。 */
  activeResize() {
    return this._impl?.activeResize?.() || null;
  },

  markChanged() {
    this._impl?.markChanged?.();
  },
};
