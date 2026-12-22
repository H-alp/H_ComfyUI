// HXD Panorama（平面全景缝合）—— H_ImageAlign 动态 image_N 输入槽。
// 复用 hxd_image_concat.js 的「Update inputs」显式重建范式（前端只读约定）：
//   - 直接 import ../../scripts/app.js（三级路径，1.61 实测门）；
//   - V1 节点无 autogrow，用按钮/回调重建插槽；
//   - 动态槽**按名字对账**，只管 image_2..image_N，绝不把 image_1 / image_batch /
//     edge_json 计入数量：旧实现 startsWith("image_") 会把它们算进去，导致缺
//     image_4、冒出 image_5，缩减时还会从尾部误删 image_batch。
import { app } from "../../scripts/app.js";
import { planDynamicSlots } from "./hxd_shared/panorama_inputs.mjs";

const NODE_TYPE = "H_ImageAlign";
const COUNT_WIDGET = "inputcount";
const SLOT_TYPE = "IMAGE";

function rebuildInputs(node) {
  if (!Array.isArray(node.inputs)) return;
  const countW = node.widgets?.find((w) => w.name === COUNT_WIDGET);
  if (!countW) return; // 纯 stack 节点没有 inputcount，整个动态槽逻辑休眠。
  const plan = planDynamicSlots(node.inputs, countW.value);
  let changed = false;
  // 降序删除，避免前一个删除让后面的下标失效。
  for (const idx of plan.remove) {
    node.removeInput(idx);
    changed = true;
  }
  for (const name of plan.add) {
    node.addInput(name, SLOT_TYPE);
    changed = true;
  }
  if (changed) node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
  name: "HXD.PanoramaInputs",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const origCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const ret = origCreated?.apply(this, arguments);
      // 纯 stack 节点没有 inputcount / image_N 槽，不挂动态槽按钮、不改输入口。
      const countW = this.widgets?.find((w) => w.name === COUNT_WIDGET);
      if (!countW) return ret;
      const rebuild = () => rebuildInputs(this);
      this.addWidget("button", "Update inputs", null, rebuild);
      const origCb = countW.callback;
      countW.callback = function () {
        const r = origCb ? origCb.apply(this, arguments) : undefined;
        rebuild();
        return r;
      };
      rebuild();
      return ret;
    };
    // API 格式载入 / 打开工作流时 widgets_values 在 onNodeCreated 之后才落位，
    // 这里再对账一次，保证槽位和保存的 inputcount 一致（旧工作流零回归）。
    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const ret = origConfigure?.apply(this, arguments);
      rebuildInputs(this);
      return ret;
    };
  },
});
