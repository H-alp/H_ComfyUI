// 全局交互增强：按住 Ctrl（Mac 为 Command）+ 鼠标左键点击/拖动任意数值或下拉参数 → 恢复该参数默认值。
//
// 触发：Ctrl/Meta + 左键按下 widget（点击或按住拖动都一样，按下瞬间即写回默认值）。
// 效果：写回节点定义声明的 default（COMBO 无 default 时取第一项），并吞掉本次指针事件，
//       阻止 ComfyUI 默认的「Ctrl+drag 多选」和数值拖动改值。
// 范围：所有节点类型（含第三方、ComfyUI 原生），仅 INT / FLOAT / COMBO；
//       BOOLEAN、STRING、DOM widget 不碰（色轮等由节点自己注册 DOM 重置钩子）。
//
// —— 两条命中路径，各自用渲染器自己的定位方式，绝不跨渲染器换算坐标 ——
// 1) Nodes 2.0(Vue)：widget 是 DOM，事件不转发到 canvas（shouldHandleNodePointerEvents 恒 true，
//    NodeWidgets.handleWidgetPointerEvent 不调用 forwardEventToCanvas），所以 widget.onPointerDown
//    根本不会被调用；而且 Vue 的 DOM 行高与 canvas 内部 last_y 不一致，
//    若在 document 捕获阶段用 canvas.convertEventToCanvasOffset + getWidgetOnPos 反查坐标，
//    会命中相邻参数 —— 已确认的误触根因。
//    正解：从 e.target 的 DOM  ancestors 直接取标识 —— `.widget-item` 行内
//    `input[placeholder]` 就是 widget.name，祖先 `[data-node-id]` 就是 nodeId，按名精确命中。
// 2) 经典 canvas：widget 画在 canvas 上，无 DOM；事件走 processWidgetClick → widget.onPointerDown，
//    此时 widget 由 canvas 用正确坐标解析，包装 onPointerDown 即可精确命中。
// 3) 通用 DOM 复位协议（全局，不依赖节点类型）：
//    任何 DOM widget / 共享控件 root 只需带 data-hxd-reset-default 属性并监听
//    hxd-reset-default 事件（cancelable），复位成功时调用 ev.preventDefault()；
//    全局扩展在 document 捕获阶段按事件目标就近派发，命中即吞掉原指针事件。
//    这样色轮、曲线等所有基于共享控件构建的 DOM widget 一次性全局生效。

import { app } from "../../scripts/app.js";

const EXT = "HXD.WidgetResetDefault";
const HANDLED = new Set(["INT", "FLOAT", "COMBO"]);
const TYPED = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"]);

export const DOM_RESET_ATTR = "data-hxd-reset-default";
export const DOM_RESET_EVENT = "hxd-reset-default";

/** 命中最近的通用 DOM 复位控件并派发复位事件；返回是否命中协议元素。 */
export function dispatchDomReset(target) {
  const el = target instanceof Element ? target.closest?.(`[${DOM_RESET_ATTR}]`) : null;
  if (!el) return false;
  const ev = new CustomEvent(DOM_RESET_EVENT, { bubbles: false, cancelable: true });
  el.dispatchEvent(ev);
  return true;
}

/** 纯函数：从 nodeData.input 提取 { widgetName: defaultSpec }。可离线测试。 */
export function collectDefaultSpecs(input) {
  const out = {};
  const sections = [input?.required, input?.optional];
  for (const section of sections) {
    if (!section || typeof section !== "object") continue;
    for (const [name, spec] of Object.entries(section)) {
      let typeName, opts, values = [];
      if (Array.isArray(spec)) {
        const head = spec[0];
        if (Array.isArray(head)) {
          typeName = "COMBO";
          opts = spec[1] ?? {};
          values = head;
        } else if (typeof head === "string" && TYPED.has(head)) {
          typeName = head;
          opts = spec[1] ?? {};
          values = Array.isArray(opts.options) ? opts.options : [];
        } else {
          typeName = "COMBO";
          opts = {};
          values = spec;
        }
      } else {
        typeName = String(spec?.type ?? "");
        opts = spec ?? {};
        values = Array.isArray(opts.options) ? opts.options : [];
      }
      if (!HANDLED.has(typeName)) continue;
      out[name] = {
        type: typeName,
        hasDefault: Object.prototype.hasOwnProperty.call(opts, "default"),
        default: opts.default,
        values: values.slice(),
      };
    }
  }
  return out;
}

/** 纯函数：按 spec 求默认值。COMBO 无 default 取第一项；取不到返回 undefined。 */
export function resolveDefault(spec) {
  if (!spec) return undefined;
  if (spec.hasDefault && spec.default !== undefined) return spec.default;
  if (spec.type === "COMBO" && spec.values.length) return spec.values[0];
  return undefined;
}

/** 纯函数：按下事件是否是我们关心的 Ctrl/Meta + 左键。兼容 DOM 事件与 CanvasPointer。 */
export function isCtrlPrimary(e) {
  if (!e) return false;
  const down = e.eDown ?? e;
  return !!down && down.button === 0 && !!(down.ctrlKey || down.metaKey);
}

function setWidgetValue(widget, value, node, canvas) {
  if (typeof widget.setValue === "function") {
    try {
      widget.setValue(value, canvas ? { node, canvas } : { node });
      return;
    } catch (_) { /* 落到兼容分支 */ }
  }
  widget.value = value;
  try { widget.callback?.(value); } catch (_) {}
}

function specsForNode(node) {
  if (!node) return null;
  return node.constructor?.__hxdResetSpecs || node.__hxdResetSpecs || null;
}

/** 普通 widget 写回默认值；命中并返回 true。 */
function resetWidget(widget, node, canvas) {
  if (!widget || widget.__hxdResetting) return false;
  const spec = specsForNode(node)?.[widget.name];
  const def = resolveDefault(spec);
  if (def === undefined) return false;
  widget.__hxdResetting = true;
  try {
    setWidgetValue(widget, def, node, canvas);
    try { node?.setDirtyCanvas?.(true, true); } catch (_) {}
  } finally {
    widget.__hxdResetting = false;
  }
  return true;
}

// —— DOM widget 钩子：节点可注册自己的精确 DOM 重置逻辑（如 H_Grade 色轮）——
const domHooks = new Set();
export function registerDomResetHook(hook) {
  if (typeof hook === "function") domHooks.add(hook);
}

/**
 * 从 Vue 节点 DOM 精确解析 { widgetName, label, nodeId }。返回 null 表示不在 widget 行内。
 *
 * 前端 Nodes 2.0 实测 DOM（1.55.18 / 1.62 均带 data-* 语义属性）：
 *   div[data-node-id][data-node-type].lg-node
 *     └ div[data-testid=node-widgets]
 *         └ div[data-testid=node-widget][data-widget-name=whitepoint][data-widget-type=number]
 *             └ div[data-testid=widget-number-row][data-part=widget-number]
 * 【主路径】data-widget-name 直接就是 widget.name，data-node-id 就是 nodeId —— 精确、稳定、不碰坐标。
 *【兜底路径】旧版自由布局（.widget-item + EditableText）：用 label 文本反查。
 */
export function resolveVueWidgetTarget(target) {
  if (!(target instanceof Element)) return null;
  const nodeEl = target.closest("[data-node-id]");
  const nodeId = nodeEl?.getAttribute("data-node-id");
  if (nodeId == null) return null;

  // 主路径：新前端在每个 widget 行上直接标了 data-widget-name。
  const wEl = target.closest("[data-widget-name]");
  const widgetName = wEl?.getAttribute("data-widget-name") || null;
  if (widgetName) return { widgetName, label: null, nodeId };

  // 兜底：旧版 .widget-item 结构，取标签文本（widget.label || widget.name）反查。
  const row = target.closest(".widget-item, [data-testid=node-widget]");
  if (!row) return null;
  let label = null;
  const editable = row.querySelector('[class*="cursor-text"]');
  if (editable) label = (editable.textContent || "").trim();
  if (!label) {
    const labelRow = row.firstElementChild;
    if (labelRow) label = (labelRow.textContent || "").trim();
  }
  if (!label) return null;
  return { widgetName: null, label, nodeId };
}

/** 用解析出的 name/label 在 node.widgets 里精确找到目标 widget。 */
export function findWidgetForTarget(node, t) {
  if (!node || !t) return null;
  const widgets = node.widgets || [];
  if (t.widgetName) {
    const w = widgets.find((x) => x.name === t.widgetName);
    if (w) return w;
  }
  if (t.label) {
    const w = widgets.find(
      (x) => x.label === t.label || x.name === t.label || (x.label || x.name) === t.label
    );
    if (w) return w;
  }
  return null;
}

const DEBUG = false;
function diag(...args) {
  if (DEBUG) console.warn(`[${EXT}]`, ...args);
}

/** 诊断：打印 target 往上 8 层的标签/类名/id/data 属性，用于确认真实 DOM 结构。 */
function dumpDomChain(target) {
  if (!(target instanceof Element)) return String(target);
  const chain = [];
  let el = target;
  for (let i = 0; i < 8 && el; i++, el = el.parentElement) {
    const cls = (el.className && typeof el.className === "string")
      ? "." + el.className.trim().split(/\s+/).slice(0, 6).join(".")
      : "";
    const id = el.id ? `#${el.id}` : "";
    const data = Array.from(el.attributes || [])
      .filter((a) => a.name.startsWith("data-"))
      .map((a) => `[${a.name}=${a.value}]`)
      .join("");
    chain.push(`${el.tagName?.toLowerCase()}${id}${cls}${data}`);
  }
  return chain.join("  <  ");
}

function onGlobalPointerDown(e) {
  // 只要 Ctrl/Meta 按下就记录原始事件，便于区分「事件没触发」「Ctrl 没识别」「命中失败」。
  if (DEBUG && (e.ctrlKey || e.metaKey)) {
    diag("RAW", e.type, "target=", e.target?.tagName, "button=", e.button,
      "ctrl=", e.ctrlKey, "meta=", e.metaKey, "isCtrlPrimary=", isCtrlPrimary(e));
    diag("DOM CHAIN:", dumpDomChain(e.target));
  }
  if (!isCtrlPrimary(e)) return;
  diag("hit", e.type, "target=", e.target?.tagName);

  // (0) 通用 DOM 复位协议：共享控件（色轮/曲线等）自带复位实现，节点零适配。
  if (dispatchDomReset(e.target)) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    diag("-> domReset protocol handled");
    return;
  }

  // (1) 兼容旧版：节点自行注册的 DOM 钩子（按自己的标记精确命中）。
  for (const hook of domHooks) {
    try {
      if (hook(e, e.target)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        diag("-> domHook handled");
        return;
      }
    } catch (_) { /* 单个钩子失败不影响其它 */ }
  }

  // (2) Vue 节点：从 DOM 精确取 nodeId + widgetName/label，按名命中，不做任何坐标换算。
  const t = resolveVueWidgetTarget(e.target);
  diag("resolveVueWidgetTarget=", t);
  if (t) {
    const graph = app.canvas?.graph ?? app.graph;
    const node = graph?.getNodeById?.(Number(t.nodeId) || t.nodeId);
    diag("node=", node?.type, "widgets=", node?.widgets?.map((w) => ({ name: w.name, label: w.label })));
    const widget = findWidgetForTarget(node, t);
    diag("widget=", widget?.name, "spec=", widget && specsForNode(node)?.[widget.name]);
    let ok = false;
    if (widget) ok = resetWidget(widget, node, app.canvas);
    diag("reset ok=", ok);
    // 命中行后一律吞掉事件：无论是否重置成功，都不让 Ctrl+点击变成原生 input 聚焦选中数字。
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    return; // 在 Vue 行内，无论命中与否都不走坐标反查
  }
  diag("no vue target -> let through");
}

// 两种事件都拦：pointerdown 捕获 + mousedown 捕获。
// 部分浏览器 input 的聚焦/选中由 mousedown 默认行为触发，只拦 pointerdown 不够。
function onGlobalMouseDown(e) {
  if (!isCtrlPrimary(e)) return;
  // 只处理确实落在节点 widget 行或 DOM 复位协议上的情况，避免影响画布空白区的 Ctrl+框选。
  if (dispatchDomReset(e.target)) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    return;
  }
  for (const hook of domHooks) {
    try { if (hook(e, e.target)) { e.preventDefault(); e.stopPropagation(); return; } } catch (_) {}
  }
  if (resolveVueWidgetTarget(e.target)) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
  }
}

// 全局只绑一次（热重载安全）。
if (!globalThis.__hxdWidgetResetDefaultBound) {
  globalThis.__hxdWidgetResetDefaultBound = EXT;
  document.addEventListener("pointerdown", onGlobalPointerDown, true);
  document.addEventListener("mousedown", onGlobalMouseDown, true);
}

// —— 经典 canvas：包装 widget 内部事件链（Vue 模式不会走到这里）——
function wrapWidget(widget, node, specs) {
  if (!widget || widget.__hxdResetDefaultWrapped) return;
  const spec = specs?.[widget.name];
  if (!spec || resolveDefault(spec) === undefined) return;
  widget.__hxdResetDefaultWrapped = true;

  const prevDown = widget.onPointerDown;
  widget.onPointerDown = function (pointer, ownerNode, targetCanvas) {
    if (isCtrlPrimary(pointer)) {
      resetWidget(widget, ownerNode ?? node, targetCanvas ?? app.canvas);
      return true; // 吞掉，阻止多选与拖动
    }
    return typeof prevDown === "function" ? prevDown.apply(this, arguments) : false;
  };

  const prevMouse = widget.mouse;
  widget.mouse = function (ev, mousePos, ownerNode) {
    if (isCtrlPrimary(ev)) {
      resetWidget(widget, ownerNode ?? node, app.canvas);
      return true;
    }
    return typeof prevMouse === "function" ? prevMouse.apply(this, arguments) : undefined;
  };
}

app.registerExtension({
  name: EXT,
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (!nodeType?.prototype || !nodeData?.input) return;
    let specs;
    try { specs = collectDefaultSpecs(nodeData.input); } catch (_) { return; }
    if (!specs || !Object.keys(specs).length) return;

    nodeType.prototype.__hxdResetSpecs = specs;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try {
        for (const w of this.widgets ?? []) wrapWidget(w, this, specs);
      } catch (_) { /* 单个节点失败不影响其它节点 */ }
      return r;
    };
  },
});

console.info(`[${EXT}] Ctrl/Command + 左键点击参数恢复默认值（已加载）`);
