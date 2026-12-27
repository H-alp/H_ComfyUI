// HXD 通用 hex 颜色 widget 取色增强：覆盖 H_Text 三个颜色控件与 OutpaintCanvas 外补颜色，
// 同时兼容 H_Constant / 按比例缩放图像 V2 已由旧扩展接管的行（自动跳过，不重复注入）。
// 色块与吸管机制复用「按比例缩放图像 V2」background_color，取色动作复用 color_picker.mjs。
import { app } from "../../scripts/app.js";
import {
  attachColorWidgetIcons, injectColorWidgetCss, installVueColorWidgetIcons,
} from "./hxd_shared/color_widget_icons.mjs";

app.registerExtension({
  name: "HXD.ColorWidgets",
  async setup() {
    injectColorWidgetCss();
    installVueColorWidgetIcons();
  },
  async nodeCreated(node) {
    try { attachColorWidgetIcons(node); } catch (e) { console.warn("[HXD] color widget icons failed", e); }
  },
});
