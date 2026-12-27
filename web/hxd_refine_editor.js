// HXD 精修窗口：全屏覆盖层，复用各节点既有画板交互与写回契约；
// 四类内嵌画板与无画板参数节点共用同一套 overlay、可调分栏、参数表单与实时刷新。

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { openColorPicker } from "./hxd_shared/color_picker.mjs";
import { attachLiveRefresh, liveRefreshLabel } from "./hxd_shared/live_refresh.mjs?v=20261227a";
import { parseImageWidget } from "./hxd_shared/panel_ancestors.mjs";
import {
  panelOutputFilename, panelSourceFilename, panelSourceExists, refUrl, watchPanelSource, runWorkflowOnce,
} from "./hxd_shared/panel_source.mjs?v=20261227a";
import {
  REFINE_PANELS, hxdRefineTarget, hxdPanelRoot, hxdSaveWidget,
  hxdParamControlType, hxdStepNumber, hxdDefaultWidgetValue,
  hxdEnsureFontLabels, hxdFontLabel,
  hxdCreateRefineOverlay, hxdPromotePanel, hxdAttachRefineSplitters,
  hxdSetRefineOpener,
} from "./hxd_shared/refine_core.mjs?v=20261227a";
import {
  GIZMO_CURSOR, formatSize, modelFromWidgets, visibleCornersFormat, alphaBoundsFromPixels,
  gizmoCenterOf, buildFormatMatrix, canvasTransformArgs,
  mapLocalPoint, invertAffine, pivotOf, handlesFromPivot, hitGizmoHandle, pointInGizmoBox,
  boxHandlesFromQuad, hitBoxHandle, computeGizmoDrag, computeBoxDrag, cleanGizmoValues, drawGizmoHandles,
} from "./hxd_shared/transform_gizmo.mjs?v=20261227a";

// 与节点右下角耗时徽章同源：解析 ComfyUI 主题 --primary（兜底 #0b8ce9）
function systemAccent() {
  try {
    const cs = getComputedStyle(document.documentElement);
    let v = (cs.getPropertyValue("--primary") || "").trim();
    for (let i = 0; i < 3 && v.startsWith("var("); i++) {
      v = (cs.getPropertyValue(v.slice(4, -1).trim()) || "").trim();
    }
    if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return v;
  } catch (_e) {}
  return "#0b8ce9";
}

const CSS = `
.hxd-refine-ov{position:fixed;inset:0;z-index:99990;background:rgba(8,10,14,.72);
  display:flex;align-items:center;justify-content:center;font:13px system-ui,sans-serif;color:#e5e7eb;}
.hxd-refine-dlg{width:calc(100vw - 24px);height:calc(100vh - 24px);display:flex;flex-direction:column;
  background:#1b1d24;border:1px solid #343844;border-radius:8px;overflow:hidden;box-shadow:0 18px 60px rgba(0,0,0,.6);}
.hxd-refine-bar,.hxd-refine-foot{display:flex;align-items:center;gap:8px;padding:7px 12px;
  background:#22252e;border-bottom:1px solid #343844;flex:0 0 auto;}
.hxd-refine-foot{border-bottom:0;border-top:1px solid #343844;font-size:12px;color:#9ca3af;}
.hxd-refine-title{font-weight:600;letter-spacing:.02em;}
.hxd-refine-tools{display:flex;align-items:center;gap:4px;margin-left:12px;}
.hxd-refine-sp{flex:1;}
.hxd-refine-bar button,.hxd-refine-foot button{background:#2c303b;color:#e5e7eb;
  border:1px solid #414654;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:12px;}
.hxd-refine-bar button:hover,.hxd-refine-foot button:hover{background:#3a4050;}
.hxd-refine-bar button.on{background:#0b8ce9;border-color:#0b8ce9;color:#fff;}
/* 公共入口按钮与公共动作行：画板工具条「重新加载」旁 / 无画板节点的实时刷新行 */
.hxd-refine-entry{background:#2c303b;color:#e5e7eb;border:1px solid #414654;border-radius:4px;
  padding:3px 7px;cursor:pointer;font-size:11px;white-space:nowrap;}
.hxd-refine-entry:hover{background:#3a4050;}
/* 全屏精修内不再出现嵌套的「精修」入口按钮（InpaintCrop / Crop / H_Painter / H_Merge 画板工具条） */
.hxd-refine-ov .hxd-refine-entry{display:none !important;}
.hxd-refine-actions{display:flex;align-items:center;gap:6px;min-height:24px;width:100%;box-sizing:border-box;}
.hxd-refine-live-slot{display:inline-flex;align-items:center;margin-right:auto;}
.hxd-live-btn{background:#2c303b;color:#e5e7eb;border:1px solid #414654;border-radius:4px;
  padding:3px 7px;cursor:pointer;font-size:11px;white-space:nowrap;}
.hxd-live-btn:hover{background:#3a4050;}
.hxd-live-btn.on{background:#0b8ce9;border-color:#0b8ce9;color:#fff;}
.hxd-refine-zoom{min-width:44px;text-align:center;color:#9ca3af;font-variant-numeric:tabular-nums;}
.hxd-refine-body{flex:1 1 auto;display:flex;min-height:0;overflow:hidden;}
.hxd-refine-stage{flex:1 1 auto;display:flex;min-width:0;min-height:0;width:100%;height:100%;}
.hxd-refine-stage>*{flex:1 1 auto;min-width:0;min-height:0;}
/* 公共控件：所有精修面板的左右侧栏可调拖柄（写 --hxd-refine-left / --hxd-refine-right） */
.hxd-refine-split{grid-row:1 / -1;width:5px;border-radius:3px;cursor:col-resize;position:relative;z-index:2;
  touch-action:none;background:rgba(87,97,113,.25);transition:background .12s;}
.hxd-refine-split::after{content:"";position:absolute;inset:0 -4px;}
.hxd-refine-split:hover,.hxd-refine-split.dragging{background:#3b82f6;}
.hxd-refine-note{font-size:11px;color:#8b93a5;line-height:1.5;margin:6px 0;}
/* H_Painter 全屏精修：左功能按钮与参数 / 中画板 / 右标注与笔迹历史。
   仅作用于提升进精修窗口的画板，节点内嵌面板保持原样。 */
.hxd-refine-sketch .hxd-sketch-inner{display:grid !important;
  grid-template-columns:var(--hxd-refine-left,184px) 5px minmax(0,1fr) 5px var(--hxd-refine-right,232px);
  grid-template-rows:minmax(0,46%) minmax(0,54%);gap:8px;}
.hxd-refine-sketch .hxd-sk-bar{grid-column:1;grid-row:1;align-content:start;
  overflow-y:auto;padding:6px;background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-sketch .hxd-sk-bar button.hxd-sk-colors{
  flex:0 0 20px;width:20px;height:20px;padding:0;border-radius:50%;}
.hxd-refine-sketch .hxd-sk-bar button.hxd-sk-roto-tool{display:inline-block;}
.hxd-refine-sketch .hxd-sk-bar .hxd-sk-status{
  margin-left:0;flex:1 1 100%;white-space:normal;font-size:10px;
  border-top:1px solid #3b434f;padding-top:5px;}
.hxd-refine-sketch .hxd-sk-paintbar{grid-column:1;grid-row:2;align-content:start;
  overflow-y:auto;padding:8px 6px;margin:0;background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-sketch .hxd-sk-paintbar label{display:grid;grid-template-columns:1fr auto;align-items:center;gap:2px 4px;}
.hxd-refine-sketch .hxd-sk-paintbar label .hxd-sk-pv{grid-column:2;grid-row:1;}
.hxd-refine-sketch .hxd-sk-paintbar input[type=range]{grid-column:1 / -1;grid-row:2;width:100%;}
.hxd-refine-sketch .hxd-sk-viewport{grid-column:3;grid-row:1 / 3;width:auto;min-width:0;min-height:0;}
.hxd-refine-sketch .hxd-sk-list{grid-column:5;grid-row:1;height:100%;max-height:none;
  overflow-y:auto;padding:6px;background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-sketch .hxd-sk-list.hxd-sk-strokes{grid-row:2;}
.hxd-refine-sketch .hxd-sk-list::before{content:"标注历史";display:block;position:sticky;top:-6px;z-index:1;
  font-size:11px;font-weight:600;color:#93c5fd;padding:2px 0 5px;margin-bottom:4px;
  background:#20232b;border-bottom:1px solid #3b434f;}
.hxd-refine-sketch .hxd-sk-list.hxd-sk-strokes::before{content:"笔迹历史";}
/* InpaintCrop 全屏精修：左功能按钮 / 中画板 / 右 roto 与画笔历史。节点内嵌面板保持原样。 */
.hxd-refine-inpaint .hxd-inpaint-inner{display:grid !important;
  grid-template-columns:var(--hxd-refine-left,176px) 5px minmax(0,1fr) 5px var(--hxd-refine-right,216px);
  grid-template-rows:minmax(0,46%) minmax(0,54%);gap:8px;}
.hxd-refine-inpaint .hxd-ipc-bar{grid-column:1;grid-row:1;flex-direction:row;flex-wrap:wrap;
  align-items:flex-start;align-content:flex-start;gap:3px;overflow-y:auto;padding:5px;
  background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-inpaint .hxd-ipc-bar button{display:inline-block;width:auto;text-align:center;padding:3px 6px;}
.hxd-refine-inpaint .hxd-ipc-bar button.hxd-ipc-roto-tool{display:inline-block;}
.hxd-refine-inpaint .hxd-ipc-bar label{display:flex;flex:1 1 100%;align-items:center;gap:4px;font-size:10px;color:#bbb;}
.hxd-refine-inpaint .hxd-ipc-bar input[type=range]{flex:1 1 auto;width:auto;min-width:0;accent-color:var(--primary);}
.hxd-refine-inpaint .hxd-ipc-sep{display:none;}
.hxd-refine-inpaint .hxd-ipc-status{margin-left:0;flex:1 1 100%;white-space:normal;font-size:10px;
  border-top:1px solid #3b434f;padding-top:5px;}
.hxd-refine-inpaint .hxd-ipc-ctxpanel{grid-column:1;grid-row:2;align-content:start;overflow-y:auto;}
.hxd-refine-inpaint .hxd-ipc-viewport{grid-column:3;grid-row:1 / 3;width:auto;min-height:0;}
.hxd-refine-inpaint .hxd-ipc-list{grid-column:5;grid-row:1;display:flex;flex-direction:column;gap:3px;
  overflow-y:auto;min-height:0;padding:6px;background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-inpaint .hxd-ipc-list.hxd-ipc-strokes{grid-row:2;}
.hxd-refine-inpaint .hxd-ipc-list::before{content:"roto 历史";display:block;position:sticky;top:-6px;z-index:1;
  font-size:11px;font-weight:600;color:#93c5fd;padding:2px 0 5px;margin-bottom:4px;
  background:#20232b;border-bottom:1px solid #3b434f;}
.hxd-refine-inpaint .hxd-ipc-list.hxd-ipc-strokes::before{content:"画笔历史";}
/* Crop 全屏精修：左功能按钮 / 中画板 / 右裁剪数值。 */
.hxd-refine-crop .hxd-crop-canvas{display:grid !important;
  grid-template-columns:var(--hxd-refine-left,150px) 5px minmax(0,1fr) 5px var(--hxd-refine-right,132px);
  grid-template-rows:minmax(0,1fr);gap:8px;}
.hxd-refine-crop .hxd-crop-bar{grid-column:1;grid-row:1;flex-direction:row;flex-wrap:wrap;
  align-items:flex-start;align-content:flex-start;gap:3px;overflow-y:auto;padding:5px;
  background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-crop .hxd-crop-bar button,.hxd-refine-crop .hxd-crop-bar select{display:inline-block;width:auto;}
.hxd-refine-crop .hxd-crop-sep{display:none;}
.hxd-refine-crop .hxd-crop-status{margin-left:0;white-space:normal;font-size:10px;
  border-top:1px solid #3b434f;padding-top:5px;}
.hxd-refine-crop .hxd-crop-viewport{grid-column:3;grid-row:1;width:auto;min-height:0;}
.hxd-refine-crop .hxd-crop-inputs{grid-column:5;grid-row:1;flex-direction:column;align-items:stretch;gap:6px;
  padding:8px;background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-crop .hxd-crop-inputs label{flex:0 0 auto;}
/* H_Merge 全屏精修：左（功能按钮 / H_Merge 合成参数 / 合成信息）+ 中画板 + 右 A 入口上游参数。
   节点内嵌面板保持原样（参数栏只在精修打开时挂进画板根节点、关闭时移除）。 */
.hxd-refine-merge .hxd-mg-canvas{display:grid !important;
  grid-template-columns:var(--hxd-refine-left,178px) 5px minmax(0,1fr) 5px var(--hxd-refine-right,252px);
  grid-template-rows:auto auto minmax(0,1fr);gap:6px 2px;}
.hxd-refine-merge .hxd-mg-bar{grid-column:1;grid-row:1;flex-direction:row;flex-wrap:wrap;
  align-items:flex-start;align-content:flex-start;gap:3px;padding:5px;
  background:#20232b;border:1px solid #343844;border-radius:5px;}
.hxd-refine-merge .hxd-mg-bar button{display:inline-block;width:auto;text-align:center;padding:3px 6px;}
.hxd-refine-merge .hxd-mg-sep{display:none;}
.hxd-refine-merge .hxd-mg-status{margin-left:0;flex:1 1 100%;white-space:normal;font-size:10px;
  border-top:1px solid #3b434f;padding-top:5px;}
.hxd-refine-merge .hxd-mg-params{grid-column:1;grid-row:2;display:flex;flex-direction:column;gap:4px;
  overflow-y:auto;min-height:0;padding:7px;background:#20232b;border:1px solid #343844;border-radius:5px;
  font-size:11px;color:#cbd5e1;}
.hxd-refine-merge .hxd-mg-side{grid-column:1;grid-row:3;display:flex;flex-direction:column;gap:4px;
  overflow-y:auto;min-height:0;padding:7px;background:#20232b;border:1px solid #343844;border-radius:5px;
  font-size:11px;color:#cbd5e1;}
.hxd-refine-merge .hxd-mg-upstream{grid-column:5;grid-row:1 / 4;display:flex;flex-direction:column;gap:4px;
  overflow-y:auto;min-height:0;padding:8px;background:#20232b;border:1px solid #343844;border-radius:5px;
  font-size:11px;color:#cbd5e1;}
.hxd-refine-merge .hxd-mg-viewport{grid-column:3;grid-row:1 / 4;width:auto;min-height:0;height:100%;}
.hxd-refine-merge .hxd-mg-side-title{font-size:11px;font-weight:600;color:#93c5fd;padding-bottom:4px;
  border-bottom:1px solid #3b434f;margin-bottom:2px;}
.hxd-refine-merge .hxd-mg-row{display:flex;justify-content:space-between;gap:6px;}
.hxd-refine-merge .hxd-mg-row span{color:#8b93a5;flex:0 0 auto;}
.hxd-refine-merge .hxd-mg-row b{font-weight:500;color:#e5e7eb;text-align:right;word-break:break-all;}
.hxd-refine-merge .hxd-mg-note{font-size:10px;color:#8b93a5;line-height:1.5;
  border-top:1px solid #3b434f;padding-top:5px;}
/* 精修参数表单（H_Merge 左右参数栏共用）：节点 widget 直接绑定，改动即时写回 */
.hxd-refine-form{display:flex;flex-direction:column;gap:4px;}
.hxd-refine-form-row{display:flex;align-items:center;gap:5px;font-size:11px;color:#9ca3af;}
.hxd-refine-form-row.col{flex-direction:column;align-items:stretch;gap:3px;}
.hxd-refine-form-row>label{flex:0 1 auto;min-width:54px;max-width:150px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-refine-form-row.col>label{flex:0 0 auto;max-width:none;}
.hxd-refine-form-row input[type=text],.hxd-refine-form-row input[type=number],
.hxd-refine-form-row select,.hxd-refine-form-row textarea{flex:1 1 auto;min-width:0;background:#15171d;
  color:#e5e7eb;border:1px solid #3a3f4b;border-radius:4px;padding:3px 5px;font:11px system-ui,sans-serif;}
.hxd-refine-form-row textarea{min-height:60px;resize:vertical;}
.hxd-refine-form-row input[type=checkbox]{flex:0 0 auto;margin:0;}
.hxd-refine-form-row input[type=number]{cursor:ew-resize;}
.hxd-refine-form-row input[type=number]:focus{cursor:text;}
.hxd-refine-form-row input[type=number].dragging{outline:1px solid #3b82f6;}
.hxd-refine-form-row button.hxd-refine-swatch{width:20px;height:20px;padding:0;flex:0 0 auto;}
/* 无内嵌画板节点的公共参数精修：与四画板共用 overlay / 可调分栏 / 参数表单 / 实时刷新 */
.hxd-refine-paramgrid{display:grid !important;
  grid-template-columns:var(--hxd-refine-left,204px) 5px minmax(0,1fr) 5px var(--hxd-refine-right,220px);
  grid-template-rows:minmax(0,1fr);gap:8px;width:100%;height:100%;box-sizing:border-box;}
.hxd-refine-paramgrid .hxd-refine-paramside,.hxd-refine-paramgrid .hxd-refine-parammain{
  display:flex;flex-direction:column;gap:6px;overflow-y:auto;min-height:0;padding:8px;
  background:#20232b;border:1px solid #343844;border-radius:5px;font-size:11px;color:#cbd5e1;}
.hxd-refine-paramgrid .hxd-refine-paramside-left{grid-column:1;grid-row:1;}
.hxd-refine-paramgrid .hxd-refine-parammain{grid-column:3;grid-row:1;}
.hxd-refine-paramgrid .hxd-refine-paramside-right{grid-column:5;grid-row:1;}
.hxd-refine-preview{flex:1 1 auto;min-height:160px;display:flex;align-items:center;
  justify-content:center;background:#14161c;border:1px solid #343844;border-radius:5px;overflow:hidden;}
.hxd-refine-preview img{max-width:100%;max-height:100%;object-fit:contain;}
.hxd-refine-preview .hxd-refine-note{margin:0;text-align:center;}
.hxd-refine-previewbar{display:flex;flex-wrap:wrap;align-items:center;gap:5px;flex:0 0 auto;}
.hxd-refine-previewbar button{background:#2c303b;color:#e5e7eb;border:1px solid #414654;border-radius:4px;
  padding:3px 8px;cursor:pointer;font-size:11px;}
.hxd-refine-previewbar button:hover{background:#3a4050;}
.hxd-refine-view{position:relative;flex:1 1 auto;min-height:180px;background:#14161c;border:1px solid #343844;
  border-radius:5px;overflow:hidden;}
.hxd-refine-view canvas.hxd-refine-transform-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;}
.hxd-refine-warn{font-size:11px;color:#fbbf24;line-height:1.45;}
.hxd-refine-live.on{background:#0b8ce9;border-color:#0b8ce9;color:#fff;}
`;
const PANEL_CLASS = {
  H_Painter: "hxd-refine-sketch",
  InpaintCrop: "hxd-refine-inpaint",
  Crop: "hxd-refine-crop",
  H_Merge: "hxd-refine-merge",
};
// 公共分栏控件在各面板的初始宽度（会话内可按面板分别记忆）
const PANEL_SPLIT_DEFAULTS = {
  H_Painter: { left: 184, right: 232 },
  InpaintCrop: { left: 176, right: 216 },
  Crop: { left: 150, right: 132 },
  H_Merge: { left: 178, right: 252 },
};
function injectCSS() {
  if (document.getElementById("hxd-refine-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-refine-css"; s.textContent = CSS; document.head.appendChild(s);
}
const toast = (msg) => {
  try { app.extensionManager?.toast?.add?.(msg); } catch (_) {}
};

let _active = null;

function closeActive() {
  const a = _active;
  _active = null;
  try { a?.close?.(); } catch (_) {}
  // 兜底清理：即使上一次打开中途异常未写入 _active，X / Esc 也必须能关掉残留 overlay。
  const stray = document.getElementById("hxd-refine-overlay");
  if (stray) {
    try { stray.__hxdClose?.(); } catch (_) {}
    try { stray.remove(); } catch (_) {}
  }
}

/** 公共 overlay：四类画板精修与无画板参数精修共用 X/Esc 清理与默认实时刷新。
 *  进入精修即开实时刷新；退出后恢复进入前状态（临时控制器同步释放）。 */
function createRefineOverlay(title, node) {
  const ov = hxdCreateRefineOverlay(title);
  ov.setOnClose(() => closeActive());
  let live = null, owned = false, wasLive = false, prevOnLabel = null;
  // 自带实时刷新入口的画板（如 H_Merge）共用同一开关，避免两套局部重跑并行提交。
  const board = Object.values(node || {}).find((v) =>
    v && typeof v === "object" && "autoRun" in v && typeof v.requestAutoRun === "function") || null;
  const wasBoardAuto = board ? !!board.autoRun : false;
  if (node) {
    live = node._hxdLiveRefresh || null;
    if (!live) {
      const watch = (node.widgets || [])
        .filter((w) => w.serialize !== false && w.name !== "hxd_live_status")
        .map((w) => w.name);
      live = attachLiveRefresh(node, {
        prop: "hxd_refine_live", watch, debounce: 260, status: false, button: false,
        onRequest: board ? () => board.requestAutoRun() : null,
      });
      owned = true;
    }
    wasLive = !!live.state.live;
    if (board) board.autoRun = live.state.live;
    if (!wasLive) live.toggle();
    // 进入精修必须拿到一次本节点最新后端输出：实时刷新原本已开时不触发 toggle，
    // 若不主动补一次请求，预览会一直停在 stale（无文字层、排版框按估算尺寸错位）。
    else live.requestAutoRun?.();
    if (ov.liveBtn) {
      const sync = (on) => {
        ov.liveBtn.textContent = liveRefreshLabel(on);
        ov.liveBtn.classList.toggle("on", on);
        if (board) board.autoRun = on;
      };
      sync(live.state.live);
      prevOnLabel = live.onLabel;
      live.onLabel = (on) => { sync(on); try { prevOnLabel?.(on); } catch (_) {} };
      ov.liveBtn.addEventListener("click", (e) => { e.stopPropagation?.(); live.toggle(); });
    }
  }
  ov.restoreLive = () => {
    if (!live) return;
    if (ov.liveBtn) live.onLabel = prevOnLabel;
    if (board) board.autoRun = wasBoardAuto;
    if (owned) {
      live.dispose();
      try { delete node._hxdLiveRefresh; } catch (_) {}
    } else if (!wasLive) {
      live.turnOff("refine-close");
    }
  };
  return ov;
}

/** 精修窗口内嵌参数表单：把节点 widgets 渲染成可编辑控件，改动直接写回节点 widget。
 *  opts.onChange(widgetName) 在每次写回后调用（画板重绘 / 实时刷新由调用方接管）。 */
function buildParamForm(node, opts = {}) {
  const el = document.createElement("div");
  el.className = "hxd-refine-form";
  const entries = [];
  const widgets = (node?.widgets || []).filter((w) => hxdParamControlType(w) !== "skip");
  const fields = {};
  if (!widgets.length) {
    const note = document.createElement("div");
    note.className = "hxd-refine-note";
    note.textContent = "该节点没有可编辑参数";
    el.appendChild(note);
    return { el, fields, sync() {}, dispose() { el.remove(); } };
  }
  const syncSwatch = (e) => {
    if (!e.swatch) return;
    const v = String(e.control.value ?? "");
    e.swatch.style.background = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) ? v : "#2c303b";
  };
  for (const w of widgets) {
    const kind = hxdParamControlType(w);
    const row = document.createElement("div");
    row.className = kind === "multiline" ? "hxd-refine-form-row col" : "hxd-refine-form-row";
    row.dataset.param = w.name;
    const label = document.createElement("label");
    label.textContent = String(w.label ?? w.name);
    label.title = label.textContent === w.name ? w.name : `${label.textContent} (${w.name})`;
    let control;
    if (kind === "combo") {
      const raw = w.options?.values ?? w.values;
      let vals = [];
      try { vals = typeof raw === "function" ? raw(w) : raw; } catch (_) { vals = []; }
      vals = Array.isArray(vals) ? vals : [];
      if (vals.length) {
        control = document.createElement("select");
        for (const v of vals) {
          const o = document.createElement("option");
          o.value = String(v);
          o.textContent = w.name === "font" ? hxdFontLabel(String(v)) : String(v);
          control.appendChild(o);
        }
      } else {
        control = document.createElement("input");
        control.type = "text";
      }
    } else if (kind === "toggle") {
      control = document.createElement("input");
      control.type = "checkbox";
    } else if (kind === "number") {
      control = document.createElement("input");
      control.type = "number";
      const o = w.options || {};
      if (Number.isFinite(o.min)) control.min = String(o.min);
      if (Number.isFinite(o.max)) control.max = String(o.max);
      control.step = String(Number.isFinite(o.step) ? o.step : "any");
    } else if (kind === "multiline") {
      control = document.createElement("textarea");
      control.rows = 3;
    } else {
      control = document.createElement("input");
      control.type = "text";
    }
    const entry = { widget: w, kind, control, swatch: null };
    fields[w.name] = control;
    if (kind === "number") {
      const o = w.options || {};
      const min = Number.isFinite(o.min) ? o.min : undefined;
      const max = Number.isFinite(o.max) ? o.max : undefined;
      const step = Number.isFinite(o.step) && o.step > 0 ? o.step : 1;
      control.title = "左右拖动 / 滚轮调整数值；单击可直接输入；Ctrl+左键恢复默认";
      // 滚轮步进（光标悬停在数字框上转动滚轮）
      control.addEventListener("wheel", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (document.activeElement === control) control.blur();
        const cur = Number(control.value);
        const base = Number.isFinite(cur) ? cur : 0;
        const dir = ev.deltaY < 0 ? 1 : -1;
        const next = hxdStepNumber(base, dir * step * (ev.shiftKey ? 5 : 1), step, min, max);
        control.value = String(next);
        write();
      }, { passive: false });
      // 按住左右拖动改值：超过 3px 才进入拖动，单纯点击仍可正常聚焦输入
      let drag = null;
      control.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0 || document.activeElement === control) return;
        drag = {
          pointerId: ev.pointerId, startX: ev.clientX, moved: false,
          startVal: Number.isFinite(Number(control.value)) ? Number(control.value) : 0,
        };
        try { control.setPointerCapture?.(ev.pointerId); } catch (_) {}
      });
      control.addEventListener("pointermove", (ev) => {
        if (!drag || ev.pointerId !== drag.pointerId) return;
        const dx = ev.clientX - drag.startX;
        if (!drag.moved && Math.abs(dx) < 3) return;
        if (!drag.moved) {
          drag.moved = true;
          control.classList.add("dragging");
          try { control.blur?.(); } catch (_) {}
        }
        ev.preventDefault();
        const k = ev.shiftKey ? 0.1 : 1;
        const next = hxdStepNumber(drag.startVal, dx * step * k, step, min, max);
        control.value = String(next);
        write();
      });
      const endNumDrag = (ev) => {
        if (!drag || (ev && ev.pointerId !== drag.pointerId)) return;
        const wasMoved = drag.moved;
        drag = null;
        control.classList.remove("dragging");
        try { control.releasePointerCapture?.(ev?.pointerId); } catch (_) {}
        if (wasMoved) { try { control.blur?.(); } catch (_) {} }
      };
      control.addEventListener("pointerup", endNumDrag);
      control.addEventListener("pointercancel", endNumDrag);
      control.addEventListener("lostpointercapture", endNumDrag);
    }
    const write = () => {
      let v;
      if (kind === "toggle") v = !!control.checked;
      else if (kind === "number") {
        if (control.value === "" || control.value === "-" || control.value === ".") return;
        v = Number(control.value);
        if (!Number.isFinite(v)) return;
      } else v = String(control.value);
      hxdSaveWidget(node, w.name, v);
      syncSwatch(entry);
      try { opts.onChange?.(w.name); } catch (_) {}
    };
    // 文本与数字输入过程即时写回（容忍负号/空串中间态）；下拉与开关在 change 时写
    const evt = (kind === "text" || kind === "multiline" || kind === "number") ? "input" : "change";
    control.addEventListener(evt, write);
    if (evt === "input") control.addEventListener("change", write);
    if (!control.title) control.title = "Ctrl+左键恢复默认值";
    // 接入全局 Ctrl/Command + 左键恢复默认协议（hxd_widget_reset_default.js 捕获派发 hxd-reset-default）：
    // 与节点原生参数同一个默认数据源、同一个交互标准，不写节点专属逻辑。
    row.setAttribute("data-hxd-reset-default", "");
    row.addEventListener("hxd-reset-default", (ev) => {
      const def = hxdDefaultWidgetValue(node, w);
      if (def === undefined) return;
      ev.preventDefault();
      control.value = String(def);
      if (kind === "toggle") control.checked = !!def;
      hxdSaveWidget(node, w.name, def);
      syncSwatch(entry);
      try { opts.onChange?.(w.name); } catch (_) {}
    });
    row.append(label, control);
    // 颜色字段补色轮取色按钮（H_Text 的 color / shadow_color / stroke_color 等）
    if (kind === "text" && /color/i.test(w.name)) {
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = "hxd-refine-swatch";
      swatch.title = "色轮取色";
      swatch.addEventListener("click", (ev) => {
        openColorPicker({
          current: String(control.value || "#000000"),
          fallback: "#000000",
          pointer: ev,
          onPick: (hex) => {
            if (!hex) return;
            control.value = hex;
            write();
          },
        });
      });
      entry.swatch = swatch;
      row.append(swatch);
    }
    el.appendChild(row);
    entries.push(entry);
  }
  const syncEntry = (e, force = false) => {
    if (!force && e.control === document.activeElement) return;
    const raw = e.widget.value;
    if (e.kind === "toggle") {
      e.control.checked = !!raw;
    } else if (e.kind === "combo" && e.control.tagName === "SELECT") {
      const s = raw == null ? "" : String(raw);
      if (![...e.control.options].some((o) => o.value === s)) {
        const o = document.createElement("option");
        o.value = s;
        o.textContent = e.widget.name === "font" ? hxdFontLabel(s) : s;
        e.control.appendChild(o);
      }
      e.control.value = s;
    } else {
      const s = raw == null ? "" : String(raw);
      if (e.control.value !== s) e.control.value = s;
    }
    syncSwatch(e);
  };
  const sync = () => { for (const e of entries) syncEntry(e); };
  sync();
  return { el, fields, sync, dispose() { el.remove(); } };
}

/** 四类既有画板：把 DOM 根节点提升进全屏 stage，关闭时原位还原。 */
function openPanelRefine(node, target) {
  const widgetName = REFINE_PANELS[target]?.widget;
  const root = hxdPanelRoot(node, widgetName);
  if (!root) { toast("画板尚未就绪，请稍后再试"); return; }
  const ov = createRefineOverlay(REFINE_PANELS[target].label, node);
  if (PANEL_CLASS[target]) ov.overlay.classList.add(PANEL_CLASS[target]);
  const stage = document.createElement("div");
  stage.className = "hxd-refine-stage";
  ov.body.appendChild(stage);
  const promoted = hxdPromotePanel(root, stage);
  // 公共控件：所有精修面板统一挂左右侧栏可调拖柄（仅作用于提升后的全屏 DOM）
  const detachSplitters = hxdAttachRefineSplitters(root, target, PANEL_SPLIT_DEFAULTS[target]);
  // 画板自带视图缩放的节点（H_Merge）：把全屏顶栏的适应 / ＋ / － / 百分比接到画板视图。
  const panelState = widgetName ? node?.[widgetName] : null;
  const hasZoomApi = !!(panelState && typeof panelState.zoomBy === "function");
  let syncZoomLabel = null;
  if (hasZoomApi) {
    const fitView = () => panelState.fitView?.();
    ov.overlay.querySelector('[data-act="fit"]').addEventListener("click", fitView);
    ov.overlay.querySelector('[data-act="zin"]').addEventListener("click", () => panelState.zoomBy(1.2));
    ov.overlay.querySelector('[data-act="zout"]').addEventListener("click", () => panelState.zoomBy(1 / 1.2));
    const prevOnZoom = panelState.onZoom;
    syncZoomLabel = (z) => { ov.zoomLabel.textContent = `${Math.round((Number(z) || 1) * 100)}%`; };
    panelState.onZoom = syncZoomLabel;
    syncZoomLabel(panelState.view?.zoom ?? 1);
    panelState.__hxdRefinePrevOnZoom = prevOnZoom;
  }
  ov.status.textContent = hasZoomApi
    ? "滚轮缩放 · 空格或中键拖动平移 · 顶栏适应复位视图 · 拖把手写回上游 · Esc 关闭"
    : "全屏复用节点画板：拖动/绘制/写回与节点内完全一致，Esc 关闭";

  // H_Merge 精修：左侧 H_Merge 合成参数，右侧 A 入口上游节点参数（接入 H_Text 即 H_Text 参数，
  // 接入 H_Transform 即 H_Transform 参数）。参数表单直接写回对应节点 widget，不再另开一层精修窗口。
  let mergeCleanup = null;
  if (target === "H_Merge" && root) {
    const mergeForm = buildParamForm(node, {
      onChange: () => { panelState?.requestAutoRun?.(); panelState?.requestDraw?.(); },
    });
    const paramsEl = document.createElement("div");
    paramsEl.className = "hxd-mg-params";
    const paramsTitle = document.createElement("div");
    paramsTitle.className = "hxd-mg-side-title";
    paramsTitle.textContent = "H_Merge · 合成参数";
    paramsEl.append(paramsTitle, mergeForm.el);

    const upNode = (() => {
      try {
        const link = (node.inputs || []).find((it) => it.name === "A")?.link;
        if (link == null) return null;
        const l = app.graph?.getLink?.(link);
        return l ? app.graph?.getNodeById?.(l.origin_id) : null;
      } catch (_) { return null; }
    })();
    const upstreamEl = document.createElement("div");
    upstreamEl.className = "hxd-mg-upstream";
    const upTitle = document.createElement("div");
    upTitle.className = "hxd-mg-side-title";
    upTitle.textContent = upNode
      ? `A 上游参数 · ${upNode.comfyClass || upNode.type || ""}`
      : "A 上游参数";
    upstreamEl.append(upTitle);
    let upForm = null;
    if (upNode) {
      upForm = buildParamForm(upNode, {
        onChange: () => { panelState?.requestAutoRun?.(); panelState?.requestDraw?.(); },
      });
      upstreamEl.append(upForm.el);
      const note = document.createElement("div");
      note.className = "hxd-refine-note";
      note.textContent = "改参数即时写回该节点；画板拖手柄也会同步回这里。出图点画板「重新加载」或开实时刷新。";
      upstreamEl.append(note);
    } else {
      const note = document.createElement("div");
      note.className = "hxd-refine-note";
      note.textContent = "A 口未接入节点：接入 H_Text / H_Transform / H_CornerPin 后在此显示其参数。";
      upstreamEl.append(note);
    }
    root.append(paramsEl, upstreamEl);
    const prevUpHook = panelState?.onUpstreamChange ?? null;
    if (panelState && upForm) {
      panelState.onUpstreamChange = () => { upForm.sync(); mergeForm.sync(); };
    }
    mergeCleanup = () => {
      if (panelState && panelState.onUpstreamChange) panelState.onUpstreamChange = prevUpHook;
      try { paramsEl.remove(); } catch (_) {}
      try { upstreamEl.remove(); } catch (_) {}
    };
  }
  _active = {
    close() {
      mergeCleanup?.();
      mergeCleanup = null;
      detachSplitters?.();
      ov.restoreLive?.();
      promoted?.restore();
      // 精修期间滚轮缩放/平移只属于全屏视图；关闭后节点小预览必须回到适应视图。
      panelState?.resetView?.();
      if (hasZoomApi && panelState.onZoom === syncZoomLabel) {
        panelState.onZoom = panelState.__hxdRefinePrevOnZoom ?? null;
        delete panelState.__hxdRefinePrevOnZoom;
      }
      ov.close();
    },
  };
}

/** 通用变换预览与公共 Nuke 圆环操作器（供带 translate_x/translate_y 参数的无画板节点共用，不写节点专属逻辑）。
 *  文字像素直接画后端渲染的未变换文字层 hxd_panel_src_<id>.png（RGBA），背景画 format_image 上游图；
 *  拖动/缩放/旋转全程本地 canvas 矩阵变换（60fps、零 POST），松手一次性写回 widget 并防抖同步后端。 */
function createTransformPreview(node, main, ov, getFormSync) {
  const readW = (name, def) => {
    const w = node?.widgets?.find((it) => it.name === name);
    return w ? w.value : def;
  };
  const hasBox = ["box_width", "box_height"].some((n) => node?.widgets?.some((w) => w.name === n));
  const bar = document.createElement("div");
  bar.className = "hxd-refine-previewbar";
  const mkBtn = (label, act, title) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label; b.dataset.previewAct = act; b.title = title;
    bar.appendChild(b);
    return b;
  };
  mkBtn("适应画布", "fit", "把 format 画布完整放进视图（双击画布同效）");
  mkBtn("复位变换", "resetTf", "translate=0、rotate=0、scale=1、轴心回中（不改变排版框）");
  mkBtn("重新渲染", "rerender", "重跑本节点与下游输出，确保预览与最终结果逐点一致");
  if (hasBox) mkBtn("排版框自适应", "autoBox", "box_width=0、box_height=0：排版框紧贴文字，避免大框把文字挤出画布");
  const hintSpan = document.createElement("span");
  hintSpan.style.cssText = "font-size:11px;color:#8b93a5;margin-left:4px;";
  hintSpan.textContent = "圆环操作器：中心移动 · 上下/左右单轴缩放 · 45°等比 · 右长臂旋转(90°吸附) · Ctrl 移轴心；蓝色虚线=排版框";
  bar.appendChild(hintSpan);

  const warn = document.createElement("div");
  warn.className = "hxd-refine-warn";
  warn.style.display = "none";

  const view = document.createElement("div");
  view.className = "hxd-refine-view";
  view.dataset.hxdTransformPreview = "1";
  const canvas = document.createElement("canvas");
  canvas.className = "hxd-refine-transform-canvas";
  view.appendChild(canvas);
  main.append(bar, warn, view);
  const ctx = canvas.getContext("2d");

  // 棋盘格图案（透明底文字层在未接背景时也能看清位置）
  let checker = null;
  try {
    const pc = document.createElement("canvas");
    pc.width = 16; pc.height = 16;
    const pctx = pc.getContext("2d");
    pctx.fillStyle = "#262a33"; pctx.fillRect(0, 0, 16, 16);
    pctx.fillStyle = "#1e222a"; pctx.fillRect(0, 0, 8, 8); pctx.fillRect(8, 8, 8, 8);
    checker = ctx.createPattern(pc, "repeat");
  } catch (_) {}

  let dpr = window.devicePixelRatio || 1;
  let bgImg = null, textImg = null, outImg = null;
  let textLoadSeq = 0, bgLoadSeq = 0, outLoadSeq = 0;
  let alphaBounds = null, alphaBoundsImg = null;
  let lastRenderedSig = null, pendingSync = true;
  const renderState = {};
  // 文本层光栅化参数：任一变化后必须重跑后端，否则本地预览会停留在上一次的文字层而与实际输出不符
  const TEXT_PARAM_KEYS = ["text", "font", "font_path", "font_size", "color", "opacity",
    "align", "valign", "box_width", "box_height", "line_spacing", "tracking",
    "stroke_width", "stroke_color", "shadow_opacity", "shadow_color", "shadow_blur",
    "shadow_offset_x", "shadow_offset_y"];
  const paramSig = () => JSON.stringify(TEXT_PARAM_KEYS.map((k) => readW(k, null)));
  const viewState = { zoom: 1, panX: 0, panY: 0 };
  let drag = null, panDrag = null, space = false, disposed = false, raf = 0, hover = "";
  let lastStatus = "", lastWarn = "";

  const estDims = () => {
    if (textImg?.naturalWidth) return { sw: textImg.naturalWidth, sh: textImg.naturalHeight };
    const fs = Number(readW("font_size", 64)) || 64;
    const text = String(readW("text", "") || "");
    const lines = text.split("\n");
    const maxChars = Math.max(1, ...lines.map((s) => [...s].length));
    // 与后端 render_text_rgba 的画布尺寸同构：box_width/height + 阴影扩边是文字层最小尺寸。
    // 未收到文字层时若只按字号估算，m.ox/m.oy 与排版框会整体错位甚至移出视口。
    const { bw, bh, extra } = boxMetrics();
    const pad = Math.max(2, (Number(readW("stroke_width", 0)) || 0) + 2);
    return {
      sw: Math.max(fs, Math.round(maxChars * fs) + pad * 2, bw > 0 ? bw + 2 * extra : 0),
      sh: Math.max(fs, Math.round(lines.length * fs * 1.2) + pad * 2, bh > 0 ? bh + 2 * extra : 0),
    };
  };
  // 文字层真实可见字形包围盒（透明边距不算越界，判据与最终输出可见裁切一致）
  const textAlphaBounds = () => {
    if (!textImg?.complete || !textImg.naturalWidth) return null;
    if (alphaBoundsImg === textImg && alphaBounds) return alphaBounds;
    try {
      const c = document.createElement("canvas");
      c.width = textImg.naturalWidth;
      c.height = textImg.naturalHeight;
      const cx = c.getContext("2d", { willReadFrequently: true });
      cx.drawImage(textImg, 0, 0);
      alphaBounds = alphaBoundsFromPixels(cx.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
      alphaBoundsImg = textImg;
    } catch (_) { alphaBounds = null; }
    return alphaBounds;
  };
  const isStale = () => pendingSync || (lastRenderedSig !== null && paramSig() !== lastRenderedSig);
  const currentModel = (draft) => {
    const { sw, sh } = estDims();
    const tx = draft ? draft.tx : Number(readW("translate_x", 0)) || 0;
    const ty = draft ? draft.ty : Number(readW("translate_y", 0)) || 0;
    let { fw, fh } = formatSize(readW, bgImg?.naturalWidth || 0, bgImg?.naturalHeight || 0, sw, sh, tx, ty);
    // 后端真实输出图尺寸为权威：参数已同步且画布尺寸不随 translate 漂移时，以 executed 回传输出为准
    const fixedCanvas = (Number(readW("width", 0)) || 0) > 0 && (Number(readW("height", 0)) || 0) > 0
      || (bgImg?.naturalWidth || 0) > 0;
    if (fixedCanvas && !isStale() && outImg?.naturalWidth > 0) {
      fw = outImg.naturalWidth;
      fh = outImg.naturalHeight;
    }
    return modelFromWidgets(readW, fw, fh, sw, sh);
  };
  const layout = (m) => {
    const r = view.getBoundingClientRect();
    const cw = Math.max(1, r.width || view.clientWidth || 600);
    const ch = Math.max(1, r.height || view.clientHeight || 400);
    const fit = Math.max(1e-4, Math.min((cw - 56) / m.fw, (ch - 56) / m.fh));
    const vs = fit * viewState.zoom;
    const offX = cw / 2 - (m.fw * vs) / 2 + viewState.panX;
    const offY = ch / 2 - (m.fh * vs) / 2 + viewState.panY;
    return { cw, ch, fit, vs, offX, offY };
  };
  const boxMetrics = () => {
    const bw = Number(readW("box_width", 0)) || 0, bh = Number(readW("box_height", 0)) || 0;
    const so = Number(readW("shadow_opacity", 0)) || 0;
    const sbl = Number(readW("shadow_blur", 0)) || 0;
    const sox = Number(readW("shadow_offset_x", 0)) || 0, soy = Number(readW("shadow_offset_y", 0)) || 0;
    return { bw, bh, extra: so > 0 ? (sbl + Math.max(Math.abs(sox), Math.abs(soy)) + 2) : 0 };
  };
  const boxQuad = (m, L, draft) => {
    const { bw, bh, extra } = boxMetrics();
    const cw = draft?.boxW !== undefined ? draft.boxW : bw;
    const ch = draft?.boxH !== undefined ? draft.boxH : bh;
    const lw = cw > 0 ? cw : Math.max(1, m.sw - 2 * extra);
    const lh = ch > 0 ? ch : Math.max(1, m.sh - 2 * extra);
    const M = buildFormatMatrix(draft ? { ...m, ...draft } : m, m.fw, m.fh);
    const boxLocal = [[extra, extra], [extra + lw, extra], [extra + lw, extra + lh], [extra, extra + lh]];
    return boxLocal.map(([u, v]) => {
      const [fx, fy] = mapLocalPoint(M, m.ox, m.oy, u, v);
      return [L.offX + fx * L.vs, L.offY + fy * L.vs];
    });
  };
  const gizmoMapOf = (m, L, draft) => {
    const eff = draft ? { ...m, ...draft } : m;
    const p = gizmoCenterOf(eff);
    return handlesFromPivot(L.offX + p.cx * L.vs, L.offY + p.cy * L.vs);
  };
  const currentHandles = () => {
    const m = currentModel(drag?.draft);
    const L = layout(m);
    const corners = visibleCornersFormat(m, textAlphaBounds(), drag?.draft)
      .map(([x, y]) => [L.offX + x * L.vs, L.offY + y * L.vs]);
    const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1]);
    return {
      m, L, corners,
      h: gizmoMapOf(m, L, drag?.draft),
      textBounds: { box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } },
    };
  };
  const setStatus = (s) => { if (s !== lastStatus) { lastStatus = s; if (ov.status) ov.status.textContent = s; } };
  const defaultHint = "圆环操作器：中心拖动移动 · 上下/左右单轴缩放 · 45°圆环等比 · 右长臂旋转(90°吸附) · Ctrl 拖动移轴心 · 滚轮缩放视图（本地实时显示，松手同步后端）";

  function resizeCanvas() {
    const r = view.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round((r.width || 600) * dpr));
    const h = Math.max(1, Math.round((r.height || 400) * dpr));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  }

  function draw() {
    if (disposed || !ctx) return;
    resizeCanvas();
    const m = currentModel(drag?.draft);
    const L = layout(m);
    const { cw, ch, vs, offX, offY } = L;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = "#14161c";
    ctx.fillRect(0, 0, cw, ch);

    ctx.save();
    ctx.beginPath();
    ctx.rect(offX, offY, m.fw * vs, m.fh * vs);
    ctx.clip();
    if (checker) { ctx.fillStyle = checker; ctx.fillRect(offX, offY, m.fw * vs, m.fh * vs); }
    if (bgImg?.complete && bgImg.naturalWidth > 0) {
      // 与后端 _composite_format -> paste_centered 一致：背景居中贴入 format，越界裁掉
      const bw0 = bgImg.naturalWidth, bh0 = bgImg.naturalHeight;
      ctx.drawImage(bgImg, offX + ((m.fw - bw0) / 2) * vs, offY + ((m.fh - bh0) / 2) * vs, bw0 * vs, bh0 * vs);
    }
    if (textImg?.complete && textImg.naturalWidth > 0) {
      const M = buildFormatMatrix(drag ? { ...m, ...drag.draft } : m, m.fw, m.fh);
      const mat = canvasTransformArgs(M, m.ox, m.oy);
      ctx.save();
      ctx.translate(offX, offY);
      ctx.scale(vs, vs);
      ctx.transform(mat[0], mat[1], mat[2], mat[3], mat[4], mat[5]);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(textImg, 0, 0);
      ctx.restore();
    }
    ctx.restore();

    // format 画布边界
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,.38)";
    ctx.lineWidth = 1;
    ctx.strokeRect(offX, offY, m.fw * vs, m.fh * vs);
    ctx.restore();

    // 台架框（box_width/box_height，决定换行与对齐范围；侧边把手调宽高）：主题蓝 + 深色垫边，
    // 与节点右下角耗时徽章同色，浅色海报与深色 UI 底都能看清
    const BOX_COLOR = systemAccent(), BOX_DARK = "rgba(8,10,16,.8)";
    const { bw, bh } = boxMetrics();
    const autoBox = !(bw > 0 || bh > 0);
    const boxPts = boxQuad(m, L, drag?.kind === "box" ? drag.draft : null);
    if (boxPts) {
      const bhMap = boxHandlesFromQuad(boxPts);
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.lineJoin = "round";
      ctx.beginPath();
      boxPts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.strokeStyle = BOX_DARK;
      ctx.lineWidth = 3.4;
      ctx.stroke();
      ctx.strokeStyle = BOX_COLOR;
      ctx.globalAlpha = autoBox ? 0.55 : 0.95;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
      for (const name of ["boxE", "boxS", "boxSE"]) {
        const [hx, hy] = bhMap[name], hi = (hover === name || drag?.handle === name);
        ctx.fillStyle = hi ? "#cfe8ff" : BOX_COLOR;
        ctx.strokeStyle = "rgba(8,10,16,.92)";
        ctx.lineWidth = 1.6;
        ctx.fillRect(hx - 4, hy - 4, 8, 8);
        ctx.strokeRect(hx - 4, hy - 4, 8, 8);
      }
      ctx.restore();
    }

    // 白色圆环十字 = 公共 Nuke Transform 操作器（只管图层变换，与排版框语义分离）
    const gizmoMap = gizmoMapOf(m, L, drag?.draft);
    drawGizmoHandles(ctx, gizmoMap, { active: drag?.mode, hover });

    const stale = isStale();
    const cf = visibleCornersFormat(m, textAlphaBounds(), drag ? drag.draft : null);
    const minX = Math.min(...cf.map((p) => p[0])), maxX = Math.max(...cf.map((p) => p[0]));
    const minY = Math.min(...cf.map((p) => p[1])), maxY = Math.max(...cf.map((p) => p[1]));
    const clipped = minX < -0.5 || maxX > m.fw + 0.5 || minY < -0.5 || maxY > m.fh + 0.5;
    let warnText = "";
    if (stale) warnText = "⏳ 尚未收到本次后端执行结果：当前预览仍是上次输出，点上方「重新渲染」或开启实时刷新，确保所见即最终所得。";
    else if (clipped) warnText = `⚠ 变换后可见文字 [${Math.round(minX)},${Math.round(minY)}]–[${Math.round(maxX)},${Math.round(maxY)}] 超出画布 ${Math.round(m.fw)}×${Math.round(m.fh)}：越界字形会被裁切（与最终输出一致），可点「复位变换」、调小字号或加大画布。`;
    else if (bw > m.fw || bh > m.fh) warnText = `⚠ 排版框 ${bw || "自动"}×${bh || "自动"} 大于画布 ${Math.round(m.fw)}×${Math.round(m.fh)}：左对齐文字会被挤到画布左边界外造成缺字，点上方「排版框自适应」或拖动文字移回。`;
    if (warnText !== lastWarn) {
      lastWarn = warnText;
      warn.textContent = warnText;
      warn.style.display = warnText ? "" : "none";
    }
    ov.zoomLabel.textContent = `${Math.round(viewState.zoom * 100)}%`;
    if (drag) {
      const d = drag.draft;
      if (drag.kind === "box") setStatus(`排版框 ${d.boxW ?? "自动"}×${d.boxH ?? "自动"}（本地预览，松手重渲染）`);
      else if (drag.mode === "rotate") setStatus(`旋转 ${d.rotate.toFixed(1)}°`);
      else if (drag.mode === "pivot") setStatus(`轴心 X=${d.centerX.toFixed(1)}  Y=${d.centerY.toFixed(1)}（本地实时预览，松手写回并同步）`);
      else if (drag.mode === "scale" || drag.mode === "scaleX" || drag.mode === "scaleY") setStatus(`缩放 ${d.scale.toFixed(3)}× / ${d.scaleX.toFixed(3)}× / ${d.scaleY.toFixed(3)}×`);
      else setStatus(`位置 X=${d.tx.toFixed(1)}  Y=${d.ty.toFixed(1)}（本地实时预览，松手写回并同步）`);
    } else setStatus(defaultHint);
  }

  function requestDraw() {
    if (raf || disposed) return;
    const rafFn = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    raf = rafFn(() => { raf = 0; draw(); });
  }

  const loadTextUrl = (url, boot = false) => {
    if (!url || disposed) return;
    const seq = ++textLoadSeq;
    const im = new Image();
    im.onload = () => {
      if (disposed || seq !== textLoadSeq) return;
      textImg = im;
      pendingSync = false;
      // 打开时的磁盘文字层是「上次执行」的真实输出，未知对应参数签名；
      // 本次重跑若参数有变会通过 executed 覆盖它（seq 防乱序）。
      lastRenderedSig = boot ? null : paramSig();
      draw();
    };
    im.src = url;
  };
  // 本节点 executed 回传的真实输出图：只用来取后端权威画布尺寸，不参与文字层绘制
  const loadOutUrl = (url) => {
    if (!url || disposed) return;
    const seq = ++outLoadSeq;
    const im = new Image();
    im.onload = () => { if (!disposed && seq === outLoadSeq) { outImg = im; requestDraw(); } };
    im.src = url;
  };
  const loadBgFrom = (candidates) => {
    const seq = ++bgLoadSeq;
    const tryNext = (idx) => {
      if (disposed || seq !== bgLoadSeq) return;
      if (idx >= candidates.length) { bgImg = null; requestDraw(); return; }
      const im = new Image();
      im.onload = () => { if (!disposed && seq === bgLoadSeq) { bgImg = im; requestDraw(); } };
      im.onerror = () => tryNext(idx + 1);
      im.src = candidates[idx];
    };
    tryNext(0);
  };
  const bgUpstream = () => {
    const inp = (node.inputs || []).find((it) => it.name === "format_image")
      || (node.inputs || []).find((it) => it.type === "IMAGE");
    if (!inp) return null;
    const link = inp.link ?? inp.links?.[0];
    if (link == null) return null;
    try { return app.graph?.getLink?.(link)?.origin_id ?? null; } catch (_) { return null; }
  };
  const refreshBg = () => {
    const upId = bgUpstream();
    if (upId == null) { bgLoadSeq++; bgImg = null; requestDraw(); return; }
    const upNode = app.graph?.getNodeById?.(upId);
    const cls = upNode?.comfyClass || upNode?.type;
    const cands = [];
    if (cls === "LoadImage" || cls === "LoadImageOutput") {
      const ref = parseImageWidget(upNode.widgets?.find((w) => w.name === "image" || w.name === "图像")?.value);
      if (ref?.filename) {
        const q = new URLSearchParams({ filename: ref.filename, type: ref.type, rand: String(Date.now()) });
        if (ref.subfolder) q.set("subfolder", ref.subfolder);
        cands.push(api.apiURL(`/view?${q}`));
      }
    } else if (cls === "LoadImagePath") {
      const p = upNode.widgets?.find((w) => w.name === "path")?.value;
      if (p) cands.push(api.apiURL(`/hxd/api/folders/preview?path=${encodeURIComponent(p)}&t=${Date.now()}`));
    }
    cands.push(refUrl({ filename: panelOutputFilename(upId), type: "temp", subfolder: "" }));
    cands.push(refUrl({ filename: panelSourceFilename(upId), type: "temp", subfolder: "" }));
    loadBgFrom(cands);
  };

  const toCss = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const NUKE_MODE = { rot: "rotate", n: "scaleY", s: "scaleY", e: "scaleX", w: "scaleX", center: "move", diag: "scale", pivot: "pivot" };
  const BOX_MODE = { boxE: "boxW", boxS: "boxH", boxSE: "boxWH" };
  const finishDrag = (keep) => {
    const d = drag;
    if (!d) return;
    drag = null;
    hover = "";
    try { canvas.releasePointerCapture?.(d.id); } catch (_) {}
    if (keep && d.moved) {
      if (d.kind === "box") {
        if (d.draft.boxW !== undefined) hxdSaveWidget(node, "box_width", d.draft.boxW);
        if (d.draft.boxH !== undefined) hxdSaveWidget(node, "box_height", d.draft.boxH);
        pendingSync = true;
      } else {
        const vals = cleanGizmoValues(d.draft);
        for (const [k, v] of Object.entries(vals)) hxdSaveWidget(node, k, v);
      }
      try { getFormSync?.(); } catch (_) {}
      try { node?._hxdLiveRefresh?.requestAutoRun?.(); } catch (_) {}
    }
    requestDraw();
  };
  const finishPan = () => {
    if (!panDrag) return;
    try { canvas.releasePointerCapture?.(panDrag.id); } catch (_) {}
    panDrag = null;
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button === 1 || (e.button === 0 && (space || e.altKey))) {
      e.preventDefault(); e.stopPropagation();
      panDrag = { x: e.clientX, y: e.clientY, panX: viewState.panX, panY: viewState.panY, id: e.pointerId };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = "grabbing";
      return;
    }
    if (e.button !== 0 || drag) return;
    e.stopPropagation();
    // 文字层尚未到达时禁止写回变换/排版框坐标：此时画布尺寸仍是估算值，
    // 一旦在此状态下拖轴心写回 center_x/y，后端真实输出到达后坐标系变化会把
    // 文字、排版框与手柄整体推离画布（表现为「只剩手柄」或「手柄也消失」）。
    if (!textImg?.naturalWidth) {
      e.preventDefault();
      setStatus("正在等待本次后端文字层，暂不可拖动变换；点「重新渲染」或稍候即可恢复");
      node?._hxdLiveRefresh?.requestAutoRun?.();
      return;
    }
    const [px, py] = toCss(e);
    const { m, L, h, textBounds } = currentHandles();
    const ctrl = !!(e.ctrlKey || e.metaKey);
    const boxPts = hasBox ? boxQuad(m, L, null) : null;
    const bHandle = boxPts ? hitBoxHandle(boxHandlesFromQuad(boxPts), px, py, 8) : null;
    const handle = hitGizmoHandle(h, px, py, 8, ctrl);
    const inText = pointInGizmoBox(textBounds, px, py, 3);
    const p = pivotOf(m), g = gizmoCenterOf(m);
    const gizmoPx = [L.offX + g.cx * L.vs, L.offY + g.cy * L.vs];
    const s = {
      tx: m.tx, ty: m.ty, rotate: m.rotate, scale: m.scale, scaleX: m.scaleX, scaleY: m.scaleY,
      sx: m.sx, sy: m.sy, centerX: p.cx, centerY: p.cy, skewX: m.skewX, skewY: m.skewY, skewOrder: m.skewOrder,
      boxW: Number(readW("box_width", 0)) || 0, boxH: Number(readW("box_height", 0)) || 0,
    };
    if (handle === "pivot" || (ctrl && inText)) {
      e.preventDefault();
      drag = {
        kind: "transform", mode: "pivot", handle: "pivot",
        startPx: [px, py], centerPx: gizmoPx,
        viewScale: L.vs, start: s, draft: { ...s }, moved: false, id: e.pointerId,
      };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = "crosshair";
      requestDraw();
      return;
    }
    if (handle) {
      e.preventDefault();
      drag = {
        kind: "transform", mode: NUKE_MODE[handle], handle,
        startPx: [px, py], centerPx: gizmoPx,
        viewScale: L.vs, start: s, draft: { ...s }, moved: false, id: e.pointerId,
      };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = GIZMO_CURSOR[handle] || "move";
      requestDraw();
      return;
    }
    if (bHandle) {
      e.preventDefault();
      const M = buildFormatMatrix(m, m.fw, m.fh);
      const Mfull = [M[0], M[1], M[0] * m.ox + M[1] * m.oy + M[2], M[3], M[4], M[3] * m.ox + M[4] * m.oy + M[5]];
      drag = {
        kind: "box", mode: BOX_MODE[bHandle], handle: bHandle,
        startPx: [px, py], invM: invertAffine(Mfull), off: [L.offX, L.offY], vs: L.vs,
        extra: boxMetrics().extra, start: s, draft: { ...s }, moved: false, id: e.pointerId,
      };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = GIZMO_CURSOR[bHandle] || "nwse-resize";
      requestDraw();
      return;
    }
    if (inText) {
      e.preventDefault();
      drag = {
        kind: "transform", mode: "move", handle: "center",
        startPx: [px, py], centerPx: gizmoPx,
        viewScale: L.vs, start: s, draft: { ...s }, moved: false, id: e.pointerId,
      };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = "move";
      requestDraw();
      return;
    }
    // 画布空白处左键拖动 = 平移视图
    panDrag = { x: e.clientX, y: e.clientY, panX: viewState.panX, panY: viewState.panY, id: e.pointerId };
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    canvas.style.cursor = "grabbing";
  });
  canvas.addEventListener("pointermove", (e) => {
    if (panDrag && e.pointerId === panDrag.id) {
      viewState.panX = panDrag.panX + (e.clientX - panDrag.x);
      viewState.panY = panDrag.panY + (e.clientY - panDrag.y);
      requestDraw();
      return;
    }
    const [px, py] = toCss(e);
    if (drag && e.pointerId === drag.id) {
      if (!(e.buttons & 1)) { finishDrag(true); return; }
      if (!drag.moved && Math.hypot(px - drag.startPx[0], py - drag.startPx[1]) < 3) return;
      drag.moved = true;
      drag.draft = drag.kind === "box" ? computeBoxDrag(drag, [px, py]) : computeGizmoDrag(drag, [px, py]);
      requestDraw();
      return;
    }
    if (!drag && !panDrag) {
      const { m, L, h, textBounds } = currentHandles();
      const boxPts = hasBox ? boxQuad(m, L, null) : null;
      const bHandle = boxPts ? hitBoxHandle(boxHandlesFromQuad(boxPts), px, py, 8) : null;
      const handle = hitGizmoHandle(h, px, py, 8, e.ctrlKey || e.metaKey);
      const nextHover = handle || bHandle || "";
      if (nextHover !== hover) { hover = nextHover; requestDraw(); }
      canvas.style.cursor = space ? "grab"
        : (handle ? (GIZMO_CURSOR[handle] || "move")
          : (bHandle ? (GIZMO_CURSOR[bHandle] || "nwse-resize")
            : (pointInGizmoBox(textBounds, px, py, 3) ? "move" : "default")));
    }
  });
  canvas.addEventListener("pointerup", (e) => { finishPan(); if (drag && e.pointerId === drag.id) finishDrag(true); });
  canvas.addEventListener("pointercancel", () => { finishPan(); finishDrag(false); });
  canvas.addEventListener("lostpointercapture", () => { finishPan(); });
  canvas.addEventListener("dblclick", (e) => {
    e.preventDefault(); e.stopPropagation();
    viewState.zoom = 1; viewState.panX = 0; viewState.panY = 0;
    requestDraw();
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault(); e.stopPropagation();
    const [px, py] = toCss(e);
    const m = currentModel(drag?.draft), L = layout(m);
    const fx = (px - L.offX) / L.vs, fy = (py - L.offY) / L.vs;
    viewState.zoom = Math.min(16, Math.max(0.1, viewState.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    const vs2 = L.fit * viewState.zoom;
    viewState.panX = px - fx * vs2 - (L.cw / 2 - (m.fw * vs2) / 2);
    viewState.panY = py - fy * vs2 - (L.ch / 2 - (m.fh * vs2) / 2);
    requestDraw();
  }, { passive: false });

  const onKey = (e, down) => {
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (e.key === " ") { space = down; if (down) e.preventDefault(); requestDraw(); }
  };
  const keyDown = (e) => onKey(e, true), keyUp = (e) => onKey(e, false);
  window.addEventListener("keydown", keyDown);
  window.addEventListener("keyup", keyUp);
  window.addEventListener("blur", () => { space = false; });

  const fitBtn = ov.overlay.querySelector('[data-act="fit"]');
  const zinBtn = ov.overlay.querySelector('[data-act="zin"]');
  const zoutBtn = ov.overlay.querySelector('[data-act="zout"]');
  const doFit = () => { viewState.zoom = 1; viewState.panX = 0; viewState.panY = 0; requestDraw(); };
  const doZoom = (f) => {
    viewState.zoom = Math.min(16, Math.max(0.1, viewState.zoom * f));
    requestDraw();
  };
  fitBtn?.addEventListener("click", doFit);
  zinBtn?.addEventListener("click", () => doZoom(1.2));
  zoutBtn?.addEventListener("click", () => doZoom(1 / 1.2));

  const onBarClick = (e) => {
    const act = e.target?.dataset?.previewAct;
    if (!act) return;
    e.stopPropagation();
    if (act === "fit") doFit();
    else if (act === "rerender") { pendingSync = true; void runWorkflowOnce(renderState, { node, status: setStatus }); requestDraw(); }
    else if (act === "resetTf") {
      for (const [k, v] of Object.entries({ translate_x: 0, translate_y: 0, rotate: 0, scale: 1, scale_x: 1, scale_y: 1, center_x: -1, center_y: -1 })) hxdSaveWidget(node, k, v);
      try { getFormSync?.(); } catch (_) {}
      pendingSync = true;
      node?._hxdLiveRefresh?.requestAutoRun?.();
      requestDraw();
    } else if (act === "autoBox") {
      for (const k of ["box_width", "box_height"]) if (node.widgets?.some((w) => w.name === k)) hxdSaveWidget(node, k, 0);
      try { getFormSync?.(); } catch (_) {}
      pendingSync = true;
      node?._hxdLiveRefresh?.requestAutoRun?.();
      requestDraw();
    }
  };
  bar.addEventListener("click", onBarClick);

  let resizeObs = null;
  try {
    if (typeof ResizeObserver !== "undefined") {
      resizeObs = new ResizeObserver(() => requestDraw());
      resizeObs.observe(view);
    }
  } catch (_) {}

  // 事件订阅：本节点 executed 被动接收最新文字层 URL（零 HEAD 探测、零 POST）；上游执行完刷新背景
  const onExec = (ev) => {
    const nid = String(ev.detail?.node ?? "");
    if (nid === String(node?.id) && node?.id != null) {
      loadOutUrl(refUrl({ filename: panelOutputFilename(node.id), type: "temp", subfolder: "" }));
    }
    const upId = bgUpstream();
    if (upId != null && nid === String(upId)) refreshBg();
  };
  api.addEventListener("executed", onExec);
  const stopWatch = watchPanelSource(node, (url) => loadTextUrl(url), null);
  // 打开时先读本节点上次执行落盘的未变换文字层：ComfyUI 命中缓存时不广播本节点
  // executed，若只等事件，预览会永远停在「尚未收到后端执行结果」且文字/排版框消失。
  // 参数有变时由进入精修触发的后端重跑通过 executed 覆盖（seq 保证顺序）。
  const bootText = async () => {
    if (disposed || node?.id == null) return;
    const ref = { filename: panelSourceFilename(node.id), type: "temp", subfolder: "" };
    if (!await panelSourceExists(ref)) return;
    if (disposed || textImg?.naturalWidth) return;
    loadTextUrl(refUrl(ref), true);
  };
  void bootText();
  refreshBg();
  requestDraw();

  const testApi = { currentModel, currentHandles, getDrag: () => drag, viewState,
    getTextReady: () => !!textImg?.naturalWidth, getBgReady: () => !!bgImg?.naturalWidth,
    getTextImage: () => textImg,
    getOutputSize: () => outImg?.naturalWidth > 0 ? { w: outImg.naturalWidth, h: outImg.naturalHeight } : null,
    getAlphaBounds: () => textAlphaBounds(),
    getGizmoCenter: () => { const m = currentModel(drag?.draft); return gizmoCenterOf(m); },
    getBoxHandles: () => { const { m, L } = currentHandles(); return boxHandlesFromQuad(boxQuad(m, L, drag?.kind === "box" ? drag.draft : null)); },
    getStale: () => isStale() };
  view.__hxdPreview = testApi;

  return {
    onParamChange: () => { pendingSync = true; requestDraw(); node?._hxdLiveRefresh?.requestAutoRun?.(); },
    dispose() {
      disposed = true;
      try { resizeObs?.disconnect(); } catch (_) {}
      stopWatch?.();
      api.removeEventListener("executed", onExec);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      try { bar.removeEventListener("click", onBarClick); } catch (_) {}
    },
  };
}

/** 无内嵌画板节点的公共参数精修：与四画板共用 overlay / 可调分栏 / 参数表单 / 实时刷新；
 *  带变换参数的节点主区提供画布 + 公共 Nuke 圆环操作器，其余显示本节点输出图。 */
function openParamRefine(node) {
  const cls = node?.comfyClass || node?.type || "节点";
  const ov = createRefineOverlay(`${cls} · 精修`, node);
  const grid = document.createElement("div");
  grid.className = "hxd-refine-paramgrid";
  grid.dataset.hxdRefineGrid = "1";
  ov.body.appendChild(grid);
  const left = document.createElement("div");
  left.className = "hxd-refine-paramside hxd-refine-paramside-left";
  const right = document.createElement("div");
  right.className = "hxd-refine-paramside hxd-refine-paramside-right";
  const main = document.createElement("div");
  main.className = "hxd-refine-parammain";
  grid.append(left, main, right);
  const detachSplitters = hxdAttachRefineSplitters(grid, `param:${cls}`, { left: 260, right: 220 });
  const title = document.createElement("div");
  title.className = "hxd-mg-side-title";
  title.textContent = `${cls} · 参数`;
  const hasTf = ["translate_x", "translate_y"].every((n) => node?.widgets?.some((w) => w.name === n));
  let previewCtl = null;
  const form = buildParamForm(node, {
    onChange: () => { previewCtl?.onParamChange?.(); node?._hxdLiveRefresh?.requestAutoRun?.(); },
  });
  left.append(title, form.el);

  let disposed = false, stopWatch = null, fallbackRefresh = null;
  if (hasTf) {
    previewCtl = createTransformPreview(node, main, ov, () => form.sync());
  } else {
    const preview = document.createElement("div");
    preview.className = "hxd-refine-preview";
    const img = document.createElement("img");
    img.alt = "";
    img.style.display = "none";
    const emptyNote = document.createElement("div");
    emptyNote.className = "hxd-refine-note";
    emptyNote.textContent = "运行工作流以显示输出图";
    preview.append(img, emptyNote);
    main.append(preview);
    let seq = 0;
    fallbackRefresh = async () => {
      const my = ++seq;
      if (disposed || node?.id == null) return;
      for (const name of [panelOutputFilename(node.id), panelSourceFilename(node.id)]) {
        const ref = { filename: name, type: "temp", subfolder: "" };
        if (await panelSourceExists(ref)) {
          if (disposed || my !== seq) return;
          const im = new Image();
          im.onload = () => {
            if (disposed || my !== seq) return;
            img.src = im.src;
            img.style.display = "";
            emptyNote.style.display = "none";
          };
          im.src = refUrl(ref);
          return;
        }
      }
      if (disposed || my !== seq) return;
      img.style.display = "none";
      emptyNote.style.display = "";
    };
    stopWatch = watchPanelSource(node, () => { void fallbackRefresh(); }, null);
    void fallbackRefresh();
  }
  const note = document.createElement("div");
  note.className = "hxd-refine-note";
  note.textContent = hasTf
    ? "画布即所得：移动/缩放/旋转操作器本地 60fps 即时预览，松手自动写回并防抖同步后端；左侧参数支持拖动/滚轮改值与 Ctrl+左键恢复默认；拖动两侧分隔条可调栏宽，Esc 关闭。"
    : "进入精修默认实时刷新：参数改动即时写回并自动重跑；背景与合成图被动接收；Ctrl+左键点参数恢复默认；Esc 关闭。";
  right.append(note);

  _active = {
    close() {
      disposed = true;
      previewCtl?.dispose?.();
      previewCtl = null;
      stopWatch?.();
      detachSplitters?.();
      form.dispose?.();
      ov.restoreLive?.();
      ov.close();
    },
  };
}

export function openRefineEditor(node) {
  closeActive();
  injectCSS();
  const target = hxdRefineTarget(node);
  if (target) openPanelRefine(node, target);
  else if (node?.widgets?.length) openParamRefine(node);
  else return false;
  return true;
}

// 画板工具条统一通过公共 opener 进入全屏精修，不再往 widget 首位塞入口。
hxdSetRefineOpener(openRefineEditor);
// 公共按钮/动作行样式在节点首次绘制前就须就位，不能等打开精修窗口才注入。
injectCSS();

// 节点原生 font combo：借 ComfyUI ComboWidget 的 getOptionLabel 只改显示文本，
// widget.value 与保存的工作流值仍是文件 stem（如 msyh），旧工作流零回归。
// H_Text 的 text 多行输入固定紧凑高度（Vue/Nodes 2.0 下 growable 默认会撑满节点半屏）。
function applyTextNodeUI(node) {
  if (!node?.widgets) return;
  for (const w of node.widgets) {
    if (w.name === "font") {
      w.options = w.options || {};
      w.options.getOptionLabel = (v) => hxdFontLabel(v);
    } else if (w.name === "text") {
      w.computeSize = () => [w.width || 260, 78];
    }
  }
}

app.registerExtension({
  name: "HXD.RefineEditor",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "H_Text" && !hxdRefineTarget({ type: nodeData?.name })) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      applyTextNodeUI(this);
      return r;
    };
    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      applyTextNodeUI(this);
      return r;
    };
  },
  async setup() {
    await hxdEnsureFontLabels();
    for (const n of app.graph?._nodes || app.graph?.nodes || []) applyTextNodeUI(n);
    app.canvas?.setDirty?.(true, true);
  },
});
