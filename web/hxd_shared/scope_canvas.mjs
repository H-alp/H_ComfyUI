// 示波器画布共享工具：解码后端回传的 base64 uint8 密度网格 → RGBA 像素，供节点内嵌 canvas 绘制。
// 纯函数，不依赖 DOM，可离线 node 测试。波形图/矢量图两个分析节点共用。
// 密度网格由后端 log 归一化到 0-255，这里按亮度映射到通道色，alpha 跟随密度。

/** base64 ASCII → Uint8Array（浏览器与 Node 都有 atob）。 */
export function decodeDensity(b64) {
  if (typeof b64 !== "string" || !b64) return null;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (_) { return null; }
}

/** Uint8 数组 → base64 ASCII（浏览器 btoa / Node Buffer 双环境）。 */
function encodeDensity(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  if (typeof btoa === "function") return btoa(bin);
  if (typeof Buffer !== "undefined") return Buffer.from(bin, "binary").toString("base64");
  return "";
}

/** log 归一化计数网格 → 0-255 uint8（与后端 _log_grid 同算法）。 */
function logGrid(counts, peak) {
  const out = new Uint8Array(counts.length);
  if (peak <= 0) return out;
  const k = 255.0 / Math.log1p(peak);
  for (let i = 0; i < counts.length; i++) out[i] = Math.round(Math.log1p(counts[i]) * k);
  return out;
}

/**
 * 从 RGBA 像素直接统计波形密度网格（与后端 waveform_data 同构），供节点内未执行时预览。
 * rgba 布局为行优先 [row0 全部像素, row1 ...] 每像素 4 字节；level 0=黑。
 * @returns {{cols:number,levels:number,r:string,g:string,b:string,r_peak:number,g_peak:number,b_peak:number,stats:object,pixels:number,clipped:number}}
 */
export function waveformFromRgba(rgba, width, height, cols = 256, levels = 128) {
  const c = Math.max(8, Math.min(512, Math.round(cols)));
  const n = Math.max(8, Math.min(256, Math.round(levels)));
  const w = Math.max(1, Math.round(width) || 0);
  const h = Math.max(1, Math.round(height) || 0);
  if (!rgba || rgba.length < w * h * 4) return null;
  const grids = { r: new Float64Array(c * n), g: new Float64Array(c * n), b: new Float64Array(c * n) };
  const stats = { r: [], g: [], b: [] };
  let clipped = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 波形横轴=画面列位置（x），与后端 xs=cols/w 一致；纵轴=亮度级。
      const col = Math.min(c - 1, Math.max(0, Math.floor((x * c) / w)));
      const off = (y * w + x) * 4;
      const r = rgba[off] / 255, g = rgba[off + 1] / 255, b = rgba[off + 2] / 255;
      for (const [ch, v] of [["r", r], ["g", g], ["b", b]]) {
        const lev = Math.min(n - 1, Math.max(0, Math.round(v * (n - 1))));
        grids[ch][col * n + lev] += 1;
        stats[ch].push(v);
        if (v <= 0 || v >= 1) clipped += 1;
      }
    }
  }
  const out = { cols: c, levels: n, stats: {}, pixels: w * h, clipped };
  for (const ch of ["r", "g", "b"]) {
    const grid = grids[ch];
    let peak = 0;
    for (const v of grid) if (v > peak) peak = v;
    const bytes = logGrid(grid, peak);
    out[ch] = encodeDensity(bytes);
    out[ch + "_peak"] = round(peak, 3);
    out.stats[ch] = describe(stats[ch]);
  }
  return out;
}

/**
 * 从 RGBA 像素直接统计 Rec.709 Cb/Cr 矢量密度网格（与后端 vectorscope_data 同构）。
 * 采样步长 step 控制预览采样密度，默认每隔 2 像素取一个（提速）。
 */
export function vectorscopeFromRgba(rgba, width, height, size = 256, step = 2) {
  const s = Math.max(64, Math.min(512, Math.round(size)));
  const w = Math.max(1, Math.round(width) || 0);
  const h = Math.max(1, Math.round(height) || 0);
  if (!rgba || rgba.length < w * h * 4) return null;
  const density = new Float64Array(s * s);
  const FULL_SCALE = 0.6, CIRCLE_SHARE = 0.92;
  const scale = (s / 2.0) * CIRCLE_SHARE / FULL_SCALE;
  let chromaMax = 0, skinSum = 0, skinN = 0, beyond = 0;
  const skinRad = (123 * Math.PI) / 180;
  const svx = Math.cos(skinRad) * FULL_SCALE, svy = Math.sin(skinRad) * FULL_SCALE;
  // 100% 靶标六边形（用于色域外占比），与后端 target_points 同顶点。
  const corners = cbcrCorners();
  const st = Math.max(1, Math.round(step));
  for (let y = 0; y < h; y += st) {
    for (let x = 0; x < w; x += st) {
      const off = (y * w + x) * 4;
      const r = rgba[off] / 255, g = rgba[off + 1] / 255, b = rgba[off + 2] / 255;
      const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const cb = (b - Y) / (2 * (1 - 0.0722));
      const cr = (r - Y) / (2 * (1 - 0.2126));
      const px = s / 2.0 + cb * scale - 0.5;
      const py = s / 2.0 - cr * scale - 0.5;
      const ix = Math.round(px), iy = Math.round(py);
      if (ix >= 0 && ix < s && iy >= 0 && iy < s) density[iy * s + ix] += 1;
      const chroma = Math.sqrt(cb * cb + cr * cr);
      if (chroma > chromaMax) chromaMax = chroma;
      const dot = (cb * svx + cr * svy) / (svx * svx + svy * svy);
      if (dot > 0.8 && chroma > 0.06) skinSum += 1;
      skinN += 1;
      if (outsideHex(cb, cr, corners)) beyond += 1;
    }
  }
  let peak = 0;
  for (const v of density) if (v > peak) peak = v;
  return {
    size: s,
    density: encodeDensity(logGrid(density, peak)),
    density_peak: round(peak, 3),
    pixels: skinN,
    beyond,
    skin: skinN ? round(skinSum / skinN, 4) : 0,
    max_chroma: round(chromaMax, 4),
    scale,
  };
}

const round = (v, d = 3) => {
  const p = Math.pow(10, d);
  return Math.round(v * p) / p;
};

function describe(values) {
  if (!values.length) return { min: 0, max: 0, mean: 0, std: 0, median: 0 };
  let min = Infinity, max = -Infinity, sum = 0;
  for (const v of values) { if (v < min) min = v; if (v > max) max = v; sum += v; }
  const mean = sum / values.length;
  let varSum = 0;
  for (const v of values) varSum += (v - mean) * (v - mean);
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    min: round(min, 4), max: round(max, 4), mean: round(mean, 4),
    std: round(Math.sqrt(varSum / values.length), 4), median: round(median, 4),
  };
}

const TARGET_RGB = [[1, 0, 0], [1, 0, 1], [0, 0, 1], [0, 1, 1], [0, 1, 0], [1, 1, 0]];
function cbcrCorners() {
  return TARGET_RGB.map(([r, g, b]) => {
    const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return [(b - Y) / (2 * (1 - 0.0722)), (r - Y) / (2 * (1 - 0.2126))];
  });
}
function outsideHex(cb, cr, corners) {
  let inside = true;
  for (let i = 0; i < corners.length; i++) {
    const [x0, y0] = corners[i];
    const [x1, y1] = corners[(i + 1) % corners.length];
    const side = (x1 - x0) * (cr - y0) - (y1 - y0) * (cb - x0);
    const centre = (x1 - x0) * (0 - y0) - (y1 - y0) * (0 - x0);
    if (side * centre < -1e-9) { inside = false; break; }
  }
  return !inside;
}

const WAVE_COLORS = {
  r: [255, 80, 80],
  g: [80, 220, 100],
  b: [90, 150, 255],
};

/**
 * 波形密度 → RGBA 像素 {width:cols, height:levels, data:Uint8ClampedArray}。
 * mode: "rgb" 三通道叠加；"r"/"g"/"b" 单通道。
 * 后端 grid 展平顺序为 col*levels+level，level 0=黑画在底部 → 画布 y 翻转。
 */
export function waveformPixels(data, mode = "rgb") {
  const cols = Math.max(1, Number(data?.cols) || 0);
  const levels = Math.max(1, Number(data?.levels) || 0);
  if (!cols || !levels) return null;
  const planes = {};
  for (const ch of ["r", "g", "b"]) {
    planes[ch] = decodeDensity(data[ch]);
    if (!planes[ch] || planes[ch].length < cols * levels) return null;
  }
  const out = new Uint8ClampedArray(cols * levels * 4);
  const show = mode === "r" || mode === "g" || mode === "b" ? [mode] : ["r", "g", "b"];
  for (let col = 0; col < cols; col++) {
    for (let lev = 0; lev < levels; lev++) {
      const src = col * levels + lev;
      const dst = ((levels - 1 - lev) * cols + col) * 4;
      let r = 0, g = 0, b = 0, a = 0;
      for (const ch of show) {
        const v = planes[ch][src];
        if (!v) continue;
        const c = WAVE_COLORS[ch];
        r = Math.max(r, c[0] * v / 255);
        g = Math.max(g, c[1] * v / 255);
        b = Math.max(b, c[2] * v / 255);
        a = Math.max(a, v);
      }
      out[dst] = r; out[dst + 1] = g; out[dst + 2] = b; out[dst + 3] = a;
    }
  }
  return { width: cols, height: levels, data: out };
}

/**
 * 矢量密度 → RGBA 像素 {width:size, height:size, data:Uint8ClampedArray}。
 * 后端 grid 展平顺序为 row*size+col，row 0=Cr 正画在顶部 → 画布 y 不翻转。
 */
export function vectorscopePixels(data) {
  const size = Math.max(1, Number(data?.size) || 0);
  if (!size) return null;
  const grid = decodeDensity(data?.density);
  if (!grid || grid.length < size * size) return null;
  const out = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const v = grid[i];
    const dst = i * 4;
    out[dst] = v * 0.55;
    out[dst + 1] = v;
    out[dst + 2] = v * 0.55;
    out[dst + 3] = v;
  }
  return { width: size, height: size, data: out };
}

/** 把像素块画到 2D 画布的指定区域（先离屏再拉伸，避免逐点 fillRect 卡顿）。 */
export function blitPixels(ctx, pixels, box) {
  if (!ctx || !pixels || !box) return;
  const off = document.createElement("canvas");
  off.width = pixels.width; off.height = pixels.height;
  const octx = off.getContext("2d");
  octx.putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, box.x, box.y, box.w, box.h);
  ctx.restore();
}

/** 波形 IRE 网格：0/25/50/75/100 横线 + 列分隔。 */
export function drawWaveGrid(ctx, box) {
  if (!ctx) return;
  ctx.save();
  ctx.strokeStyle = "rgba(255,255,255,.10)";
  ctx.lineWidth = 1;
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const y = box.y + box.h - f * box.h;
    ctx.beginPath(); ctx.moveTo(box.x, y); ctx.lineTo(box.x + box.w, y); ctx.stroke();
  }
  ctx.restore();
}

/** 矢量图靶标：圆、轴、肤色线、75%/100% 彩条方框。 */
export function drawScopeGraticule(ctx, box) {
  if (!ctx) return;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const scale = (box.h / 2) * 0.92 / 0.6;
  ctx.save();
  ctx.strokeStyle = "rgba(255,255,255,.13)";
  ctx.lineWidth = 1;
  for (const f of [0.25, 0.5, 0.75, 1]) {
    const r = f * (box.h / 2) * 0.92;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.beginPath(); ctx.moveTo(box.x, cy); ctx.lineTo(box.x + box.w, cy); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, box.y); ctx.lineTo(cx, box.y + box.h); ctx.stroke();
  // 肤色线 123°
  const rad = 123 * Math.PI / 180;
  const r = (box.h / 2) * 0.92;
  ctx.strokeStyle = "rgba(232,150,112,.85)";
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(rad) * r, cy - Math.sin(rad) * r); ctx.stroke();
  // 彩条靶标
  const targets = [
    [1, 0, 0], [1, 0, 1], [0, 0, 1], [0, 1, 1], [0, 1, 0], [1, 1, 0],
  ];
  const cbCr = targets.map(([rr, gg, bb]) => {
    const y = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
    return [(bb - y) / (2 * (1 - 0.0722)), (rr - y) / (2 * (1 - 0.2126))];
  });
  ctx.strokeStyle = "rgba(214,170,64,.75)";
  ctx.lineWidth = 1;
  for (const [cb, cr] of cbCr) {
    for (const level of [0.75, 1.0]) {
      const x = cx + cb * level * scale;
      const y = cy - cr * level * scale;
      if (level === 0.75) ctx.strokeRect(x - 3, y - 3, 6, 6);
      else { ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.stroke(); }
    }
  }
  ctx.restore();
}
