// HXD Load Image 上下文入口 —— 从 IMAGE 输入端口拉出连线时，
// 在上下文菜单里补上「H_Load_Image (path)」，可直接创建并连到该输入口。
//
// 根因：ComfyUI 的 Comfy.SlotDefaults 扩展会把每个节点按输出类型注册进
// LiteGraph.slot_types_default_in[type]，但 setDefaults() 用 slice(0,5) 截断，
// LoadImagePath 输出 IMAGE 但排位靠后，被截掉，所以 IMAGE 输入口拉线菜单里看不到它。
//
// 做法：仿照 hxd_display_any.js 的成熟模式，在 showConnectionMenu 时动态注入，
// 只处理「从输入口拉线」(nodeTo/slotTo) 且该输入类型为 IMAGE 的场景。
// 不碰输出口菜单、不碰节点双击搜索框，影响面最小。

import { app } from "../../scripts/app.js";

const NODE_TYPE = "LoadImagePath";                 // 注册名：工作流按此存储，勿改
const CONNECTION_MENU_LABEL = "H_Load_Image (path)"; // 显示名，与 NODE_DISPLAY_NAME_MAPPINGS 一致
const SLOT_TYPE = "IMAGE";

function installConnectionMenuEntry(canvas) {
  const prototype = canvas?.constructor?.prototype
    || globalThis.LGraphCanvas?.prototype
    || globalThis.LiteGraph?.LGraphCanvas?.prototype;
  if (!prototype || typeof prototype.showConnectionMenu !== "function" || prototype._hxdLoadImageContextMenu) return;
  const original = prototype.showConnectionMenu;
  prototype.showConnectionMenu = function (options) {
    const litegraph = globalThis.LiteGraph;
    const target = options?.nodeTo;
    const from = options?.slotTo;
    // 只处理从输入口拉线；slotTo 可能是对象 / 数字索引 / 字符串名
    let slot = null;
    if (typeof from === "object" && from) slot = from;
    else if (typeof from === "number") slot = target?.inputs?.[from];
    else if (typeof from === "string") {
      const idx = target?.findInputSlot?.(from);
      if (idx != null && idx >= 0) slot = target.inputs?.[idx];
    }
    if (!target || !slot || slot.type !== SLOT_TYPE || !litegraph?.slot_types_default_in) {
      return original.apply(this, arguments);
    }

    const defaults = litegraph.slot_types_default_in;
    const current = defaults[SLOT_TYPE];
    const entries = Array.isArray(current) ? current : current ? [current] : [];
    // 去重后置末尾，保证菜单里出现且只出现一次；不动其它类型、不动输出口。
    defaults[SLOT_TYPE] = entries.filter((e) => (typeof e === "string" ? e : e?.node) !== NODE_TYPE);
    defaults[SLOT_TYPE].push(NODE_TYPE);

    // 用实际 slot 对象调用，避免数字 0 等被误判为 falsy（与 display_any 一致）。
    const menu = original.call(this, { ...options, slotTo: slot });
    const lastEntry = menu?.root?.lastElementChild;
    if (lastEntry?.value === NODE_TYPE) lastEntry.textContent = CONNECTION_MENU_LABEL;
    return menu;
  };
  prototype._hxdLoadImageContextMenu = true;
}

app.registerExtension({
  name: "HXD.LoadImageContext",
  async setup() {
    installConnectionMenuEntry(app.canvas);
  },
  async beforeRegisterNodeDef() {
    // 画布 prototype 在早期注册节点时可能尚未就绪，多时机挂载确保命中
    installConnectionMenuEntry(app.canvas);
  },
});
