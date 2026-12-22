// H_ComfyUI · Image Compare（图像对比）前端
//
// 交互复刻自 ComfyUI 官方前端包 WidgetImageCompare.vue /
// useImageCompareImages.ts（GPL-3.0 衍生作品，许可证见 licenses/ComfyUI-LICENSE.txt）。
// 官方是 Vue 专用 widget + nodeOutputStore 取图；这里改为自绘 DOM widget：
//   - 图源来自本节点 ui 回传的 hxd_compare.{a_images,b_images}（/view 引用）；
//   - clip-path 叠加 + 鼠标位置驱动滑杆，行为与官方一致；
//   - A / B 字母贴在竖线两侧随滑杆移动（思路参考 AusBoss Image Compare A/B 的徽章定位，MIT）；
//   - A、B 各有 IMAGE 输出口，预览不影响数据流。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_TYPE = "ImageCompareHXD";
const WTYPE = "hxd_compare_view";
const MIN_HEIGHT = 100;
const DEFAULT_POSITION = 50;
const TAG_W = 22;
const TAG_GAP = 5;
const TAG_EDGE = 4;

function addStyles() {
    if (document.getElementById("hxd-image-compare-style")) return;
    const style = document.createElement("style");
    style.id = "hxd-image-compare-style";
    style.textContent = `
        .hxd-compare{position:relative;box-sizing:border-box;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;border-radius:6px;font-family:var(--font-inter,Inter),"DengXian",Arial,"Microsoft YaHei",sans-serif;}
        .hxd-compare-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto;padding:2px 4px 4px;color:var(--descrip-text,#aaa);font:11px/16px sans-serif;}
        .hxd-compare-nav{display:flex;align-items:center;gap:3px;min-width:0;}
        .hxd-compare-nav[hidden]{display:none!important;}
        .hxd-compare-nav .hxd-compare-side{font-weight:700;color:var(--primary,#0b8ce9);}
        .hxd-compare-nav button{display:block;box-sizing:border-box;width:18px;height:18px;padding:0;border:1px solid #ffffff1f;border-radius:3px;background:#ffffff10;color:var(--input-text,#ddd);font:14px/16px sans-serif;cursor:pointer;}
        .hxd-compare-nav button:hover{background:#ffffff24;}
        .hxd-compare-nav button:disabled{opacity:.3;cursor:default;}
        .hxd-compare-nav .hxd-compare-count{min-width:34px;text-align:center;font-variant-numeric:tabular-nums;}
        .hxd-compare-viewport{position:relative;flex:1 1 0;min-height:0;overflow:hidden;border-radius:6px;background:rgba(0,0,0,.18);cursor:ew-resize;touch-action:none;}
        .hxd-compare-viewport img{position:absolute;inset:0;display:block;width:100%;height:100%;max-height:100%;min-height:0;object-fit:contain;pointer-events:none;user-select:none;-webkit-user-drag:none;}
        .hxd-compare-viewport img[hidden]{display:none!important;}
        .hxd-compare-divider{position:absolute;top:0;bottom:0;z-index:2;width:2px;margin-left:-1px;pointer-events:none;background:linear-gradient(180deg,transparent,#ffffffcc 12%,#ffffffcc 88%,transparent);}
        .hxd-compare-divider[hidden]{display:none!important;}
        .hxd-compare-tag{position:absolute;top:8px;left:0;z-index:3;box-sizing:border-box;width:${TAG_W}px;height:${TAG_W}px;padding:0;border-radius:4px;color:#fff;font:700 12px/${TAG_W}px sans-serif;letter-spacing:.3px;text-align:center;pointer-events:none;box-shadow:0 1px 4px #0006;}
        .hxd-compare-tag[hidden]{display:none!important;}
        .hxd-compare-tag-a{background:var(--primary,#0b8ce9);}
        .hxd-compare-tag-b{background:#3a3f48;}
        .hxd-compare-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:8px;color:var(--descrip-text,#999);font:12px/1.5 sans-serif;text-align:center;pointer-events:none;}
        .hxd-compare-empty[hidden]{display:none!important;}
    `;
    document.head.appendChild(style);
}

function mediaUrl(reference) {
    if (!reference?.filename) return "";
    return api.apiURL(`/view?${new URLSearchParams({
        filename: reference.filename,
        subfolder: reference.subfolder || "",
        type: reference.type || "temp",
    })}`);
}

function makeNav(side) {
    const root = document.createElement("div");
    root.className = "hxd-compare-nav";
    const label = document.createElement("span");
    label.className = "hxd-compare-side";
    label.textContent = side;
    const prev = document.createElement("button");
    prev.type = "button";
    prev.textContent = "‹";
    prev.title = `${side} 上一张`;
    const count = document.createElement("span");
    count.className = "hxd-compare-count";
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "›";
    next.title = `${side} 下一张`;
    root.append(label, prev, count, next);
    return { root, prev, count, next };
}

// A/B 字母贴着竖线走：A 在线左、B 在线右；线推到端点时另一侧字母隐藏，
// 剩下的那个居中，避免字母被挤到预览区外。节点缩放时按新宽度重新定位。
function applyBadges(state) {
    const width = state.viewport?.clientWidth || state.viewport?.getBoundingClientRect().width || 0;
    if (!width) return;
    const hasA = !state.imgA.hidden;
    const hasB = !state.imgB.hidden;
    const centre = Math.round((width - TAG_W) / 2);
    const place = (tag, left) => {
        tag.hidden = false;
        tag.style.left = `${Math.max(0, left)}px`;
    };
    if (!hasA || !hasB) {
        if (hasA) place(state.tagA, centre);
        else state.tagA.hidden = true;
        if (hasB) place(state.tagB, centre);
        else state.tagB.hidden = true;
        return;
    }
    const position = Math.max(0, Math.min(100, Number(state.position) || 0));
    if (position <= 0) {
        state.tagA.hidden = true;
        place(state.tagB, centre);
        return;
    }
    if (position >= 100) {
        state.tagB.hidden = true;
        place(state.tagA, centre);
        return;
    }
    const seam = (position / 100) * width;
    const aLeft = Math.round(seam - TAG_GAP - TAG_W);
    const bLeft = Math.round(seam + TAG_GAP);
    if (aLeft >= TAG_EDGE) place(state.tagA, aLeft);
    else state.tagA.hidden = true;
    if (bLeft + TAG_W <= width - TAG_EDGE) place(state.tagB, bLeft);
    else state.tagB.hidden = true;
}

function applySlider(state) {
    if (!state.imgA || !state.divider) return;
    const position = Math.max(0, Math.min(100, Number(state.position) || 0));
    // 官方 WidgetImageCompare.vue 的裁剪方式：A 在上层，只显示滑杆左侧。
    state.imgA.style.clipPath = `inset(0 ${100 - position}% 0 0)`;
    state.divider.style.left = `${position}%`;
    applyBadges(state);
}

function showImages(state) {
    const aCount = state.aUrls.length;
    const bCount = state.bUrls.length;
    state.aIndex = Math.max(0, Math.min(state.aIndex, aCount - 1));
    state.bIndex = Math.max(0, Math.min(state.bIndex, bCount - 1));
    const aSrc = aCount ? state.aUrls[state.aIndex] : "";
    const bSrc = bCount ? state.bUrls[state.bIndex] : "";
    state.imgA.hidden = !aSrc;
    state.imgB.hidden = !bSrc;
    if (aSrc && state.imgA.getAttribute("src") !== aSrc) state.imgA.src = aSrc;
    if (bSrc && state.imgB.getAttribute("src") !== bSrc) state.imgB.src = bSrc;
    const hasBoth = Boolean(aSrc && bSrc);
    state.divider.hidden = !hasBoth;
    state.empty.hidden = Boolean(aSrc || bSrc);
    state.empty.textContent = aSrc || bSrc ? "" : "连接 A / B 图像后运行即可对比";
    state.navA.root.hidden = aCount < 2;
    state.navB.root.hidden = bCount < 2;
    state.navA.count.textContent = aCount ? `${state.aIndex + 1}/${aCount}` : "";
    state.navB.count.textContent = bCount ? `${state.bIndex + 1}/${bCount}` : "";
    state.navA.prev.disabled = state.aIndex <= 0;
    state.navA.next.disabled = state.aIndex >= aCount - 1;
    state.navB.prev.disabled = state.bIndex <= 0;
    state.navB.next.disabled = state.bIndex >= bCount - 1;
    applySlider(state);
}

// 把当前页 A/B 的真实尺寸标注到对应输出口。只改 label 不改 name/type：
// 1.61 前端 renderingLabel = label || localized_name || name，空串会回退到纯 "A"/"B"；
// 端口名/类型不动 → 连线与序列化零影响（同 hxd_display_any 的成熟做法）。
function syncPortLabels(state) {
    const outputs = state.node?.outputs || [];
    const aSize = state.aSizes?.[state.aIndex];
    const bSize = state.bSizes?.[state.bIndex];
    const outA = outputs[0];
    const outB = outputs[1];
    if (outA) outA.label = aSize ? `${aSize} A` : "";
    if (outB) outB.label = bSize ? `${bSize} B` : "";
    state.node?.setDirtyCanvas?.(true, true);
}

// 后端 ui 必须回传列表，ComfyUI 的 get_output_from_returns 会再展开一层；
// 老工作流里可能存过未包列表的 payload，这里统一归一化后再渲染。
function comparePayload(raw) {
    const value = Array.isArray(raw) ? raw[0] : raw;
    return value && typeof value === "object" ? value : null;
}

function render(state, payload) {
    const data = comparePayload(payload);
    state.aUrls = (data?.a_images || []).map(mediaUrl).filter(Boolean);
    state.bUrls = (data?.b_images || []).map(mediaUrl).filter(Boolean);
    state.aSizes = data?.a_sizes || [];
    state.bSizes = data?.b_sizes || [];
    showImages(state);
    syncPortLabels(state);
}

function createCompare(node) {
    if (node._hxdCompare) return;
    addStyles();
    node.properties ??= {};
    const root = document.createElement("div");
    root.className = "hxd-compare";
    const bar = document.createElement("div");
    bar.className = "hxd-compare-bar";
    const navA = makeNav("A");
    const navB = makeNav("B");
    const spacer = document.createElement("span");
    bar.append(navA.root, spacer, navB.root);
    const viewport = document.createElement("div");
    viewport.className = "hxd-compare-viewport";
    const imgB = document.createElement("img");
    imgB.alt = "B";
    imgB.draggable = false;
    imgB.hidden = true;
    const imgA = document.createElement("img");
    imgA.alt = "A";
    imgA.draggable = false;
    imgA.hidden = true;
    const divider = document.createElement("div");
    divider.className = "hxd-compare-divider";
    divider.hidden = true;
    const tagA = document.createElement("span");
    tagA.className = "hxd-compare-tag hxd-compare-tag-a";
    tagA.textContent = "A";
    tagA.hidden = true;
    const tagB = document.createElement("span");
    tagB.className = "hxd-compare-tag hxd-compare-tag-b";
    tagB.textContent = "B";
    tagB.hidden = true;
    const empty = document.createElement("div");
    empty.className = "hxd-compare-empty";
    viewport.append(imgB, imgA, divider, tagA, tagB, empty);
    root.append(bar, viewport);

    const widget = node.addDOMWidget("hxd_compare_preview", WTYPE, root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_HEIGHT,
        getMaxHeight: () => undefined,
    });
    widget.serialize = false;
    widget.computeLayoutSize = () => ({ minHeight: MIN_HEIGHT, minWidth: 1 });
    // 1.59 DomWidget.vue 用 computedDisabled 决定整块 DOM 的 pointer-events，
    // 每帧会被写成 disabled||connected；这里保持可交互（滑杆要收鼠标事件）。
    try {
        Object.defineProperty(widget, "computedDisabled", {
            configurable: true, enumerable: false,
            get() { return false; }, set() {},
        });
    } catch (_) { widget.computedDisabled = false; }
    node.resizable = true;

    const state = {
        node, root, viewport, widget, imgA, imgB, divider, tagA, tagB, empty,
        navA, navB, aUrls: [], bUrls: [], aSizes: [], bSizes: [], aIndex: 0, bIndex: 0,
        position: DEFAULT_POSITION,
    };
    node._hxdCompare = state;

    // 字母位置按像素算：节点缩放后维持同样的百分比位置。
    if (typeof ResizeObserver !== "undefined") {
        state.resizeObserver = new ResizeObserver(() => applySlider(state));
        state.resizeObserver.observe(viewport);
    }

    // 与官方一致：鼠标在预览区移动即推动滑杆（无需按住拖动）。
    viewport.addEventListener("pointermove", (event) => {
        const rect = viewport.getBoundingClientRect();
        if (!rect.width) return;
        state.position = ((event.clientX - rect.left) / rect.width) * 100;
        applySlider(state);
    });
    viewport.addEventListener("pointerdown", (event) => { event.stopPropagation(); });
    viewport.addEventListener("wheel", (event) => {
        // 滚轮交给画布缩放，避免对比区吞掉画布手势。
        if (app.canvas?.processMouseWheel) {
            event.preventDefault();
            app.canvas.processMouseWheel(event);
        }
    }, { capture: true, passive: false });
    const step = (nav, onChange) => {
        nav.prev.addEventListener("click", (event) => { event.stopPropagation(); onChange(-1); });
        nav.next.addEventListener("click", (event) => { event.stopPropagation(); onChange(1); });
    };
    step(navA, (delta) => { state.aIndex += delta; showImages(state); syncPortLabels(state); });
    step(navB, (delta) => { state.bIndex += delta; showImages(state); syncPortLabels(state); });

    const executed = node.onExecuted;
    node.onExecuted = function (message) {
        const result = executed?.apply(this, arguments);
        const payload = comparePayload(message?.hxd_compare);
        if (payload) {
            this.properties.hxd_compare_preview = payload;
            render(state, payload);
        }
        return result;
    };
    const configured = node.onConfigure;
    node.onConfigure = function () {
        const result = configured?.apply(this, arguments);
        render(state, comparePayload(this.properties.hxd_compare_preview));
        return result;
    };
    const removed = node.onRemoved;
    node.onRemoved = function () {
        if (node._hxdCompare) {
            node._hxdCompare.resizeObserver?.disconnect();
            node._hxdCompare = null;
            root.remove();
        }
        return removed?.apply(this, arguments);
    };

    render(state, comparePayload(node.properties.hxd_compare_preview));
}

app.registerExtension({
    name: "HXD.ImageCompare",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData?.name !== NODE_TYPE) return;
        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = created?.apply(this, arguments);
            createCompare(this);
            this.setSize([420, 340]);
            return result;
        };
        // configure 晚于 onNodeCreated：重开工作流时再补一次，保证 DOM 已挂载。
        const configured = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const result = configured?.apply(this, arguments);
            createCompare(this);
            return result;
        };
    },
});
