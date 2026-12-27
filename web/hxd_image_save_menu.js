// 图像输出口连接菜单：从任意 IMAGE 输出口拉线时，在连接下拉菜单里加
// 「创建 H_Save_Image (path)」一项，点选后建 SaveImagePath 节点并自动把图像连上。
// 照搬 hxd_cropinfo_connect_menu.js / hxd_setget_node.js 的 showConnectionMenu 拦截先例
// （LiteGraph.ContextMenu 一次性钩子），与既有注入保持链式调用，不互相覆盖。
import { app } from "../../scripts/app.js";

const IMAGE_TYPE = "IMAGE";
const SAVE_LABEL = "H_Save_Image (path)";
const SAVE_NODE_TYPE = "SaveImagePath";

/* 纯函数：判断这次拉线是否从 IMAGE 输出口发起。
   optPass.nodeFrom 为源节点，slotFrom 为源输出口（对象含 type/name 或数字下标）。 */
export function isImageOutput(nodeFrom, slotFrom) {
  if (!nodeFrom) return false;
  const slot = typeof slotFrom === "number"
    ? nodeFrom.outputs?.[slotFrom]
    : slotFrom;
  if (!slot) return false;
  const t = String(slot.type || "").toUpperCase();
  // 只认精确 IMAGE 类型；不把 name 含 image 的自定义口误判进来，避免误加菜单项。
  return t === IMAGE_TYPE;
}

/* 纯函数：在菜单选项数组末尾插入标签（排在「图像对比」等所有默认项之后）。
   返回新数组，不修改入参。 */
export function injectSaveImageOptions(options) {
  const opts = Array.isArray(options) ? options.slice() : [];
  if (opts.includes(SAVE_LABEL)) return opts;
  opts.push(SAVE_LABEL);
  return opts;
}

/* 纯函数：标签 → 节点注册名 */
export function nodeTypeForLabel(label) {
  return label === SAVE_LABEL ? SAVE_NODE_TYPE : null;
}

app.registerExtension({
  name: "HXD.ImageSaveConnectMenu",
  setup() {
    // 项目既有 Set/Get、crop_info 注入也拦截了 showConnectionMenu；这里不覆盖它们，
    // 而是再包一层，保持链式调用（orig 指向上一个插件的包装）。
    const origShowConnectionMenu = app.canvas.showConnectionMenu.bind(app.canvas);
    app.canvas.showConnectionMenu = function (optPass) {
      const fromImage = optPass?.nodeFrom && optPass.slotFrom != null
        && isImageOutput(optPass.nodeFrom, optPass.slotFrom);
      if (!fromImage) return origShowConnectionMenu(optPass);

      const OrigCM = LiteGraph.ContextMenu;
      let interceptActive = true;
      LiteGraph.ContextMenu = function (options, menuOpts) {
        LiteGraph.ContextMenu = OrigCM;
        if (!interceptActive) return new OrigCM(options, menuOpts);
        interceptActive = false;

        const newOptions = injectSaveImageOptions(options);
        const origCb = menuOpts.callback;
        menuOpts.callback = function (v, cbOpts, e) {
          const type = nodeTypeForLabel(v);
          if (type) {
            const node = LiteGraph.createNode(type);
            if (node) {
              const graph = app.canvas?.graph || app.graph;
              node.pos = [optPass.e?.canvasX ?? 0, optPass.e?.canvasY ?? 0];
              graph.add(node);
              // 找新节点的 IMAGE 输入口并连上（SaveImagePath 的 images 口）。
              const inIdx = node.inputs?.findIndex((inp) =>
                String(inp.type || "").toUpperCase() === IMAGE_TYPE);
              if (typeof inIdx === "number" && inIdx >= 0) {
                if (typeof optPass.nodeFrom.connect === "function") {
                  const slotIdx = typeof optPass.slotFrom === "number"
                    ? optPass.slotFrom
                    : optPass.nodeFrom.findOutputSlot(optPass.slotFrom.name);
                  optPass.nodeFrom.connect(slotIdx, node, inIdx, optPass.afterRerouteId);
                } else {
                  optPass.slotFrom?.connect?.(node.inputs[inIdx], node, optPass.afterRerouteId);
                }
              }
              graph.change();
              app.canvas.setDirty?.(true, true);
            }
            return;
          }
          return origCb?.call(this, v, cbOpts, e);
        };
        return new OrigCM(newOptions, menuOpts);
      };
      LiteGraph.ContextMenu.prototype = OrigCM.prototype;

      try {
        return origShowConnectionMenu(optPass);
      } finally {
        LiteGraph.ContextMenu = OrigCM;
        interceptActive = false;
      }
    };
  },
});

console.info(`[HXD.ImageSaveConnectMenu] IMAGE 输出口连线菜单已加载`);
