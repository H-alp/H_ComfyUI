// HXD 通用 hex 颜色 widget 取色图标 —— 机制抽自「按比例缩放图像 V2」background_color，
// 取色动作统一复用 color_picker.mjs（原生色轮 + EyeDropper 屏幕吸色）。
// 在目标 STRING 颜色 widget 行右端叠加色块与吸管，不改后端 INPUT_TYPES：
// 值仍是 "#RRGGBB" 字符串，旧工作流 widgets_values 不错位。
import { app } from "../../../scripts/app.js";
import {
  normalizeHex, openColorPicker, pickScreenColor,
} from "./color_picker.mjs";

export const COLOR_WIDGETS = {
  H_Text: ["color", "stroke_color", "shadow_color"],
  OutpaintCanvas: ["外补颜色"],
  H_Constant: ["color"],
  ImageScaleByAspectRatioV2HXD: ["background_color"],
};

export const COLOR_FALLBACKS = {
  "#FFFFFF": "#ffffff",
  "#808080": "#808080",
};

const SWATCH_W = 22;
const DROPPER_W = 22;
const ICON_H = 20;
const GAP = 4;
const DEFAULT_FALLBACK = "#000000";
const SWATCH_CLASS = "hxd-color-widget-swatch";
const DROP_CLASS = "hxd-color-widget-drop";
const LEGACY_MARKS = ["_hxdScaleColorIcons", "_hxdConstantColorIcons"];

export function colorFallback(value) {
  return COLOR_FALLBACKS[String(value ?? "").trim().toUpperCase()] || DEFAULT_FALLBACK;
}

export function toast(text, severity = "info") {
  try {
    app.extensionManager?.toast?.add?.({ severity, summary: text, life: 3000 });
  } catch (_) {}
  console.log("[HXD]", text);
}

// 1.59+ BaseWidget.setValue(value, { node, canvas }) 内部读 canvas.graph_mouse；
// 只传 { node } 会抛错，且 setValue 内部已调 callback，勿重复调用。
export function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

/** 纯函数：返回该节点需要本扩展注入取色图标的 widget 名（跳过旧扩展已接管的）。 */
export function hxdColorWidgetTargets(node) {
  const cls = node?.comfyClass || node?.type;
  const names = COLOR_WIDGETS[cls] || [];
  return names.filter((name) => {
    const w = node?.widgets?.find((it) => it.name === name);
    return w && !LEGACY_MARKS.some((mark) => w[mark]);
  });
}

function openWheel(node, widget, pointer) {
  openColorPicker({
    current: widget.value,
    pointer,
    fallback: colorFallback(widget.value),
    onPick: (hex) => setWidgetValue(widget, node, hex),
    onError: (e) => toast("色轮打开失败：" + (e?.message || e), "warning"),
  });
}

function pickScreen(node, widget) {
  pickScreenColor(
    (hex) => setWidgetValue(widget, node, hex),
    (e) => toast("屏幕吸色失败：" + (e?.message || e), "warning"),
    () => toast("此浏览器不支持屏幕吸色，请用色块打开色轮取色（Chrome / Edge 支持）", "warning"),
  );
}

/* ---------------- 经典 canvas 叠加绘制 ---------------- */
export function attachColorWidgetIcons(node) {
  const targets = hxdColorWidgetTargets(node);
  if (!targets.length || node?._hxdColorWidgetIcons) return;
  const widgets = targets
    .map((name) => node.widgets?.find((w) => w.name === name))
    .filter(Boolean);
  if (!widgets.length) return;

  const rects = (widget) => {
    const w = node.size?.[0] || node.renderingSize?.[0] || widget.width || 210;
    const y = widget.last_y ?? 0;
    return {
      drop: { x: Math.max(2, w - DROPPER_W - 4), y: y + 1, w: DROPPER_W, h: ICON_H - 2 },
      swatch: { x: Math.max(2, w - DROPPER_W - 4 - GAP - SWATCH_W), y: y + 1, w: SWATCH_W, h: ICON_H - 2 },
    };
  };

  const visibleWidgets = () => widgets.filter((w) => !w.hidden);
  const originalDrawWidgets = node.drawWidgets;
  node.drawWidgets = function () {
    const saved = widgets.map((w) => w.width);
    const reserved = DROPPER_W + GAP + SWATCH_W + 8;
    let result;
    try {
      visibleWidgets().forEach((w) => {
        const i = widgets.indexOf(w);
        w.width = Math.max(40, (saved[i] || node.size?.[0] || 210) - reserved);
      });
      result = originalDrawWidgets?.apply(this, arguments);
    } finally {
      widgets.forEach((w, i) => { w.width = saved[i]; });
    }
    const ctx = arguments[0];
    if (!ctx) return result;
    const primary = (getComputedStyle(document.documentElement)
      .getPropertyValue("--primary") || "").trim() || "#0b8ce9";
    ctx.save();
    for (const widget of visibleWidgets()) {
      const { drop, swatch } = rects(widget);
      ctx.fillStyle = normalizeHex(widget.value, colorFallback(widget.value));
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(swatch.x, swatch.y, swatch.w, swatch.h, 4);
      else ctx.rect(swatch.x, swatch.y, swatch.w, swatch.h);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#22242a";
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(drop.x, drop.y, drop.w, drop.h, 4);
      else ctx.rect(drop.x, drop.y, drop.w, drop.h);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = primary;
      ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("💧", drop.x + drop.w / 2, drop.y + drop.h / 2 + 0.5);
    }
    ctx.restore();
    return result;
  };

  for (const widget of widgets) {
    widget.onPointerDown = (pointer, target) => {
      if (widget.hidden) return false;
      const n = target || node;
      const { drop, swatch } = rects(widget);
      const px = pointer?.canvasX - n.pos[0];
      const py = pointer?.canvasY - n.pos[1];
      const hit = (r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
      if (hit(swatch)) { openWheel(n, widget, pointer); return true; }
      if (hit(drop)) { pickScreen(n, widget); return true; }
      return false;
    };
    widget._hxdColorWidgetIcons = true;
  }
  node._hxdColorWidgetIcons = true;
}

/* ---------------- Nodes 2.0 / Vue DOM 注入 ---------------- */
export function colorWidgetCss(names = []) {
  const rows = names.map((name) => {
    const esc = name.replace(/"/g, '\\"');
    return `[data-widget-name="${esc}"]{position:relative;}` +
      `[data-widget-name="${esc}"] input{padding-right:58px;}`;
  }).join("\n");
  return `${rows}
.${SWATCH_CLASS},.${DROP_CLASS}{position:absolute;top:50%;transform:translateY(-50%);
  z-index:6;box-sizing:border-box;width:22px;height:18px;padding:0;border:1px solid var(--primary,#0b8ce9);
  border-radius:4px;background:#22242a;color:var(--primary,#0b8ce9);font-size:12px;line-height:1;cursor:pointer;}
.${SWATCH_CLASS}{right:30px;padding:2px;}
.${DROP_CLASS}{right:5px;}
.${SWATCH_CLASS}:hover,.${DROP_CLASS}:hover{filter:brightness(1.18);}
`;
}

export function injectColorWidgetCss() {
  if (document.getElementById("hxd-color-widget-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-color-widget-css";
  s.textContent = colorWidgetCss(Object.values(COLOR_WIDGETS).flat());
  document.head.appendChild(s);
}

export function installVueColorWidgetIcons() {
  if (window.__hxdColorWidgetIcons) return;
  window.__hxdColorWidgetIcons = true;
  let timer = 0;
  const ensure = () => {
    for (const root of document.querySelectorAll("[data-node-id]")) {
      const id = Number(root.getAttribute("data-node-id"));
      let node;
      try { node = app.graph?.getNodeById?.(id); } catch (_) { continue; }
      for (const name of hxdColorWidgetTargets(node)) {
        const row = root.querySelector(`[data-widget-name="${name}"]`);
        if (!row || row.querySelector(`.${SWATCH_CLASS}`)) continue;
        const widget = node.widgets?.find((w) => w.name === name);
        const swatch = document.createElement("button");
        swatch.type = "button";
        swatch.className = SWATCH_CLASS;
        swatch.title = "色轮取色";
        swatch.style.background = normalizeHex(widget?.value, colorFallback(widget?.value));
        swatch.dataset.hxdNodeId = String(id);
        swatch.dataset.hxdWidgetName = name;
        const drop = document.createElement("button");
        drop.type = "button";
        drop.className = DROP_CLASS;
        drop.textContent = "💧";
        drop.title = "屏幕吸色（Chrome / Edge）";
        drop.dataset.hxdNodeId = String(id);
        drop.dataset.hxdWidgetName = name;
        row.append(swatch, drop);
      }
    }
  };

  new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(ensure, 60);
  }).observe(document.body, { childList: true, subtree: true });

  document.addEventListener("pointerdown", (event) => {
    const btn = event.target?.closest?.(`.${SWATCH_CLASS},.${DROP_CLASS}`);
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const node = app.graph?.getNodeById?.(Number(btn.dataset.hxdNodeId));
    const widget = node?.widgets?.find((w) => w.name === btn.dataset.hxdWidgetName);
    if (!node || !widget) return;
    if (btn.classList.contains(SWATCH_CLASS)) openWheel(node, widget, event);
    else pickScreen(node, widget);
  }, true);

  document.addEventListener("input", (event) => {
    const el = event.target;
    const row = el?.closest?.("[data-widget-name]");
    if (!row) return;
    const swatch = row.querySelector(`.${SWATCH_CLASS}`);
    if (swatch) swatch.style.background = normalizeHex(el.value, colorFallback(el.value));
  }, true);

  ensure();
}
