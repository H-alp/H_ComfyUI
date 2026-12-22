// crop_info 输出口连接菜单：从 H_CROP_INFO 口拉线时，在连接下拉菜单里加
// 「接 H_Inpaint_Stitch」「接 H_Image_Uncrop」两项，点选后建节点并自动连线。
// 照搬 hxd_setget_node.js 的 showConnectionMenu 拦截先例（LiteGraph.ContextMenu 一次性钩子）。
import { app } from "../../scripts/app.js";

const CROP_INFO_TYPE = "H_CROP_INFO";
const STITCH_LABEL = "接 H_Inpaint_Stitch 缝合";
const UNCROP_LABEL = "接 H_Image_Uncrop 还原";

/* 纯函数：判断这次拉线是否从 crop_info 输出口发起。
   optPass.nodeFrom 为源节点，slotFrom 为源输出口（对象含 type/name 或数字下标）。 */
export function isCropInfoOutput(nodeFrom, slotFrom) {
  if (!nodeFrom) return false;
  const slot = typeof slotFrom === "number"
    ? nodeFrom.outputs?.[slotFrom]
    : slotFrom;
  if (!slot) return false;
  const t = String(slot.type || "").toUpperCase();
  return t === CROP_INFO_TYPE || String(slot.name || "").toLowerCase() === "crop_info";
}
/* 纯函数：在菜单选项数组里插入两个标签（紧跟 Add Reroute 之后）。
   返回新数组，不修改入参。 */
export function injectStitchOptions(options) {
  const opts = Array.isArray(options) ? options.slice() : [];
  const idx = opts.indexOf("Add Reroute");
  const at = idx >= 0 ? idx + 1 : opts.length;
  opts.splice(at, 0, STITCH_LABEL, UNCROP_LABEL);
  return opts;
}
/* 纯函数：标签 → 节点注册名 */
export function nodeTypeForLabel(label) {
  if (label === STITCH_LABEL) return "InpaintStitch";
  if (label === UNCROP_LABEL) return "Uncrop";
  return null;
}

app.registerExtension({
  name: "HXD.CropInfoConnectMenu",
  setup() {
    // 项目既有 Set/Get 注入也拦截了 showConnectionMenu；这里不覆盖它，
    // 而是再包一层，保持链式调用（orig 指向上一个插件的包装）。
    const origShowConnectionMenu = app.canvas.showConnectionMenu.bind(app.canvas);
    app.canvas.showConnectionMenu = function (optPass) {
      const fromCropInfo = optPass?.nodeFrom && optPass.slotFrom != null
        && isCropInfoOutput(optPass.nodeFrom, optPass.slotFrom);
      if (!fromCropInfo) return origShowConnectionMenu(optPass);

      const OrigCM = LiteGraph.ContextMenu;
      let interceptActive = true;
      LiteGraph.ContextMenu = function (options, menuOpts) {
        LiteGraph.ContextMenu = OrigCM;
        if (!interceptActive) return new OrigCM(options, menuOpts);
        interceptActive = false;

        const newOptions = injectStitchOptions(options);
        const origCb = menuOpts.callback;
        menuOpts.callback = function (v, cbOpts, e) {
          const type = nodeTypeForLabel(v);
          if (type) {
            const node = LiteGraph.createNode(type);
            if (node) {
              const graph = app.canvas?.graph || app.graph;
              node.pos = [optPass.e?.canvasX ?? 0, optPass.e?.canvasY ?? 0];
              graph.add(node);
              // 找新节点的 crop_info 输入口并连上；输入口是 H_CROP_INFO 类型
              const inIdx = node.inputs?.findIndex((inp) =>
                String(inp.type || "").toUpperCase() === CROP_INFO_TYPE);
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

      const result = origShowConnectionMenu(optPass);
      LiteGraph.ContextMenu = OrigCM;
      interceptActive = false;
      return result;
    };
  },
});
