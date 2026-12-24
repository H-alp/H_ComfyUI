// H_Grade —— Nuke 官方 7 参数语义下的色轮调色。
//
// 收纳逻辑与 H_ColorCorrect 一致：blackpoint / whitepoint / lift / gain / gamma
// 各自在参数行上方带一个「高级 ▸」按钮，展开后色轮就近出现在该参数下方（默认全收起）；
// 实时刷新按钮 + 状态栏统一置顶；节点高度按展开状态精确锁定，不留底部空白。
//
// 15 个分通道数字 widget 永久隐藏（仍序列化/参与执行），色轮 DOMWidget serialize:false，
// 值由色轮写回对应数字 widget；-1 哨兵由 fallback 动态读全局值显示（旧工作流兼容）。
// multiply 为全局标量，无分通道、无色轮。
//
// 复用 hxd_shared/inline_wheel_panel.mjs（就近色轮行 + 实时刷新 + 锁高）
// 与 hxd_shared/color_wheel.mjs（createColorWheel）。

import { app } from "../../scripts/app.js";
import { attachInlineWheels } from "./hxd_shared/inline_wheel_panel.mjs?v=20261224c";

console.log("[HXD.Grade] v4 relaxed-exit loaded");

const NODE_TYPE = "H_Grade";
const CHANNELS = ["r", "g", "b"];

// key=分通道前缀，global=顶部全局参数，fallback=哨兵回退值。
// 全部 max=1：色轮是「染色」语义（默认白=中性/黑=零），>1 的整体增益由顶部全局 widget 提供。
export const GROUPS = [
  { key: "blackpoint", label: "blackpoint 黑场", global: "blackpoint", fallback: 0 },
  { key: "whitepoint", label: "whitepoint 白场", global: "whitepoint", fallback: 1 },
  { key: "lift",       label: "lift 暗部提亮",   global: "lift",       fallback: 0 },
  { key: "gain",       label: "gain 亮部增益",   global: "gain",       fallback: 1 },
  { key: "gamma",      label: "gamma 中间调",    global: "gamma",      fallback: 1 },
];

const HIDE_NAMES = GROUPS.flatMap((g) => CHANNELS.map((c) => `${g.key}_${c}`));
const WATCH = [
  "blackpoint", "whitepoint", "lift", "gain", "gamma",
  "multiply", "offset", "mix", "black_clamp", "white_clamp",
];

function findWidget(node, name) {
  return node?.widgets?.find((w) => w.name === name);
}

/** 纯函数：哨兵 -1 时按顶部全局参数显示回退色。可离线测试。 */
export function fallbackFor(node, globalName, fallbackValue) {
  const w = findWidget(node, globalName);
  const v = Number(w?.value);
  const f = Number.isFinite(v) && v >= 0 ? v : fallbackValue;
  return [f, f, f];
}

app.registerExtension({
  name: "HXD.GradeAdvanced",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;

    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      const node = this;
      if (!node.widgets?.some((w) => w.name === "blackpoint")) return r;
      if (!node._hxdGradePanel) {
        try {
          node._hxdGradePanel = attachInlineWheels(node, {
            specs: GROUPS.map((g) => ({
              key: g.key,
              label: g.label,
              param: g.global,
              title: g.label,
              max: 1,
              fallback: fallbackFor(node, g.global, g.fallback),
              globalName: g.global,
            })),
            propPrefix: "hxd_grade_grp",
            liveProp: "hxd_grade_live",
            watch: WATCH,
            hideNames: HIDE_NAMES,
            baseRows: 10,
          });
        } catch (err) {
          // 单节点初始化异常不外泄：否则 ComfyUI 菜单回调中断、节点创建失败。
          console.error("[HXD.Grade] 初始化失败", err);
        }
      }
      return r;
    };

    // 工作流恢复：properties 晚于 onNodeCreated 回填，需同步按钮文案、色轮显隐与数值。
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      this._hxdGradePanel?.syncFromProperties();
      return r;
    };
  },
});
