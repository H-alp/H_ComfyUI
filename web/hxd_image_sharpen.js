// ImageSharpenHXD —— 按锐化方法动态显隐参数 widget。
//
// 背景：源 KJ 节点用 V3 DynamicCombo，选 rcas 只显示 strength，选 adaptive_usm
// 才显示 radius/threshold。本插件统一 V1 schema，无 DynamicCombo 等价物，
// 故在此用前端把两个参数 widget 的 hidden 按 method 值切换。
//
// 依据（ComfyUI 1.59 前端源码，非猜测）：
//   - BaseWidget.hidden 是官方 getter/setter，写入 _visibility.suppression.byExtension；
//   - drawWidgets/arrange 经 isWidgetRowVisible/occupiesCanvasRow 读取它：hidden 的
//     widget 不绘制、不占行，_arrangeWidgets 用 getLayoutWidgets() 自动重排剩余 widget
//     并收缩节点高度；canvas 与 Vue(Nodes 2.0) 两渲染器都读同一 _visibility。
//   - 改 hidden 后需 node._widgetSlotsDirty = true + setDirtyCanvas 触发重排/重绘。
//
// 注意：hidden 的 widget 仍参与序列化与执行（只是不显示）。后端 rcas 分支本就不读
// radius/threshold，保留其默认值 1.0/0.05 即可，故不改 schema、不动 widgets_values 顺序。

import { app } from "../../scripts/app.js";

const NODE_TYPE = "ImageSharpenHXD";

/** 纯函数：给定 method 值，返回 { radius: hidden, threshold: hidden }。可离线测试。 */
export function hxdSharpenHidden(method) {
    // rcas 只用 strength；其余（adaptive_usm / 未知）显示全部参数。
    const hide = method === "rcas";
    return { radius: hide, threshold: hide };
}

/** 找到节点的参数 widget 并按 method 应用显隐。 */
function applySharpenVisibility(node) {
    const methodW = node.widgets?.find((w) => w.name === "method");
    if (!methodW) return;
    const radiusW = node.widgets.find((w) => w.name === "radius");
    const thresholdW = node.widgets.find((w) => w.name === "threshold");

    const hidden = hxdSharpenHidden(methodW.value);
    if (radiusW) radiusW.hidden = hidden.radius;
    if (thresholdW) thresholdW.hidden = hidden.threshold;

    // 触发 LiteGraph 重排（剩余 widget 上移、节点收缩）与重绘。
    node._widgetSlotsDirty = true;
    node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
    name: "HXD.ImageSharpen",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData?.name !== NODE_TYPE) return;

        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = created?.apply(this, arguments);
            const node = this;

            const methodW = node.widgets?.find((w) => w.name === "method");
            if (methodW && !methodW.__hxdSharpenWrapped) {
                const original = typeof methodW.callback === "function" ? methodW.callback : null;
                // 闭包捕获 node：combo callback 的 this 未必指向 node。
                methodW.callback = function () {
                    const r = original?.apply(this, arguments);
                    applySharpenVisibility(node);
                    return r;
                };
                methodW.__hxdSharpenWrapped = true;
            }
            applySharpenVisibility(node);
            return result;
        };

        // 重开工作流时 method 值由 widgets_values 恢复，configure 晚于 onNodeCreated，
        // 需再同步一次显隐，否则旧工作流显示状态与实际值不一致。
        const configured = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const result = configured?.apply(this, arguments);
            applySharpenVisibility(this);
            return result;
        };
    },
});
