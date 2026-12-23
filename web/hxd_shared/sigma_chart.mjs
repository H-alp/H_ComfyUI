// HXD sigma 调度折线图：与后端 nodes/sigma_resample.py 同公式，纯函数可离线测试。
// 横轴为归一化序列位置 i/(N-1)，纵轴为 sigma 值；官方输入与重采样输出叠加对比并标注点值。
// .mjs 为 import-only（ComfyUI 只自动加载 .js，不会误注册扩展）。

const EPS = 1e-9;

/** 解析逗号/空白分隔的 sigma 文本；至少 2 个数值。 */
export function parseSigmas(text) {
  const found = String(text || "").match(/[-+]?(?:\d*\.*\d+)/g) || [];
  const vals = found.map(Number).filter(Number.isFinite);
  if (vals.length < 2) return [];
  return vals;
}

/** 官方 sigma 序列对应的步数（值个数 - 1）；输入无效返回 0。 */
export function stepsFromSigmas(text) {
  const vals = parseSigmas(text);
  return vals.length >= 2 ? vals.length - 1 : 0;
}

/** 夹到 [0,1] 并强制单调不增，与后端 _monotonic 一致。 */
export function monotonic(vals) {
  const out = [];
  let prev = Infinity;
  for (const raw of vals) {
    let v = Math.min(1, Math.max(0, Number(raw) || 0));
    v = Math.min(v, prev);
    out.push(v);
    prev = v;
  }
  return out;
}

/** 折线插值求值。 */
export function linearEval(x, y, xq) {
  return xq.map((xv) => {
    if (xv <= x[0]) return y[0];
    if (xv >= x[x.length - 1]) return y[y.length - 1];
    let j = 0;
    while (j + 1 < x.length - 1 && x[j + 1] < xv) j++;
    const t = (xv - x[j]) / Math.max(EPS, x[j + 1] - x[j]);
    return y[j] + t * (y[j + 1] - y[j]);
  });
}

/** Fritsch-Carlson 保形三次导数，与后端 _pchip_derivatives 逐行对应。 */
export function pchipDerivatives(x, y) {
  const n = x.length;
  const h = [];
  const d = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(x[i + 1] - x[i]);
    d.push((y[i + 1] - y[i]) / h[i]);
  }
  const m = new Array(n).fill(0);
  m[0] = d[0];
  if (n > 2) {
    m[0] = ((2 * h[0] + h[1]) * d[0] - h[0] * d[1]) / (h[0] + h[1]);
    if (m[0] * d[0] <= 0) m[0] = 0;
    else if (Math.abs(d[0]) > 3 * Math.abs(d[1]) && d[0] * d[1] > 0) m[0] = 3 * d[0];
  }
  m[n - 1] = d[n - 2];
  if (n > 2) {
    m[n - 1] = ((2 * h[n - 2] + h[n - 3]) * d[n - 2] - h[n - 2] * d[n - 3]) / (h[n - 2] + h[n - 3]);
    if (m[n - 1] * d[n - 2] <= 0) m[n - 1] = 0;
    else if (Math.abs(d[n - 2]) > 3 * Math.abs(d[n - 3]) && d[n - 2] * d[n - 3] > 0) m[n - 1] = 3 * d[n - 2];
  }
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] > 0) {
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    } else {
      m[i] = 0;
    }
  }
  return m;
}

/** 保形三次 Hermite 求值。 */
export function pchipEval(x, y, m, xq) {
  const n = x.length;
  return xq.map((xv) => {
    if (xv <= x[0]) return y[0];
    if (xv >= x[n - 1]) return y[n - 1];
    let j = 0;
    while (j + 1 < n - 1 && x[j + 1] < xv) j++;
    const h = x[j + 1] - x[j];
    const t = (xv - x[j]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    return h00 * y[j] + h10 * h * m[j] + h01 * y[j + 1] + h11 * h * m[j + 1];
  });
}

/** Karras 幂律曲线，只用首尾值。 */
export function karrasEval(count, sigmaMax, sigmaMin, rho) {
  const r = Math.max(0.1, Number(rho) || 7.0);
  const a = Math.pow(Math.max(0, sigmaMax), 1 / r);
  const b = Math.pow(Math.max(0, sigmaMin), 1 / r);
  const out = [];
  for (let i = 0; i < count; i++) out.push(Math.pow(a + (b - a) * i / (count - 1), r));
  return out;
}

/** 解析手工点集（JSON 数组或逗号文本）；空返回空数组。 */
export function parseManualPoints(text) {
  if (!text || !String(text).trim()) return [];
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data)) {
      return data.map((p) => (Array.isArray(p) ? p[1] : p))
        .filter((x) => typeof x === "number" && Number.isFinite(x));
    }
  } catch (_) {}
  return parseSigmas(text);
}

/**
 * 按给定模式把官方 sigma 文本重采样为 targetSteps + 1 个值；
 * manual 模式直接采用手工点集。失败返回空数组，不阻断前端绘制。
 */
export function resampleSigmas(text, targetSteps, mode = "pchip", rho = 7.0, manualPoints = "") {
  const src = monotonic(parseSigmas(text));
  if (src.length < 2 || src[0] - src[src.length - 1] <= EPS) return [];
  let out;
  if (mode === "manual") {
    const pts = monotonic(parseManualPoints(manualPoints));
    if (pts.length < 2) return src;
    out = pts;
  } else {
    const steps = Number(targetSteps) > 0 ? Math.round(Number(targetSteps)) : src.length - 1;
    const count = Math.max(2, steps + 1);
    if (mode === "karras") {
      out = karrasEval(count, src[0], src[src.length - 1], rho);
    } else {
      const n = src.length;
      const x = src.map((_, i) => i / (n - 1));
      const xq = Array.from({ length: count }, (_, j) => j / (count - 1));
      out = mode === "pchip"
        ? pchipEval(x, src, pchipDerivatives(x, src), xq)
        : linearEval(x, src, xq);
    }
  }
  out[0] = src[0];
  out[out.length - 1] = src[src.length - 1];
  for (let i = 1; i < out.length; i++) if (out[i] > out[i - 1]) out[i] = out[i - 1];
  return out;
}

/** 在等距 x 网格上用 PCHIP 密采样，画出带张力的平滑曲线（不改变点集本身）。 */
export function pchipCurve(vals, subdiv = 6) {
  const n = vals?.length || 0;
  if (n < 2) return (vals || []).slice();
  const x = vals.map((_, i) => i / (n - 1));
  const m = pchipDerivatives(x, vals);
  const count = (n - 1) * subdiv + 1;
  return pchipEval(x, vals, m, Array.from({ length: count }, (_, i) => i / (count - 1)));
}

/** 在第 j 步位置插入新点，σ 取原曲线在该处的平滑插值，使加点不破坏原有走势。 */
export function insertPointAt(vals, j) {
  const n = vals?.length || 0;
  if (n < 2) return (vals || []).slice();
  const idx = Math.max(1, Math.min(n - 1, Math.round(j)));
  const x = vals.map((_, i) => i / (n - 1));
  const v = pchipEval(x, vals, pchipDerivatives(x, vals), [idx / n])[0];
  const out = vals.slice();
  out.splice(idx, 0, v);
  return out;
}

/**
 * 拖动点到 targetV；tension=true 时邻近内部点按高斯距离权重轻微跟随（首尾锁定、整体单调）。
 */
export function applyTensionDrag(vals, index, targetV, tension = false) {
  const n = vals?.length || 0;
  const out = (vals || []).slice();
  if (index <= 0 || index >= n - 1) return out;
  const old = out[index];
  const next = Math.min(out[index - 1], Math.max(out[index + 1], Number(targetV) || 0));
  const delta = next - old;
  out[index] = next;
  if (tension && Math.abs(delta) > EPS) {
    const spread = 1.8;
    const strength = 0.35;
    for (let i = 1; i < n - 1; i++) {
      if (i === index) continue;
      const w = Math.exp(-Math.pow((i - index) / spread, 2)) * strength;
      out[i] = Math.min(1, Math.max(0, out[i] + delta * w));
    }
    out[0] = vals[0];
    for (let i = 1; i < n - 1; i++) if (out[i] > out[i - 1]) out[i] = out[i - 1];
    out[n - 1] = Math.min(vals[n - 1], out[n - 2]);
    if (out[index] < next - EPS) {
      for (let i = index - 1; i >= 1; i--) {
        if (out[i] < next) out[i] = next;
        else break;
      }
      out[index] = next;
    }
  }
  return out;
}

/**
 * 拖动第 index 个点到 (targetX, targetV)：x 夹在左右邻点之间（不能越过，首尾锁定），
 * v 走 applyTensionDrag 保持单调；其余点的 x 完全不动。
 */
export function movePointInLayout(layout, index, targetX, targetV, tension = false) {
  const n = layout?.length || 0;
  if (index <= 0 || index >= n - 1) return (layout || []).slice();
  const gap = 1e-3;
  const lo = Math.min(layout[index - 1].x + gap, layout[index].x);
  const hi = Math.max(layout[index + 1].x - gap, layout[index].x);
  const nx = Math.min(hi, Math.max(lo, Number(targetX) || 0));
  const vals = applyTensionDrag(layout.map((p) => p.v), index, targetV, tension);
  return layout.map((p, i) => ({ x: i === index ? nx : p.x, v: vals[i] }));
}

/** 把手工点集解析为带横向位置的布局 [{x,v}]；兼容 [[x,v],...] / 一维数组 / 逗号文本。 */
export function parseManualLayout(text) {
  const vals = parseManualPoints(text);
  if (vals.length < 2) return [];
  let xs = null;
  try {
    const data = JSON.parse(String(text));
    if (Array.isArray(data) && data.length === vals.length
        && data.every((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])))) {
      xs = data.map((p) => Math.min(1, Math.max(0, Number(p[0]))));
    }
  } catch (_) {}
  if (!xs) xs = vals.map((_, i) => i / (vals.length - 1));
  const layout = vals.map((v, i) => ({ x: xs[i], v }));
  layout.sort((a, b) => a.x - b.x);
  layout[0].x = 0;
  layout[layout.length - 1].x = 1;
  return layout;
}

/** 序列化带横向位置的布局，随工作流保存。 */
export function serializeManualLayout(layout) {
  return JSON.stringify(layout.map((p) => [
    Math.round(p.x * 1e6) / 1e6,
    Math.round(p.v * 1e6) / 1e6,
  ]));
}

/** 按布局中非等距 x 做 PCHIP 密采样，画带张力的曲线（不改变点集本身）。 */
export function pchipCurveLayout(layout, subdiv = 6) {
  const pts = layout || [];
  const n = pts.length;
  if (n < 2) return pts.slice();
  const x = pts.map((p) => p.x);
  const y = pts.map((p) => p.v);
  const m = pchipDerivatives(x, y);
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    for (let s = 0; s < subdiv; s++) {
      const xv = x[i] + (x[i + 1] - x[i]) * s / subdiv;
      out.push({ x: xv, v: pchipEval(x, y, m, [xv])[0] });
    }
  }
  out.push(pts[n - 1]);
  return out;
}

/** 在布局中指定横向位置 xNorm 插入新点：σ 取 PCHIP 曲线值，已有点横向位置完全不动。 */
export function insertPointInLayout(layout, xNorm) {
  const pts = (layout || []).slice();
  if (pts.length < 2) return pts;
  const x = clampNumber(xNorm, pts[0].x + 1e-4, pts[pts.length - 1].x - 1e-4);
  let j = 1;
  while (j < pts.length - 1 && pts[j].x < x) j++;
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.v);
  const v = pchipEval(xs, ys, pchipDerivatives(xs, ys), [x])[0];
  pts.splice(j, 0, { x, v });
  return pts;
}

/** 官方曲线在归一化横向位置 x 处的 PCHIP 求值（首尾钉死）。 */
export function officialValueAt(x, src) {
  const official = monotonic(src || []);
  if (official.length < 2) return 0;
  const xs = official.map((_, i) => i / (official.length - 1));
  return pchipEval(xs, official, pchipDerivatives(xs, official), [x])[0];
}

/**
 * 把手工点集的 σ 值吸附回官方曲线，保留每个点的横向步位（x 不动）。
 * 首尾钉死并做单调投影。
 */
export function snapLayoutToOfficial(layout, src) {
  const pts = (layout || []).slice();
  const official = monotonic(src || []);
  if (pts.length < 2 || official.length < 2) return pts;
  const vals = pts.map((p) => officialValueAt(p.x, official));
  vals[0] = official[0];
  vals[vals.length - 1] = official[official.length - 1];
  for (let i = 1; i < vals.length; i++) if (vals[i] > vals[i - 1]) vals[i] = vals[i - 1];
  return pts.map((p, i) => ({ x: p.x, v: vals[i] }));
}

function clampNumber(v, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(v) || 0));
}

/** 点值标签：保留 3 位小数，首尾 1/0 简写，节省横向空间。 */
export function formatSigmaLabel(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "0";
  if (n >= 1 - 0.0005) return "1";
  if (n <= 0.0005) return "0";
  return n.toFixed(3);
}

/** 相邻 σ 差值标签：保留 3 位小数，省略前导 0（如 .022 / .415）。 */
export function formatDeltaLabel(d) {
  const n = Number(d);
  if (!Number.isFinite(n) || n <= 0) return ".000";
  return n.toFixed(3).replace(/^0(?=\.)/, "");
}

/**
 * 判定手工布局中的点是否为手工加入 / 改值（相对官方原始序列）。
 * 横向位置不在官方等分位上，或纵向值偏离对应官方值，均视为手工点；首尾锁定点不算。
 */
export function isManualPoint(p, src, index, total) {
  if (!p || !Array.isArray(src) || src.length < 2) return false;
  if (index === 0 || index === total - 1) return false;
  const n = src.length;
  const j = Math.min(n - 1, Math.max(0, Math.round((Number(p.x) || 0) * (n - 1))));
  if (Math.abs((Number(p.x) || 0) - j / (n - 1)) > 0.004) return true;
  return Math.abs((Number(p.v) || 0) - src[j]) > 0.0015;
}

/** 读取节点 widget 值并生成图表数据；供绘制与离线测试共用。 */
export function chartDataFromWidgets(getWidget) {
  const val = (name, fallback) => {
    const w = getWidget?.(name);
    return w ? w.value : fallback;
  };
  const raw = val("sigmas", "");
  const src = monotonic(parseSigmas(raw));
  const steps = Math.round(Number(val("target_steps", Math.max(1, src.length - 1))) || 0) || Math.max(1, src.length - 1);
  const mode = String(val("mode", "pchip") || "pchip");
  const rho = Number(val("karras_rho", 7.0)) || 7.0;
  const manualPoints = val("manual_points", "");
  let out = resampleSigmas(raw, steps, mode, rho, manualPoints);
  let layout;
  if (mode === "manual") {
    layout = parseManualLayout(manualPoints);
    if (layout.length >= 2) {
      const vals = monotonic(layout.map((p) => p.v));
      vals[0] = src[0];
      vals[vals.length - 1] = src[src.length - 1];
      layout = layout.map((p, i) => ({ x: p.x, v: vals[i] }));
      out = vals;
    } else {
      layout = out.map((v, i) => ({ x: i / Math.max(1, out.length - 1), v }));
    }
  } else {
    layout = out.map((v, i) => ({ x: i / Math.max(1, out.length - 1), v }));
  }
  return { src, out, mode, steps, layout };
}

const CSS = `
.hxd-sg{font:11px/1.3 system-ui,sans-serif;color:#d8d8d8;padding:4px 6px 6px;pointer-events:auto;}
.hxd-sg-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-bottom:3px;}
.hxd-sg-title{flex:1 0 100%;font-weight:600;color:#4aa8ff;}
.hxd-sg-legend{display:flex;gap:10px;margin-left:auto;font-size:10px;color:#b8c4d4;}
.hxd-sg-lg{display:inline-flex;align-items:center;gap:4px;}
.hxd-sg-dash{display:inline-block;width:12px;border-top:2px dashed #8d9db2;}
.hxd-sg-solid{display:inline-block;width:12px;border-top:2px solid #4aa8ff;}
.hxd-sg-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#ffd24a;}
.hxd-sg-btn{border:1px solid #0b8ce9;border-radius:3px;background:#253447;color:#d8e8ff;font:10px/1.4 system-ui,sans-serif;padding:1px 6px;cursor:pointer;}
.hxd-sg-btn:hover{background:#315172;}
.hxd-sg-btn.on{background:#1e6b3a;border-color:#39c46b;color:#e8ffef;}
.hxd-sg-canvas{display:block;width:100%;aspect-ratio:5/3;border:1px solid #0b8ce9;border-radius:3px;touch-action:none;background:#1b1d22;pointer-events:auto;}
`;

let cssInjected = false;
function ensureCSS() {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const s = document.createElement("style");
  s.id = "hxd-sigma-chart-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

/**
 * 构建 sigma 折线图 UI（不挂载 widget，由调用方按 DOMWidget 方式挂载）。
 * 监听 sigmas / target_steps / mode / karras_rho 四个 widget 的变更即时重绘。
 * @returns {{root:HTMLElement, sync:()=>void, getHeight:()=>number, onResize:(cb:Function)=>Function, dispose:()=>void}}
 */
export function createSigmaChart({ node } = {}) {
  ensureCSS();
  const root = document.createElement("div");
  root.className = "hxd-sg";
  const head = document.createElement("div");
  head.className = "hxd-sg-head";
  const title = document.createElement("span");
  title.className = "hxd-sg-title";
  title.textContent = "Sigma 调度折线";
  const btnTension = document.createElement("button");
  btnTension.className = "hxd-sg-btn";
  btnTension.type = "button";
  btnTension.textContent = "张力联动：关";
  const btnReset = document.createElement("button");
  btnReset.className = "hxd-sg-btn";
  btnReset.type = "button";
  btnReset.textContent = "复位";
  const btnLock = document.createElement("button");
  btnLock.className = "hxd-sg-btn";
  btnLock.type = "button";
  btnLock.textContent = "锁定官方线";
  const btnDelta = document.createElement("button");
  btnDelta.className = "hxd-sg-btn on";
  btnDelta.type = "button";
  btnDelta.textContent = "步长：开";
  const legend = document.createElement("div");
  legend.className = "hxd-sg-legend";
  legend.innerHTML = '<span class="hxd-sg-lg"><i class="hxd-sg-dash"></i>官方输入</span><span class="hxd-sg-lg"><i class="hxd-sg-solid"></i>重采样输出</span><span class="hxd-sg-lg hxd-sg-lg-manual"><i class="hxd-sg-dot"></i>手工点</span>';
  const legendManual = legend.querySelector?.(".hxd-sg-lg-manual");
  head.append(title, btnTension, btnReset, btnLock, btnDelta, legend);
  const canvas = document.createElement("canvas");
  canvas.className = "hxd-sg-canvas";
  canvas.width = 360;
  canvas.height = 216;
  root.append(head, canvas);

  const ctx = canvas.getContext("2d");
  let W = canvas.width;
  let H = canvas.height;
  const PAD_L = 30;
  const PAD_R = 12;
  const PAD_T = 18;
  const PAD_B = 40; // 底部留白用于相邻 σ 差值（步长）带
  const sxX = (x) => PAD_L + Math.min(1, Math.max(0, Number(x) || 0)) * (W - PAD_L - PAD_R);
  const sx = (i, count) => sxX(count > 1 ? i / (count - 1) : 0);
  const sy = (v) => H - PAD_B - Math.min(1, Math.max(0, Number(v) || 0)) * (H - PAD_T - PAD_B);

  const resizeCanvas = () => {
    const cw = Math.max(1, Math.round(canvas.clientWidth || W));
    const ch = Math.max(1, Math.round(canvas.clientHeight || H));
    if (!canvas.clientWidth) return false;
    if (canvas.width === cw && canvas.height === ch) return false;
    canvas.width = cw;
    canvas.height = ch;
    W = cw;
    H = ch;
    return true;
  };

  function draw() {
    resizeCanvas();
    if (!ctx) return;
    const data = chartDataFromWidgets((name) => node?.widgets?.find((w) => w.name === name));
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#1b1d22";
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = "rgba(255,255,255,.10)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const gx = PAD_L + (i / 4) * (W - PAD_L - PAD_R);
      const gy = PAD_T + (i / 4) * (H - PAD_T - PAD_B);
      ctx.beginPath(); ctx.moveTo(gx, PAD_T); ctx.lineTo(gx, H - PAD_B); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(PAD_L, gy); ctx.lineTo(W - PAD_R, gy); ctx.stroke();
    }
    ctx.fillStyle = "#8d9db2";
    ctx.font = "10px system-ui,sans-serif";
    ctx.textAlign = "right";
    ctx.fillText("1", PAD_L - 5, PAD_T + 4);
    ctx.fillText("0.5", PAD_L - 5, sy(0.5) + 3);
    ctx.fillText("0", PAD_L - 5, H - PAD_B + 3);

    const drawSeries = (pts, color, width, dash, dotR, filled, smooth = false, dotStyleAt = null) => {
      if (!pts || pts.length < 2) return;
      const line = smooth ? pchipCurveLayout(pts) : pts;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      line.forEach((p, i) => {
        const px = sxX(p.x);
        const py = sy(p.v);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      ctx.setLineDash([]);
      pts.forEach((p, i) => {
        const px = sxX(p.x);
        const py = sy(p.v);
        const style = dotStyleAt ? dotStyleAt(p, i) : null;
        const c = style?.color || color;
        const r = style?.dotR || dotR;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        if (filled) {
          ctx.fillStyle = c;
          ctx.fill();
          if (style?.color) { ctx.strokeStyle = "#1b1d22"; ctx.lineWidth = 1; ctx.stroke(); }
        } else { ctx.fillStyle = "#1b1d22"; ctx.fill(); ctx.strokeStyle = c; ctx.lineWidth = 1.2; ctx.stroke(); }
      });
      ctx.restore();
    };

    const manual = data.mode === "manual";
    const manualFlags = manual
      ? data.layout.map((p, i) => isManualPoint(p, data.src, i, data.layout.length))
      : [];
    const srcLayout = data.src.map((v, i) => ({ x: i / Math.max(1, data.src.length - 1), v }));
    drawSeries(srcLayout, "#8d9db2", 1.4, [4, 3], 3, false, manual);
    drawSeries(
      data.layout, "#4aa8ff", 2.2, null, 4, true, manual,
      manual ? (_, i) => manualFlags[i] ? { color: "#ffd24a", dotR: 5 } : null : null,
    );
    if (!data.out.length) {
      ctx.fillStyle = "#ff8a8a";
      ctx.font = "11px system-ui,sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("sigma 输入无效或首尾相同", W / 2, H / 2);
      return;
    }

    const placed = [];
    const labelSeries = (pts, color, above, colorAt = null) => {
      if (!pts) return;
      ctx.font = "10px system-ui,sans-serif";
      ctx.textAlign = "center";
      for (let i = 0; i < pts.length; i++) {
        const text = formatSigmaLabel(pts[i].v);
        const labelColor = colorAt ? colorAt(i) : color;
        const cx = sxX(pts[i].x);
        const py = sy(pts[i].v);
        let ly = above ? py - 9 : py + 15;
        if (ly < PAD_T + 9) ly = py + 15;
        if (ly > H - PAD_B - 2) ly = py - 9;
        const tw = ctx.measureText(text).width;
        const box = { x0: cx - tw / 2 - 2, x1: cx + tw / 2 + 2, y0: ly - 10, y1: ly + 2 };
        for (let guard = 0; guard < 4 && placed.some((p) => box.x0 < p.x1 && box.x1 > p.x0 && box.y0 < p.y1 && box.y1 > p.y0); guard++) {
          ly += above ? -11 : 11;
          box.y0 = ly - 10;
          box.y1 = ly + 2;
        }
        placed.push(box);
        ctx.fillStyle = labelColor;
        ctx.fillText(text, cx, ly);
      }
    };
    labelSeries(srcLayout, "#9aa7b8", true);
    labelSeries(data.layout, "#eef4ff", false, manual ? (i) => manualFlags[i] ? "#ffe08a" : "#eef4ff" : null);
    if (showDelta && data.layout.length >= 2) {
      const deltas = data.layout.slice(0, -1).map((p, i) => Math.max(0, p.v - data.layout[i + 1].v));
      const maxD = Math.max(...deltas);
      const maxIdx = deltas.indexOf(maxD);
      const bandY = H - PAD_B + 14;
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,.10)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(PAD_L, H - PAD_B + 2); ctx.lineTo(W - PAD_R, H - PAD_B + 2); ctx.stroke();
      ctx.fillStyle = "#8d9db2";
      ctx.font = "10px system-ui,sans-serif";
      ctx.textAlign = "right";
      ctx.fillText("Δ", PAD_L - 5, bandY + 3);
      ctx.font = "9px system-ui,sans-serif";
      ctx.textAlign = "center";
      const deltaBoxes = [];
      const drawDelta = (i) => {
        const midX = (sxX(data.layout[i].x) + sxX(data.layout[i + 1].x)) / 2;
        const text = formatDeltaLabel(deltas[i]);
        const tw = ctx.measureText(text).width;
        const box = { x0: midX - tw / 2 - 1, x1: midX + tw / 2 + 1 };
        if (deltaBoxes.some((b) => box.x0 < b.x1 && box.x1 > b.x0)) return;
        deltaBoxes.push(box);
        const isMax = i === maxIdx && maxD > 0.02;
        const isManualSeg = manual && (manualFlags[i] || manualFlags[i + 1]);
        ctx.fillStyle = isMax ? "rgba(255,157,107,.14)" : "transparent";
        if (isMax) ctx.fillRect(box.x0 - 2, bandY - 9, box.x1 - box.x0 + 4, 12);
        ctx.fillStyle = isMax ? "#ff9d6b" : isManualSeg ? "#ffe08a" : "#7fb3d9";
        ctx.fillText(text, midX, bandY);
      };
      drawDelta(maxIdx);
      for (let i = 0; i < deltas.length; i++) if (i !== maxIdx) drawDelta(i);
      ctx.restore();
    }
    if (manual && cursor && cursor.x >= PAD_L && cursor.x <= W - PAD_R
        && cursor.y >= PAD_T && cursor.y <= H - PAD_B) {
      ctx.save();
      ctx.strokeStyle = "rgba(74,168,255,.6)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cursor.x, PAD_T);
      ctx.lineTo(cursor.x, H - PAD_B);
      ctx.moveTo(PAD_L, cursor.y);
      ctx.lineTo(W - PAD_R, cursor.y);
      ctx.stroke();
      ctx.restore();
    }
    const n = data.out.length;
    title.textContent = manual
      ? `Sigma 手工 · ${n - 1} 步（${lockOfficial ? "锁定官方线" : "自由拖动"} / 点击加点 / 按住点拖动 / 右键删点）`
      : `Sigma 调度折线 · 官方 ${Math.max(1, data.src.length - 1)} 点 → ${data.steps} 步 ${data.mode}`;
    btnTension.style.display = manual && !lockOfficial ? "inline-flex" : "none";
    btnReset.style.display = manual ? "inline-flex" : "none";
    btnLock.style.display = manual ? "inline-flex" : "none";
    btnLock.textContent = lockOfficial ? "自由拖动" : "锁定官方线";
    btnLock.classList?.toggle("on", lockOfficial);
    if (legendManual) legendManual.style.display = manual ? "inline-flex" : "none";
    btnTension.classList?.toggle("on", tensionLink);
    btnTension.textContent = `张力联动：${tensionLink ? "开" : "关"}`;
    canvas.style.cursor = manual
      ? (dragMoved ? "grabbing" : hoverIndex > 0 && hoverIndex < n - 1 ? "grab" : "crosshair")
      : "default";
  }

  const getWidget = (name) => node?.widgets?.find((q) => q.name === name);
  const getVal = (name, fallback) => {
    const w = getWidget(name);
    return w ? w.value : fallback;
  };
  const currentData = () => chartDataFromWidgets(getWidget);
  const writeManualLayout = (layout) => {
    const w = getWidget("manual_points");
    if (!w) return;
    const json = serializeManualLayout(layout);
    if (w.value === json) return;
    if (typeof w.setValue === "function") {
      const canvasEl = globalThis.app?.canvas || undefined;
      w.setValue(json, canvasEl ? { node, canvas: canvasEl } : { node });
      return;
    }
    w.value = json;
    w.callback?.(json);
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const pxToT = (px) => clamp((px - PAD_L) / Math.max(1, W - PAD_L - PAD_R), 0, 1);
  const pyToV = (py) => clamp(1 - (py - PAD_T) / Math.max(1, H - PAD_T - PAD_B), 0, 1);
  const localPoint = (e) => {
    const r = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * (W / (r.width || 1)),
      y: (e.clientY - r.top) * (H / (r.height || 1)),
    };
  };
  const hitPoint = (layout, px, py) => {
    let best = -1;
    let bestD = 7;
    for (let i = 0; i < layout.length; i++) {
      const d = Math.hypot(sxX(layout[i].x) - px, sy(layout[i].v) - py);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };

  let dragIndex = -1;
  let dragMoved = false;
  let dragOrigin = { x: 0, y: 0 };
  let hoverIndex = -1;
  let cursor = null;
  let tensionLink = false;
  let lockOfficial = false;
  let showDelta = true;
  const onPointerDown = (e) => {
    if (currentData().mode !== "manual" || e.button === 2) return;
    const { x, y } = localPoint(e);
    cursor = { x, y };
    const layout = currentData().layout.slice();
    if (layout.length < 2) return;
    e.preventDefault();
    e.stopPropagation?.();
    const hit = hitPoint(layout, x, y);
    if (hit >= 0) {
      if (hit === 0 || hit === layout.length - 1) return;
      dragIndex = hit;
      dragMoved = false;
      dragOrigin = { x, y };
      try { canvas.setPointerCapture?.(e.pointerId); } catch (_) {}
      draw();
      return;
    }
    if (x < PAD_L || x > W - PAD_R || y < PAD_T || y > H - PAD_B) return;
    const inserted = insertPointInLayout(layout, pxToT(x));
    writeManualLayout(lockOfficial ? snapLayoutToOfficial(inserted, currentData().src) : inserted);
    draw();
  };
  const onPointerMove = (e) => {
    if (currentData().mode !== "manual") return;
    const { x, y } = localPoint(e);
    cursor = { x, y };
    if (dragIndex < 0) {
      hoverIndex = hitPoint(currentData().layout, x, y);
      draw();
      return;
    }
    if (!dragMoved && Math.hypot(x - dragOrigin.x, y - dragOrigin.y) < 3) return;
    e.preventDefault();
    dragMoved = true;
    const layout = currentData().layout.slice();
    if (dragIndex <= 0 || dragIndex >= layout.length - 1) { dragIndex = -1; dragMoved = false; return; }
    const data = currentData();
    const nx = pxToT(x);
    const nv = lockOfficial ? officialValueAt(nx, data.src) : pyToV(y);
    const moved = movePointInLayout(layout, dragIndex, nx, nv, !lockOfficial && tensionLink);
    writeManualLayout(lockOfficial ? snapLayoutToOfficial(moved, data.src) : moved);
  };
  const onPointerUp = (e) => {
    if (dragIndex >= 0) {
      dragIndex = -1;
      dragMoved = false;
      canvas.releasePointerCapture?.(e.pointerId);
    }
    draw();
  };
  const onPointerLeave = () => {
    if (dragIndex >= 0) return;
    cursor = null;
    hoverIndex = -1;
    draw();
  };
  const onContextMenu = (e) => {
    if (currentData().mode !== "manual") return;
    e.preventDefault();
    e.stopPropagation?.();
    const { x, y } = localPoint(e);
    const layout = currentData().layout.slice();
    const hit = hitPoint(layout, x, y);
    if (hit <= 0 || hit >= layout.length - 1) return;
    layout.splice(hit, 1);
    writeManualLayout(layout);
  };
  const onReset = () => {
    const src = currentData().src;
    if (src.length >= 2) {
      writeManualLayout(src.map((v, i) => ({ x: i / (src.length - 1), v })));
    }
  };
  const onLockToggle = () => {
    if (currentData().mode !== "manual") return;
    lockOfficial = !lockOfficial;
    if (lockOfficial) {
      const data = currentData();
      if (data.layout.length >= 2) {
        writeManualLayout(snapLayoutToOfficial(data.layout, data.src));
      }
    }
    draw();
  };
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("contextmenu", onContextMenu);
  const onTensionToggle = () => {
    if (currentData().mode !== "manual") return;
    tensionLink = !tensionLink;
    draw();
  };
  const onDeltaToggle = () => {
    showDelta = !showDelta;
    btnDelta.textContent = showDelta ? "步长：开" : "步长：关";
    btnDelta.classList?.toggle("on", showDelta);
    draw();
  };
  btnTension.addEventListener("click", onTensionToggle);
  btnReset.addEventListener("click", onReset);
  btnLock.addEventListener("click", onLockToggle);
  btnDelta.addEventListener("click", onDeltaToggle);

  const syncStepsFromSigmas = () => {
    const n = stepsFromSigmas(getVal("sigmas", ""));
    const w = getWidget("target_steps");
    if (!w || n < 1 || Math.round(Number(w.value)) === n) return;
    if (typeof w.setValue === "function") {
      const canvasEl = globalThis.app?.canvas || undefined;
      w.setValue(n, canvasEl ? { node, canvas: canvasEl } : { node });
      return;
    }
    w.value = n;
    w.callback?.(n);
  };

  const watchNames = ["sigmas", "target_steps", "mode", "karras_rho", "manual_points"];
  const wrapped = [];
  for (const name of watchNames) {
    const w = getWidget(name);
    if (!w) continue;
    const prev = w.callback;
    w.callback = function (...args) {
      const r = typeof prev === "function" ? prev.apply(this, args) : undefined;
      if (name === "sigmas") syncStepsFromSigmas();
      if (name === "mode") {
        const next = String(args[0] ?? w.value ?? "pchip");
        if (next === "manual" && !getVal("manual_points", "")) {
          const src = monotonic(parseSigmas(getVal("sigmas", "")));
          if (src.length > 1) {
            writeManualLayout(src.map((v, i) => ({ x: i / (src.length - 1), v })));
          }
        }
      }
      draw();
      return r;
    };
    wrapped.push({ w, prev });
  }

  const resizeListeners = new Set();
  const getHeight = () => Math.ceil(root.offsetHeight || 0);
  let ro = null;
  let lastHeight = 0;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      if (resizeCanvas()) draw();
      const rh = getHeight();
      if (rh > 0 && rh !== lastHeight) {
        lastHeight = rh;
        for (const cb of resizeListeners) { try { cb(rh); } catch (_) {} }
      }
    });
    ro.observe(root);
    ro.observe(canvas);
  }
  const onResize = (cb) => {
    if (typeof cb === "function") resizeListeners.add(cb);
    return () => resizeListeners.delete(cb);
  };
  const dispose = () => {
    for (const { w, prev } of wrapped) w.callback = prev;
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("pointercancel", onPointerUp);
    canvas.removeEventListener("pointerleave", onPointerLeave);
    canvas.removeEventListener("contextmenu", onContextMenu);
    btnTension.removeEventListener("click", onTensionToggle);
    btnReset.removeEventListener("click", onReset);
    btnLock.removeEventListener("click", onLockToggle);
    btnDelta.removeEventListener("click", onDeltaToggle);
    ro?.disconnect();
    resizeListeners.clear();
  };
  draw();
  return { root, sync: draw, syncSteps: syncStepsFromSigmas, getHeight, onResize, dispose };
}
