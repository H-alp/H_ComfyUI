// HXD 通用「高级 ▾」折叠显隐纯函数。
// 用于把任意 widget（含 DOMWidget 画板）收进高级面板：折叠→hidden=true，展开→false。
// 只做映射，不依赖 DOM / app，便于 Node 离线测试。
// 具体挂载/持久化由各节点扩展负责（参考 hxd_transform_advanced.js / hxd_nuke_merge.js）。
// 锁高单独放在 node_height_lock.mjs，兼容旧缓存的本模块时不会因缺导出导致扩展加载失败。
export { hxdVisibleNodeHeight, hxdAttachNodeHeightLock } from "./node_height_lock.mjs";

/**
 * @param {string[]} names 需要随高级面板显隐的 widget 名
 * @param {boolean} expanded 面板是否展开
 * @returns {Record<string, boolean>} name -> hidden
 */
export function hxdAdvancedToggleHidden(names = [], expanded = false) {
  const hidden = {};
  for (const name of names) hidden[name] = !expanded;
  return hidden;
}

