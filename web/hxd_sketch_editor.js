// HXD Sketch Editor - Sketch 节点的图上标注画板。
// 自包含：不依赖 Pixaroma 任何前端模块，也不新增后端路由。
// 状态：标注存 node.properties.sketchState（工作流 properties 会持久化）；
//       graphToPrompt 钩子在提交前把它注入 hidden 输入 SketchState——
//       与原版同构，工作流 widgets_values 不膨胀、零新增路由。
// 坐标：归一化 0..1（x/宽、y/高），线宽为 PNG 长边比例，与 sketch_engine.py 一致。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const CLASS_SKETCH = "Sketch";
const HIDDEN_INPUT = "SketchState";
const COLORS = {
  red: "#ff2b2b", blue: "#2b7bff", green: "#16c35a", purple: "#a046ff",
  yellow: "#ffd21a", white: "#ffffff", black: "#111111",
};
const COLOR_NAMES = Object.keys(COLORS);
const WIDTHS = { S: 0.003, M: 0.010, L: 0.016, XL: 0.030 };
const TOOLS = [
  ["box", "▭ 框"], ["ellipse", "◯ 圆"], ["pen", "✎ 自由"],
  ["arrow", "→ 箭头"], ["text", "T 文字"],
];
const MAX_MARKS = 64;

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
  console.log("[HXD Sketch]", text);
}
function viewURL(filename) {
  return `/view?filename=${encodeURIComponent(filename)}&subfolder=&type=temp&t=${Date.now()}`;
}
function readState(node) {
  try {
    const v = node.properties?.sketchState;
    return typeof v === "string" ? JSON.parse(v || "{}") : (v || null);
  } catch (_) { return null; }
}
function validMark(m) {
  if (!m || typeof m !== "object" || !TOOLS.some(([t]) => t === m.type)) return false;
  if (!COLORS[m.color] || !WIDTHS[m.w] || !Array.isArray(m.pts)) return false;
  // 与 sketch_engine.parse_state 一致：text 至少 1 点，其余至少 2 点。
  if (m.pts.length < (m.type === "text" ? 1 : 2)) return false;
  return m.pts.every((p) => Array.isArray(p) && p.length >= 2 &&
    isFinite(Number(p[0])) && isFinite(Number(p[1])));
}
function injectedState(node) {
  const raw = readState(node);
  const marks = (Array.isArray(raw?.marks) ? raw.marks : []).filter(validMark).slice(0, MAX_MARKS);
  return { marks, removeMarks: raw?.removeMarks !== false };
}

/* ---- graphToPrompt 钩子：把标注送进 hidden 输入（原版同款路径） ---- */
function buildIndex() {
  const index = new Map(), seen = new Set();
  const visit = (graph) => {
    if (!graph || seen.has(graph)) return;
    seen.add(graph);
    for (const n of graph._nodes || graph.nodes || []) {
      if (!n) continue;
      if (n.comfyClass === CLASS_SKETCH || n.type === CLASS_SKETCH) index.set(String(n.id), n);
      const inner = n.subgraph || n._graph;
      if (inner && inner !== graph) visit(inner);
    }
  };
  visit(app.graph);
  for (const sg of app.graph?.subgraphs?.values?.() || []) visit(sg);
  return index;
}
function findNode(index, id) {
  const s = String(id);
  if (index.has(s)) return index.get(s);
  const tail = s.includes(":") ? s.slice(s.lastIndexOf(":") + 1) : null;
  return tail && index.has(tail) ? index.get(tail) : null;
}
function installPromptHook() {
  if (typeof app.graphToPrompt !== "function" || app._hxdSketchPromptPatched) return;
  const original = app.graphToPrompt;
  app.graphToPrompt = async function (...args) {
    const result = await original.apply(this, args);
    try {
      const out = result?.output;
      if (out) {
        let index = null;
        for (const id in out) {
          const entry = out[id];
          if (!entry || entry.class_type !== CLASS_SKETCH) continue;
          if (!index) index = buildIndex();
          const node = findNode(index, id);
          if (!node) continue;
          entry.inputs = entry.inputs || {};
          entry.inputs[HIDDEN_INPUT] = JSON.stringify(injectedState(node));
        }
      }
    } catch (e) {
      console.error("[HXD Sketch] could not inject marks into prompt", e);
    }
    return result;
  };
  app._hxdSketchPromptPatched = true;
  console.info("[HXD Sketch] prompt hook active");
}

/* ---------------- 样式 ---------------- */
const CSS = `
.hxd-sk-ov{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10013;
  display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;}
.hxd-sk-dlg{width:min(1160px,96vw);height:min(760px,93vh);background:#1e1e22;color:#e5e7eb;
  border:1px solid #3a3a42;border-radius:10px;display:flex;flex-direction:column;overflow:hidden;}
.hxd-sk-bar{display:flex;align-items:center;gap:12px;padding:9px 14px;border-bottom:1px solid #33333b;}
.hxd-sk-title{font-size:14px;font-weight:500;white-space:nowrap;}
.hxd-sk-hint{flex:1;font-size:12px;color:#9ca3af;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-sk-bar button,.hxd-sk-side button,.hxd-sk-side input{background:#2c2c34;color:#e5e7eb;
  border:1px solid #45454e;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;}
.hxd-sk-bar button:hover,.hxd-sk-side button:hover{background:#3a3a44;}
.hxd-sk-x{padding:5px 9px!important;}
.hxd-sk-msg{padding:6px 14px;font-size:12px;display:none;color:#fca5a5;}
.hxd-sk-body{flex:1;display:flex;min-height:0;}
.hxd-sk-stage{flex:1;position:relative;overflow:hidden;background:#111114;
  display:flex;align-items:center;justify-content:center;}
.hxd-sk-stage canvas{max-width:100%;max-height:100%;cursor:crosshair;touch-action:none;}
.hxd-sk-side{width:238px;border-left:1px solid #33333b;overflow:auto;background:#1a1a1e;padding:12px;}
.hxd-sk-sec{margin-bottom:14px;}
.hxd-sk-sec h4{margin:0 0 8px;font-size:11px;color:#8b8b95;text-transform:uppercase;letter-spacing:.06em;font-weight:500;}
.hxd-sk-pill{display:flex;flex-wrap:wrap;gap:4px;}
.hxd-sk-pill button{padding:4px 7px;font-size:11px;flex:1;}
.hxd-sk-pill button.on{border-color:var(--hxd-accent);color:var(--hxd-accent);
  background:color-mix(in srgb,var(--hxd-accent) 12%,transparent);}
.hxd-sk-colors button{flex:0 0 26px;height:26px;padding:0;border-radius:50%;position:relative;}
.hxd-sk-colors button.on{outline:2px solid var(--hxd-accent);outline-offset:2px;}
.hxd-sk-row{display:flex;align-items:center;gap:6px;margin-bottom:6px;}
.hxd-sk-row input{flex:1;min-width:0;background:#24242a;color:#e5e7eb;
  border:1px solid #45454e;border-radius:5px;padding:5px 6px;font-size:12px;cursor:text;}
.hxd-sk-list{max-height:172px;overflow:auto;border:1px solid #33333b;border-radius:6px;}
.hxd-sk-item{display:flex;align-items:center;gap:6px;padding:5px 7px;font-size:11px;
  border-bottom:1px solid #2a2a30;cursor:pointer;}
.hxd-sk-item:last-child{border-bottom:0;}
.hxd-sk-item.on{background:color-mix(in srgb,var(--hxd-accent) 16%,transparent);}
.hxd-sk-dot{width:10px;height:10px;border-radius:50%;flex:0 0 auto;}
.hxd-sk-item span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-sk-item b{font-weight:500;color:#9ca3af;}
.hxd-sk-del{background:transparent!important;border:0!important;padding:1px 5px!important;color:#e05252!important;}
.hxd-sk-note{font-size:10px;color:#7c7c86;line-height:1.5;margin-top:6px;}
.hxd-sk-info{font-size:11px;color:#9ca3af;line-height:1.6;word-break:break-all;}
.hxd-sk-foot{display:flex;align-items:center;gap:10px;padding:9px 14px;border-top:1px solid #33333b;
  font-size:12px;color:#9ca3af;}
.hxd-sk-foot .sp{flex:1;}
.hxd-sk-foot button{padding:6px 14px;}
.hxd-sk-save{background:var(--hxd-accent)!important;color:#fff!important;border-color:var(--hxd-accent)!important;}
.hxd-sk-file{display:none;}
`;
function injectCSS() {
  if (document.getElementById("hxd-sketch-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-sketch-css"; s.textContent = CSS; document.head.appendChild(s);
}

/* ---------------- 面板 ---------------- */
let _editor = null;
function closeEditor() { if (_editor) { _editor.close(); _editor = null; } }

function openSketchEditor(node) {
  closeEditor();
  // ResizeObserver 句柄必须在本函数作用域声明：ES module 严格模式下，
  // 未声明变量赋值会抛 ReferenceError（含 catch 里的 resizeObs = null），
  // 冒泡到 Vue 节点错误边界会显示成"节点组件错误"。
  let resizeObs = null;
  const accent = systemAccent();
  const saved = injectedState(node);
  const overlay = document.createElement("div");
  overlay.className = "hxd-sk-ov";
  overlay.style.setProperty("--hxd-accent", accent);
  overlay.innerHTML = `
    <div class="hxd-sk-dlg" role="dialog" aria-label="HXD Sketch Editor">
      <div class="hxd-sk-bar">
        <span class="hxd-sk-title">HXD 标注画板</span>
        <span class="hxd-sk-hint">在图上画框/圆/箭头/自由线并写备注 → 自动转成编辑模型的提示词和 mask</span>
        <button class="hxd-load">Load image</button>
        <button class="hxd-sk-x" title="关闭">✕</button>
      </div>
      <div class="hxd-sk-msg"></div>
      <div class="hxd-sk-body">
        <div class="hxd-sk-stage"><canvas></canvas></div>
        <div class="hxd-sk-side">
          <div class="hxd-sk-sec">
            <h4>工具</h4>
            <div class="hxd-sk-pill hxd-tools"></div>
          </div>
          <div class="hxd-sk-sec">
            <h4>颜色（每个标注自动换下一色）</h4>
            <div class="hxd-sk-pill hxd-sk-colors hxd-colors"></div>
          </div>
          <div class="hxd-sk-sec">
            <h4>线宽</h4>
            <div class="hxd-sk-pill hxd-widths"></div>
          </div>
          <div class="hxd-sk-sec">
            <h4>选中标注</h4>
            <div class="hxd-sk-row"><input class="hxd-note" placeholder="备注：改成红色帽子"></div>
            <div class="hxd-sk-row"><input class="hxd-text" placeholder="文字标注内容"></div>
            <div class="hxd-sk-note">备注会写进提示词；文字工具用第二行的内容</div>
          </div>
          <div class="hxd-sk-sec">
            <h4>标注列表</h4>
            <div class="hxd-sk-list hxd-list"></div>
          </div>
          <div class="hxd-sk-sec">
            <h4>选项 / 信息</h4>
            <div class="hxd-sk-pill">
              <button class="hxd-remove">移除标注提示：开</button>
            </div>
            <div class="hxd-sk-note">空格 + 拖动平移，滚轮缩放</div>
            <div class="hxd-sk-info hxd-info" style="margin-top:8px"></div>
          </div>
        </div>
      </div>
      <div class="hxd-sk-foot">
        <span class="hxd-src"></span><span class="sp"></span>
        <button class="hxd-undo">撤销</button>
        <button class="hxd-clear">清空</button>
        <button class="hxd-cancel">取消</button>
        <button class="hxd-save hxd-sk-save">保存标注</button>
      </div>
      <input type="file" class="hxd-sk-file" accept="image/*">
    </div>`;
  document.body.appendChild(overlay);
  const $ = (s) => overlay.querySelector(s);
  const canvas = $(".hxd-sk-stage canvas"), ctx = canvas.getContext("2d");
  const elMsg = $(".hxd-sk-msg"), elInfo = $(".hxd-info"), elSrc = $(".hxd-src");
  const noteInput = $(".hxd-note"), textInput = $(".hxd-text"), listBox = $(".hxd-list");
  const removeBtn = $(".hxd-remove"), fileInput = $(".hxd-sk-file");

  const S = {
    img: null, iw: 0, ih: 0, local: false,
    marks: saved.marks.map((m) => ({ ...m, pts: m.pts.map((p) => [Number(p[0]), Number(p[1])]) })),
    removeMarks: saved.removeMarks, selected: -1,
    tool: "box", color: COLOR_NAMES[0], w: "M",
    draft: null, drawing: false, panning: false, lastPan: null,
    zoom: 1, panX: 0, panY: 0, colorCursor: 0, closed: false,
  };
  const view = { scale: 1, ox: 0, oy: 0 };

  const toolBtns = TOOLS.map(([id, label]) => {
    const b = document.createElement("button"); b.textContent = label; b.dataset.tool = id;
    $(".hxd-tools").appendChild(b); return b;
  });
  const colorBtns = COLOR_NAMES.map((name) => {
    const b = document.createElement("button"); b.dataset.color = name;
    b.style.background = COLORS[name]; b.title = name;
    $(".hxd-colors").appendChild(b); return b;
  });
  const widthBtns = Object.keys(WIDTHS).map((name) => {
    const b = document.createElement("button"); b.textContent = name; b.dataset.w = name;
    $(".hxd-widths").appendChild(b); return b;
  });
  function markTools() {
    for (const b of toolBtns) b.classList.toggle("on", b.dataset.tool === S.tool);
    for (const b of colorBtns) b.classList.toggle("on", b.dataset.color === S.color);
    for (const b of widthBtns) b.classList.toggle("on", b.dataset.w === S.w);
    removeBtn.textContent = "移除标注提示：" + (S.removeMarks ? "开" : "关");
    removeBtn.classList.toggle("on", S.removeMarks);
  }
  function renderList() {
    listBox.innerHTML = "";
    if (!S.marks.length) {
      const d = document.createElement("div");
      d.className = "hxd-sk-note"; d.style.padding = "8px"; d.textContent = "还没有标注，在图上拖一下";
      listBox.appendChild(d); return;
    }
    S.marks.forEach((m, i) => {
      const row = document.createElement("div");
      row.className = "hxd-sk-item" + (i === S.selected ? " on" : "");
      const dot = document.createElement("i");
      dot.className = "hxd-sk-dot"; dot.style.background = COLORS[m.color] || COLORS.red;
      const label = document.createElement("span");
      label.textContent = `#${i + 1} ${m.type}` + (m.note ? " · " + m.note : "");
      const del = document.createElement("button");
      del.className = "hxd-sk-del"; del.textContent = "✕"; del.title = "删除";
      del.addEventListener("click", (e) => {
        e.stopPropagation(); S.marks.splice(i, 1);
        S.selected = -1; syncSelection(); render(); renderList();
      });
      row.addEventListener("click", () => { S.selected = i; syncSelection(); render(); renderList(); });
      row.appendChild(dot); row.appendChild(label); row.appendChild(del);
      listBox.appendChild(row);
    });
  }
  function syncSelection() {
    const m = S.marks[S.selected];
    noteInput.value = m?.note || "";
    textInput.value = m?.text || "";
  }
  function msg(t) { elMsg.textContent = t || ""; elMsg.style.display = t ? "block" : "none"; }

  /* ---- 绘制 ---- */
  function toScreen(p) { return [view.ox + p[0] * S.iw * view.scale, view.oy + p[1] * S.ih * view.scale]; }
  function linePx(m) { return WIDTHS[m.w] * Math.max(S.iw, S.ih) * view.scale; }
  function drawMark(m, index, isDraft) {
    const stroke = COLORS[m.color] || COLORS.red;
    const lw = Math.max(2, linePx(m));
    ctx.save();
    ctx.strokeStyle = stroke; ctx.fillStyle = stroke;
    ctx.lineWidth = lw; ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (isDraft) ctx.globalAlpha = 0.65;
    const pts = m.pts.map(toScreen);
    if (m.type === "box" && pts.length >= 2) {
      const [a, b] = pts;
      ctx.strokeRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
    } else if (m.type === "ellipse" && pts.length >= 2) {
      const [a, b] = pts;
      ctx.beginPath();
      ctx.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2,
        Math.max(1, Math.abs(b[0] - a[0]) / 2), Math.max(1, Math.abs(b[1] - a[1]) / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (m.type === "pen" && pts.length >= 2) {
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      if (m.closed) ctx.closePath();
      ctx.stroke();
    } else if (m.type === "arrow" && pts.length >= 2) {
      const [a, b] = pts;
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const head = Math.max(6, lw * 4.2), half = 0.45;
      ctx.beginPath();
      ctx.moveTo(b[0], b[1]);
      ctx.lineTo(b[0] - head * Math.cos(ang - half), b[1] - head * Math.sin(ang - half));
      ctx.lineTo(b[0] - head * Math.cos(ang + half), b[1] - head * Math.sin(ang + half));
      ctx.closePath(); ctx.fill();
    } else if (m.type === "text" && pts.length >= 1) {
      const size = Math.max(8, lw * 5.2);
      ctx.font = `600 ${size}px system-ui, sans-serif`;
      ctx.textBaseline = "middle";
      ctx.fillText(m.text || "", pts[0][0], pts[0][1] + size * 0.35);
    }
    if (!isDraft && typeof index === "number") {
      const anchor = pts[0];
      const r = Math.max(9, lw * 1.2);
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(anchor[0], anchor[1], r, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,.7)"; ctx.fill();
      ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.fillStyle = "#fff"; ctx.font = `${Math.round(r * 1.1)}px system-ui, sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(String(index + 1), anchor[0], anchor[1] + 0.5);
    }
    ctx.restore();
  }
  function render() {
    const cw = canvas.width, ch = canvas.height;
    if (!S.img) {
      ctx.clearRect(0, 0, cw, ch);
      ctx.fillStyle = "#6b7280"; ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("连好 IMAGE → Run 一次，或点 Load image 本地选图", cw / 2, ch / 2);
      elInfo.textContent = "源：无"; return;
    }
    const base = Math.min(cw / S.iw, ch / S.ih), scale = base * S.zoom;
    const ox = (cw - S.iw * scale) / 2 + S.panX, oy = (ch - S.ih * scale) / 2 + S.panY;
    view.scale = scale; view.ox = ox; view.oy = oy;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(S.img, ox, oy, S.iw * scale, S.ih * scale);
    S.marks.forEach((m, i) => drawMark(m, i, false));
    if (S.draft) drawMark(S.draft, -1, true);
    if (S.selected >= 0 && S.marks[S.selected]) {
      const m = S.marks[S.selected];
      const xs = m.pts.map((p) => toScreen(p)[0]), ys = m.pts.map((p) => toScreen(p)[1]);
      ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = "#fff"; ctx.lineWidth = 1;
      ctx.strokeRect(Math.min(...xs) - 8, Math.min(...ys) - 8,
        Math.max(...xs) - Math.min(...xs) + 16, Math.max(...ys) - Math.min(...ys) + 16);
      ctx.restore();
    }
    elInfo.textContent =
      `图像 ${S.iw}×${S.ih}\n标注 ${S.marks.length} 个\n缩放 ${Math.round(S.zoom * 100)}%` +
      `\n工具 ${TOOLS.find(([t]) => t === S.tool)?.[1] || S.tool} · ${S.color} · ${S.w}` +
      (S.local ? "\n本地图仅用于标注；输出作用于上游 IMAGE" : "");
  }
  function fitCanvas(reset) {
    const stage = $(".hxd-sk-stage");
    canvas.width = Math.max(1, stage.clientWidth); canvas.height = Math.max(1, stage.clientHeight);
    if (reset) { S.zoom = 1; S.panX = S.panY = 0; }
    render();
  }
  function setImage(img, local) {
    S.img = img; S.iw = img.naturalWidth; S.ih = img.naturalHeight; S.local = !!local;
    S.zoom = 1; S.panX = S.panY = 0;
    elSrc.textContent = local ? "源：本地上传" : "源：上游输出";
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

  /* ---- 画标注 ---- */
  function stagePos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width),
             y: (e.clientY - r.top) * (canvas.height / r.height) };
  }
  function normPos(e) {
    const p = stagePos(e);
    return [Math.max(0, Math.min(1, (p.x - view.ox) / (S.iw * view.scale))),
            Math.max(0, Math.min(1, (p.y - view.oy) / (S.ih * view.scale)))];
  }
  function detach() {
    window.removeEventListener("mousemove", onWinMove);
    window.removeEventListener("mouseup", onWinUp);
  }
  function onWinMove(e) {
    if (S.closed) return;
    if (S.panning && S.lastPan) {
      S.panX += e.clientX - S.lastPan.x; S.panY += e.clientY - S.lastPan.y;
      S.lastPan = { x: e.clientX, y: e.clientY }; render(); return;
    }
    if (S.drawing && S.draft) {
      const p = normPos(e);
      if (S.draft.type === "pen") {
        const last = S.draft.pts[S.draft.pts.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.003) S.draft.pts.push(p);
      } else {
        S.draft.pts[1] = p;
      }
      render();
    }
  }
  function onWinUp() {
    if (S.drawing && S.draft) {
      const m = S.draft;
      const enough = m.type === "pen"
        ? m.pts.length >= 2
        : m.pts.length >= 2 && Math.hypot(m.pts[1][0] - m.pts[0][0], m.pts[1][1] - m.pts[0][1]) > 0.004;
      if (enough && S.marks.length < MAX_MARKS) {
        if (m.type === "pen") {
          const a = m.pts[0], b = m.pts[m.pts.length - 1];
          const threshold = WIDTHS[m.w] * 5;
          m.closed = Math.hypot(a[0] - b[0], a[1] - b[1]) < threshold;
        }
        S.marks.push(m);
        S.selected = S.marks.length - 1;
        S.colorCursor = (COLOR_NAMES.indexOf(m.color) + 1) % COLOR_NAMES.length;
        S.color = COLOR_NAMES[S.colorCursor];
        markTools(); syncSelection(); renderList();
      }
      S.draft = null; S.drawing = false;
      render();
    }
    S.panning = false; S.lastPan = null; detach();
  }
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("mousedown", (e) => {
    if (e.button === 1 || e.ctrlKey || e.altKey || e.code === "Space") {
      e.preventDefault(); S.panning = true;
      S.lastPan = { x: e.clientX, y: e.clientY };
      window.addEventListener("mousemove", onWinMove); window.addEventListener("mouseup", onWinUp);
      return;
    }
    if (!S.img || e.button !== 0) return;
    e.preventDefault();
    const p = normPos(e);
    if (S.tool === "text") {
      const text = textInput.value.trim();
      if (!text) { msg("请先在右侧「文字标注内容」里输入文字，再在图上点位置"); return; }
      if (S.marks.length >= MAX_MARKS) { msg("最多 " + MAX_MARKS + " 个标注"); return; }
      S.marks.push({ type: "text", color: S.color, w: S.w, pts: [p], text: text.slice(0, 60), note: "" });
      S.selected = S.marks.length - 1;
      S.colorCursor = (COLOR_NAMES.indexOf(S.color) + 1) % COLOR_NAMES.length;
      S.color = COLOR_NAMES[S.colorCursor];
      markTools(); syncSelection(); renderList(); render();
      return;
    }
    S.draft = { type: S.tool, color: S.color, w: S.w, pts: [p, p], note: "" };
    S.drawing = true;
    window.addEventListener("mousemove", onWinMove); window.addEventListener("mouseup", onWinUp);
  });
  canvas.addEventListener("wheel", (e) => {
    if (!S.img) return;
    e.preventDefault();
    const p = stagePos(e);
    const sx = (p.x - view.ox) / view.scale, sy = (p.y - view.oy) / view.scale;
    S.zoom = Math.max(0.1, Math.min(12, S.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    render();
    S.panX = p.x - sx * view.scale - (canvas.width - S.iw * view.scale) / 2;
    S.panY = p.y - sy * view.scale - (canvas.height - S.ih * view.scale) / 2;
    render();
  }, { passive: false });

  /* ---- 控件 ---- */
  for (const b of toolBtns) b.addEventListener("click", () => { S.tool = b.dataset.tool; markTools(); render(); });
  for (const b of colorBtns) b.addEventListener("click", () => {
    S.color = b.dataset.color; S.colorCursor = COLOR_NAMES.indexOf(S.color);
    markTools(); render();
  });
  for (const b of widthBtns) b.addEventListener("click", () => { S.w = b.dataset.w; markTools(); render(); });
  noteInput.addEventListener("change", () => {
    if (S.marks[S.selected]) { S.marks[S.selected].note = noteInput.value.slice(0, 400); renderList(); }
  });
  textInput.addEventListener("change", () => {
    if (S.marks[S.selected]?.type === "text") {
      S.marks[S.selected].text = textInput.value.slice(0, 60); render(); renderList();
    }
  });
  removeBtn.addEventListener("click", () => { S.removeMarks = !S.removeMarks; markTools(); });
  $(".hxd-undo").addEventListener("click", () => {
    S.marks.pop(); S.selected = -1; syncSelection(); renderList(); render();
  });
  $(".hxd-clear").addEventListener("click", () => {
    S.marks = []; S.selected = -1; syncSelection(); renderList(); render();
  });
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
    if (e.code === "Space") e.preventDefault();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); submit(); }
  };
  document.addEventListener("keydown", onKey);
  $(".hxd-sk-x").addEventListener("click", close);
  $(".hxd-cancel").addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });

  function submit() {
    node.properties = node.properties || {};
    node.properties.sketchState = JSON.stringify({
      marks: S.marks.slice(0, MAX_MARKS).filter(validMark),
      removeMarks: S.removeMarks,
    });
    node.setDirtyCanvas?.(true, true);
    try { app.graph?.setDirtyCanvas?.(true, true); } catch (_) {}
    try { app.graph?.change?.(); } catch (_) {}
    toast(`已保存 ${S.marks.length} 个标注（再 Run 生效：自动注入 hidden 输入）`);
    close();
  }
  $(".hxd-save").addEventListener("click", submit);

  _editor = { close };
  try {
    resizeObs = new ResizeObserver(() => { if (!S.closed) fitCanvas(false); });
    resizeObs.observe($(".hxd-sk-stage"));
  } catch (_) { resizeObs = null; }
  markTools(); syncSelection(); renderList(); fitCanvas(true);
  if (!loadSource()) {
    msg("尚未捕获上游图像：连好 IMAGE 并 Run 一次，或点 Load image 本地选图。");
    elSrc.textContent = "源：无（等待 Run 或上传）";
  }
}

/* ---------------- 节点入口 ---------------- */
function addSketchButton(node) {
  if (node.comfyClass !== CLASS_SKETCH || node._hxdSketchBtn) return;
  const btn = node.addCustomWidget({
    name: "hxd_sketch_button", type: "hxd_sketch_button", value: "打开标注画板…",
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
      if (event.type === "pointerdown" || event.type === "mousedown") { openSketchEditor(node); return true; }
      return false;
    },
  });
  node._hxdSketchBtn = btn;

  // Nodes 2.0（Vue Nodes）下自绘按钮不渲染，补一颗标准 button widget：
  // 官方 WidgetButton 组件渲染，点击走 callback；serialize:false 不进工作流参数。
  // surfaces 精确分工：canvas 只留自绘彩色按钮，vueNode 只留这颗标准按钮。
  if (!node._hxdSketchVueBtn) {
    node._hxdSketchVueBtn = node.addWidget("button", "✎ 打开标注画板…", "", () => openSketchEditor(node), {
      serialize: false,
      surfaces: { canvas: "never", vueNode: "shown", panel: "never" },
    });
  }
}

/* ---------------- 注册 ---------------- */
installPromptHook();
app.registerExtension({
  name: "HXD.SketchEditor",
  async setup() { injectCSS(); installPromptHook(); },
  async nodeCreated(node) {
    if (node.comfyClass !== CLASS_SKETCH) return;
    try { addSketchButton(node); } catch (e) { console.warn("[HXD] sketch button failed", e); }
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
    if (node?.comfyClass !== CLASS_SKETCH) return [];
    return [{ content: "✏ 打开标注画板", callback: () => openSketchEditor(node) }];
  },
});
