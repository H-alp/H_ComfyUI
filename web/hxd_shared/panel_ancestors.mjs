// 画板图源的上游回溯纯函数（零 import，node 可直接测）。
//
// 用途：上游接核心处理节点（缩放/调色/VAE Decode 等）时，这些节点既不返回 ui
// （不广播 executed），也不调 panel_ui 存固定名图，画板按"只看直接上游"会空板。
// 本模块提供沿图像输入连线向上回溯的纯逻辑，跳过这类节点找到最近的可用图源
// （LoadImage widget 或本项目画板节点存的 hxd_panel_out/src 图）。

/** 沿 upstreamOf(id) 回溯祖先 id；去重、防环、限深。起点自身不含在结果内。 */
export function collectAncestorIds(startId, upstreamOf, maxDepth = 12) {
  const out = [];
  if (startId == null) return out;
  const seen = new Set([String(startId)]);
  let cur = startId;
  for (let i = 0; i < maxDepth; i += 1) {
    let next;
    try { next = upstreamOf(cur); } catch (_) { break; }
    if (next == null) break;
    const key = String(next);
    if (seen.has(key)) break;
    seen.add(key);
    out.push(next);
    cur = next;
  }
  return out;
}

/** 解析 LoadImage 的 image widget 值 → {filename, type, subfolder}；脏值返回 null。 */
export function parseImageWidget(value) {
  if (!value || value === "无") return null;
  const raw0 = String(value).replaceAll("\\", "/");
  const annotated = raw0.match(/\[(input|output|temp)\]\s*$/);
  const type = annotated?.[1] || "input";
  const raw = annotated ? raw0.slice(0, annotated.index).trim() : raw0;
  const parts = raw.split("/");
  const filename = parts.pop();
  if (!filename) return null;
  return { filename, type, subfolder: parts.join("/") };
}
