// HXD 通用 Nuke 风格浮点色轮 —— 对标 Nuke Grade 的 lift/gamma/gain 色轮。
// 输出 0-1 浮点 RGB（不是 0-255 hex，与 color_picker.mjs 的原生色轮互补，不替代）。
// .mjs 为 import-only：ComfyUI 只自动加载 WEB_DIRECTORY 下的 .js，不会误注册扩展。
//
// 纯函数 hsv2rgb / rgb2hsv / rgbToHex / clamp01 可离线 node 测试。
// createColorWheel 只构建 DOM + 交互，不调用 node.addDOMWidget —— 由调用方决定挂载，
// 这样色轮可复用到任何「一组 r/g/b 浮点 widget」的节点（H_Grade、H_ColorCorrect 等）。
// Ctrl/Command + 左键复位默认由全局扩展通过 data-hxd-reset-default / hxd-reset-default
// 协议驱动，控件自身实现复位，所有调用方自动生效，无需逐节点注册钩子。

const DOM_RESET_ATTR = "data-hxd-reset-default";
const DOM_RESET_EVENT = "hxd-reset-default";

export function clamp01(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

/** h,s,v 均为 0-1 浮点 → [r,g,b] 0-1 浮点 */
export function hsv2rgb(h, s, v) {
  const H = ((h % 1) + 1) % 1;
  const S = clamp01(s);
  const V = clamp01(v);
  const i = Math.floor(H * 6);
  const f = H * 6 - i;
  const p = V * (1 - S);
  const q = V * (1 - f * S);
  const t = V * (1 - (1 - f) * S);
  switch (i % 6) {
    case 0: return [V, t, p];
    case 1: return [q, V, p];
    case 2: return [p, V, t];
    case 3: return [p, q, V];
    case 4: return [t, p, V];
    default: return [V, p, q];
  }
}

/** [r,g,b] 0-1 浮点 → [h,s,v] 均 0-1 浮点 */
export function rgb2hsv(r, g, b) {
  const R = clamp01(r), G = clamp01(g), B = clamp01(b);
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
  let h = 0;
  if (d > 1e-9) {
    if (max === R) h = ((G - B) / d) % 6;
    else if (max === G) h = (B - R) / d + 2;
    else h = (R - G) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  const s = max > 1e-9 ? d / max : 0;
  return [h, s, max];
}

/** [r,g,b] 0-1 浮点 → #RRGGBB（含 clamp 与四舍五入） */
export function rgbToHex(rgb) {
  const ch = (v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0");
  return "#" + ch(rgb[0]) + ch(rgb[1]) + ch(rgb[2]);
}

/** #RRGGBB → [r,g,b] 0-1 浮点（非法回 fallback） */
export function hexToRgb(hex, fallback = [0, 0, 0]) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex ?? "").trim());
  if (!m) return fallback.slice(0, 3);
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const CSS = `
.hxd-cw{font:11px/1.3 system-ui,sans-serif;color:var(--fg,#d8d8d8);padding:4px 6px 6px;}
.hxd-cw-head{display:flex;align-items:center;gap:6px;margin-bottom:4px;}
.hxd-cw-title{font-weight:600;color:var(--primary,#0b8ce9);}
.hxd-cw-swatch{width:20px;height:14px;border:1px solid var(--primary,#0b8ce9);border-radius:3px;flex:none;}
.hxd-cw-val{flex:1;min-width:30px;height:6px;accent-color:var(--primary,#0b8ce9);}
.hxd-cw-body{display:flex;gap:6px;align-items:flex-start;}
.hxd-cw-discwrap{position:relative;width:min(112px,100%);aspect-ratio:1/1;flex:0 1 112px;}
.hxd-cw-disc{display:block;width:100%;height:100%;cursor:crosshair;border-radius:50%;
  box-shadow:0 0 0 1px var(--primary,#0b8ce9);touch-action:none;}
.hxd-cw-pointer{position:absolute;width:9px;height:9px;margin:-4.5px 0 0 -4.5px;border-radius:50%;
  border:2px solid #fff;box-shadow:0 0 0 1px #000;pointer-events:none;}
.hxd-cw-fields{display:flex;flex-direction:column;gap:3px;min-width:0;}
.hxd-cw-fields label{display:flex;align-items:center;gap:3px;}
.hxd-cw-fields label span{width:10px;color:var(--fg,#d8d8d8);}
.hxd-cw-fields input{width:54px;background:#22242a;color:var(--fg,#d8d8d8);border:1px solid #444;
  border-radius:3px;padding:1px 3px;font:11px system-ui,sans-serif;}
`;

let cssInjected = false;
function ensureCSS() {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const s = document.createElement("style");
  s.id = "hxd-color-wheel-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

// 1.59+ setValue 形态：只传 { node } 会抛，内部已调 callback，勿重复调。
function setWidgetValue(widget, node, value) {
  if (!widget) return;
  if (typeof widget.setValue === "function") {
    const canvas = globalThis.app?.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

function findWidget(node, name) {
  return node?.widgets?.find((w) => w.name === name);
}

/**
 * 构建一组色轮 UI（不挂载到节点）。
 * @param {object} opts
 * @param {*} opts.node          节点实例（读写 r/g/b widget）
 * @param {string} opts.prefix   widget 前缀，如 "black" → black_r/g/b
 * @param {string} [opts.title]  色轮标题，默认 prefix
 * @param {number[]|()=>number[]} [opts.fallback] 哨兵 -1 时的显示回退 [r,g,b]，可传函数动态读全局值
 * @param {number} [opts.max=1] 数值框上限（当前三个色轮都是 0-1 浮点；保留参数供将来复用）
 * @param {string} [opts.globalName] 顶部全局参数名（如 black），色轮变化时把整体明度 V 镜像写入，避免两处值对不上
 * @param {()=>number[]} [opts.getRgb] 自定义读色（返回 0-1 的 [r,g,b]），替代默认读 prefix_r/g/b widget。供单 hex widget 的节点（H_Constant）用
 * @param {(rgb:number[])=>void} [opts.setRgb] 自定义写色（收 0-1 [r,g,b]），替代默认写 prefix_r/g/b widget
 * @param {()=>void} [opts.onReset] 复位默认后的可选回调（如触发节点实时刷新）
 * @returns {{root:HTMLElement, widgetNames:string[], sync:()=>void, resetDefault:()=>boolean, dispose:()=>void}}
 */
export function createColorWheel({ node, prefix, title, fallback = [0, 0, 0], max = 1, globalName, getRgb, setRgb, onReset } = {}) {
  ensureCSS();
  const channels = ["r", "g", "b"];
  const widgetNames = channels.map((c) => `${prefix}_${c}`);
  const root = document.createElement("div");
  root.className = "hxd-cw";

  const head = document.createElement("div");
  head.className = "hxd-cw-head";
  const titleEl = document.createElement("span");
  titleEl.className = "hxd-cw-title";
  titleEl.textContent = title || prefix;
  const swatch = document.createElement("span");
  swatch.className = "hxd-cw-swatch";
  const valSlider = document.createElement("input");
  valSlider.type = "range";
  valSlider.className = "hxd-cw-val";
  // 三个色轮（black/white/gamma）统一 0-1 浮点，明度滑块量程固定 0-1。
  valSlider.min = "0"; valSlider.max = "1"; valSlider.step = "0.01";
  valSlider.title = "明度 V（0-1）";
  head.append(titleEl, swatch, valSlider);

  const body = document.createElement("div");
  body.className = "hxd-cw-body";
  const disc = document.createElement("canvas");
  disc.className = "hxd-cw-disc";
  disc.width = 112; disc.height = 112;
  const pointer = document.createElement("span");
  pointer.className = "hxd-cw-pointer";
  const discWrap = document.createElement("div");
  discWrap.className = "hxd-cw-discwrap";
  discWrap.append(disc, pointer);
  const fields = document.createElement("div");
  fields.className = "hxd-cw-fields";
  const inputs = channels.map((c) => {
    const label = document.createElement("label");
    const span = document.createElement("span");
    span.textContent = c.toUpperCase();
    const input = document.createElement("input");
    input.type = "number"; input.min = "0"; input.max = String(max); input.step = "0.01";
    input.title = `${prefix}.${c}（0-${max} 浮点）`;
    label.append(span, input);
    fields.append(label);
    return input;
  });
  body.append(discWrap, fields);
  root.append(head, body);

  // 一次性绘制 HSV 色盘（hue=角度, saturation=半径, value=1）
  const DX = disc.width / 2, DY = disc.height / 2, R = Math.min(DX, DY) - 4;
  const ctx = disc.getContext("2d");
  const img = ctx.createImageData(disc.width, disc.height);
  for (let y = 0; y < disc.height; y++) {
    for (let x = 0; x < disc.width; x++) {
      const dx = (x - DX) / R, dy = (y - DY) / R;
      const rad = Math.hypot(dx, dy);
      const o = (y * disc.width + x) * 4;
      if (rad > 1) { img.data[o + 3] = 0; continue; }
      const h = ((Math.atan2(dy, dx) / (2 * Math.PI)) + 1) % 1;
      const [r, g, b] = hsv2rgb(h, Math.min(rad, 1), 1);
      img.data[o] = r * 255; img.data[o + 1] = g * 255; img.data[o + 2] = b * 255;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  let updating = false;
  const clampMax = (v) => Math.min(max, Math.max(0, Number(v) || 0));
  // 真实值：0-max；哨兵 -1 / 非法 → fallback（旧工作流界面不出现 -1）
  function readRgb() {
    if (typeof getRgb === "function") {
      const rgb = getRgb();
      return Array.isArray(rgb) ? rgb.slice(0, 3).map((v) => clampMax(v)) : [0, 0, 0];
    }
    const fb = typeof fallback === "function" ? fallback() : fallback;
    return channels.map((c, i) => {
      const w = findWidget(node, `${prefix}_${c}`);
      const v = Number(w?.value);
      return Number.isFinite(v) && v >= 0 ? clampMax(v) : clampMax(fb[i]);
    });
  }
  function writeRgb(rgb) {
    if (updating) return;
    updating = true;
    try {
      if (typeof setRgb === "function") {
        setRgb(rgb.slice(0, 3).map((v) => clampMax(v)));
      } else {
        rgb.forEach((v, i) => setWidgetValue(findWidget(node, widgetNames[i]), node, clampMax(v)));
      }
    } finally {
      updating = false;
    }
    sync();
  }
  function sync() {
    if (updating) return;
    const rgb = readRgb();
    // 按 max 归一化成 0-1 再算 HSV：绝不能对原始值 clamp01，
    // 否则 max>1 时 [max,max/2,max/2] 被压成 [1,1,1] → 饱和度 0 → pointer 锁死中心。
    const norm = rgb.map((x) => clamp01(x / max));
    const [h, s, v] = rgb2hsv(...norm);
    swatch.style.background = rgbToHex(norm);
    // 百分比定位：色盘随节点宽度缩放后 pointer 仍准确落在色度位置
    pointer.style.left = ((DX + Math.cos(h * 2 * Math.PI) * s * R) / disc.width * 100) + "%";
    pointer.style.top = ((DY + Math.sin(h * 2 * Math.PI) * s * R) / disc.height * 100) + "%";
    if (document.activeElement !== valSlider) valSlider.value = String(v);
    const [pr, pg, pb] = hsv2rgb(h, 1, 1).map((x) => Math.round(x * 255));
    valSlider.style.background = `linear-gradient(90deg,#000,rgb(${pr},${pg},${pb}))`;
    inputs.forEach((inp, i) => {
      if (document.activeElement !== inp) inp.value = rgb[i].toFixed(2);
    });
    // 把整体明度 V 镜像到顶部全局参数（black/white/gamma）。
    // 后端分通道值 >=0 时恒优先，顶部参数不参与计算；镜像它只为消除「上面 0.00、下面有值」的割裂。
    // 值相同则不写，避免 setValue 触发重绘造成循环。
    if (globalName) {
      const gw = findWidget(node, globalName);
      const overall = Math.max(...rgb);
      if (gw && Math.abs(Number(gw.value) - overall) > 1e-6) {
        setWidgetValue(gw, node, overall);
      }
    }
  }

  // 色盘拖动：hue/sat from pointer, value 保持当前
  let dragging = false;
  function discPick(ev) {
    const rect = disc.getBoundingClientRect();
    const sx = disc.width / (rect.width || 1), sy = disc.height / (rect.height || 1);
    const x = (ev.clientX - rect.left) * sx, y = (ev.clientY - rect.top) * sy;
    const dx = (x - DX) / R, dy = (y - DY) / R;
    const rad = Math.min(1, Math.hypot(dx, dy));
    const hue = ((Math.atan2(dy, dx) / (2 * Math.PI)) + 1) % 1;
    let [, , curV] = rgb2hsv(...readRgb().map((x) => clamp01(x / max)));
    // 中性色（black 默认全 0 → V=0）时 hsv2rgb(h,s,0) 恒为黑，色盘点会「挪不动」。
    // 明度低于阈值就用滑块当前值（默认 1），保证拖色盘立刻出彩色；滑块仍可独立压暗。
    if (curV < 0.02) curV = clamp01(valSlider.value) || 1;
    // 色盘产生 0-1 浮点色值，按 max 缩放（当前 max=1，纯色即 1）
    writeRgb(hsv2rgb(hue, rad, curV).map((v) => v * max));
  }
  const onDown = (ev) => {
    dragging = true;
    try { disc.setPointerCapture?.(ev.pointerId); } catch (_) {}
    discPick(ev);
    ev.preventDefault();
  };
  const onMove = (ev) => { if (dragging) discPick(ev); };
  const onUp = () => { dragging = false; };
  disc.addEventListener("pointerdown", onDown);
  disc.addEventListener("pointermove", onMove);
  disc.addEventListener("pointerup", onUp);
  disc.addEventListener("pointercancel", onUp);

  const onVal = () => {
    const [h, s] = rgb2hsv(...readRgb().map(clamp01));
    writeRgb(hsv2rgb(h, s, clamp01(valSlider.value)).map((v) => v * max));
  };
  valSlider.addEventListener("input", onVal);
  inputs.forEach((inp, i) => {
    const onInput = () => {
      const rgb = readRgb();
      rgb[i] = clampMax(inp.value);
      writeRgb(rgb);
    };
    inp.addEventListener("input", onInput);
    inp.addEventListener("change", onInput);
  });

  // 全局 Ctrl/Command + 左键复位：按后端声明的 default 写回分通道与对应全局/主标量。
  // 不依赖节点类型或私有字段，任何复用本控件的节点自动生效。
  function resetDefault() {
    const specs = node?.constructor?.__hxdResetSpecs || node?.__hxdResetSpecs || {};
    const names = [...new Set([...widgetNames, globalName, prefix].filter(Boolean))];
    let changed = false;
    for (const name of names) {
      const spec = specs[name];
      if (!spec || !spec.hasDefault || spec.default === undefined) continue;
      const w = findWidget(node, name);
      if (!w) continue;
      setWidgetValue(w, node, spec.default);
      changed = true;
    }
    if (!changed) return false;
    sync();
    try { node?.setDirtyCanvas?.(true, true); } catch (_) {}
    try { onReset?.(); } catch (_) {}
    return true;
  }
  const onDomReset = (ev) => {
    if (resetDefault()) ev.preventDefault();
  };
  root.setAttribute?.(DOM_RESET_ATTR, "");
  root.addEventListener(DOM_RESET_EVENT, onDomReset);

  const dispose = () => {
    disc.removeEventListener("pointerdown", onDown);
    disc.removeEventListener("pointermove", onMove);
    disc.removeEventListener("pointerup", onUp);
    disc.removeEventListener("pointercancel", onUp);
    valSlider.removeEventListener("input", onVal);
    root.removeEventListener(DOM_RESET_EVENT, onDomReset);
  };

  sync();
  return { root, widgetNames, sync, resetDefault, dispose };
}
