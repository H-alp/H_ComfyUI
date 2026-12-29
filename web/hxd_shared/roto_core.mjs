// HXD 公共 roto 交互内核 —— H_Painter / InpaintCrop 精修共用同一套手绘 Bezier、
// 锚点插删、羽化手势与快捷键、状态文案、羽化绘制与蒙版参数。
// 与 nodes/helpers/bezier_path.py 同构；羽化参数只在此处统一，改一处两个画板同时生效。
import {
  MAX_ANCHORS, curveFeather, hasFeather, setFeather, clearFeather,
  insertBezierPoint, deleteBezierPoint, featherRampPolygons, featherAnchors, sampleBezier,
  hitBezierHandle,
} from "./bezier_path.mjs?v=20261229a";

export const ROTO_FEATHER_STEPS = 64;
export const ROTO_FEATHER_KEYS = 64;
export const ROTO_FEATHER_INIT = 0.01;
export const ROTO_FEATHER_EXPAND = 1.4;
export const ROTO_FEATHER_MAX = 0.5;
export const ROTO_CLOSE_RADIUS = 10;
export const ROTO_HANDLE_RADIUS = 6;
export const ROTO_TANGENT_MIN = 3;
export const ROTO_INSERT_TOL = 12;
export const ROTO_FEATHER_TOL = 10;
export { MAX_ANCHORS };

export const ROTO_TEXT = {
  draw: "Roto：点击落锚点，按住拖动拉切线柄",
  drawing: (n) => `Roto ${n} 点 · 点击加点 / 拖动拉切线 · 点首点/双击/Enter 闭合 · Esc 取消`,
  active: (ai, f) => ai >= 0
    ? `Roto #${ai + 1} 点 · 羽化 ${(f * 100).toFixed(1)}% · Ctrl 拖锚点拉羽化 / E 扩 / Shift+E 取消 / Delete 删锚点 / Ctrl+Alt 点边线插点`
    : "Roto · 点选锚点后：Ctrl 拖锚点拉羽化 / E 逐次扩羽化 / Shift+E 取消 / Delete 删锚点 / Ctrl+Alt 点边线插点",
  featherDrag: "拖动拉出该点羽化半径（松开确定）",
  featherDone: (i, f) => `#${i + 1} 羽化 ${(f * 100).toFixed(1)}%（E 继续扩 / Shift+E 取消）`,
  insert: (i) => `已插入锚点 #${i + 1}（Ctrl 拖锚点拉羽化 / E 扩羽化）`,
  featherExpand: (i, f) => `#${i + 1} 羽化 ${(f * 100).toFixed(1)}%（再按 E 继续扩，Shift+E 取消）`,
  featherClear: (i) => i >= 0 ? `已取消 #${i + 1} 羽化` : "已取消整条 roto 羽化",
  deleted: (i, n) => `已删除锚点 #${i + 1}（剩 ${n} 个）`,
  deleteMin: "至少保留 3 个锚点，无法再删",
  closed: "roto 已闭合（拖动锚点/黄色切线柄继续塑形）",
};

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

/** 羽化多边形叠层：与后端 _roto_feather_layer 同算法，参数只在此处定。 */
export function rotoFeatherRamp(curve, iw, ih) {
  return hasFeather(curve)
    ? featherRampPolygons(curve, iw, ih, ROTO_FEATHER_STEPS, ROTO_FEATHER_KEYS) : null;
}

/** 羽化把手像素坐标。 */
export function rotoFeatherAnchors(curve, iw, ih) {
  return hasFeather(curve) ? featherAnchors(curve, iw, ih, ROTO_FEATHER_KEYS) : null;
}

/** 曲线归一化 bbox，供选择框 / 命中 / 旧字段兼容。 */
export function rotoBBox(curve) {
  const sampled = sampleBezier(curve, 16);
  if (sampled.length < 2) return null;
  const xs = sampled.map((p) => p[0]), ys = sampled.map((p) => p[1]);
  return [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]];
}

/** 拖动锚点距离 → 逐点羽化半径（占图长边比例）。 */
export function rotoFeatherRadius(anchor, sp, iw, ih, scale) {
  const dist = Math.hypot(sp.x - anchor[0], sp.y - anchor[1]);
  return Math.min(ROTO_FEATHER_MAX, dist / Math.max(1e-6, Math.max(iw, ih) * scale));
}

/** E 逐次扩羽化 / Shift+E 清羽化；返回 { curve, message } 或 null。 */
export function rotoFeatherKey(curve, activeIndex, expand) {
  if (!curve || !Array.isArray(curve.points)) return null;
  const f = curveFeather(curve);
  if (!expand) {
    if (activeIndex < 0) return { curve: clearFeather(curve), message: ROTO_TEXT.featherClear(-1) };
    return { curve: setFeather(curve, activeIndex, 0), message: ROTO_TEXT.featherClear(activeIndex) };
  }
  if (activeIndex < 0 || activeIndex >= f.length) return null;
  const cur = f[activeIndex] || 0;
  const next = cur <= 0 ? ROTO_FEATHER_INIT
    : Math.min(ROTO_FEATHER_MAX, Math.round(cur * ROTO_FEATHER_EXPAND * 1000) / 1000);
  return { curve: setFeather(curve, activeIndex, next), message: ROTO_TEXT.featherExpand(activeIndex, next) };
}

/** 手绘草稿落点判定：命中首点闭合 / 命中上一点忽略（留给 dblclick）/ 否则加点。 */
export function rotoDraftHit(path, stage, toStage) {
  const pts = path?.curve?.points;
  if (!Array.isArray(pts) || !pts.length) return "add";
  if (pts.length >= 3) {
    const fp = toStage(pts[0]);
    if (Math.hypot(stage.x - fp[0], stage.y - fp[1]) <= ROTO_CLOSE_RADIUS) return "close";
    if (!path.drag) {
      const lp = toStage(pts[pts.length - 1]);
      if (Math.hypot(stage.x - lp[0], stage.y - lp[1]) <= ROTO_HANDLE_RADIUS) return "ignore";
    }
  }
  return "add";
}

/** 手绘草稿按住锚点拖动拉对称切线柄（不足 3 屏像素视为直角点）。 */
export function rotoDraftTangent(path, norm, iw, ih, scale) {
  const idx = path?.drag?.index;
  const a = path?.curve?.points?.[idx];
  if (a == null) return;
  const dx = (norm[0] - a[0]) * iw * scale, dy = (norm[1] - a[1]) * ih * scale;
  if (Math.hypot(dx, dy) < ROTO_TANGENT_MIN) return;
  path.curve.handles[idx] = [
    [clamp01(2 * a[0] - norm[0]), clamp01(2 * a[1] - norm[1])],
    [norm[0], norm[1]],
  ];
}

/** 手绘草稿删最后一个锚点。 */
export function rotoDraftPop(path) {
  if (!path?.curve?.points?.length) return;
  path.curve.points.pop();
  path.curve.handles.pop();
}

/** 闭合手绘草稿，返回规范 curve（不足 3 个锚点返回 null）。 */
export function rotoCloseDraft(path) {
  const src = path?.curve;
  if (!src || !Array.isArray(src.points) || src.points.length < 3) return null;
  const curve = {
    points: src.points.map((p) => [p[0], p[1]]),
    handles: src.handles.map((h) => (h ? [[h[0][0], h[0][1]], [h[1][0], h[1][1]]] : null)),
    closed: true,
  };
  if (Array.isArray(src.feather)) curve.feather = src.feather.slice();
  return curve;
}

/** 公共绘制：羽化外沿虚线 + 逐点羽化把手。 */
export function hxdRotoDrawFeather(ctx, curve, opts = {}) {
  const { iw, ih, view, normToStage, accent = "#50c8ff" } = opts;
  const ramp = rotoFeatherRamp(curve, iw, ih);
  if (!ramp) return;
  const pxToStage = ([px, py]) => [view.ox + px * view.scale, view.oy + py * view.scale];
  const outer = ramp[0].poly.map(pxToStage);
  ctx.save();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.4; ctx.setLineDash([4, 3]);
  ctx.beginPath(); ctx.moveTo(outer[0][0], outer[0][1]);
  for (let k = 1; k < outer.length; k++) ctx.lineTo(outer[k][0], outer[k][1]);
  ctx.closePath(); ctx.stroke(); ctx.setLineDash([]);
  const fp = rotoFeatherAnchors(curve, iw, ih);
  const ff = curveFeather(curve);
  if (fp) fp.forEach((p, k) => {
    if ((ff[k] || 0) <= 0) return;
    const a = normToStage(curve.points[k]);
    const s = pxToStage(p);
    ctx.strokeStyle = accent; ctx.lineWidth = 1; ctx.setLineDash([2, 2]);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(s[0], s[1]); ctx.stroke(); ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(s[0], s[1], 4, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(16,40,60,.85)"; ctx.fill();
    ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke();
  });
  ctx.restore();
}

/** 公共绘制：Bezier 轮廓、锚点、切线柄、羽化叠层与草稿 hover 引导。 */
export function hxdRotoDrawCurve(ctx, curve, opts = {}) {
  const {
    normToStage, accent = "#0b8ce9", active = false,
    hover = null, passColor = "rgba(255,210,26,.75)",
  } = opts;
  if (!curve || !Array.isArray(curve.points)) return;
  const poly = sampleBezier(curve, 16).map(normToStage);
  if (poly.length < 2) return;
  ctx.save();
  ctx.strokeStyle = active ? accent : passColor;
  ctx.lineWidth = active ? 2 : 1.2;
  ctx.setLineDash(active ? [6, 4] : [4, 3]);
  ctx.beginPath(); ctx.moveTo(poly[0][0], poly[0][1]);
  for (let k = 1; k < poly.length; k++) ctx.lineTo(poly[k][0], poly[k][1]);
  if (curve.closed) ctx.closePath();
  ctx.stroke(); ctx.setLineDash([]);
  if (active) {
    const handles = curve.handles || [];
    for (let k = 0; k < curve.points.length; k++) {
      const a = normToStage(curve.points[k]), h = handles[k];
      if (h) {
        ctx.strokeStyle = "rgba(255,210,26,.85)"; ctx.lineWidth = 1;
        for (const hp of h) {
          const s = normToStage(hp);
          ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(s[0], s[1]); ctx.stroke();
          ctx.beginPath(); ctx.arc(s[0], s[1], 3.5, 0, Math.PI * 2);
          ctx.fillStyle = "#ffd21a"; ctx.fill(); ctx.strokeStyle = accent; ctx.stroke();
        }
      }
      ctx.fillStyle = "#fff"; ctx.strokeStyle = accent; ctx.lineWidth = 1;
      ctx.fillRect(a[0] - 4, a[1] - 4, 8, 8); ctx.strokeRect(a[0] - 4, a[1] - 4, 8, 8);
    }
    hxdRotoDrawFeather(ctx, curve, opts);
  }
  if (hover) {
    const lp = normToStage(curve.points[curve.points.length - 1]);
    const hp = normToStage(hover);
    ctx.strokeStyle = "rgba(255,210,26,.5)"; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(lp[0], lp[1]); ctx.lineTo(hp[0], hp[1]); ctx.stroke();
    if (curve.points.length >= 3) {
      const fp = normToStage(curve.points[0]);
      ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(fp[0], fp[1], 8, 0, Math.PI * 2); ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * 公共 roto 控制器。画板只需提供各自数据模型的适配器：
 *   state / size() / view() / norm(e) / stage(e) / cssScale() / toStage(pt)
 *   setStatus(msg) / requestDraw() / pushUndo() / commit()
 *   capture(id) / selectedCurve() / setSelectedCurve(curve) / activeAnchorIndex()
 *   setActiveAnchor(index) / featherExtra() / addClosedRoto(curve) / maxMarks()
 *   onFeatherMove?.()
 */
export function createRotoController(host) {
  const st = host.state;
  const size = () => host.size();
  const view = () => host.view();
  const scale = () => Math.max(1e-6, view().scale);
  const toStage = (pt) => {
    const [iw, ih] = size(), v = view();
    return [v.ox + pt[0] * iw * v.scale, v.oy + pt[1] * ih * v.scale];
  };

  function ctrlDown(e) {
    const curve = host.selectedCurve();
    if (!curve) return false;
    const [iw, ih] = size();
    const sp = host.stage(e);
    const norm = host.norm(e);
    const css = host.cssScale();
    if (e.altKey) {
      const res = insertBezierPoint(curve, norm[0], norm[1], iw, ih,
        (ROTO_INSERT_TOL * css) / scale());
      if (!res) return false;
      host.pushUndo();
      host.setSelectedCurve(res.curve);
      host.setActiveAnchor(res.index);
      host.commit();
      host.setStatus(ROTO_TEXT.insert(res.index));
      return true;
    }
    const hit = hitBezierHandle(curve, sp, view(), iw, ih, ROTO_FEATHER_TOL * css);
    if (!hit || hit.kind !== "anchor") return false;
    host.pushUndo();
    host.setActiveAnchor(hit.index);
    st.featherDrag = { ...(host.featherExtra?.() || {}), index: hit.index, anchor: [sp.x, sp.y] };
    host.capture(e.pointerId);
    host.setStatus(ROTO_TEXT.featherDrag);
    host.requestDraw();
    return true;
  }

  function moveFeather(e) {
    const fd = st.featherDrag;
    const curve = host.selectedCurve();
    if (!fd || !curve) return false;
    const [iw, ih] = size();
    const f = rotoFeatherRadius(fd.anchor, host.stage(e), iw, ih, scale());
    host.setSelectedCurve(setFeather(curve, fd.index, f));
    host.onFeatherMove?.();
    host.requestDraw();
    return true;
  }

  function endFeather() {
    const fd = st.featherDrag;
    if (!fd) return false;
    st.featherDrag = null;
    const curve = host.selectedCurve();
    const f = curve ? curveFeather(curve)[fd.index] || 0 : 0;
    host.commit();
    host.setStatus(ROTO_TEXT.featherDone(fd.index, f));
    host.requestDraw();
    return true;
  }

  function closeDraft() {
    const path = st.rotoPath;
    if (!path) return false;
    const curve = rotoCloseDraft(path);
    st.rotoPath = null;
    if (!curve) { host.requestDraw(); return true; }
    const limit = host.maxMarks?.();
    if (Number.isFinite(limit) && host.markCount?.() >= limit) {
      host.setStatus(`最多 ${limit} 个标注`);
      host.requestDraw();
      return true;
    }
    host.addClosedRoto(curve);
    host.setStatus(ROTO_TEXT.closed);
    return true;
  }

  function draftDown(e, pointerId) {
    const path = st.rotoPath;
    if (e.button === 2) return closeDraft();
    if (e.button !== 0) return false;
    const sp = host.stage(e), norm = host.norm(e);
    const hit = rotoDraftHit(path, sp, toStage);
    if (hit === "close") { closeDraft(); return true; }
    if (hit === "ignore") return true;
    const limit = host.maxMarks?.();
    if (!path && Number.isFinite(limit) && host.markCount?.() >= limit) {
      host.setStatus(`最多 ${limit} 个标注`);
      return true;
    }
    if (!path) {
      st.rotoPath = { curve: { points: [[norm[0], norm[1]]], handles: [null], closed: false }, drag: { index: 0 } };
    } else {
      path.curve.points.push([norm[0], norm[1]]);
      path.curve.handles.push(null);
      path.drag = { index: path.curve.points.length - 1 };
    }
    host.capture(pointerId);
    host.requestDraw();
    return true;
  }

  function draftMove(e) {
    const path = st.rotoPath;
    if (!path) return false;
    const norm = host.norm(e);
    st.rotoHover = norm;
    const [iw, ih] = size();
    rotoDraftTangent(path, norm, iw, ih, scale());
    host.requestDraw();
    return true;
  }

  function draftUp() {
    if (st.rotoPath) st.rotoPath.drag = null;
  }

  function handleKeyDown(e) {
    const tag = (e.target?.tagName || "").toUpperCase();
    const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(tag) || e.target?.isContentEditable;
    if ((e.key === "e" || e.key === "E") && !e.ctrlKey && !e.metaKey && !e.altKey && !inInput) {
      const curve = host.selectedCurve();
      if (curve) {
        const res = rotoFeatherKey(curve, host.activeAnchorIndex(), !e.shiftKey);
        if (res) {
          host.pushUndo();
          host.setSelectedCurve(res.curve);
          host.commit();
          host.setStatus(res.message);
          e.preventDefault?.();
          return true;
        }
      }
    }
    if (st.rotoPath) {
      if (e.key === "Escape") { st.rotoPath = null; host.requestDraw(); return true; }
      if (e.key === "Enter") { e.preventDefault?.(); return closeDraft(); }
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault?.();
        rotoDraftPop(st.rotoPath);
        if (!st.rotoPath.curve.points.length) st.rotoPath = null;
        host.requestDraw();
        return true;
      }
    }
    // 闭合后的 roto：点选锚点（activeAnchor）后 Delete/Backspace 删该锚点（≥3 点，可撤销）；
    // 没点选锚点时不拦截，交回各画板原本的整条删除逻辑。
    if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.metaKey && !e.altKey && !inInput) {
      const curve = host.selectedCurve();
      const ai = host.activeAnchorIndex();
      if (curve && Number.isFinite(ai) && ai >= 0) {
        e.preventDefault?.();
        const next = deleteBezierPoint(curve, ai);
        if (!next) {
          host.setStatus(ROTO_TEXT.deleteMin);
          return true;
        }
        host.pushUndo();
        host.setSelectedCurve(next);
        host.setActiveAnchor(Math.min(ai, next.points.length - 1));
        host.commit();
        host.setStatus(ROTO_TEXT.deleted(ai, next.points.length));
        return true;
      }
    }
    return false;
  }

  function statusText(tool) {
    if (tool === "roto") {
      return st.rotoPath ? ROTO_TEXT.drawing(st.rotoPath.curve.points.length) : ROTO_TEXT.draw;
    }
    const curve = tool === "select" ? host.selectedCurve() : null;
    if (curve) {
      const ai = host.activeAnchorIndex();
      return ROTO_TEXT.active(ai, ai >= 0 ? curveFeather(curve)[ai] || 0 : 0);
    }
    return null;
  }

  return {
    ctrlDown, moveFeather, endFeather, closeDraft,
    draftDown, draftMove, draftUp, handleKeyDown, statusText,
    toStage,
  };
}
