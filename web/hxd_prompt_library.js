// HXD 提示词库检索 —— 节点内嵌候选面板。
// 关键：ComfyUI 只有 Run 之后才有节点输出，所以预览走后端路由
// POST /hxd/api/prompt_library/preview，不进执行队列；点候选只改「选用序号」，
// 最后按一次 Run 即得到确定的模板正文，再连到 QwenPromptOptimizer 的自定义skill。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_NAME = "PromptLibrarySearch";
const UI_KEY = "hxd_prompt_library";
const PROP = "hxd_prompt_library_preview";
const WIDGET_NAME = "hxd_prompt_library_panel";
const ROUTE = "/hxd/api/prompt_library/preview";
const TRANSLATE_ROUTE = "/hxd/api/prompt_library/translate";

function injectCSS() {
  if (document.getElementById("hxd-prompt-library-css")) return;
  const style = document.createElement("style");
  style.id = "hxd-prompt-library-css";
  style.textContent = `
.hxd-pl{font:11px/1.4 ui-monospace,Consolas,monospace;color:#d8d8d8;background:rgba(0,0,0,.24);
  border:1px solid rgba(11,140,233,.35);border-radius:4px;padding:5px 7px;box-sizing:border-box;
  min-height:140px;max-height:var(--hxd-pl-max,230px);overflow:auto;}
.hxd-pl-head{display:flex;align-items:center;gap:6px;margin-bottom:5px;color:var(--primary,#0b8ce9);}
.hxd-pl-head span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-pl-btn{border:1px solid rgba(11,140,233,.5);border-radius:3px;background:rgba(11,140,233,.12);
  color:inherit;font:inherit;padding:1px 6px;cursor:pointer;}
.hxd-pl-row{display:block;width:100%;text-align:left;border:1px solid transparent;border-radius:3px;
  background:transparent;color:inherit;font:inherit;padding:3px 4px;margin-bottom:2px;cursor:pointer;}
.hxd-pl-row:hover{background:rgba(11,140,233,.12);}
.hxd-pl-row.hxd-pl-active{border-color:var(--primary,#0b8ce9);background:rgba(11,140,233,.16);}
.hxd-pl-num{color:var(--primary,#0b8ce9);margin-right:5px;}
.hxd-pl-badge{display:inline-block;margin-right:4px;padding:0 3px;border-radius:2px;opacity:.8;
  border:1px solid rgba(11,140,233,.35);font-size:10px;}
.hxd-pl-badge.hxd-pl-none{opacity:.5;border-color:rgba(140,140,140,.4);}
.hxd-pl-title{font-weight:600;}
.hxd-pl-tags{display:block;color:var(--primary,#0b8ce9);opacity:.9;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;}
.hxd-pl-desc{display:block;opacity:.72;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-pl-query{opacity:.8;margin-bottom:4px;word-break:break-all;}
.hxd-pl-status{opacity:.7;margin-top:4px;min-height:14px;word-break:break-all;}
`;
  document.head.appendChild(style);
}

function widgetByName(node, name) {
  return node.widgets?.find((w) => w.name === name || w.label === name);
}

function valueOf(node, name, fallback = "") {
  const w = widgetByName(node, name);
  const value = w?.value ?? fallback;
  return value === undefined || value === null ? fallback : value;
}

function setWidgetValue(node, name, value) {
  const w = widgetByName(node, name);
  if (!w) return;
  node._hxdPlSetting = true;
  try {
    if (typeof w.setValue === "function") {
      w.setValue(value, { node, canvas: app.canvas });
    } else {
      w.value = value;
    }
  } finally {
    node._hxdPlSetting = false;
  }
  node.setDirtyCanvas?.(true, true);
  app.graph?.setDirtyCanvas?.(true, true);
}

function ensurePanel(node) {
  if (node._hxdPlRoot) return node._hxdPlRoot;
  const root = document.createElement("div");
  root.className = "hxd-pl";
  node._hxdPlRoot = root;
  const widget = node.addDOMWidget(WIDGET_NAME, "hxd_prompt_library", root, {
    serialize: false,
    hideOnZoom: false,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    computeLayoutSize: () => ({ minHeight: 150, minWidth: 1 }),
  });
  if (widget) {
    widget.serialize = false;
    if (widget.visibility?.surfaces) {
      widget.visibility.surfaces.canvas = "shown";
      widget.visibility.surfaces.vueNode = "shown";
      widget.visibility.surfaces.panel = "never";
    }
    widget.options ??= {};
    widget.options.minNodeSize = [260, 210];
  }
  node._hxdPlWidget = widget;
  return root;
}

function render(node, data) {
  const root = ensurePanel(node);
  if (!root) return;
  const head = document.createElement("div");
  head.className = "hxd-pl-head";
  const label = document.createElement("span");
  label.textContent = "风格候选 · 无需 Run";
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "hxd-pl-btn";
  refresh.textContent = "刷新";
  refresh.addEventListener("click", (event) => {
    event.stopPropagation();
    fetchCandidates(node);
  });
  head.append(label, refresh);

  const list = document.createElement("div");
  if (data?.query_en) {
    const understood = document.createElement("div");
    understood.className = "hxd-pl-query";
    understood.textContent = `英文理解：${data.query_en}`;
    list.append(understood);
  }
  const translations = Array.isArray(data?.translations) ? data.translations : [];
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  // 候选变多时放开面板高度，别让第 4 条以后只能滚；单条约 46px，留一点余量。
  const wanted = Math.min(10, Math.max(3, candidates.length));
  root.style.setProperty("--hxd-pl-max", `${140 + wanted * 46}px`);
  const widget = node._hxdPlWidget;
  if (widget?.options) widget.options.minNodeSize = [260, 150 + wanted * 46];
  const selected = Number(valueOf(node, "选用序号", 1));
  if (!candidates.length) {
    const empty = document.createElement("div");
    empty.className = "hxd-pl-status";
    empty.textContent = "在「需求描述」里写一句话，或点刷新。";
    list.append(empty);
  }
  for (const [index, item] of candidates.entries()) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "hxd-pl-row";
    if (Number(item.index) === selected) row.classList.add("hxd-pl-active");
    const num = document.createElement("span");
    num.className = "hxd-pl-num";
    num.textContent = `[${item.index}]`;
    const badge = document.createElement("span");
    badge.className = item.has_style ? "hxd-pl-badge" : "hxd-pl-badge hxd-pl-none";
    badge.textContent = item.has_style ? `风格${Number(item.style_count) ? ` ${item.style_count}` : ""}` : "无风格";
    const title = document.createElement("span");
    title.className = "hxd-pl-title";
    title.textContent = String(item.title || "未命名").slice(0, 64);
    const tags = document.createElement("span");
    tags.className = "hxd-pl-tags";
    tags.textContent = Array.isArray(item.style_tags) && item.style_tags.length
      ? `风格：${item.style_tags.slice(0, 3).join(" · ")}` : "风格：无";
    const desc = document.createElement("span");
    desc.className = "hxd-pl-desc";
    const original = String(item.description || item.preview || "");
    const translated = String(translations[index] || "");
    desc.textContent = (translated && translated !== original ? translated : original).slice(0, 120);
    row.append(num, badge, title, tags, desc);
    row.addEventListener("click", (event) => {
      event.stopPropagation();
      setWidgetValue(node, "选用序号", Number(item.index));
      for (const other of list.querySelectorAll(".hxd-pl-row")) other.classList.remove("hxd-pl-active");
      row.classList.add("hxd-pl-active");
    });
    list.append(row);
  }

  const status = document.createElement("div");
  status.className = "hxd-pl-status";
  if (data?.error) {
    status.textContent = `预览失败：${data.error}`;
  } else if (data?.tokens?.length) {
    status.textContent = `检索词 ${data.tokens.slice(0, 6).join(" ")}${data.tokens.length > 6 ? " …" : ""} · 点一条选中，再 Run`;
  } else if (candidates.length) {
    status.textContent = data?.query_en
      ? "未识别关键词，展示默认候选 · 可在「英文检索词」里补英文"
      : "点一条选中，再 Run 一次即可";
  }
  root.replaceChildren(head, list, status);
  node.setDirtyCanvas?.(true, true);
}

// 翻译是异步增强：先出英文候选，翻好了再就地替换中文；失败静默保留英文。
async function translateCandidates(node, data) {
  const items = Array.isArray(data?.candidates) ? data.candidates : [];
  const texts = items.map((c) => String(c.description || c.preview || "").slice(0, 450));
  if (!texts.length) return;
  try {
    const response = await api.fetchApi(TRANSLATE_ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts }),
    });
    if (!response.ok) return;
    const result = await response.json();
    if (!result?.success || !Array.isArray(result.translations)) return;
    data.translations = result.translations;
    node.properties = node.properties || {};
    node.properties[PROP] = data;
    render(node, data);
  } catch (_) {
    // 网络失败/配额用完：保留英文，不影响检索和点选。
  }
}

async function fetchCandidates(node, retried = false, overrideQuery = "") {
  const root = ensurePanel(node);
  if (!root) return;
  const query = overrideQuery || String(valueOf(node, "需求描述", ""));
  const category = String(valueOf(node, "风格类别", "自动"));
  const limit = Number(valueOf(node, "返回条数", 3)) || 3;
  const status = root.querySelector(".hxd-pl-status");
  if (status) status.textContent = "检索中…";
  try {
    const response = await api.fetchApi(ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, category, limit }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data?.success) throw new Error(data?.message || "未知错误");
    // 兼容还没重启的旧后端：它把一次翻译失败缓存成原文，中文需求会拿到空检索词
    // 和 id 最小的随机候选。换个微调句子重试一次即可绕过；新后端不会走到这里。
    if (!retried && !data.tokens?.length && /[\u4e00-\u9fff]/.test(query)) {
      return fetchCandidates(node, true, query + "。");
    }
    node.properties = node.properties || {};
    node.properties[PROP] = data;
    render(node, data);
    translateCandidates(node, data);
  } catch (error) {
    render(node, { error: String(error?.message || error) });
  }
}

app.registerExtension({
  name: "HXD.PromptLibrary",
  setup() { injectCSS(); },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_NAME) return;

    const origCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = origCreated?.apply(this, arguments);
      ensurePanel(this);
      render(this, this.properties?.[PROP] || {});
      return result;
    };

    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = origConfigure?.apply(this, arguments);
      ensurePanel(this);
      render(this, this.properties?.[PROP] || {});
      return result;
    };

    const origChanged = nodeType.prototype.onWidgetChanged;
    nodeType.prototype.onWidgetChanged = function (widget, value, oldValue) {
      const result = origChanged?.apply(this, arguments);
      if (this._hxdPlSetting) return result;
      if (!widget || !["需求描述", "风格类别", "返回条数"].includes(widget.name)) return result;
      if (value === oldValue) return result;
      clearTimeout(this._hxdPlTimer);
      this._hxdPlTimer = setTimeout(() => fetchCandidates(this), 320);
      return result;
    };

    const origExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      const result = origExecuted?.apply(this, arguments);
      const payload = message?.[UI_KEY]?.[0];
      if (payload && !payload.error) {
        this.properties = this.properties || {};
        const data = {
          success: true,
          tokens: [],
          candidates: payload.candidates || [],
        };
        this.properties[PROP] = data;
        render(this, data);
        translateCandidates(this, data);
      }
      return result;
    };
  },
});
