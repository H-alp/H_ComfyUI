// 直方图共享工具：从 RGBA 统计分箱 + 在 canvas 上绘制 RGB 叠加曲线。
// 供直方图分析节点与曲线调色节点背景复用；纯函数可离线 node 测试。
export const HIST_BINS = 128;
export const SAMPLE_EDGE = 256;

const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
};

/** 从 RGBA 字节统计每通道直方图与最大分箱值。 */
export function histogramFromRgba(rgba, bins = HIST_BINS) {
  const n = Math.max(2, Math.round(bins));
  const out = { r: new Float64Array(n), g: new Float64Array(n), b: new Float64Array(n), y: new Float64Array(n), peak: 0 };
  if (!rgba || rgba.length < 4) return out;
  const scale = n / 256;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    out.r[Math.min(n - 1, (r * scale) | 0)] += 1;
    out.g[Math.min(n - 1, (g * scale) | 0)] += 1;
    out.b[Math.min(n - 1, (b * scale) | 0)] += 1;
    // Y = Rec.709 亮度，与后端 h_histogram_analysis.py::luma(img,"rec709") 同一公式。
    // 缺这一路时前端预览数据没有 y，切到 Y 通道就画不出曲线。
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    out.y[Math.min(n - 1, (lum * scale) | 0)] += 1;
  }
  for (const ch of ["r", "g", "b"]) {
    for (const v of out[ch]) if (v > out.peak) out.peak = v;
  }
  return out;
}

/** 读图到小尺寸 RGBA（同源 /view 图，不跨域）。 */
export function readPixels(img, edge = SAMPLE_EDGE) {
  const scale = Math.min(1, edge / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.width * scale));
  c.height = Math.max(1, Math.round(img.height * scale));
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, c.width, c.height);
  try { return ctx.getImageData(0, 0, c.width, c.height).data; }
  catch (err) { console.error("[HXD.Histogram] 像素读取失败", err); return null; }
}

/** 从 URL 异步加载图并统计直方图，返回 Promise<{r,g,b,peak}|null>。 */
export function histogramFromUrl(url, bins = HIST_BINS) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const rgba = readPixels(img);
      resolve(rgba ? histogramFromRgba(rgba, bins) : null);
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/**
 * 从 URL 加载图并读回 RGBA + 尺寸，返回 Promise<{rgba:Uint8ClampedArray,width,height}|null>。
 * 供波形/矢量节点未执行时从输入图真实渲染节点内画布（与直方图被动预览同构）。
 */
export function pixelsFromUrl(url, edge = SAMPLE_EDGE) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const scale = Math.min(1, edge / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return resolve(null);
      ctx.drawImage(img, 0, 0, w, h);
      try {
        resolve({ rgba: ctx.getImageData(0, 0, w, h).data, width: w, height: h });
      } catch (err) {
        console.error("[HXD.Histogram] 像素读取失败", err);
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/**
 * 在 2D 画布上绘制 RGB 叠加直方图。
 * @param {CanvasRenderingContext2D} ctx 画布
 * @param {{r:number[],g:number[],b:number[],peak:number}} data 直方图
 * @param {{x:number,y:number,w:number,h:number}} box 绘制区域
 * @param {string[]} [channels] 要绘制的通道（默认全部叠加）
 */
export function drawHistogram(ctx, data, box, channels = ["r", "g", "b"]) {
  if (!ctx || !data?.peak || !box) return;
  const colors = { r: "#ff6060", g: "#60d66f", b: "#609dff", y: "#ffffff" };
  const fill = { r: "rgba(255,96,96,.30)", g: "rgba(96,214,111,.30)", b: "rgba(96,157,255,.30)", y: "rgba(255,255,255,.22)" };
  // 单通道（尤其 Y）不能拿 RGB 叠加的 peak 归一化，否则亮度曲线被压成贴底细线。
  const single = channels.length === 1;
  let singlePeak = 0;
  if (single) {
    const only = data[channels[0]] || [];
    for (const v of only) if (v > singlePeak) singlePeak = v;
  }
  const normPeak = single ? (singlePeak || 1) : data.peak;
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  for (const ch of channels) {
    const bins = data[ch];
    if (!bins?.length) continue;
    ctx.beginPath();
    ctx.moveTo(box.x, box.y + box.h);
    for (let i = 0; i < bins.length; i++) {
      const x = box.x + (i / (bins.length - 1)) * box.w;
      const up = (Math.max(0, bins[i]) / normPeak) * box.h * 0.92;
      ctx.lineTo(x, box.y + box.h - up);
    }
    ctx.lineTo(box.x + box.w, box.y + box.h);
    ctx.closePath();
    ctx.fillStyle = fill[ch] || "rgba(255,255,255,.22)";
    ctx.fill();
    ctx.strokeStyle = colors[ch] || "#fff";
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.restore();
}

/** 归一化直方图数据（后端 JSON 的 r/g/b 为数组）→ 供 drawHistogram 用。 */
export function normalizeHistogram(json) {
  if (!json || typeof json !== "object") return null;
  const r = Array.isArray(json.r) ? json.r : null;
  const g = Array.isArray(json.g) ? json.g : null;
  const b = Array.isArray(json.b) ? json.b : null;
  if (!r || !g || !b) return null;
  return { r, g, b, y: Array.isArray(json.y) ? json.y : null, peak: Number(json.peak) || 1 };
}
