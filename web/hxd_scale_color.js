// HXD 按比例缩放图像 V2 —— background_color 取色增强。
// 在 background_color 这一行的右端叠加两枚小图标：色块（点开色轮取色）+ 吸管
// （浏览器 EyeDropper 屏幕吸色）。不改后端 INPUT_TYPES：值仍是 "#RRGGBB"
// 字符串，旧工作流 widgets_values 不错位；不支持 EyeDropper 的浏览器给 toast 降级。
// 双渲染器：经典 canvas 用 drawWidgets 叠加 + onPointerDown 命中；Nodes 2.0
// 的 Vue DOM 用 MutationObserver 往 [data-widget-name] 行注入按钮。
// 沿用项目配色 var(--primary) 兜底 #0b8ce9。
import { app } from "../../scripts/app.js";

const CLASS_SCALE = "ImageScaleByAspectRatioV2HXD";
const WIDGET_NAME = "background_color";
const SWATCH_W = 22;   // 色块宽（显示当前颜色，点击开原生色轮）
const DROPPER_W = 22;  // 吸管宽
const ICON_H = 20;     // LiteGraph NODE_WIDGET_HEIGHT
const GAP = 4;         // 两图标间距
const DEFAULT_COLOR = "#000000";

function toast(text, severity = "info") {
  try {
    app.extensionManager?.toast?.add?.({ severity, summary: text, life: 3000 });
  } catch (_) {}
  console.log("[HXD]", text);
}

// 1.59+ BaseWidget.setValue(value, { node, canvas }) 内部读 canvas.graph_mouse；
// 只传 { node } 会抛错，且 setValue 内部已调 callback，勿重复调用。
function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

function colorWidget(node) {
  return node?.widgets?.find((w) => w.name === WIDGET_NAME);
}

// 只接受 #RRGGBB；PIL 也认 3 位缩写，这里统一补成 6 位便于色轮回填。
function normalizeColor(value) {
  let v = String(value ?? "").trim();
  if (/^#[0-9a-f]{3}$/i.test(v)) {
    v = "#" + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
  }
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : DEFAULT_COLOR;
}

/* ---------------- 取色动作 ---------------- */
// 色轮用一个复用的隐藏 <input type="color">：点色块时先同步当前值再 click，
// 原生色轮由浏览器弹出；input 事件实时回填（用户拖动即更新，取消则不触发）。
let colorInput = null;
function ensureColorInput() {
  if (colorInput?.isConnected) return colorInput;
  const input = document.createElement("input");
  input.type = "color";
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  // 照抄 ComfyUI 官方 ColorWidget 的隐藏样式：留在视口内的绝对定位，
  // 点色块时再把 left/top 设到鼠标位置（见 openColorWheel）。放在
  // left:-9999px（视口外）时浏览器不会弹原生色轮面板。
  input.style.cssText =
    "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-999;";
  document.body.appendChild(input);
  colorInput = input;
  return input;
}

// 经典 canvas 的 pointer 参数是 POJO（原生事件在 .event 上），Vue 直接给原生事件。
function screenPoint(source) {
  const ev = source?.event || source;
  if (Number.isFinite(ev?.clientX) && Number.isFinite(ev?.clientY)) {
    return { x: ev.clientX, y: ev.clientY };
  }
  return null;
}

function openColorWheel(node, pointer) {
  const widget = colorWidget(node);
  if (!widget) return;
  const input = ensureColorInput();
  input._hxdNode = node;
  input.value = normalizeColor(widget.value);
  // 定位到点击处（视口内）：原生色轮以此为锚点弹出。
  const pt = screenPoint(pointer);
  if (pt) {
    input.style.left = pt.x + "px";
    input.style.top = pt.y + "px";
  }
  // 用属性赋值而非 addEventListener：每次点色块都会进这里，属性赋值是覆盖式，
  // 不会叠加多个监听器导致一次选色回调多次。
  input.oninput = onColorInput;
  input.onchange = onColorInput;
  // 官方 ColorWidget 也是 rAF 后再 click：同帧同步 click 在部分浏览器被
  // 手势状态拦截，不弹面板。
  requestAnimationFrame(() => {
    try {
      input.click();
    } catch (e) {
      toast("色轮打开失败：" + (e?.message || e), "warning");
    }
  });
}

function onColorInput(event) {
  const input = event.currentTarget;
  const node = input?._hxdNode;
  const widget = colorWidget(node);
  if (widget) setWidgetValue(widget, node, normalizeColor(input.value));
}

// EyeDropper 需用户手势 + 安全上下文（localhost / https）。按 ESC 取消会 reject，
// 静默处理；不支持时给出明确降级提示。
async function pickScreenColor(node) {
  const Eye = window.EyeDropper;
  if (typeof Eye !== "function") {
    toast("此浏览器不支持屏幕吸色，请用色块打开色轮取色（Chrome / Edge 支持屏幕吸色）", "warning");
    return;
  }
  try {
    const result = await new Eye().open();
    const widget = colorWidget(node);
    if (widget && result?.sRGBHex) setWidgetValue(widget, node, normalizeColor(result.sRGBHex));
  } catch (e) {
    if (e?.name !== "AbortError") {
      toast("屏幕吸色失败：" + (e?.message || e), "warning");
    }
  }
}

/* ---------------- 经典 canvas 叠加绘制 ---------------- */
function attachCanvasIcons(node) {
  if (node.comfyClass !== CLASS_SCALE) return;
  const widget = colorWidget(node);
  if (!widget || widget._hxdScaleColorIcons) return;

  // 两枚图标放在节点右边缘、background_color 那一行的输入框右侧空档。
  // y 用 widget.last_y（drawWidgets 每帧写入），x 按节点宽度算而非 widget.width。
  const rects = () => {
    const w = node.size?.[0] || node.renderingSize?.[0] || widget.width || 210;
    const y = widget.last_y ?? 0;
    return {
      drop: { x: Math.max(2, w - DROPPER_W - 4), y: y + 1, w: DROPPER_W, h: ICON_H - 2 },
      swatch: { x: Math.max(2, w - DROPPER_W - 4 - GAP - SWATCH_W), y: y + 1, w: SWATCH_W, h: ICON_H - 2 },
    };
  };

  const originalDrawWidgets = node.drawWidgets;
  node.drawWidgets = function () {
    // 经典 STRING widget 的文本绘制用 widget.width 且 rightPadding=0，文字会
    // 一路铺到行尾，压在图标下面。绘制这一帧临时收窄宽度给图标让位，画完恢复，
    // 不影响点击命中/序列化。
    const savedWidth = widget.width;
    const reserved = DROPPER_W + GAP + SWATCH_W + 8;
    let result;
    try {
      widget.width = Math.max(40, (savedWidth || node.size?.[0] || 210) - reserved);
      result = originalDrawWidgets?.apply(this, arguments);
    } finally {
      widget.width = savedWidth;
    }
    const ctx = arguments[0];
    if (!ctx) return result;
    const { drop, swatch } = rects();
    const primary = (getComputedStyle(document.documentElement)
      .getPropertyValue("--primary") || "").trim() || "#0b8ce9";
    ctx.save();
    // 色块：填充当前颜色，外框用主色
    ctx.fillStyle = normalizeColor(widget.value);
    ctx.strokeStyle = primary;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(swatch.x, swatch.y, swatch.w, swatch.h, 4);
    else ctx.rect(swatch.x, swatch.y, swatch.w, swatch.h);
    ctx.fill();
    ctx.stroke();
    // 吸管按钮：深色底 + 主色字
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
    ctx.restore();
    return result;
  };

  // 1.59 的 processWidgetClick 先查 POJO 上的 onPointerDown，命中即消费，
  // 否则落到 TextWidget.onClick 弹输入框。坐标是画布全局坐标。
  widget.onPointerDown = (pointer, target) => {
    const n = target || node;
    const { drop, swatch } = rects();
    const px = pointer?.canvasX - n.pos[0];
    const py = pointer?.canvasY - n.pos[1];
    const hit = (r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
    if (hit(swatch)) {
      openColorWheel(n, pointer);
      return true;
    }
    if (hit(drop)) {
      pickScreenColor(n);
      return true;
    }
    return false;
  };
  widget._hxdScaleColorIcons = true;
}

/* ---------------- Nodes 2.0 / Vue DOM 注入 ---------------- */
const CSS = `
[data-widget-name="background_color"]{position:relative;}
/* 给右端两枚按钮留白：1.59 Vue 行的 input 文字同样铺满整行，不给 padding 会被压住。 */
[data-widget-name="background_color"] input{padding-right:58px;}
.hxd-scale-color-swatch,.hxd-scale-color-drop{position:absolute;top:50%;transform:translateY(-50%);
  z-index:6;box-sizing:border-box;width:22px;height:18px;padding:0;border:1px solid var(--primary,#0b8ce9);
  border-radius:4px;background:#22242a;color:var(--primary,#0b8ce9);font-size:12px;line-height:1;cursor:pointer;}
.hxd-scale-color-swatch{right:30px;padding:2px;}
.hxd-scale-color-drop{right:5px;}
.hxd-scale-color-swatch:hover,.hxd-scale-color-drop:hover{filter:brightness(1.18);}
`;

function injectCSS() {
  if (document.getElementById("hxd-scale-color-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-scale-color-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

const VUE_SWATCH = "hxd-scale-color-swatch";
const VUE_DROP = "hxd-scale-color-drop";

function injectVueColorIcons() {
  if (window.__hxdScaleColorIcons) return;
  window.__hxdScaleColorIcons = true;
  let timer = 0;
  const ensure = () => {
    for (const root of document.querySelectorAll("[data-node-id]")) {
      const id = Number(root.getAttribute("data-node-id"));
      let node;
      try { node = app.graph?.getNodeById?.(id); } catch (e) { continue; }
      if (node?.comfyClass !== CLASS_SCALE) continue;
      const row = root.querySelector(`[data-widget-name="${WIDGET_NAME}"]`);
      if (!row || row.querySelector(`.${VUE_SWATCH}`)) continue;
      const widget = colorWidget(node);
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = VUE_SWATCH;
      swatch.title = "色轮取色";
      swatch.style.background = normalizeColor(widget?.value);
      swatch.dataset.hxdNodeId = String(id);
      const drop = document.createElement("button");
      drop.type = "button";
      drop.className = VUE_DROP;
      drop.textContent = "💧";
      drop.title = "屏幕吸色（Chrome / Edge）";
      drop.dataset.hxdNodeId = String(id);
      row.append(swatch, drop);
    }
  };

  new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(ensure, 60);
  }).observe(document.body, { childList: true, subtree: true });

  document.addEventListener("pointerdown", (event) => {
    const btn = event.target?.closest?.(`.${VUE_SWATCH},.${VUE_DROP}`);
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const node = app.graph?.getNodeById?.(Number(btn.dataset.hxdNodeId));
    if (!node) return;
    if (btn.classList.contains(VUE_SWATCH)) openColorWheel(node, event);
    else pickScreenColor(node);
  }, true);

  // 值被外部改动（画布取色 / 文本输入）时同步色块显示。
  // 1.59 的 Vue widget 行是 [data-widget-name="..."] 容器，input 在里面；
  // 从这里向上找行再找色块，避免依赖 input 自身是否带 data-widget-name。
  document.addEventListener("input", (event) => {
    const el = event.target;
    const row = el?.closest?.(`[data-widget-name="${WIDGET_NAME}"]`);
    if (!row) return;
    const swatch = row.querySelector(`.${VUE_SWATCH}`);
    if (swatch) swatch.style.background = normalizeColor(el.value);
  }, true);

  ensure();
}

app.registerExtension({
  name: "HXD.ScaleColor",
  async setup() {
    injectCSS();
    injectVueColorIcons();
  },
  async nodeCreated(node) {
    try { attachCanvasIcons(node); } catch (e) { console.warn("[HXD] scale color icons failed", e); }
  },
});
