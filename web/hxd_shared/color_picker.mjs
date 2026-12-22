// HXD 通用取色工具 —— 抽自「按比例缩放图像 V2」background_color 色块机制。
// 任何需要「点色块 → 原生色轮 → 实时回填」的扩展都复用这里，不再各写一套。
// .mjs 为 import-only：ComfyUI 只自动加载 WEB_DIRECTORY 下的 .js，不会误注册扩展。

// 只接受 #RRGGBB；3 位缩写补 6 位便于色轮回填；非法值回退到 fallback。
export function normalizeHex(value, fallback = "#000000") {
  let v = String(value ?? "").trim();
  if (/^#[0-9a-f]{3}$/i.test(v)) {
    v = "#" + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
  }
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback;
}

// 屏幕吸色拿到的 #RRGGBB → Rec.709 灰度浮点 0-1，供 focus 这类标量浮点 widget 使用。
// 灰度深度图 R=G=B，此时结果即像素深度值；彩色画面则取感知亮度。非法色回退到 fallback。
export function hexToLumaFloat(value, fallback = 0) {
  const hex = normalizeHex(value, null);
  if (!hex) return fallback;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// 经典 canvas 的 pointer 是 POJO（原生事件在 .event 上），Vue 直接给原生事件。
export function screenPoint(source) {
  const ev = source?.event || source;
  if (Number.isFinite(ev?.clientX) && Number.isFinite(ev?.clientY)) {
    return { x: ev.clientX, y: ev.clientY };
  }
  return null;
}

// 全局复用的隐藏 <input type="color">。必须留在视口内（left:0/top:0），
// 放 left:-9999px 浏览器不会弹原生面板；点色块时再把 left/top 挪到鼠标处。
let colorInput = null;
function ensureColorInput() {
  if (colorInput?.isConnected) return colorInput;
  const input = document.createElement("input");
  input.type = "color";
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  input.style.cssText =
    "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-999;";
  document.body.appendChild(input);
  colorInput = input;
  return input;
}

/**
 * 弹出原生色轮：定位到点击处、rAF 后 click（同帧同步 click 会被手势状态拦截），
 * oninput/onchange 实时回填。onPick 用属性覆盖式赋值，多次点击不叠加监听器。
 * @param {object} opts
 * @param {string} opts.current   当前色值（#RRGGBB 或 #RGB）
 * @param {*}      opts.pointer   触发事件 / POJO（取 clientX/clientY 定位）
 * @param {string} opts.fallback  非法当前色时的回退色
 * @param {(hex:string)=>void} opts.onPick  选色回调（实时）
 * @param {(e:Error)=>void}  [opts.onError] 打开失败回调
 */
export function openColorPicker({ current, pointer, fallback = "#000000", onPick, onError } = {}) {
  const input = ensureColorInput();
  input.value = normalizeHex(current, fallback);
  const pt = screenPoint(pointer);
  if (pt) {
    input.style.left = pt.x + "px";
    input.style.top = pt.y + "px";
  }
  const apply = (event) => {
    const hex = normalizeHex(event?.currentTarget?.value ?? input.value, null);
    if (hex) onPick?.(hex);
  };
  input.oninput = apply;
  input.onchange = apply;
  requestAnimationFrame(() => {
    try {
      input.click();
    } catch (e) {
      onError?.(e);
    }
  });
}

/**
 * 屏幕吸色（EyeDropper）：需用户手势 + 安全上下文（localhost/https）。
 * 按 ESC 取消会 reject AbortError，静默处理；不支持时走 onUnsupported。
 * @param {(hex:string)=>void} onPick
 * @param {(e:Error)=>void} [onError]
 * @param {()=>void} [onUnsupported]
 */
export async function pickScreenColor(onPick, onError, onUnsupported) {
  const Eye = window.EyeDropper;
  if (typeof Eye !== "function") {
    onUnsupported?.();
    return;
  }
  try {
    const result = await new Eye().open();
    if (result?.sRGBHex) onPick?.(normalizeHex(result.sRGBHex));
  } catch (e) {
    if (e?.name !== "AbortError") onError?.(e);
  }
}
