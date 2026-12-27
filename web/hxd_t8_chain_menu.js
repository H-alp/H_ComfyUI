// T8 一键建链：两个「创建 T8 节点链」触发器节点放在
// ⚙️ HXD/⚡ Speed/Qwen2.1（T8） 分类下（见 nodes/t8_chain_trigger.py）。
// 用户把触发器放到画布时，onNodeCreated 以触发器落点（=鼠标位置）为锚点建链，
// 新节点依次右排并避开已有节点，随后移除触发器自身。不用全局右键菜单钩子。
import { app } from "../../scripts/app.js";

const T_BLOCK = "QwenImage21BlockCacheT8";
const T_SPECTRUM = "QwenImage21SpectrumT8";
const T_SAGE = "QwenImage21SageAttentionT8";
// ComfyUI 核心官方节点（nodes_model_advanced.py）：无 Sage 时的注意力后端替代。
const T_ATTN_BACKEND = "ModelAttentionBackend";

// 触发器注册名 → 档位（见 nodes/t8_chain_trigger.py 的 NODE_CLASS_MAPPINGS）
export const TRIGGER_TO_PRESET = {
  T8ChainConservative: "conservative",
  T8ChainSageCombo: "sage_combo",
};

// 参数策略：不写死阈值。T8 节点创建时自带官方默认（Block 0.03/0.15、Spectrum 0.08/0.25，
// 两段按进度 0.10/0.90/0.35 切换），即官方调校的画质优先起步值，且随版本更新。
// 建链只负责串接，不覆盖节点默认参数——硬编码会把值锁死在某一版、且无法跟随官方改进。

// 后端探测结果：null=未知（未查到，按最保守处理）。
export const backendStatus = { sage: null, kitchen: null };

// 同一触发器可能被 ComfyUI 在创建与加入图两个阶段各触发一次 onNodeCreated，
// 用 WeakSet 保证每个触发器只展开一次链；钩子本身也按档位做幂等登记。
const BUILT_TRIGGERS = new WeakSet();

export const T8_PRESETS = {
  conservative: {
    label: "保守组合（推荐，画质最接近）",
    nodes: [T_BLOCK, T_SPECTRUM],
  },
  sage_combo: {
    label: "Sage 组合",
    nodes: [T_SAGE, T_BLOCK, T_SPECTRUM],
  },
};

/* 纯函数：把 widget 值写到节点。找不到 widget 则跳过，不影响建链。 */
export function applyWidgets(node, values) {
  if (!node || !values) return 0;
  let applied = 0;
  for (const [key, val] of Object.entries(values)) {
    const w = node.widgets?.find((it) => it && it.name === key);
    if (w) {
      w.value = val;
      if (typeof w.callback === "function") {
        try { w.callback(val); } catch (_) { /* 回调失败不影响建链 */ }
      }
      applied += 1;
    }
  }
  return applied;
}

/* 纯函数：找节点第一个 MODEL 输入 / 输出口下标。 */
export function modelInputIndex(node) {
  return node && Array.isArray(node.inputs)
    ? node.inputs.findIndex((i) => String(i?.type || "").toUpperCase() === "MODEL") : -1;
}
export function modelOutputIndex(node) {
  return node && Array.isArray(node.outputs)
    ? node.outputs.findIndex((o) => String(o?.type || "").toUpperCase() === "MODEL") : -1;
}

/* 纯函数：无 Sage 时替代链首的注意力后端节点配置。
   有 Kitchen → 官方 ModelAttentionBackend + 'comfy kitchen attention'；
   无 Kitchen → 同一官方节点 + 'pytorch attention'（保底，不让节点失效）。 */
export function attentionFallbackNode() {
  return {
    type: T_ATTN_BACKEND,
    widgets: { attention: backendStatus.kitchen === true ? "comfy kitchen attention" : "pytorch attention" },
    title: backendStatus.kitchen === true ? "Model Attention Backend (Kitchen)" : "Model Attention Backend (PyTorch)",
  };
}

/* 纯函数：解析建链锚点（=鼠标在画布上的位置）。
   触发器 pos 由官方按搜索框弹窗位置落点（含弹窗偏移），并非鼠标点；
   画布 graph_mouse 才是当前鼠标的图坐标，故优先取它，缺失时再回退触发器 pos。 */
export function resolveAnchorPos(trigger, canvas) {
  const usable = (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && (p[0] !== 0 || p[1] !== 0);
  const gm = canvas?.graph_mouse, tp = trigger?.pos;
  if (usable(gm)) return [...gm];
  if (usable(tp)) return [...tp];
  return [0, 0];
}

/* 纯函数：解析建链目标图。
   子图浮窗用第二个 LGraphCanvas 直接编辑子图，此时 app.canvas 仍是主画布；
   浮窗打开期间（__hxdBackdropFloatCanvas 常驻）若无明确归属主画布，一律归浮窗子图，
   避免「onNodeCreated 时 trigger.graph 尚未赋值 / activeSubgraph 已还原」的时序竞争。 */
export function resolveTargetGraph(trigger) {
  const floatCanvas = globalThis.__hxdActiveFloatCanvas || globalThis.__hxdBackdropFloatCanvas;
  if (floatCanvas?.graph && (!trigger?.graph || trigger.graph === floatCanvas.graph)) {
    return floatCanvas.graph;
  }
  if (trigger?.graph) return trigger.graph;
  try {
    const pinia = globalThis.document?.querySelector?.("#vue-app")
      ?.__vue_app__?.config?.globalProperties?.$pinia;
    const activeSub = pinia?._s?.get?.("workflow")?.activeSubgraph;
    if (activeSub && activeSub !== app.graph) return activeSub;
  } catch (_e) {}
  return app.canvas?.graph || app.graph;
}

/* 纯函数：为下一个节点找不重叠的位置。从传入坐标起，若与 graph 已有节点矩形
   重叠则向下平移（逐次 +h+40），最多 12 次，避免整块盖在上一个节点上。 */
export function findFreePos(graph, x, y, w = 260, h = 120, ignore = null) {
  const GAP = 40;
  const rect = (n) => ({
    x: n.pos?.[0] ?? 0, y: n.pos?.[1] ?? 0,
    w: n.size?.[0] ?? 260, h: n.size?.[1] ?? 120,
  });
  const overlap = (a, b) => a.x < b.x + b.w + GAP && a.x + a.w + GAP > b.x
    && a.y < b.y + b.h + GAP && a.y + a.h + GAP > b.y;
  const others = (graph?.nodes || []).filter((n) => n && n !== ignore).map(rect);
  for (let i = 0; i < 12; i++) {
    const probe = { x, y: y + i * (h + GAP), w, h };
    if (!others.some((o) => overlap(probe, o))) return [x, probe.y];
  }
  return [x, y + 12 * (h + GAP)];
}

/* 交代用户的话：按实际建成的档位/后端生成 Markdown，写进背板 note。
   用 H_Backdrop 支持的语法：# 标题、• 列表、> 引用、--- 分割线、`代码`。 */
export function chainBackdropNote(presetKey, backendChoice, sageAvailable) {
  const tier = presetKey === "sage_combo" ? "Sage 组合" : "保守组合（画质优先·推荐）";
  const lines = [
    `# T8 加速链 · ${tier}`,
    "1. 模型加载器 MODEL → 最左节点；最右节点 → KSampler",
    "2. 参数用官方默认，不用改",
    "- 阈值越高越快但越改细节；人像别超 Block 0.03 / Spectrum 0.08",
  ];
  if (presetKey === "sage_combo") {
    lines.push(backendChoice
      ? `- 未装 Sage，已用官方 ${backendChoice.title.includes("Kitchen") ? "Kitchen" : "PyTorch"} 后端`
      : "- 注意力：T8 Sage（`backend_mode=sage`）");
  }
  return lines.join("\n");
}

/* 纯函数：为建好的链生成一个 H_Backdrop 背板数据对象（与 hxd_backdrop.js 的
   defaultGroup + addGroup 同构），框住整条链，note 写入交代用户的话。
   只产出数据，由调用方 push 进 graph.extra.hxdBackdrops 并触发 change。 */
export function makeChainBackdrop(nodes, presetKey, backendChoice, sageAvailable) {
  if (!Array.isArray(nodes) || !nodes.length) return null;
  const PAD = 24;
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const n of nodes) {
    const x = n.pos?.[0] ?? 0, y = n.pos?.[1] ?? 0;
    const w = n.size?.[0] ?? 260, h = n.size?.[1] ?? 120;
    minx = Math.min(minx, x); miny = Math.min(miny, y);
    maxx = Math.max(maxx, x + w); maxy = Math.max(maxy, y + h);
  }
  const note = chainBackdropNote(presetKey, backendChoice, sageAvailable);
  // H_Backdrop 的 note 从背板顶部标题栏下方开始铺到底部。为让文字只落在链节点
  // 上方的留白、不压住链，文字区高度按行数给足（起点约 66px + 每行 24px + 底留白）。
  const lineCount = note.split("\n").length;
  const textZone = Math.max(150, 66 + lineCount * 24 + 20);
  return {
    id: "hxd_t8_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    x: minx - PAD, y: miny - PAD - textZone,
    w: (maxx - minx) + PAD * 2,
    h: textZone + (maxy - miny) + PAD * 2,
    title: "⚡ T8 加速链 · 使用说明", note,
    color: "", font: 20, align: "left", textStyle: "plain", badge: "⚡", label: "",
    titleColor: "#4a4a4e", bodyColor: "#242629",
    titleAlpha: 0.92, bodyAlpha: 0.48,
    _hxdT8Chain: true, // 标记：本链自动生成，便于将来识别/清理
  };
}

/* 纯函数：链节点若压住其他节点，返回整条链应整体下移的最小距离（避让）。
   按链节点矩形而非背板文字区计算，避免背板高度把链一次推离鼠标落点很远。 */
export function backdropAvoidOffset(graph, backdrop, chainNodes, ignore = null) {
  if (!backdrop || !graph || !Array.isArray(chainNodes) || !chainNodes.length) return 0;
  const GAP = 24;
  const inChain = new Set(chainNodes);
  const rect = (n) => ({
    x: n.pos?.[0] ?? 0, y: n.pos?.[1] ?? 0,
    w: n.size?.[0] ?? 260, h: n.size?.[1] ?? 120,
  });
  const others = (graph.nodes || []).filter((n) => n && !inChain.has(n) && n !== ignore).map(rect);
  if (!others.length) return 0;
  const hitX = (a, b) => a.x < b.x + b.w + GAP && a.x + a.w + GAP > b.x;
  let dy = 0;
  for (const cr of chainNodes.map(rect)) {
    for (const o of others) {
      if (!hitX(cr, o)) continue;
      const need = o.y + o.h + GAP - cr.y;
      if (need > dy && cr.y + dy < o.y + o.h + GAP) dy = need;
    }
  }
  return dy > 0 ? Math.ceil(dy / 10) * 10 : 0;
}

/* 建链：以 anchor 落点为起始，依次串 preset.nodes（或注意力替代链），
   链首 MODEL 输入留空，不接任何来源。返回 { nodes, first, last }，失败回滚。
   sageAvailable: 已装 T8 Sage 则用 Sage 节点；未装则用官方注意力后端替代链首。
   T8 节点参数一律保留官方默认，不覆盖。 */
export function buildT8Chain(graph, presetKey, anchor, sageAvailable = true, ignore = null) {
  const preset = T8_PRESETS[presetKey];
  if (!preset || !graph) return null;
  const created = [];
  const a = Array.isArray(anchor) ? anchor : anchor?.pos;
  let bx = Array.isArray(a) && Number.isFinite(a[0]) ? a[0] : 0;
  const by = Array.isArray(a) && Number.isFinite(a[1]) ? a[1] : 0;
  const ignoreNode = ignore || (anchor && !Array.isArray(anchor) ? anchor : null);

  // Sage 档且未装 Sage → 用官方注意力后端替代 T_SAGE 作为链首。
  let types = [...preset.nodes];
  let backendChoice = null;
  if (presetKey === "sage_combo" && !sageAvailable) {
    backendChoice = attentionFallbackNode();
    types = [backendChoice.type, ...types.filter((t) => t !== T_SAGE)];
  }

  let prev = null;
  let prevOut = -1;
  for (const type of types) {
    const node = LiteGraph.createNode(type);
    if (!node) {
      for (const n of created) graph.remove(n);
      return null;
    }
    const w = node.size?.[0] || 260, h = node.size?.[1] || 120;
    const pos = findFreePos(graph, bx, by, w, h, ignoreNode);
    node.pos = pos;
    graph.add(node);
    // 只有替代后端节点需按探测结果写 backend；T8 节点保留官方默认参数，不写死。
    if (backendChoice && type === T_ATTN_BACKEND) {
      applyWidgets(node, backendChoice.widgets);
      node.title = backendChoice.title;
    }
    if (prev && prevOut >= 0 && typeof prev.connect === "function") {
      const inIdx = modelInputIndex(node);
      if (inIdx >= 0) prev.connect(prevOut, node, inIdx);
    }
    created.push(node);
    prev = node;
    prevOut = modelOutputIndex(node);
    bx = pos[0] + w + 40; // 下一个右排，findFreePos 再按重叠下移
  }
  // 链下方加 H_Backdrop 背板，写入交代用户的话（与 hxd_backdrop.js 共用数据契约）。
  let backdrop = null;
  try {
    if (!graph.extra) graph.extra = {};
    if (!Array.isArray(graph.extra.hxdBackdrops)) graph.extra.hxdBackdrops = [];
    backdrop = makeChainBackdrop(created, presetKey, backendChoice, sageAvailable);
    if (backdrop) {
      // 背板若罩住其他节点，整条链连同背板一起下移到空位，避免压在别的节点上。
      const dy = backdropAvoidOffset(graph, backdrop, created, ignoreNode);
      if (dy > 0) {
        for (const n of created) n.pos = [n.pos[0], n.pos[1] + dy];
        backdrop.y += dy;
      }
      graph.extra.hxdBackdrops.push(backdrop);
    }
  } catch (err) {
    console.warn("[HXD.T8ChainMenu] 背板生成失败（不影响建链）", err);
  }
  graph.change?.();
  app.canvas?.setDirty?.(true, true);
  return { nodes: created, first: created[0] || null, last: prev, backdrop };
}

// 后端探测：Sage / Kitchen 可用性（未知时 Sage 按未装、Kitchen 按无处理）。
async function refreshBackendStatus() {
  try {
    const res = await fetch("/hxd/api/t8/status");
    if (res.ok) {
      const data = await res.json();
      backendStatus.sage = data.sage_available === true;
      backendStatus.kitchen = data.kitchen_available === true;
      console.info("[HXD.T8ChainMenu] Sage:", backendStatus.sage, "Kitchen:", backendStatus.kitchen);
    }
  } catch (_) {
    backendStatus.sage = null;
    backendStatus.kitchen = null;
  }
}
refreshBackendStatus();

app.registerExtension({
  name: "HXD.T8ChainMenu",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    const presetKey = TRIGGER_TO_PRESET[nodeData?.name];
    if (!presetKey || nodeType.prototype?._hxdT8ChainPreset === presetKey) return;

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype._hxdT8ChainPreset = presetKey;
    nodeType.prototype.onNodeCreated = function () {
      const r = originalCreated?.apply(this, arguments);
      const trigger = this;
      if (BUILT_TRIGGERS.has(trigger)) return r;
      BUILT_TRIGGERS.add(trigger);
      // 关键：在 onNodeCreated 同步这一瞬锁定创建位置快照与所属图。
      // 不能等到 setTimeout 里再读 graph_mouse——那一拍内鼠标可能被挪动，graph_mouse 已变成新位置，
      // 链就会建到"挪动后"的地方。此刻 trigger.pos 可能还没被 ComfyUI 设置，故回退到 graph_mouse。
      // 目标图按节点归属 / 浮窗作用域解析：浮窗的 app.canvas 仍是主画布，
      // 不能拿 app.canvas.graph 覆盖已经归属子图的 trigger.graph。
      const targetGraph = resolveTargetGraph(trigger);
      const floatCanvas = globalThis.__hxdActiveFloatCanvas || globalThis.__hxdBackdropFloatCanvas;
      const anchorCanvas = floatCanvas?.graph === targetGraph ? floatCanvas : app.canvas;
      const anchor = resolveAnchorPos(trigger, anchorCanvas);
      setTimeout(() => {
        try {
          const avail = backendStatus.sage === true;
          const res = buildT8Chain(targetGraph, presetKey, anchor, avail, trigger);
          console.info("[HXD.T8ChainMenu] 建链", presetKey,
            "目标图", targetGraph === app.graph ? "主画布" : "子图/浮窗",
            "锚点(创建时)", anchor, res ? `${res.nodes.length} 节点` : "失败");
        } catch (err) {
          console.error("[HXD.T8ChainMenu] 建链失败", err);
        } finally {
          try { targetGraph?.remove?.(trigger); } catch (_) {}
          targetGraph?.setDirtyCanvas?.(true, true);
          app.canvas?.setDirty?.(true, true);
          const floatCanvas = globalThis.__hxdBackdropFloatCanvas;
          if (floatCanvas?.graph === targetGraph) floatCanvas.setDirty?.(true, true);
        }
      }, 0);
      return r;
    };
  },
});

console.info(`[HXD.T8ChainMenu] T8 一键建链触发器已加载（添加节点 → ⚙️ HXD/⚡ Speed/Qwen2.1（T8））`);
