// HXD Image Concatenate Multi（图像合并多个）—— 动态 image_N 输入槽与 text_N 标签文本口。
// 移植自 ComfyUI-KJNodes 的 web/js/jsnodes.js::setupDynamicInputs（GPL-3.0 衍生作品）。
// Copyright (C) kijai / ComfyUI-KJNodes contributors。许可证全文见
// licenses/ComfyUI-KJNodes-LICENSE.txt。
//
// HXD 改动（相对原作）：
//   - 独立单文件，只服务 ImageConcatMultiHXD（原作按 nodeData.category 全量 switch）；
//   - 不引 KJNodes 的 utility.js / window.comfyAPI，直接 import ../../scripts/app.js；
//   - 只保留 setupDynamicInputs 相关逻辑，不移植原文件里的十余种其他节点扩展；
//   - 随 inputcount 同步增删 text_3..N 字符串 widget（可手填或拖入提示词连线），
//     并在 onConfigure 恢复已保存的文本值；
//   - 兼容旧工作流：在 show_label 之后补 expand_canvas=false，避免按钮与 text_3..N 错位；
//   - 扩展名 HXD.ImageConcat。
import { app } from "../../scripts/app.js";

const NODE_TYPE = "ImageConcatMultiHXD";
const PREFIX = "image_";
const TEXT_PREFIX = "text_";
const SLOT_TYPE = "IMAGE,MASK";
const SLOT_OPTIONS = { shape: 7 };
const COUNT_WIDGET = "inputcount";

/** 同步 text_3..N 字符串 widget，与 image_3..N 插槽一一对应。 */
function syncTextWidgets(node, target, savedValues) {
  const widgets = node.widgets || (node.widgets = []);
  for (let i = widgets.length - 1; i >= 0; i--) {
    const match = /^text_(\d+)$/.exec(widgets[i].name || "");
    if (match && Number(match[1]) > target) {
      if (typeof node.removeWidget === "function") node.removeWidget(widgets[i]);
      else widgets.splice(i, 1);
    }
  }
  for (let i = 3; i <= target; i++) {
    const name = `${TEXT_PREFIX}${i}`;
    if (widgets.some((w) => w.name === name)) continue;
    node.addWidget("text", name, "", null, { multiline: false });
  }
  if (Array.isArray(savedValues)) {
    for (const widget of widgets) {
      const match = /^text_(\d+)$/.exec(widget.name || "");
      if (!match || Number(match[1]) < 3) continue;
      const idx = widgets.indexOf(widget);
      if (idx >= 0 && idx < savedValues.length && savedValues[idx] !== undefined) {
        widget.value = savedValues[idx];
      }
    }
  }
}

/** 旧工作流在 show_label(索引5) 后缺 expand_canvas / label_align / bg_color，按位补默认值让 text_3..N 不错位。 */
function migrateLabelWidgets(info) {
  const DEFAULT_ALIGN = "左对齐";
  const DEFAULT_BG = "黑色";
  const ALIGN_VALUES = new Set(["左对齐", "居中", "右对齐", "left", "center", "right"]);
  const BG_VALUES = new Set(["黑色", "白色", "black", "white"]);
  const values = info?.widgets_values;
  if (!Array.isArray(values) || values.length < 7) return null;
  const next = values.slice();
  if (typeof next[6] !== "boolean") next.splice(6, 0, false);
  if (!ALIGN_VALUES.has(next[7])) next.splice(7, 0, DEFAULT_ALIGN);
  if (!BG_VALUES.has(next[8])) next.splice(8, 0, DEFAULT_BG);
  if (next.length === values.length) return values;
  info.widgets_values = next;
  return next;
}

/** 把 image_1..image_N 插槽与 text_1..text_N 文本口调整到 inputcount（N 从 1 计）。 */
function rebuildInputs(node, savedValues) {
  if (!node.inputs) node.inputs = [];
  const countW = node.widgets?.find((w) => w.name === COUNT_WIDGET);
  if (!countW) return;
  const target = Math.max(2, Number(countW.value) || 2);
  const current = node.inputs.filter((i) => i.name?.startsWith(PREFIX)).length;
  if (target < current) {
    for (let i = 0; i < current - target; i++) {
      node.removeInput(node.inputs.length - 1);
    }
  } else if (target > current) {
    for (let i = current + 1; i <= target; i++) {
      node.addInput(`${PREFIX}${i}`, SLOT_TYPE, SLOT_OPTIONS);
    }
  }
  syncTextWidgets(node, target, savedValues);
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
    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (info) {
      const saved = migrateLabelWidgets(info);
      const ret = origConfigure?.apply(this, arguments);
      rebuildInputs(this, saved);
      return ret;
    };
  },
});
