// Kandinsky 超分一键建链：两个触发器节点放在
// ⚙️ HXD/🔍 Upscale/Kandinsky 链路 分类下（见 nodes/kandinsky_chain_trigger.py）。
// 用户把触发器放到画布时，onNodeCreated 以创建瞬间的鼠标位置为锚点，
// 建出 Loader→Upscale 链，链下方生成 H_Backdrop 托盘解释参数与模型下载来源，触发器自移除。
import { app } from "../../scripts/app.js";

const T_IMG_LOADER = "KandinskyImageSRLoader";
const T_IMG_UP = "KandinskyImageSRUpscale";
const T_VAE_LOADER = "VAELoader";
const T_VID_LOADER = "KandinskyVideoSRLoader";
const T_VID_UP = "KandinskyVideoSRUpscale";

// Image SR 的官方 VAE：FLUX.1 的 ae.safetensors（节点 tooltip 明确指定）。
const AE_VAE_NAME = "ae";

// 触发器注册名 → 链类型
export const TRIGGER_TO_KIND = {
  KandinskyImageChain: "image",
  KandinskyVideoChain: "video",
};

// Kandinsky SR 模型下载来源（背板说明用，仓库含 diffusion_models/、vae/、latent_upscale_models/）。
export const KANDINSKY_MODEL_URL = "https://huggingface.co/PedroMarinhoDev/Kandinsky-SR-ComfyUI/tree/main";

// 每条链：节点顺序 + 显式连线（from/to 是 nodes 下标）+ 需预设的 widget。
// image：Load Model → Load VAE(ae) → Upscale；Loader.model→Upscale.model，
//        VAELoader.VAE→Upscale.vae，image 口留空由用户接要放大的图。
// video：KVAE 在 loader 里，Upscale 无 vae 口，故不加 VAELoader。
export const KANDINSKY_CHAINS = {
  image: {
    nodes: [T_IMG_LOADER, T_VAE_LOADER, T_IMG_UP],
    links: [
      { from: 0, to: 2, type: "KANDINSKY_IMAGE_SR" },
      { from: 1, to: 2, type: "VAE" },
    ],
    widgets: { 1: { vae_name: AE_VAE_NAME } },
  },
  video: {
    nodes: [T_VID_LOADER, T_VID_UP],
    links: [{ from: 0, to: 1, type: "KANDINSKY_VIDEO_SR" }],
    widgets: {},
  },
};

/* 纯函数：解析建链锚点（=创建瞬间鼠标在画布上的位置）。
   与 T8 一致：ComfyUI 新版在 onNodeCreated 之后才设 node.pos，同步读
   trigger.pos 往往是 [0,0]，graph_mouse 才是定位坐标。优先已设置的 pos。 */
export function resolveAnchorPos(trigger, canvas) {
  const usable = (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && (p[0] !== 0 || p[1] !== 0);
  const tp = trigger?.pos, gm = canvas?.graph_mouse;
  if (usable(tp)) return [...tp];
  if (usable(gm)) return [...gm];
  return [0, 0];
}

/* 纯函数：为下一个节点找不重叠位置（与 T8 同构）。 */
export function findFreePos(graph, x, y, w = 260, h = 120, ignore = null) {
  const GAP = 40;
  const rect = (n) => ({ x: n.pos?.[0] ?? 0, y: n.pos?.[1] ?? 0, w: n.size?.[0] ?? 260, h: n.size?.[1] ?? 120 });
  const overlap = (a, b) => a.x < b.x + b.w + GAP && a.x + a.w + GAP > b.x
    && a.y < b.y + b.h + GAP && a.y + a.h + GAP > b.y;
  const others = (graph?.nodes || []).filter((n) => n && n !== ignore).map(rect);
  for (let i = 0; i < 12; i++) {
    const probe = { x, y: y + i * (h + GAP), w, h };
    if (!others.some((o) => overlap(probe, o))) return [x, probe.y];
  }
  return [x, y + 12 * (h + GAP)];
}

/* 背板托盘文字：解释参数含义（取自节点 define_schema 的 tooltip），并写明 Kandinsky 模型下载来源。 */
export function chainNote(kind) {
  // Markdown 链接：H_Backdrop 已支持 [文字](URL) 渲染为蓝色下划线并可点击打开。
  const dl = "[点击打开模型下载页](" + KANDINSKY_MODEL_URL + ")";
  if (kind === "image") {
    return [
      "# Kandinsky 图像超分链",
      "1. Load Model 的 model 用默认（bf16 或 int8）；int8 约 4.8GB、更快、画质接近 bf16",
      "2. Load VAE 已预置 ae（FLUX.1 官方 VAE）；换成你的模型只需在下拉里选",
      "3. Upscale 接 image；scale 2x / 4x；creativity 0~8，越大细节越多、越偏离原图（默认 4 最稳）",
      "4. tile_batch_size 越大越占显存、不更快；kernels fast 快、exact 逐位一致",
      "5. 模型下载：" + dl,
    ].join("\n");
  }
  return [
    "# Kandinsky 视频超分链",
    "1. Load Models 四个模型用默认；second_gpu 可加第二张卡分担（约多 6.5GB 内存）",
    "2. Upscale 接 video（或 images），二选一；scale 2x / 2.25x / 4x",
    "3. seed 固定可复现；overlap 越大接缝越顺、瓦片越多越慢",
    "4. kernels fast 快、exact 忠于参考；stitch latent 约快 2 倍解码且重叠处更锐",
    "5. window_frames 越长看越多帧（默认 361≈15秒）；encoder auto 自动选编码器",
    "6. 模型下载：" + dl,
  ].join("\n");
}

/* 纯函数：生成背板数据对象（与 hxd_backdrop.js 的 defaultGroup + addGroup 同构）。
   文字区固定在链节点上方，不压住链；带 _hxdKandChain 标记便于识别/清理。 */
export function makeBackdrop(nodes, kind) {
  if (!Array.isArray(nodes) || !nodes.length) return null;
  const PAD = 24;
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const n of nodes) {
    const x = n.pos?.[0] ?? 0, y = n.pos?.[1] ?? 0;
    const w = n.size?.[0] ?? 260, h = n.size?.[1] ?? 120;
    minx = Math.min(minx, x); miny = Math.min(miny, y);
    maxx = Math.max(maxx, x + w); maxy = Math.max(maxy, y + h);
  }
  const note = chainNote(kind);
  const lineCount = note.split("\n").length;
  const textZone = Math.max(150, 66 + lineCount * 24 + 20);
  return {
    id: "hxd_kand_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    x: minx - PAD, y: miny - PAD - textZone,
    w: (maxx - minx) + PAD * 2,
    h: textZone + (maxy - miny) + PAD * 2,
    title: "🔍 Kandinsky 超分链 · 参数说明", note,
    color: "", font: 20, align: "left", textStyle: "plain", badge: "🔍", label: "",
    titleColor: "#4a4a4e", bodyColor: "#242629",
    titleAlpha: 0.92, bodyAlpha: 0.48,
    _hxdKandChain: true,
  };
}

/* 纯函数：背板若罩住其他节点，返回整条链应整体下移的距离。 */
export function backdropAvoidOffset(graph, backdrop, chainNodes, ignore = null) {
  if (!backdrop || !graph) return 0;
  const GAP = 24;
  const inChain = new Set(chainNodes || []);
  const rect = (n) => ({ x: n.pos?.[0] ?? 0, y: n.pos?.[1] ?? 0, w: n.size?.[0] ?? 260, h: n.size?.[1] ?? 120 });
  const others = (graph.nodes || []).filter((n) => n && !inChain.has(n) && n !== ignore).map(rect);
  if (!others.length) return 0;
  const overlap = (a, b) => a.x < b.x + b.w + GAP && a.x + a.w + GAP > b.x
    && a.y < b.y + b.h + GAP && a.y + a.h + GAP > b.y;
  const base = { x: backdrop.x, y: backdrop.y, w: backdrop.w, h: backdrop.h };
  const step = base.h + GAP;
  for (let i = 1; i <= 12; i++) {
    const probe = { ...base, y: base.y + i * step };
    if (!others.some((o) => overlap(probe, o))) return i * step;
  }
  return 12 * step;
}

/* 找节点第一个匹配类型的输入/输出口下标（优先精确匹配 type）。 */
function inputIndex(node, type) {
  if (!node || !Array.isArray(node.inputs)) return -1;
  const byType = node.inputs.findIndex((i) => String(i?.type || "").toUpperCase() === String(type).toUpperCase());
  if (byType >= 0) return byType;
  // 类型名对不上时按口名兜底（如 VAE 口被前端标成 "*"）。
  return node.inputs.findIndex((i) => String(i?.name || "").toLowerCase() === String(type).toLowerCase());
}
function outputIndex(node, type) {
  if (!node || !Array.isArray(node.outputs)) return -1;
  const byType = node.outputs.findIndex((o) => String(o?.type || "").toUpperCase() === String(type).toUpperCase());
  if (byType >= 0) return byType;
  return node.outputs.findIndex((o) => String(o?.name || "").toLowerCase() === String(type).toLowerCase());
}

/* 设节点的 widget 值（按名），兼容 value / setValue 两种写法。 */
function setWidget(node, name, value) {
  const w = node?.widgets?.find((x) => x?.name === name);
  if (!w) return false;
  try { if (typeof w.setValue === "function") w.setValue(value, { node, canvas: app.canvas }); else w.value = value; }
  catch (_) { w.value = value; }
  return true;
}

/* 建链：以 anchor 为起点依次放节点，Loader 输出按 linkType 精确接到 Upscale 输入，
   链首其余输入留空。返回 { nodes, first, last, backdrop }，失败回滚。 */
export function buildKandinskyChain(graph, kind, anchor, ignore = null) {
  const chain = KANDINSKY_CHAINS[kind];
  if (!chain || !graph) return null;
  const created = [];
  const a = Array.isArray(anchor) ? anchor : anchor?.pos;
  let bx = Array.isArray(a) && Number.isFinite(a[0]) ? a[0] : 0;
  const by = Array.isArray(a) && Number.isFinite(a[1]) ? a[1] : 0;
  const ignoreNode = ignore || (anchor && !Array.isArray(anchor) ? anchor : null);

  // 先创建全部节点，再按显式 links 连线（image 链两路汇入 Upscale，非线性的 prev→next）。
  for (const type of chain.nodes) {
    const node = LiteGraph.createNode(type);
    if (!node) {
      for (const n of created) graph.remove(n);
      return null;
    }
    const w = node.size?.[0] || 260, h = node.size?.[1] || 120;
    const pos = findFreePos(graph, bx, by, w, h, ignoreNode);
    node.pos = pos;
    graph.add(node);
    created.push(node);
    bx = pos[0] + w + 40;
  }
  // 预设 widget（如 VAELoader.vae_name = ae），须在节点加入图后、连线前。
  for (const [idx, specs] of Object.entries(chain.widgets || {})) {
    const node = created[Number(idx)];
    for (const [name, value] of Object.entries(specs)) setWidget(node, name, value);
  }
  // 显式连线：from 节点的输出口 → to 节点的输入口，按 type 精确匹配。
  const prev = created[created.length - 1]; // 返回最后一个节点（Upscale）供调用方参考
  for (const link of chain.links || []) {
    const from = created[link.from], to = created[link.to];
    if (!from || !to || typeof from.connect !== "function") continue;
    const outIdx = outputIndex(from, link.type);
    const inIdx = inputIndex(to, link.type);
    if (outIdx >= 0 && inIdx >= 0) from.connect(outIdx, to, inIdx);
  }

  let backdrop = null;
  try {
    if (!graph.extra) graph.extra = {};
    if (!Array.isArray(graph.extra.hxdBackdrops)) graph.extra.hxdBackdrops = [];
    backdrop = makeBackdrop(created, kind);
    if (backdrop) {
      const dy = backdropAvoidOffset(graph, backdrop, created, ignoreNode);
      if (dy > 0) {
        for (const n of created) n.pos = [n.pos[0], n.pos[1] + dy];
        backdrop.y += dy;
      }
      graph.extra.hxdBackdrops.push(backdrop);
    }
  } catch (err) {
    console.warn("[HXD.KandChain] 背板生成失败（不影响建链）", err);
  }
  graph.change?.();
  app.canvas?.setDirty?.(true, true);
  return { nodes: created, first: created[0] || null, last: prev, backdrop };
}

app.registerExtension({
  name: "HXD.KandinskyChain",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    const kind = TRIGGER_TO_KIND[nodeData?.name];
    if (!kind) return;
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = originalCreated?.apply(this, arguments);
      const trigger = this;
      // 同步锁定创建瞬间的位置快照，之后鼠标再动也不影响。
      const anchor = resolveAnchorPos(trigger, app.canvas);
      setTimeout(() => {
        try {
          const res = buildKandinskyChain(app.graph, kind, anchor, trigger);
          console.info("[HXD.KandChain] 建链", kind, "锚点(创建时)", anchor, res ? `${res.nodes.length} 节点` : "失败");
        } catch (err) {
          console.error("[HXD.KandChain] 建链失败", err);
        } finally {
          try { app.graph?.remove?.(trigger); } catch (_) {}
          app.canvas?.setDirty?.(true, true);
        }
      }, 0);
      return r;
    };
  },
});

console.info("[HXD.KandChain] Kandinsky 超分一键建链触发器已加载（添加节点 → ⚙️ HXD/🔍 Upscale/Kandinsky 链路）");
