// HXD Image Concatenate Multi（图像合并多个）—— 动态 image_N 输入槽。
// 移植自 ComfyUI-KJNodes 的 web/js/jsnodes.js::setupDynamicInputs（GPL-3.0 衍生作品）。
// Copyright (C) kijai / ComfyUI-KJNodes contributors。许可证全文见
// licenses/ComfyUI-KJNodes-LICENSE.txt。
//
// HXD 改动（相对原作）：
//   - 独立单文件，只服务 ImageConcatMultiHXD（原作按 nodeData.category 全量 switch）；
//   - 不引 KJNodes 的 utility.js / window.comfyAPI，直接 import ../../scripts/app.js；
//   - 只保留 setupDynamicInputs 相关逻辑，不移植原文件里的十余种其他节点扩展；
//   - 扩展名 HXD.ImageConcat。
import { app } from "../../scripts/app.js";

const NODE_TYPE = "ImageConcatMultiHXD";
const PREFIX = "image_";
const SLOT_TYPE = "IMAGE,MASK";
const SLOT_OPTIONS = { shape: 7 };
const COUNT_WIDGET = "inputcount";

/** 把 image_1..image_N 插槽数量调整到 inputcount（N 从 1 计）。 */
function rebuildInputs(node) {
  if (!node.inputs) node.inputs = [];
  const countW = node.widgets?.find((w) => w.name === COUNT_WIDGET);
  if (!countW) return;
  const target = Math.max(2, Number(countW.value) || 2);
  const current = node.inputs.filter((i) => i.name?.startsWith(PREFIX)).length;
  if (target === current) return;
  if (target < current) {
    for (let i = 0; i < current - target; i++) {
      node.removeInput(node.inputs.length - 1);
    }
  } else {
    for (let i = current + 1; i <= target; i++) {
      node.addInput(`${PREFIX}${i}`, SLOT_TYPE, SLOT_OPTIONS);
    }
  }
  node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
  name: "HXD.ImageConcat",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;
    const origCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const ret = origCreated?.apply(this, arguments);
      const rebuild = () => rebuildInputs(this);

      // V1 节点没有 V3 的 autogrow：用按钮显式重建，与原插件手感一致。
      this.addWidget("button", "Update inputs", null, rebuild);
      const countW = this.widgets?.find((w) => w.name === COUNT_WIDGET);
      if (countW) {
        const origCb = countW.callback;
        countW.callback = function (value, canvas) {
          const r = origCb ? origCb.apply(this, arguments) : undefined;
          // API 格式加载时是 bare 调用（无 canvas）；交互拖动滑块带 canvas，
          // 不在拖动中反复增删插槽（沿用原作的判据）。
          if (!canvas) rebuild();
          return r;
        };
      }
      return ret;
    };
  },
});
