// HXD Outpaint Editor - Outpaint 节点的可视化扩边面板。
// 自包含：不依赖 Pixaroma 任何前端模块，也不新增后端路由。
// 图源：Outpaint.outpaint() 执行时经标准 ui payload 回传 hxd_crop_source（与 Crop 同款）。
// 写回：四边拖手柄 → pad_* 四个 INT + mode；比例快捷 → ratio/anchor/mode。
//       后端"比例"模式忽略 pad_*，"四边像素"模式才用——面板同步切换 mode 避免误解。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const CLASS_OUTPAINT = "Outpaint";
const RATIOS = ["1:1", "4:5", "5:4", "3:4", "4:3", "2:3", "3:2", "1:2", "2:1", "9:16", "16:9", "21:9"];
const SNAPS = [0, 8, 16, 32, 64];
const ANCHOR_H = [["left", "左"], ["centre", "中"], ["right", "右"]];
const ANCHOR_V = [["top", "上"], ["middle", "中"], ["bottom", "下"]];
const H_TO_V = { left: "top", centre: "middle", right: "bottom" };
const V_TO_H = { top: "left", middle: "centre", bottom: "right" };

/* ---------------- 通用工具 ---------------- */
function systemAccent() {
  try {
    const cs = getComputedStyle(document.documentElement);
    let v = (cs.getPropertyValue("--primary") || "").trim();
    if (v.startsWith("var(")) {
      const m = v.match(/var\(\s*(--[\w-]+)/);
      if (m) v = (cs.getPropertyValue(m[1]) || "").trim();
    }
    return /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : "#0b8ce9";
  } catch (_) { return "#0b8ce9"; }
}
function toast(text) {
  // 1.59 的 toast.add 接收对象，直接传字符串会弹出空白条。
  try { app.extensionManager?.toast?.add?.({ severity: "info", summary: text, life: 3000 }); } catch (_) {}
  console.log("[HXD Outpaint]", text);
}
// 1.59+ setValue 内部读 canvas.graph_mouse，必须带 canvas（既有约定）。
function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}
function viewURL(filename) {
  return `/view?filename=${encodeURIComponent(filename)}&subfolder=&type=temp&t=${Date.now()}`;
}

// 与 nodes/outpaint.py 的 _pads_for_ratio / _fit_pad 同算法（Python 权威）。
function roundHalfUp(x) { return Math.floor(x + 0.5); }
function padsForRatio(srcW, srcH, ratioText, anchor) {
  const parts = String(ratioText || "").split(":");
  if (parts.length !== 2) return [0, 0, 0, 0];
  const rw = Number(parts[0]), rh = Number(parts[1]);
  if (!isFinite(rw) || !isFinite(rh) || rw <= 0 || rh <= 0) return [0, 0, 0, 0];
  const target = rw / rh, cur = srcH ? srcW / srcH : 1;
  if (Math.abs(target - cur) < 1e-6) return [0, 0, 0, 0];
  if (target > cur) {
    const add = roundHalfUp(srcH * target) - srcW;
    if (add <= 0) return [0, 0, 0, 0];
    if (anchor === "left" || anchor === "top") return [0, 0, add, 0];
    if (anchor === "right" || anchor === "bottom") return [0, 0, 0, add];
    const half = Math.floor(add / 2);
    return [0, 0, half, add - half];
  }
  const add = roundHalfUp(srcW / target) - srcH;
  if (add <= 0) return [0, 0, 0, 0];
  if (anchor === "top" || anchor === "left") return [add, 0, 0, 0];
  if (anchor === "bottom" || anchor === "right") return [0, add, 0, 0];
  const half = Math.floor(add / 2);
  return [half, add - half, 0, 0];
}
function anchorAxis(ratioText, w, h) {
  const p = padsForRatio(w, h, ratioText, "centre");
  if (!p.some(Boolean)) return null;
  return p[2] || p[3] ? "h" : "v";
}
function remapAnchor(anchor, axis) {
  if (axis === "v") return H_TO_V[anchor] ?? (V_TO_H[anchor] ? anchor : "middle");
  if (axis === "h") return V_TO_H[anchor] ?? (H_TO_V[anchor] ? anchor : "centre");
  return anchor;
}
const clampPad = (v) => Math.max(0, Math.min(8192, Math.round(v || 0)));

/* ---------------- 样式 ---------------- */
const CSS = `
.hxd-op-ov{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10012;
  display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;}
.hxd-op-dlg{width:min(1120px,95vw);height:min(740px,92vh);background:#1e1e22;color:#e5e7eb;
  border:1px solid #3a3a42;border-radius:10px;display:flex;flex-direction:column;overflow:hidden;}
.hxd-op-bar{display:flex;align-items:center;gap:12px;padding:9px 14px;border-bottom:1px solid #33333b;}
.hxd-op-title{font-size:14px;font-weight:500;white-space:nowrap;}
.hxd-op-hint{flex:1;font-size:12px;color:#9ca3af;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-op-bar button,.hxd-op-side button,.hxd-op-side input{background:#2c2c34;color:#e5e7eb;
  border:1px solid #45454e;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;}
.hxd-op-bar button:hover,.hxd-op-side button:hover{background:#3a3a44;}
.hxd-op-x{padding:5px 9px!important;}
.hxd-op-msg{padding:6px 14px;font-size:12px;display:none;color:#fca5a5;}
.hxd-op-body{flex:1;display:flex;min-height:0;}
.hxd-op-stage{flex:1;position:relative;overflow:hidden;background:#111114;
  display:flex;align-items:center;justify-content:center;}
.hxd-op-stage canvas{max-width:100%;max-height:100%;cursor:crosshair;touch-action:none;}
.hxd-op-side{width:224px;border-left:1px solid #33333b;overflow:auto;background:#1a1a1e;padding:12px;}
.hxd-op-sec{margin-bottom:15px;}
.hxd-op-sec h4{margin:0 0 8px;font-size:11px;color:#8b8b95;text-transform:uppercase;letter-spacing:.06em;font-weight:500;}
.hxd-op-row{display:flex;align-items:center;gap:6px;margin-bottom:6px;}
.hxd-op-row label{width:48px;font-size:12px;color:#9ca3af;}
.hxd-op-row input[type=number]{flex:1;min-width:0;background:#24242a;color:#e5e7eb;
  border:1px solid #45454e;border-radius:5px;padding:5px 6px;font-size:12px;}
.hxd-op-row input[type=color]{width:44px;height:26px;padding:0;cursor:pointer;}
.hxd-op-pill{display:flex;flex-wrap:wrap;gap:4px;}
.hxd-op-pill button{padding:4px 7px;font-size:11px;flex:1;}
.hxd-op-pill button.on{border-color:var(--hxd-accent);color:var(--hxd-accent);
  background:color-mix(in srgb,var(--hxd-accent) 12%,transparent);}
.hxd-op-grid{display:grid;grid-template-columns:repeat(4,1fr);}
.hxd-op-grid button{min-width:0;padding:4px 2px;}
.hxd-op-grid.six{grid-template-columns:repeat(6,1fr);}
.hxd-op-note{font-size:10px;color:#7c7c86;line-height:1.5;margin-top:6px;}
.hxd-op-info{font-size:11px;color:#9ca3af;line-height:1.6;word-break:break-all;}
.hxd-op-foot{display:flex;align-items:center;gap:10px;padding:9px 14px;border-top:1px solid #33333b;
  font-size:12px;color:#9ca3af;}
.hxd-op-foot .sp{flex:1;}
.hxd-op-foot button{padding:6px 14px;}
.hxd-op-save{background:var(--hxd-accent)!important;color:#fff!important;border-color:var(--hxd-accent)!important;}
.hxd-op-file{display:none;}
`;
function injectCSS() {
  if (document.getElementById("hxd-outpaint-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-outpaint-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---------------- 面板 ---------------- */
let _editor = null;
function closeEditor() { if (_editor) { _editor.close(); _editor = null; } }

function openOutpaintEditor(node) {
  closeEditor();
  // ResizeObserver 句柄必须在本函数作用域声明：ES module 严格模式下，
  // 未声明变量赋值会抛 ReferenceError（含 catch 里的 resizeObs = null），
  // 冒泡到 Vue 节点错误边界会显示成"节点组件错误"。
  let resizeObs = null;
  const widgets = {};
  for (const w of node.widgets || []) widgets[w.name] = w;
  const need = ["mode", "color", "ratio", "anchor", "pad_top", "pad_bottom", "pad_left", "pad_right", "snap"];
  const missing = need.filter((n) => !widgets[n]);
  if (missing.length) { toast("节点缺少控件：" + missing.join(",")); return; }

  const accent = systemAccent();
  const overlay = document.createElement("div");
  overlay.className = "hxd-op-ov";
  overlay.style.setProperty("--hxd-accent", accent);
  overlay.innerHTML = `
    <div class="hxd-op-dlg" role="dialog" aria-label="HXD Outpaint Editor">
      <div class="hxd-op-bar">
        <span class="hxd-op-title">HXD 扩图面板</span>
        <span class="hxd-op-hint">拖原图四边的手柄扩边 · 比例快捷会按锚点自动算 padding</span>
        <button class="hxd-load">Load image</button>
        <button class="hxd-op-x" title="关闭">✕</button>
      </div>
      <div class="hxd-op-msg"></div>
      <div class="hxd-op-body">
        <div class="hxd-op-stage"><canvas></canvas></div>
        <div class="hxd-op-side">
          <div class="hxd-op-sec">
            <h4>四边像素</h4>
            <div class="hxd-op-row"><label>上 T</label><input type="number" data-p="t" min="0" max="8192"></div>
            <div class="hxd-op-row"><label>下 B</label><input type="number" data-p="b" min="0" max="8192"></div>
            <div class="hxd-op-row"><label>左 L</label><input type="number" data-p="l" min="0" max="8192"></div>
            <div class="hxd-op-row"><label>右 R</label><input type="number" data-p="r" min="0" max="8192"></div>
            <div class="hxd-op-note">改任一值自动切到「四边像素」模式</div>
          </div>
          <div class="hxd-op-sec">
            <h4>目标比例</h4>
            <div class="hxd-op-pill hxd-op-grid hxd-ratio-pills"></div>
          </div>
          <div class="hxd-op-sec">
            <h4>锚点（加边的方向）</h4>
            <div class="hxd-op-pill hxd-anchor-pills"></div>
          </div>
          <div class="hxd-op-sec">
            <h4>像素吸附</h4>
            <div class="hxd-op-pill hxd-op-grid five hxd-snap-pills"></div>
          </div>
          <div class="hxd-op-sec">
            <h4>填充色 / 视图</h4>
            <div class="hxd-op-row"><label>颜色</label><input type="color" class="hxd-color"></div>
            <div class="hxd-op-pill">
              <button class="hxd-zout">−</button><button class="hxd-fit">适应</button><button class="hxd-zin">+</button>
            </div>
          </div>
          <div class="hxd-op-sec">
            <h4>信息</h4><div class="hxd-op-info hxd-info"></div>
          </div>
        </div>
      </div>
      <div class="hxd-op-foot">
        <span class="hxd-src"></span><span class="sp"></span>
        <button class="hxd-cancel">取消</button>
        <button class="hxd-save hxd-op-save">应用扩图</button>
      </div>
      <input type="file" class="hxd-op-file" accept="image/*">
    </div>`;
  document.body.appendChild(overlay);
  const $ = (s) => overlay.querySelector(s);
  const canvas = $(".hxd-op-stage canvas"), ctx = canvas.getContext("2d");
  const elMsg = $(".hxd-op-msg"), elInfo = $(".hxd-info"), elSrc = $(".hxd-src");
  const colorInput = $(".hxd-color"), fileInput = $(".hxd-op-file");
  const inputs = {
    t: overlay.querySelector('[data-p="t"]'), b: overlay.querySelector('[data-p="b"]'),
    l: overlay.querySelector('[data-p="l"]'), r: overlay.querySelector('[data-p="r"]'),
  };
  const init = () => ({
    t: clampPad(widgets.pad_top.value), b: clampPad(widgets.pad_bottom.value),
    l: clampPad(widgets.pad_left.value), r: clampPad(widgets.pad_right.value),
  });
  const S = {
    img: null, iw: 0, ih: 0, local: false,
    ...init(), mode: widgets.mode.value === "四边像素" ? "side" : "ratio",
    ratio: String(widgets.ratio.value || "3:2"), anchor: String(widgets.anchor.value || "centre"),
    snap: Number(widgets.snap.value) || 0,
    color: /^#[0-9a-fA-F]{6}$/.test(String(widgets.color.value)) ? widgets.color.value : "#808080",
    zoom: 1, panX: 0, panY: 0, drag: null, panning: false, lastPan: null, closed: false,
  };
  const view = { scale: 1, ox: 0, oy: 0 };

  const ratioBtns = RATIOS.map((label) => {
    const b = document.createElement("button"); b.textContent = label; b.dataset.ratio = label;
    $(".hxd-ratio-pills").appendChild(b); return b;
  });
  const snapBtns = SNAPS.map((v) => {
    const b = document.createElement("button"); b.textContent = v ? "×" + v : "None"; b.dataset.snap = String(v);
    $(".hxd-snap-pills").appendChild(b); return b;
  });
  let anchorBtns = [];
  function buildAnchors(axis) {
    const box = $(".hxd-anchor-pills"); box.innerHTML = "";
    anchorBtns = (axis === "v" ? ANCHOR_V : ANCHOR_H).map(([id, label]) => {
      const b = document.createElement("button"); b.textContent = label; b.dataset.anchor = id;
      box.appendChild(b); return b;
    });
    S.anchor = remapAnchor(S.anchor, axis || "h");
  }
  function mark() {
    for (const b of ratioBtns) b.classList.toggle("on", b.dataset.ratio === S.ratio);
    for (const b of snapBtns) b.classList.toggle("on", Number(b.dataset.snap) === S.snap);
    for (const b of anchorBtns) b.classList.toggle("on", b.dataset.anchor === S.anchor);
    for (const k of ["t", "b", "l", "r"]) {
      if (document.activeElement !== inputs[k]) inputs[k].value = String(S[k]);
    }
    if (document.activeElement !== colorInput) colorInput.value = S.color;
  }
  function msg(t) { elMsg.textContent = t || ""; elMsg.style.display = t ? "block" : "none"; }

  function render() {
    const cw = canvas.width, ch = canvas.height;
    if (!S.img) {
      ctx.clearRect(0, 0, cw, ch);
      ctx.fillStyle = "#6b7280"; ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("连好 IMAGE → Run 一次，或点 Load image 本地选图", cw / 2, ch / 2);
      elInfo.textContent = "源：无"; return;
    }
    const pw = S.iw + S.l + S.r, ph = S.ih + S.t + S.b;
    const base = Math.min(cw / pw, ch / ph), scale = base * S.zoom;
    const ox = (cw - pw * scale) / 2 + S.panX, oy = (ch - ph * scale) / 2 + S.panY;
    view.scale = scale; view.ox = ox; view.oy = oy;

    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = S.color;
    ctx.fillRect(ox, oy, pw * scale, ph * scale);
    // 可拖的 padding 区域用半透明绿提示（仅预览色，实际填充仍是 S.color）
    ctx.fillStyle = "rgba(62,195,113,.22)";
    ctx.fillRect(ox, oy, pw * scale, S.t * scale);
    ctx.fillRect(ox, oy + (S.t + S.ih) * scale, pw * scale, S.b * scale);
    ctx.fillRect(ox, oy + S.t * scale, S.l * scale, S.ih * scale);
    ctx.fillRect(ox + (S.l + S.iw) * scale, oy + S.t * scale, S.r * scale, S.ih * scale);
    ctx.drawImage(S.img, ox + S.l * scale, oy + S.t * scale, S.iw * scale, S.ih * scale);

    // 四个手柄画在原图边缘中点：拖动手柄即移动原图边缘、改变对应 padding。
    const handles = [
      ["t", ox + (S.l + S.iw / 2) * scale, oy + S.t * scale],
      ["b", ox + (S.l + S.iw / 2) * scale, oy + (S.t + S.ih) * scale],
      ["l", ox + S.l * scale, oy + (S.t + S.ih / 2) * scale],
      ["r", ox + (S.l + S.iw) * scale, oy + (S.t + S.ih / 2) * scale],
    ];
    for (const [, hx, hy] of handles) {
      ctx.beginPath(); ctx.arc(hx, hy, 8, 0, Math.PI * 2);
      ctx.fillStyle = accent; ctx.fill();
      ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.stroke();
    }
    ctx.strokeStyle = "rgba(255,255,255,.35)"; ctx.lineWidth = 1;
    ctx.strokeRect(ox + S.l * scale, oy + S.t * scale, S.iw * scale, S.ih * scale);

    elInfo.textContent =
      `原图 ${S.iw}×${S.ih}\n画布 ${pw}×${ph}\n` +
      `T/B/L/R = ${S.t}/${S.b}/${S.l}/${S.r}\n` +
      `模式 ${S.mode === "ratio" ? "比例" : "四边像素"} · 吸附 ${S.snap || "None"}` +
      (S.local ? "\n本地图仅用于预览；参数作用于上游 IMAGE" : "");
    mark();
  }
  function fitCanvas(reset) {
    const stage = $(".hxd-op-stage");
    canvas.width = Math.max(1, stage.clientWidth); canvas.height = Math.max(1, stage.clientHeight);
    if (reset) { S.zoom = 1; S.panX = 0; S.panY = 0; }
    render();
  }
  function setImage(img, local) {
    S.img = img; S.iw = img.naturalWidth; S.ih = img.naturalHeight; S.local = !!local;
    S.zoom = 1; S.panX = S.panY = 0;
    elSrc.textContent = local ? "源：本地上传" : "源：上游输出";
    buildAnchors(anchorAxis(S.ratio, S.iw, S.ih) || "h");
    fitCanvas(false); msg("");
  }
  function loadSource() {
    const parts = node._hxdCropSourceParts;
    if (!parts?.filename) return false;
    const img = new Image(); img.crossOrigin = "anonymous";
    img.onload = () => setImage(img, false);
    img.onerror = () => msg("上游预览加载失败，可点 Load image 或先 Run 一次");
    img.src = viewURL(parts.filename);
    return true;
  }
  function applyRatio() {
    if (!S.img) return;
    const axis = anchorAxis(S.ratio, S.iw, S.ih);
    buildAnchors(axis || "h");
    const [t, b, l, r] = padsForRatio(S.iw, S.ih, S.ratio, S.anchor);
    S.t = t; S.b = b; S.l = l; S.r = r;
    S.mode = "ratio"; render();
  }

  /* ---- 鼠标：拖手柄 / 平移 / 缩放 ---- */
  function stagePos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width),
             y: (e.clientY - r.top) * (canvas.height / r.height) };
  }
  function hitHandle(p) {
    if (!S.img) return null;
    const pw = S.iw + S.l + S.r, ph = S.ih + S.t + S.b;
    const { ox, oy, scale } = view;
    const list = [
      ["t", ox + (S.l + S.iw / 2) * scale, oy + S.t * scale],
      ["b", ox + (S.l + S.iw / 2) * scale, oy + (S.t + S.ih) * scale],
      ["l", ox + S.l * scale, oy + (S.t + S.ih / 2) * scale],
      ["r", ox + (S.l + S.iw) * scale, oy + (S.t + S.ih / 2) * scale],
    ];
    for (const [id, hx, hy] of list) if (Math.abs(p.x - hx) <= 12 && Math.abs(p.y - hy) <= 12) return id;
    // 点在 padding 区域里也允许拖对应边（更好点中）
    if (p.y < oy + S.t * scale && p.x >= ox && p.x <= ox + pw * scale) return "t";
    if (p.y > oy + (S.t + S.ih) * scale && p.x >= ox && p.x <= ox + pw * scale) return "b";
    if (p.x < ox + S.l * scale && p.y >= oy && p.y <= oy + ph * scale) return "l";
    if (p.x > ox + (S.l + S.iw) * scale && p.y >= oy && p.y <= oy + ph * scale) return "r";
    return null;
  }
  function detach() {
    window.removeEventListener("mousemove", onWinMove);
    window.removeEventListener("mouseup", onWinUp);
  }
  function onWinMove(e) {
    if (S.closed) return;
    const p = stagePos(e);
    if (S.panning && S.lastPan) {
      S.panX += e.clientX - S.lastPan.x; S.panY += e.clientY - S.lastPan.y;
      S.lastPan = { x: e.clientX, y: e.clientY }; render(); return;
    }
    if (S.drag) {
      const d = S.drag, sc = d.scale;
      const dx = (e.clientX - d.mx) / sc, dy = (e.clientY - d.my) / sc;
      if (d.edge === "t") S.t = clampPad(d.t + dy);
      if (d.edge === "b") S.b = clampPad(d.b - dy);
      if (d.edge === "l") S.l = clampPad(d.l + dx);
      if (d.edge === "r") S.r = clampPad(d.r - dx);
      S.mode = "side"; render(); return;
    }
  }
  function onWinUp() { S.drag = null; S.panning = false; S.lastPan = null; detach(); }
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("mousedown", (e) => {
    if (e.button === 1 || e.ctrlKey || e.altKey) {
      e.preventDefault(); S.panning = true;
      S.lastPan = { x: e.clientX, y: e.clientY };
      window.addEventListener("mousemove", onWinMove); window.addEventListener("mouseup", onWinUp);
      return;
    }
    if (!S.img || e.button !== 0) return;
    const edge = hitHandle(stagePos(e));
    if (!edge) return;
    e.preventDefault();
    S.drag = { edge, mx: e.clientX, my: e.clientY, scale: view.scale,
               t: S.t, b: S.b, l: S.l, r: S.r };
    window.addEventListener("mousemove", onWinMove); window.addEventListener("mouseup", onWinUp);
  });
  canvas.addEventListener("wheel", (e) => {
    if (!S.img) return;
    e.preventDefault();
    const p = stagePos(e);
    const pw = S.iw + S.l + S.r, ph = S.ih + S.t + S.b;
    const sx = (p.x - view.ox) / view.scale, sy = (p.y - view.oy) / view.scale;
    S.zoom = Math.max(0.1, Math.min(12, S.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    render();
    S.panX = p.x - sx * view.scale - (canvas.width - pw * view.scale) / 2;
    S.panY = p.y - sy * view.scale - (canvas.height - ph * view.scale) / 2;
    render();
  }, { passive: false });

  /* ---- 控件 ---- */
  for (const k of ["t", "b", "l", "r"]) {
    inputs[k].addEventListener("change", () => {
      S[k] = clampPad(Number(inputs[k].value));
      S.mode = "side"; render();
    });
  }
  for (const b of ratioBtns) b.addEventListener("click", () => { S.ratio = b.dataset.ratio; applyRatio(); });
  for (const b of snapBtns) b.addEventListener("click", () => { S.snap = Number(b.dataset.snap); render(); });
  for (const b of anchorBtns) b.addEventListener("click", () => { S.anchor = b.dataset.anchor; applyRatio(); });
  colorInput.addEventListener("input", () => { if (/^#[0-9a-fA-F]{6}$/.test(colorInput.value)) { S.color = colorInput.value; render(); } });
  $(".hxd-fit").addEventListener("click", () => { S.zoom = 1; S.panX = S.panY = 0; render(); });
  $(".hxd-zin").addEventListener("click", () => { S.zoom = Math.min(12, S.zoom * 1.2); render(); });
  $(".hxd-zout").addEventListener("click", () => { S.zoom = Math.max(0.1, S.zoom / 1.2); render(); });
  $(".hxd-load").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const f = fileInput.files?.[0]; if (!f) return;
    const img = new Image();
    img.onload = () => { setImage(img, true); URL.revokeObjectURL(img.src); };
    img.src = URL.createObjectURL(f);
  });

  function close() {
    if (S.closed) return;
    S.closed = true; detach();
    try { resizeObs?.disconnect(); } catch (_) {}
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  }
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); submit(); }
  };
  document.addEventListener("keydown", onKey);
  $(".hxd-op-x").addEventListener("click", close);
  $(".hxd-cancel").addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });

  function submit() {
    if (!S.img) { msg("没有图像源，无法应用。请先 Run 一次或点 Load image 本地选图。"); return; }
    const modeText = S.mode === "ratio" ? "比例" : "四边像素";
    setWidgetValue(widgets.mode, node, modeText);
    setWidgetValue(widgets.pad_top, node, clampPad(S.t));
    setWidgetValue(widgets.pad_bottom, node, clampPad(S.b));
    setWidgetValue(widgets.pad_left, node, clampPad(S.l));
    setWidgetValue(widgets.pad_right, node, clampPad(S.r));
    setWidgetValue(widgets.ratio, node, S.ratio);
    setWidgetValue(widgets.anchor, node, S.anchor);
    setWidgetValue(widgets.snap, node, S.snap);
    setWidgetValue(widgets.color, node, S.color);
    node.setDirtyCanvas?.(true, true);
    try { app.graph?.setDirtyCanvas?.(true, true); } catch (_) {}
    try { app.graph?.change?.(); } catch (_) {}
    toast(`扩图参数已写入：${modeText} ${S.t}/${S.b}/${S.l}/${S.r}（再 Run 生效）`);
    close();
  }
  $(".hxd-save").addEventListener("click", submit);

  _editor = { close };
  try {
    resizeObs = new ResizeObserver(() => { if (!S.closed) fitCanvas(false); });
    resizeObs.observe($(".hxd-op-stage"));
  } catch (_) { resizeObs = null; }
  fitCanvas(true);
  if (!loadSource()) {
    msg("尚未捕获上游图像：连好 IMAGE 并 Run 一次，或点 Load image 本地选图。");
    elSrc.textContent = "源：无（等待 Run 或上传）";
  }
}

/* ---------------- 节点入口 ---------------- */
function addOutpaintButton(node) {
  if (node.comfyClass !== CLASS_OUTPAINT || node._hxdOpBtn) return;
  const btn = node.addCustomWidget({
    name: "hxd_outpaint_button", type: "hxd_outpaint_button", value: "打开扩图面板…",
    // 自绘 canvas 按钮：经典渲染器显示，Vue Nodes 下隐藏（否则 WidgetLegacy 渲染未知类型触发"节点组件错误"）。
    options: { serialize: false, surfaces: { canvas: "shown", vueNode: "never", panel: "never" } },
    draw(ctx, wnode, width, y) {
      const pad = 6, x = pad, bw = width - pad * 2, bh = 22;
      ctx.save(); ctx.fillStyle = systemAccent(); ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y + 2, bw, bh, 6); else ctx.rect(x, y + 2, bw, bh);
      ctx.fill();
      ctx.fillStyle = "#fff"; ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(this.value, x + bw / 2, y + 2 + bh / 2);
      ctx.restore();
    },
    mouse(event) {
      if (event.type === "pointerdown" || event.type === "mousedown") { openOutpaintEditor(node); return true; }
      return false;
    },
  });
  node._hxdOpBtn = btn;

  // Nodes 2.0（Vue Nodes）下自绘按钮不渲染，补一颗标准 button widget：
  // 官方 WidgetButton 组件渲染，点击走 callback；serialize:false 不进工作流参数。
  // surfaces 精确分工：canvas 只留自绘彩色按钮，vueNode 只留这颗标准按钮。
  if (!node._hxdOpVueBtn) {
    node._hxdOpVueBtn = node.addWidget("button", "↔ 打开扩图面板…", "", () => openOutpaintEditor(node), {
      serialize: false,
      surfaces: { canvas: "never", vueNode: "shown", panel: "never" },
    });
  }
}

app.registerExtension({
  name: "HXD.OutpaintEditor",
  async setup() { injectCSS(); },
  async nodeCreated(node) {
    if (node.comfyClass !== CLASS_OUTPAINT) return;
    try { addOutpaintButton(node); } catch (e) { console.warn("[HXD] outpaint button failed", e); }
    const onExec = (event) => {
      const detail = event?.detail;
      if (!detail?.output) return;
      const matched = app.graph?.getNodeById(detail.node) || app.graph?.getNodeById(parseInt(detail.node, 10));
      if (matched !== node) return;
      const payload = detail.output.output || detail.output;
      const parts = payload?.hxd_crop_source?.[0];
      if (parts?.filename) node._hxdCropSourceParts = parts;
    };
    api.addEventListener("executed", onExec);
    const origRemoved = node.onRemoved;
    node.onRemoved = () => { try { api.removeEventListener("executed", onExec); } catch (_) {} origRemoved?.call(node); };
  },
  getNodeMenuItems(node) {
    if (node?.comfyClass !== CLASS_OUTPAINT) return [];
    return [{ content: "⬜ 打开扩图面板", callback: () => openOutpaintEditor(node) }];
  },
});
