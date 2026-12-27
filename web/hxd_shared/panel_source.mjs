// 内嵌画板图源。
//
// 原则：
//   1. 节点执行时后端已把收到的上游图按节点 id 存成固定名 temp 图（hxd_panel_src_<id>.png，
//      覆盖），并通过本节点 executed 输出回传 ref。
//   2. 画板前端只「被动接收」本节点的 executed + 直连 LoadImage/LoadImagePath 的 URL，
//      绝不 graphToPrompt / POST /prompt 去重跑上游链（那是任务风暴的根源）。
//   3. 自动路径只取已存在的图；用户点「重新加载」时由 runWorkflowOnce 显式提交一次【局部执行】
//      （queueNodeIds = 画板下游连到的输出节点），只重跑画板这条链，绝不全局 run。
//      绝不自动排队、绝不构造局部预览任务。
import { api } from "../../../scripts/api.js";
import { app } from "../../../scripts/app.js";
import { collectAncestorIds, parseImageWidget } from "./panel_ancestors.mjs";

export const SOURCE_KEY = "hxd_panel_source";
const LEGACY_KEY = "hxd_crop_source";
const PANEL_FILE_PREFIX = "hxd_panel_src_";

// 实时刷新自身发起的 app.queuePrompt 计数：统一退出机制据此区分「用户执行下一条命令」与
// 「实时刷新自动局部重跑」，避免实时刷新刚启动就被自己关掉。
// 必须挂在 globalThis 上：panel_source.mjs 同时被带/不带 ?v= 的 URL 导入，ES 模块按 URL
// 缓存会产生多份实例，模块级变量会各自为政，导致发起方与判定方读不到同一份深度。
const LIVE_QUEUE_KEY = "__hxdLiveRefreshQueueDepth";
export function isLiveRefreshQueue() {
  return (globalThis[LIVE_QUEUE_KEY] || 0) > 0;
}

// 与后端 nodes/helpers/panel_source.py 完全一致的清洗规则。
function _safeId(nodeId) {
  const raw = nodeId == null ? "" : String(nodeId);
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64).replace(/^_+|_+$/g, "") || "0";
}
/** 节点"收到的输入图"固定名（与后端 panel_filename 一致）。 */
export function panelSourceFilename(nodeId) {
  return `${PANEL_FILE_PREFIX}${_safeId(nodeId)}.png`;
}
/** 节点"产出/输出图"固定名（与后端 panel_output_filename 一致）——下游画板连本节点输出时读它。 */
export function panelOutputFilename(nodeId) {
  return `hxd_panel_out_${_safeId(nodeId)}.png`;
}

export function refUrl(ref, typeDefault = "temp") {
  const q = new URLSearchParams({
    filename: String(ref?.filename || ""),
    type: String(ref?.type || typeDefault),
    rand: String(Date.now()),
  });
  if (ref?.subfolder) q.set("subfolder", String(ref.subfolder));
  return api.apiURL(`/view?${q}`);
}

/** 本节点固定名源图的 URL（不探测，交给 img.onerror / previewExists）。 */
export function panelSourceUrl(nodeId) {
  return refUrl({ filename: panelSourceFilename(nodeId), type: "temp" });
}

/** 探测 /view 资源是否还在（HEAD 不支持退回 GET 后立刻取消 body）。不写任何文件。 */
export async function panelSourceExists(ref) {
  const q = new URLSearchParams({
    filename: String(ref?.filename || ""),
    type: String(ref?.type || "temp"),
  });
  if (ref?.subfolder) q.set("subfolder", String(ref.subfolder));
  const url = api.apiURL(`/view?${q}`);
  try {
    const r = await fetch(url, { method: "HEAD", cache: "no-store" });
    if (r.ok) return true;
  } catch (_) { /* 老 server 不支持 HEAD */ }
  try {
    const r = await fetch(url, { method: "GET", cache: "no-store" });
    try { await r.body?.cancel?.(); } catch (_) {}
    return r.ok;
  } catch (_) { return false; }
}

/**
 * 找到画板图像输入口连线的上游节点 id（零渲染，纯读图拓扑）。
 * 画板（如 Painter）常接在 InpaintCrop / VAE Decode 等处理节点之后：那个上游节点
 * 执行时后端已把它收到的图存成 hxd_panel_src_<上游id>.png，画板直接读即可。
 */
export function upstreamSourceId(node, inputNames = ["image", "图像", "background", "背景"]) {
  const input = (node?.inputs || []).find((it) => inputNames.includes(it.name));
  const link = input?.link ?? input?.links?.[0];
  if (link == null) return null;
  try {
    return app.graph?.getLink?.(link)?.origin_id ?? null;
  } catch (_) { return null; }
}

/** 解析 DisplayAny 的缓存图引用：优先执行回传的 images，其次 hxd_cache 清单。 */
function displayAnyImageRef(node) {
  const ref = node.properties?.hxd_display_preview?.images?.[0];
  if (ref?.filename) return ref;
  const cache = node.widgets?.find((w) => w.name === "hxd_cache")?.value;
  if (!cache) return null;
  let parsed;
  try { parsed = typeof cache === "string" ? JSON.parse(cache) : cache; } catch (_) { return null; }
  const first = parsed?.files?.[0];
  if (typeof first !== "string" || !first) return null;
  const norm = first.replaceAll("\\", "/");
  const filename = norm.split("/").pop();
  if (!filename) return null;
  const type = /\/temp\//i.test(norm) ? "temp"
    : /\/input\//i.test(norm) ? "input"
    : /\/output\//i.test(norm) ? "output" : "temp";
  return { filename, type, subfolder: "" };
}

/**
 * 读单个节点"自身的图"：若它是 LoadImage/LoadImagePath 系列，直接拼 /view URL（零渲染）；
 * 否则探测它执行后存的固定名图 hxd_panel_out_<id>.png / hxd_panel_src_<id>.png。
 * 供 resolvePanelSource 沿上游链回溯用——跳过不存图的核心处理节点（缩放等），
 * 找到最近的可见图源。返回 null 表示该节点没有可显示的图。
 */
async function nodeImageUrl(node) {
  if (!node) return null;
  const cls = node.comfyClass || node.type;
  // DisplayAny 的预览图名为 hxd_display_<uuid>.png，路径记在 preview.images / hxd_cache。
  if (cls === "DisplayAny" || cls === "H_DisplayAny") {
    const ref = displayAnyImageRef(node);
    return ref ? refUrl(ref) : null;
  }
  // 直连 loader：读 widget 文件名拼 URL（与画板 loaderInfo 同规则，零渲染）。
  if (cls === "LoadImagePath") {
    const widget = node.widgets?.find((w) => w.name === "path");
    const value = widget?.value;
    return value
      ? api.apiURL(`/hxd/api/folders/preview?path=${encodeURIComponent(value)}&t=${Date.now()}`)
      : null;
  }
  if (cls === "LoadImage" || cls === "LoadImageOutput") {
    const widget = node.widgets?.find((w) => ["image", "图像"].includes(w.name));
    const ref = parseImageWidget(widget?.value);
    if (!ref) return null;
    const q = new URLSearchParams({ filename: ref.filename, type: ref.type, rand: String(Date.now()) });
    if (ref.subfolder) q.set("subfolder", ref.subfolder);
    return api.apiURL(`/view?${q}`);
  }
  // 处理节点：优先它存的输出图（连谁的输出显示谁的图），再退到输入图。
  const id = node.id;
  if (id == null) return null;
  for (const out of [true, false]) {
    const ref = { filename: out ? panelOutputFilename(id) : panelSourceFilename(id), type: "temp", subfolder: "" };
    if (await panelSourceExists(ref)) return refUrl(ref);
  }
  return null;
}

/**
 * 解析图源，返回可显示 URL 或 null。顺序：
 *   1) loaderFor(node)：直连 LoadImage / LoadImagePath 拼 URL（零渲染）。
 *   2) 本节点上次执行存的固定名 temp 图（探测存在才用）。
 *   3) 沿图像输入口向上回溯，逐跳找最近的可见图源：
 *      - 直连上游的输出图 hxd_panel_out_<id>.png（连谁输出显示谁，优先）；
 *      - 再往上跳（跳过不存图的核心处理节点，如缩放/调色/VAE Decode），
 *        直到某个 LoadImage widget 或某画板节点存的固定名图。
 * 绝不 POST /prompt。返回 null 时调用方应提示「运行工作流以加载上游图像」。
 *
 * 关键：核心缩放节点不返回 ui、不调 panel_ui，磁盘上没有它的 hxd_panel_* 图；
 * 只看直接上游会空板。回溯让画板能显示链路源图（未 Run）或最近处理节点的输出图。
 */
export async function resolvePanelSource(node, loaderFor, inputNames) {
  const direct = await loaderFor(node);
  if (direct) return direct;
  const ownId = node?.id;
  // 原有优先级第一：本节点自己上次执行收到的源图（它已含上游处理结果，最贴合当前链）。
  if (ownId != null) {
    const ref = { filename: panelSourceFilename(ownId), type: "temp", subfolder: "" };
    if (await panelSourceExists(ref)) return refUrl(ref);
  }
  const names = inputNames || ["image", "图像", "background", "背景"];
  const upId = upstreamSourceId(node, names);
  if (upId != null && String(upId) !== String(ownId)) {
    // 直接上游：先看它存的固定名图（语义"连谁输出显示谁"）。
    const upNode = app.graph?.getNodeById?.(upId);
    const upUrl = await nodeImageUrl(upNode);
    if (upUrl) return upUrl;
    // 新增：再沿链向上回溯，跳过不存图的核心处理节点（缩放等），找最近的可见图源。
    const ancestors = collectAncestorIds(upId, (id) => {
      const n = app.graph?.getNodeById?.(id);
      return n ? upstreamSourceId(n, names) : null;
    });
    for (const aid of ancestors) {
      const url = await nodeImageUrl(app.graph?.getNodeById?.(aid));
      if (url) return url;
    }
  }
  return null;
}

/**
 * 订阅「本节点」执行完成，被动接收后端回传的源图 ref。
 * 只在 event.detail.node 与 node.id 相等时触发；其它节点执行一概忽略，不会自激。
 * 返回取消订阅函数。
 */
export function watchPanelSource(node, onUrl, onUpstreamDone, inputNames, onIncoming) {
  // 关键：node.id 在 createNode 时是 -1，graph.add 才分配真实 id。订阅闭包若固定 ownId
  // 会导致 executed 事件的 node id 永远不匹配（画板/输入回传全收不到）。必须每次动态读。
  const ownId = () => String(node?.id ?? "");
  const handler = (event) => {
    const nid = String(event.detail?.node ?? "");
    if (nid === ownId()) {
      const out = event.detail?.output || {};
      const ref = (out[SOURCE_KEY] || out[LEGACY_KEY] || [])[0];
      if (ref?.filename) onUrl(refUrl(ref));
      // 连线输入的布局框随 executed 回传，交给调用方暂存（不自动写画板状态）。
      const inc = (out.hxd_layout_incoming || [])[0];
      // 执行时画布尺寸（width/height 入参，接上游连线时为真实值）：供导入 JSON 还原
      // abs_centralized 中心化坐标。其他画板不回传 hxd_layout_canvas，canvas 恒为空，零影响。
      const canvas = (out.hxd_layout_canvas || [])[0];
      if (onIncoming && ((inc && Array.isArray(inc.boxes)) || canvas)) onIncoming(inc, canvas);
      return;
    }
    // 真正的上游节点执行完成：后端刚存好它的输出图，通知画板重新解析（零 POST）。
    // 每次事件都动态解析上游 id，避免订阅时还没连线导致缓存失效。
    if (onUpstreamDone && nid) {
      const upId = String(upstreamSourceId(node, inputNames) ?? "");
      if (upId && nid === upId) onUpstreamDone();
    }
  };
  api.addEventListener("executed", handler);
  // 核心处理节点（缩放/调色/VAE Decode…）不返回 ui → 不会广播 executed，
  // watchPanelSource 单靠 executed 收不到它们的完成通知。补一个【终态】被动监听：
  // 整图执行成功后触发一次刷新（只读已有图 / 拼 URL，零 POST、不重跑上游）。
  // 与 runWorkflowOnce 的 execution_success 同理，属终态事件，不构成执行→提交自激。
  const doneHandler = () => { if (onUpstreamDone) onUpstreamDone(); };
  api.addEventListener("execution_success", doneHandler);
  return () => {
    api.removeEventListener("executed", handler);
    api.removeEventListener("execution_success", doneHandler);
  };
}

/** 载入工作流时 loader 的 configure/callback/连线会连着触发多次，合并成一次。 */
export function scheduleRefresh(state, fn, delay = 220) {
  const key = "hxd_preview_refresh_timer";
  clearTimeout(state[key]);
  state[key] = setTimeout(() => {
    delete state[key];
    if (!state.disposed) fn();
  }, delay);
}

/**
 * 从画板节点向下遍历，收集它连到的【输出节点】id（partial execution 目标）。
 *
 * ComfyUI 的局部执行（partial_execution_targets）只认 OUTPUT_NODE：画板本身是中间节点，
 * 直接传它自己的 id 会被后端判 prompt_no_outputs。必须沿画板输出连线向下走到输出节点，
 * 把这些输出 id 作为 queueNodeIds —— 执行引擎只跑「输出 + 它的依赖链」，画板在链里会被
 * 重算，而图中其它无关分支不会执行。这正是「只重渲染画板自己」的语义。
 *
 * 兼容各版本：优先用 graph.links 解析 origin/target；节点 output_node 标记读
 * constructor.nodeData?.output_node（1.61）或 node.output_node（旧）。找不到输出节点时
 * 返回空数组，调用方应提示用户把画板连到 SaveImage / PreviewImage 等输出。
 */
export function collectOutputTargets(node, graph) {
  const out = [];
  const seen = new Set();
  const g = graph || node?.graph || app.graph;
  const isOutput = (n) => {
    if (!n) return false;
    try {
      if (n.constructor?.nodeData?.output_node === true) return true;
      if (n.constructor?.nodeData?.output_node === false) return false;
    } catch (_) { /* ignore */ }
    return n.output_node === true || n.type === "SaveImage" || n.type === "PreviewImage";
  };
  const walk = (cur) => {
    if (!cur || seen.has(cur.id)) return;
    seen.add(cur.id);
    if (isOutput(cur)) { out.push(String(cur.id)); return; }
    for (const slot of cur.outputs || []) {
      const ids = [];
      if (Array.isArray(slot.links)) ids.push(...slot.links);
      else if (slot.link != null) ids.push(slot.link);
      for (const lid of ids) {
        let link = null;
        try { link = g?.getLink?.(lid) ?? null; } catch (_) { /* ignore */ }
        if (!link) link = g?.links?.get?.(lid) ?? g?.links?.[lid] ?? null;
        const targetId = link?.target_id ?? link?.[3];
        if (targetId == null) continue;
        walk(g?.getNodeById?.(targetId));
      }
    }
  };
  walk(node);
  return out;
}

/**
 * 用户手动点「重新加载」时，提交一次【局部执行】：只重跑画板所在链。
 *
 * 与自动刷新的分界：
 *   - 自动路径（executed 事件、loader 变化、configure）永远只读已有图，不排队；
 *   - 只有这个显式按钮提交一次局部执行（queueNodeIds=画板下游输出节点），不全局 run；
 *   - 不构造局部预览任务、不订阅 executing、不形成「执行→提交→再执行」自激。
 *
 * beforeRun 用来在提交前同步面板状态（Painter 的隐藏 state / 局部重绘的磁盘蒙版 /
 * 裁剪框 widget）。afterRun 在 execution_success 后调用，只重取缓存图，不排队。
 */
export async function runWorkflowOnce(state, { node, targets: explicitTargets, beforeRun, afterRun, onSettle, status, liveRefresh = false } = {}) {
  if (!state || state.runBusy) {
    status?.("已有运行在进行中");
    return false;
  }
  // 显式 targets 用于「自身即输出」的分析节点直接运行；默认仍按下游输出节点局部执行。
  const targets = Array.isArray(explicitTargets)
    ? explicitTargets.map(String)
    : collectOutputTargets(node);
  if (!targets.length) {
    status?.("请把画板输出连到保存/预览节点后再重载");
    return false;
  }
  try {
    if (typeof beforeRun === "function") await beforeRun();
  } catch (error) {
    status?.(`同步失败：${error?.message || error}`);
    return false;
  }
  state.runBusy = true;
  let done = false;
  let timer = null;
  const finish = (ok, message) => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    api.removeEventListener("execution_success", onSuccess);
    api.removeEventListener("execution_error", onError);
    api.removeEventListener("execution_interrupted", onError);
    state.runBusy = false;
    status?.(message);
    if (ok && typeof afterRun === "function") {
      try { afterRun(); } catch (_) { /* 刷新失败不影响已提交的运行 */ }
    }
    if (typeof onSettle === "function") {
      try { onSettle(ok); } catch (_) { /* 结算回调异常不影响解锁 */ }
    }
  };
  const onSuccess = () => finish(true, "运行完成");
  const onError = () => finish(false, "运行失败");
  api.addEventListener("execution_success", onSuccess);
  api.addEventListener("execution_error", onError);
  api.addEventListener("execution_interrupted", onError);
  // 没收到终态事件也要解锁，避免按钮永久禁用。
  timer = setTimeout(() => finish(true, "已提交运行"), 60000);
  try {
    status?.("已提交局部运行…");
    // 第三参数 queueNodeIds → api.queuePrompt 的 partial_execution_targets。
    // 后端 on_prompt_handler 会把数字 id 统一成字符串，避免 prompt_no_outputs。
    let result;
    if (liveRefresh) {
      globalThis[LIVE_QUEUE_KEY] = (globalThis[LIVE_QUEUE_KEY] || 0) + 1;
      try { result = await app.queuePrompt(0, 1, { queueNodeIds: targets }); }
      finally { globalThis[LIVE_QUEUE_KEY] = Math.max(0, (globalThis[LIVE_QUEUE_KEY] || 1) - 1); }
    } else {
      result = await app.queuePrompt(0, 1, { queueNodeIds: targets });
    }
    if (result === false) finish(false, "运行未提交");
    return true;
  } catch (error) {
    finish(false, `运行提交失败：${error?.message || error}`);
    return false;
  }
}
