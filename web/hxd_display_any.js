// HXD 展示任意（Display Any）—— 节点内嵌万能预览/透传。
// 移植自 Goohaitools-comfyui 的 goohai_display_any.js + goohai_dom_native_interaction.js
// （GPL-3.0 衍生作品，保留许可声明；原仓库 LICENSE 见源插件根目录）。
//
// HXD 改动（相对原作）：
//   - 命名空间：注册名 GoohaiDisplayAny -> DisplayAny（避免与原插件重复注册）
//   - 全部 gh_ / gh- 前缀 -> hxd_ / hxd-（CSS id/类、widget 名、properties、ui key、私有属性）
//   - import 路径 ../../scripts/app.js（web/ 根目录层级）
//   - pointer bridge 从独立文件内联到本文件（零外部依赖）
//   - 强调色青绿 #4ec9b0 -> ComfyUI 系统蓝 #0b8ce9（项目配色约定）
//   - 显示名 "H_DisplayAny"（注册名仍 DisplayAny，汉化层不覆盖，同 H_Backdrop），菜单归 HXD/🔀 Logic & Flow
//
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
const pointerInit = (event) => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    isPrimary: event.isPrimary,
    width: event.width,
    height: event.height,
    pressure: event.pressure,
    tangentialPressure: event.tangentialPressure,
    tiltX: event.tiltX,
    tiltY: event.tiltY,
    twist: event.twist,
    button: event.button,
    buttons: event.buttons,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
});

const sendPointerToNative = (root, type, source, widget, nodeDrag) => {
    const vueNode = root.closest(".lg-node");
    const target = vueNode || app.canvas?.canvas;
    if (!target) return;

    const wasHidden = widget?.hidden;
    if (!vueNode && nodeDrag && type === "pointerdown" && widget) widget.hidden = true;
    try {
        target.dispatchEvent(new PointerEvent(type, pointerInit(source)));
    } finally {
        if (!vueNode && nodeDrag && type === "pointerdown" && widget) widget.hidden = wasHidden;
    }
};

const ensureNativeSpaceMode = (event) => {
    if (app.canvas?.read_only || !app.canvas?.canvas) return;
    app.canvas.canvas.dispatchEvent(new KeyboardEvent("keydown", {
        key: " ",
        code: "Space",
        bubbles: true,
        cancelable: true,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
    }));
};

export function installNativeNodePointerBridge(root, {
    getWidget = () => null,
    shouldForwardLeft = () => false,
    shouldStartImmediately = () => false,
    onTap = null,
    forwardWheel = true,
} = {}) {
    let active = null;

    if (forwardWheel) {
        root.addEventListener("wheel", (event) => {
            if (!app.canvas?.processMouseWheel) return;
            event.preventDefault();
            event.stopPropagation();
            app.canvas.processMouseWheel(event);
        }, { capture: true, passive: false });
    }

    root.addEventListener("pointerdown", (event) => {
        const middle = event.button === 1;
        const spaceLeft = event.button === 0 && (spacePressed || app.canvas?.read_only);
        const nodeLeft = event.button === 0 && !spaceLeft && shouldForwardLeft(event);
        if (!middle && !spaceLeft && !nodeLeft) return;

        active = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            down: pointerInit(event),
            middle,
            spaceLeft,
            nodeLeft,
            started: middle || spaceLeft,
            moved: false,
        };

        if (spaceLeft) ensureNativeSpaceMode(event);
        if (active.started) {
            try { root.setPointerCapture?.(event.pointerId); } catch (_) {}
            sendPointerToNative(root, "pointerdown", active.down, getWidget(), false);
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            return;
        }

        // 普通左键先保留给 DOM 组件；只有移动达到阈值后才接管为节点拖动。
        event.stopPropagation();
    }, true);

    root.addEventListener("pointermove", (event) => {
        if (!active || event.pointerId !== active.pointerId) return;

        const dx = event.clientX - active.startX;
        const dy = event.clientY - active.startY;
        if (!active.moved && dx * dx + dy * dy > 9) active.moved = true;

        if (active.nodeLeft && active.moved && !active.started) {
            active.started = true;
            try { root.setPointerCapture?.(event.pointerId); } catch (_) {}
            sendPointerToNative(root, "pointerdown", active.down, getWidget(), true);
        }
        if (active.started) sendPointerToNative(root, "pointermove", event, getWidget(), false);

        if (active.started) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
        }
    }, true);

    const finish = (event) => {
        if (!active || event.pointerId !== active.pointerId) return;
        const state = active;
        active = null;

        if (state.started) {
            sendPointerToNative(root, "pointerup", event, getWidget(), false);
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
        } else if (state.nodeLeft && !state.moved) {
            onTap?.(event);
        }

        if (state.started) {
            try { root.releasePointerCapture?.(event.pointerId); } catch (_) {}
        }
    };

    root.addEventListener("pointerup", finish, true);
    root.addEventListener("pointercancel", finish, true);
}

const NODE_TYPE = "DisplayAny";  // 注册名：工作流按此存储，勿改（同 H_Backdrop 的显示名/注册名分离）
const DISPLAY_LABEL = "H_DisplayAny";  // 用户可见显示名，与 NODE_DISPLAY_NAME_MAPPINGS 一致
const CONNECTION_MENU_LABEL = DISPLAY_LABEL;
// 纯文本/JSON 的正文区上限跟随节点高度：节点拖多大，正文就显示多大，超出部分才出纵向滚动条；
// 文本变短/清空时 overflow:auto 让滚动条自动消失。媒体模式不设上限，保留拖拽节点看大图的能力。
const TEXT_LIMIT_CHROME = 40;  // 节点高度里标题/工具栏等占用的像素，正文上限 = node.size[1] - 此值
const TEXT_MIN_HEIGHT = 140;   // 正文区最小高度（下限保护）
const textLimitFor = (node) => Math.max(TEXT_MIN_HEIGHT, Math.round((node?.size?.[1] || 260) - TEXT_LIMIT_CHROME));

// 文本模式上限=节点高度（跟随拖拽）；媒体模式上限=undefined 放开。
// 两条高度路径都要改：options.getMaxHeight（canvas 老布局）+ 实例 computeLayoutSize（Vue 新布局）。
// 同时写 --hxd-display-max-h 变量给 CSS body 用（真正的滚动开关），并触发重排。
// hasMedia 显式传参，避免依赖 classList 的 toggle 时序；onResize 钩子从 classList 读当前模式。
function applyHeightLimit(node, hasMedia) {
    const state = node._hxdDisplay;
    const widget = state?.widget;
    if (!widget || !state?.root) return;
    const maxHeight = hasMedia ? undefined : textLimitFor(node);
    state.root.style.setProperty("--hxd-display-max-h", hasMedia ? "none" : `${maxHeight}px`);
    widget.options.getMaxHeight = () => maxHeight;
    widget.computeLayoutSize = () => ({ minHeight: TEXT_MIN_HEIGHT, maxHeight, minWidth: 1 });
    node._widgetSlotsDirty = true;
    node.setDirtyCanvas?.(true, true);
}
const PATH_OUTPUT_NAME = "图片路径";  // 第二个输出端，须与后端 RETURN_NAMES[1] 一致
const LABELS = {
    IMAGE: "图像", MASK: "遮罩", AUDIO: "音频", VIDEO: "视频", MODEL: "模型",
    CLIP: "CLIP", VAE: "VAE", STRING: "字符串", TEXT: "文本", CONDITIONING: "条件",
    LATENT: "Latent", INT: "整数", FLOAT: "浮点", BOOLEAN: "布尔", ANY: "Any",
};

function addStyles() {
    if (document.getElementById("hxd-display-any-style")) return;
    const style = document.createElement("style");
    style.id = "hxd-display-any-style";
    style.textContent = `
        .hxd-display-any{position:relative;box-sizing:border-box;width:100%;height:100%;min-height:140px;display:flex;flex-direction:column;overflow:hidden;background:rgba(0,0,0,.12);border-radius:6px;font-family:var(--font-inter,Inter),"DengXian",Arial,"Microsoft YaHei",sans-serif;}
        .hxd-display-toolbar{position:absolute;top:0;right:6px;z-index:2;pointer-events:none;}
        .hxd-display-any [hidden]{display:none!important;}
        .hxd-display-copy{opacity:0;pointer-events:none;border:1px solid #ffffff12;border-radius:4px;padding:2px 7px;background:#14141499;color:#bbb;cursor:pointer;font:12px/18px sans-serif;transition:opacity .25s ease;}
        .hxd-display-any:hover .hxd-display-copy,.hxd-display-any.hxd-hover .hxd-display-copy,.lg-node:hover .hxd-display-copy{opacity:.45;pointer-events:auto;}
        .hxd-display-any .hxd-display-copy:hover,.hxd-display-copy:focus-visible{opacity:.85;pointer-events:auto;}
        /* 长 JSON / 长文本不再把节点撑到很高：正文区固定上限 + 纵向滚动条。
           媒体模式由下面的 .hxd-has-media 覆盖为 max-height:none（图片自适应铺满）。 */
        .hxd-display-body{flex:1;min-height:0;max-height:var(--hxd-display-max-h,220px);overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#5a6470 transparent;padding:6px 8px 8px;}
        .hxd-display-body::-webkit-scrollbar{width:9px;height:9px;}
        .hxd-display-body::-webkit-scrollbar-track{background:transparent;}
        .hxd-display-body::-webkit-scrollbar-thumb{background:#5a6470;border:2px solid transparent;border-radius:6px;background-clip:padding-box;}
        .hxd-display-body::-webkit-scrollbar-thumb:hover{background:#7a8795;background-clip:padding-box;}
        .hxd-display-any.hxd-has-media{background:transparent;border:0;border-radius:0;box-shadow:none;}
        .dom-widget>.hxd-display-any.hxd-has-media{width:calc(100% + 20px);margin:-0 -10px;}
        .lg-node .hxd-display-any.hxd-has-media{width:calc(100% + 28px);margin:0 -14px;}
        .hxd-display-any.hxd-has-media .hxd-display-body{position:relative;padding:0;margin:0;overflow:hidden;max-height:none;}
        .hxd-display-any.hxd-has-media .hxd-display-body{border:0!important;outline:0!important;}
        .hxd-display-any.hxd-has-media .hxd-display-toolbar{top:0;}
        .hxd-display-text{display:flex;flex-direction:column;gap:10px;margin:0;padding-right:0;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;font-family:inherit;line-height:1.5;}
        .hxd-display-text.hxd-display-single{display:block;}
        .hxd-display-first-line{display:block;padding-right:0;}
        .hxd-display-rest-line{display:block;}
        .hxd-display-batch{display:block;padding:8px;border-radius:0;margin:0;background:rgba(125,137,151,.06);}
        .hxd-display-media{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;gap:0;padding:0;}
        .hxd-display-media:empty{display:none;}
        .hxd-display-media figure{position:absolute;inset:0;margin:auto;padding:0;min-width:0;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:0;flex:0 0 auto;-webkit-user-drag:none;user-select:none;}
        .hxd-display-visual{position:relative;flex:0 0 auto;min-height:0;padding:0;margin:0;}
        .hxd-display-dimensions{position:relative;box-sizing:border-box;flex:0 0 10px;width:100%;height:10px;margin:2px 0 0;padding:0;text-align:center;color:var(--descrip-text,#aaa);font:10px/10px sans-serif;}
        .hxd-display-media img,.hxd-display-media video{position:absolute;display:block;object-fit:fill;object-position:center;border:0;border-radius:0;background:transparent;image-rendering:-webkit-optimize-contrast;image-rendering:hihxd-quality;image-rendering:auto;-webkit-user-drag:none;user-select:none;backface-visibility:hidden;}
        .hxd-display-media img{object-fit:contain;}
        .hxd-display-media,.hxd-display-media figure,.hxd-display-media .hxd-display-visual,.hxd-display-media img,.hxd-display-media .hxd-display-dimensions{transition:none!important;animation:none!important;}
.hxd-display-media figure{-webkit-user-drag:none;user-select:none;}
        .hxd-display-media.hxd-gallery-grid{display:grid;gap:2px;align-content:center;justify-content:center;align-items:center;justify-items:center;}
        .hxd-gallery-grid figure{position:relative;inset:auto!important;cursor:pointer;width:100%!important;height:100%!important;min-width:0;min-height:0;margin:0!important;padding:0;display:block;}
        .hxd-gallery-grid .hxd-display-visual{position:relative;width:100%!important;height:100%!important;min-height:0;margin:0!important;}
        .hxd-gallery-grid .hxd-display-visual img,.hxd-gallery-grid .hxd-display-visual video{position:static!important;display:block;width:100%!important;height:100%!important;transform:none!important;object-fit:contain;object-position:center;image-rendering:auto;-webkit-user-drag:none;user-select:none;}
        .hxd-gallery-grid .hxd-display-dimensions{display:none;}
        .hxd-display-gallery-button{position:absolute;z-index:1;right:8px;border:0;border-radius:4px;background:#252525cc;color:#ddd;padding:5px 8px;cursor:pointer;font:12px sans-serif;}
        .hxd-display-gallery-close{top:6px;}
        .hxd-display-gallery-index{bottom:23px;}
        .hxd-display-any{--hxd-pathbar-h:24px;}
        .hxd-display-pathbar{position:absolute;z-index:2;left:0;right:0;bottom:0;box-sizing:border-box;height:var(--hxd-pathbar-h);padding:0 8px;background:#0b0e13d9;color:#9fd0ff;border-top:1px solid #ffffff14;cursor:pointer;font:11px/23px ui-monospace,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;user-select:none;}
        /* 路径条独占底部一行：媒体层为它让位，图像在缩小后的区域居中，不再被遮挡 */
        .hxd-display-any.hxd-has-pathbar .hxd-display-media{bottom:var(--hxd-pathbar-h);}
        .hxd-display-pathbar:hover{color:#cfe7ff;background:#0b0e13f2;}
        .hxd-display-pathbar.hxd-path-done{color:#70d890;}
        .hxd-display-cache-badge{position:absolute;z-index:4;top:4px;right:4px;padding:2px 6px;border-radius:3px;
          background:#ffd24a;color:#1b1b1b;font:700 10px/14px system-ui,sans-serif;pointer-events:none;
          display:none;box-shadow:0 1px 4px #0008;}
        .hxd-display-cache-badge.on{display:block;}
        .hxd-display-any:focus{outline:none;}
        .hxd-display-media audio{width:100%;height:40px;}
        .hxd-display-settings{position:fixed;z-index:10001;width:300px;box-sizing:border-box;background:var(--comfy-menu-bg,#292929);color:var(--input-text,#eee);border:0;border-radius:4px;padding:14px 16px;font:14px sans-serif;box-shadow:0 6px 18px #0006;}
        .hxd-display-settings label{display:flex;align-items:center;justify-content:space-between;gap:16px;}
        .hxd-display-settings label+label{margin-top:14px;}
        .hxd-display-settings .hxd-display-size-row{justify-content:space-between;align-items:center;}
        .hxd-display-settings .hxd-display-slider-row{display:block;margin:6px 0 0;}
        .hxd-display-settings .hxd-display-slider-row input{display:block;width:100%;margin:0;}
        .hxd-display-settings input[type=number]{width:80px;border:0;background:#1d2026;color:#ddd;border-radius:3px;padding:4px 6px;font:inherit;text-align:right;outline:none;}
        .hxd-display-settings input[type=number]:focus{background:#242830;}
        .hxd-display-settings input[type=range]{width:100%;-webkit-appearance:none;appearance:none;height:4px;background:#3a3f48;border-radius:2px;border:0;outline:none;padding:0;cursor:pointer;}
        .hxd-display-settings input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:50%;background:#0b8ce9;border:0;cursor:pointer;}
        .hxd-display-settings input[type=range]::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:#0b8ce9;border:0;cursor:pointer;}
        .hxd-display-settings .hxd-display-color-label{cursor:pointer;align-items:center;}
        .hxd-display-settings .hxd-display-color-preview{display:inline-block;width:80px;height:24px;border-radius:2px;cursor:pointer;border:0;flex:0 0 auto;}
        .hxd-display-settings input[type=color]{display:block;width:100%;height:1px;margin-top:0;padding:0;border:0;opacity:.01;position:absolute;pointer-events:none;}
        .hxd-display-color-input{width:80px!important;height:24px!important;opacity:0;position:absolute;right:16px;pointer-events:auto;}
        .hxd-display-copy.hxd-copy-done{opacity:.8!important;color:#70d890;background:#14291dcc;border-color:#70d89066;}
        .hxd-menu-text-settings{color:#0b8ce9!important;}
        .hxd-menu-text-settings:hover{color:#3ba5ed!important;}
        .hxd-display-any.hxd-copy-visible .hxd-display-body{padding:20px 8px 8px;}
        .hxd-display-any.hxd-copy-visible .hxd-display-first-line{margin-top:-6px;}
        .hxd-display-any.hxd-has-batch .hxd-display-body{padding:0;display:flex;flex-direction:column;}
        .hxd-display-any.hxd-has-batch .hxd-display-batch{width:100%;box-sizing:border-box;border-radius:0;}
        .hxd-display-any.hxd-has-batch .hxd-display-text{display:flex;flex-direction:column;gap:0;flex:1;min-height:0;}
        .hxd-display-any.hxd-has-batch .hxd-display-batch{flex:0 0 auto;}
        .hxd-display-any.hxd-has-batch .hxd-display-batch:last-child{flex:1 1 auto;}
        .hxd-display-any.hxd-has-batch .hxd-display-batch+.hxd-display-batch{border-top:1px solid rgba(255,255,255,.05);}
    `;
    document.head.appendChild(style);
}

const DEFAULT_TEXT_FONT_SIZE = 16;
const DEFAULT_TEXT_FONT_COLOR = "#B2B7BD";
const CACHE_WIDGET_NAME = "hxd_cache";

function cacheTypeOf(payload) {
    if (typeof payload?.cache !== "string" || !payload.cache) return "";
    try {
        return String(JSON.parse(payload.cache)?.type || "").toUpperCase();
    } catch (_) {
        return "";
    }
}

function writeCacheWidget(node, raw) {
    const widget = node.widgets?.find((item) => item.name === CACHE_WIDGET_NAME);
    if (!widget) return;
    const value = typeof raw === "string" ? raw : "";
    // 直接赋值兼容老前端；setValue 同步 ComfyUI 1.59 的 store（prompt 与节点复制都读它）。
    widget.value = value;
    if (typeof widget.setValue === "function") {
        try { widget.setValue(value, { node, canvas: app.canvas }); } catch (_) {}
    }
}
const TYPE_TEXT_STYLES = {
    INT: { size: 30, color: "#72ADE3" },
    FLOAT: { size: 30, color: "#E35990" },
    BOOLEAN: { size: 30 },
};
const BOOLEAN_TEXT_COLORS = {
    TRUE: "#78BF5F",
    FALSE: "#A8A8A8",
};

function previewTypeOf(node, type) {
    const value = String(type || node.properties?.hxd_display_preview?.type || "").toUpperCase();
    if (value === "BOOL") return "BOOLEAN";
    if (["INT", "FLOAT", "BOOLEAN", "STRING", "TEXT"].includes(value)) return value;
    const input = node.inputs?.find((slot) => slot.name === "Any");
    const inputType = String(input?.type || "").toUpperCase();
    return inputType === "BOOL" ? "BOOLEAN" : inputType;
}

function isCustomTextStyle(node) {
    return node.properties?.hxd_text_style_customized === true;
}

function booleanTextColor(element) {
    const value = String(element.shadowRoot?.textContent ?? element.textContent ?? "").trim().toUpperCase();
    return BOOLEAN_TEXT_COLORS[value] || null;
}

function applyTextStyle(node, type) {
    const text = node._hxdDisplay?.text;
    if (!text) return;
    const detected = previewTypeOf(node, type);
    const customized = isCustomTextStyle(node);
    const typeStyle = !customized ? TYPE_TEXT_STYLES[detected] : null;
    const size = typeStyle?.size ?? Number(node.properties.hxd_font_size);
    const color = typeStyle?.color ?? node.properties.hxd_font_color;
    text.style.fontSize = `${Number.isFinite(size) ? Math.max(10, Math.min(100, size)) : 14}px`;
    text.style.color = typeof color === "string" && CSS.supports("color", color) ? color : "#dddddd";
    for (const element of text.children) element.style.color = "";
    if (!customized && detected === "BOOLEAN") {
        for (const element of text.children) {
            const booleanColor = booleanTextColor(element);
            if (booleanColor) element.style.color = booleanColor;
        }
    }
}

function showTextSettings(node) {
    node._hxdDisplay?.closeSettings?.();
    const panel = document.createElement("div");
    panel.className = "hxd-display-settings";
    const sizeLabel = document.createElement("label");
    sizeLabel.className = "hxd-display-size-row";
    sizeLabel.append("文本字号");
    const size = document.createElement("input");
    size.type = "number";
    size.min = "10";
    size.max = "100";
    size.step = "2";
    size.required = true;
    size.value = String(node.properties.hxd_font_size ?? 14);
    sizeLabel.append(size);
    const sizeSlider = document.createElement("input");
    sizeSlider.type = "range";
    sizeSlider.min = "10";
    sizeSlider.max = "100";
    sizeSlider.step = "2";
    sizeSlider.value = String(Math.max(10, Math.min(100, Number(node.properties.hxd_font_size) || 14)));
    const sliderLabel = document.createElement("label");
    sliderLabel.className = "hxd-display-slider-row";
    sliderLabel.append(sizeSlider);
    const colorLabel = document.createElement("label");
    colorLabel.className = "hxd-display-color-label";
    const colorPreview = document.createElement("span");
    colorPreview.className = "hxd-display-color-preview";
    colorLabel.append("文本颜色", colorPreview);
    const color = document.createElement("input");
    color.type = "color";
    color.className = "hxd-display-color-input";
    color.value = /^#[\da-f]{6}$/i.test(node.properties.hxd_font_color) ? node.properties.hxd_font_color : "#B2B7BD";
    colorPreview.style.backgroundColor = color.value;
    colorLabel.append(color);
    const update = () => {
        const fontSize = Number(size.value);
        if (!size.value || !Number.isFinite(fontSize) || fontSize < 10 || fontSize > 100) return;
        sizeSlider.value = String(Math.max(10, Math.min(100, fontSize)));
        if (node.properties.hxd_font_size === fontSize && node.properties.hxd_font_color === color.value) return;
        node.graph?.beforeChange?.();
        node.properties.hxd_font_size = fontSize;
        node.properties.hxd_font_color = color.value;
        node.properties.hxd_text_style_customized = true;
        colorPreview.style.backgroundColor = color.value;
        applyTextStyle(node);
        node.graph?.afterChange?.();
        node.setDirtyCanvas?.(true, true);
    };
    size.addEventListener("change", update);
    size.addEventListener("pointerup", update);
    sizeSlider.addEventListener("input", () => { size.value = sizeSlider.value; update(); });
    color.addEventListener("input", () => { colorPreview.style.backgroundColor = color.value; update(); });
    color.addEventListener("change", update);
    colorPreview.addEventListener("click", event => { event.stopPropagation(); color.click(); });
    panel.append(sizeLabel, sliderLabel, colorLabel);
    document.body.append(panel);
    const rect = node._hxdDisplay.root.getBoundingClientRect();
    panel.style.left = `${Math.max(0, Math.min(rect.right + 8, window.innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - panel.offsetHeight - 8))}px`;
    const close = () => {
        update();
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", keydown, true);
        panel.remove();
        node._hxdDisplay.closeSettings = null;
    };
    const outside = (event) => { if (!panel.contains(event.target)) close(); };
    const keydown = (event) => { if (event.key === "Escape") close(); };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", keydown, true);
    node._hxdDisplay.closeSettings = close;
}

// Native creation checks this type-specific list again when an entry is clicked.
function installConnectionMenuEntry(canvas) {
    const prototype = canvas?.constructor?.prototype
        || globalThis.LGraphCanvas?.prototype
        || globalThis.LiteGraph?.LGraphCanvas?.prototype;
    if (!prototype || typeof prototype.showConnectionMenu !== "function" || prototype._hxdDisplayAnyConnectionMenu) return;
    const original = prototype.showConnectionMenu;
    prototype.showConnectionMenu = function (options) {
        const litegraph = globalThis.LiteGraph;
        const source = options?.nodeFrom;
        const from = options?.slotFrom;
        const slot = typeof from === "object" ? from
            : typeof from === "number" ? source?.outputs?.[from]
            : typeof from === "string" ? source?.outputs?.[source.findOutputSlot(from)] : null;
        if (!source || !slot || !litegraph?.slot_types_default_out) return original.apply(this, arguments);

        const type = slot.type === litegraph.EVENT ? "_event_" : slot.type;
        const defaults = litegraph.slot_types_default_out;
        const current = defaults[type];
        const entries = Array.isArray(current) ? current : current ? [current] : [];
        // Only the few suggestions for this output type are touched, not nodes
        // or the complete type registry. Keep every other suggestion in order.
        defaults[type] = entries.filter(entry => (typeof entry === "string" ? entry : entry.node) !== NODE_TYPE);
        defaults[type].push(NODE_TYPE);

        // Pass the actual slot also when callers supply numeric slot zero.
        const menu = original.call(this, { ...options, slotFrom: slot });
        const lastEntry = menu?.root?.lastElementChild;
        if (lastEntry?.value === NODE_TYPE) lastEntry.textContent = CONNECTION_MENU_LABEL;
        return menu;
    };
    prototype._hxdDisplayAnyConnectionMenu = true;
}

async function blobFromMedia(src) {
    const response = await fetch(src, { credentials: "include" });
    if (!response.ok) throw new Error(`加载失败: ${response.status}`);
    return response.blob();
}

function filenameFromSrc(src, fallback) {
    try {
        const url = new URL(src, location.href);
        const name = url.searchParams.get("filename");
        if (name) return name;
    } catch (_) {}
    return fallback;
}

function mediaKindOf(el) {
    if (!el) return null;
    const tag = el.tagName.toLowerCase();
    if (tag === "img") return "image";
    if (tag === "video") return "video";
    if (tag === "audio") return "audio";
    return null;
}

async function copyMediaToClipboard(state) {
    const item = state.contextMedia;
    if (!item) return;
    const kind = mediaKindOf(item);
    const src = item.currentSrc || item.src;
    try {
        if (kind === "video" || kind === "audio") {
            await navigator.clipboard.writeText(src);
            state.flashContextItem?.(item, kind === "audio" ? "音频地址已复制" : "视频地址已复制");
            return;
        }
        const blob = await blobFromMedia(src);
        if (navigator.clipboard?.write) {
            const type = blob.type || "image/png";
            await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
        } else {
            throw new Error("当前浏览器不支持剪贴板写入");
        }
        state.flashContextItem?.(item, "已复制");
    } catch (error) {
        console.warn("[HXD DisplayAny] 复制失败", error);
        state.flashContextItem?.(item, "复制失败", true);
    }
}

async function saveMediaToDisk(state) {
    const item = state.contextMedia;
    if (!item) return;
    try {
        const kind = mediaKindOf(item);
        const src = item.currentSrc || item.src;
        const blob = await blobFromMedia(src);
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        let ext = blob.type?.split("/")[1] || "";
        if (!ext || ext === "mpeg") ext = kind === "audio" ? "wav" : "png";
        if (kind === "video") ext = ext || "mp4";
        a.download = filenameFromSrc(src, `hxd_display_${Date.now()}.${ext}`);
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        state.flashContextItem?.(item, "已保存");
    } catch (error) {
        console.warn("[HXD DisplayAny] 保存失败", error);
        state.flashContextItem?.(item, "保存失败", true);
    }
}

async function copyText(state) {
    const selection = window.getSelection?.();
    const selected = selection && selection.rangeCount && state.text.contains(selection.anchorNode)
        && state.text.contains(selection.focusNode) ? selection.toString() : "";
    const text = state.selectedText || selected || state.text.textContent;
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const field = document.createElement("textarea");
            field.value = text;
            field.style.cssText = "position:fixed;left:-10000px;top:0";
            document.body.append(field);
            field.select();
            const copied = document.execCommand("copy");
            field.remove();
            if (!copied) throw new Error("复制未成功");
        }
        state.copy.textContent = "✓";
        state.copy.classList.add("hxd-copy-done");
        clearTimeout(state.copyTimer);
        state.copyTimer = setTimeout(() => {
            state.copy.classList.remove("hxd-copy-done");
            state.copy.textContent = "复制";
        }, 3000);
    } catch (error) {
        state.copy.textContent = "复制";
        console.warn("[HXD DisplayAny] 复制文本失败", error);
    }
}

function mediaUrl(reference) {
    return api.apiURL(`/view?${new URLSearchParams({
        filename: reference.filename,
        subfolder: reference.subfolder || "",
        type: reference.type || "temp",
    })}`);
}

function stopMedia(state) {
    for (const element of state.media.querySelectorAll("audio,video")) {
        element.pause();
        element.removeAttribute("src");
        element.load();
    }
}

function layoutGallery(state) {
    if (state.galleryIndex !== null || state.figures.length < 2) return;
    const width = state.media.clientWidth;
    const height = state.media.clientHeight;
    if (!width || !height) return;
    let imageWidth = 0;
    let imageHeight = 0;
    for (const figure of state.figures) {
        const image = figure.querySelector("img,video");
        const iw = image?.naturalWidth || image?.videoWidth;
        const ih = image?.naturalHeight || image?.videoHeight;
        if (!iw || !ih) return;
        imageWidth = Math.max(imageWidth, iw);
        imageHeight = Math.max(imageHeight, ih);
    }
    const count = state.figures.length;
    const gap = Math.min(2, width / count, height / count);
    let columns = 1;
    let bestScale = 0;
    let bestUnused = Infinity;
    // Fit the entire batch in both axes, choosing the largest complete previews.
    for (let candidate = 1; candidate <= count; candidate++) {
        const rows = Math.ceil(count / candidate);
        const cellWidth = (width - gap * (candidate - 1)) / candidate;
        const cellHeight = (height - gap * (rows - 1)) / rows;
        const scale = Math.min(cellWidth / imageWidth, cellHeight / imageHeight, 1);
        const unused = candidate * rows - count;
        if (scale > bestScale || (scale === bestScale && unused < bestUnused)) {
            bestScale = scale;
            bestUnused = unused;
            columns = candidate;
        }
    }
    const cellWidth = Math.floor(imageWidth * bestScale);
    const cellHeight = Math.floor(imageHeight * bestScale);
    state.media.style.gap = `${gap}px`;
    state.media.style.gridTemplateColumns = `repeat(${columns},${cellWidth}px)`;
    state.media.style.gridTemplateRows = `repeat(${Math.ceil(count / columns)},${cellHeight}px)`;
    state.media.style.gridAutoRows = `${cellHeight}px`;
}

function layoutDimensions(state) {
    if (state.galleryIndex === null && state.figures.length > 1) return;
    const availableWidth = Math.floor(state.media.clientWidth);
    if (!availableWidth || !state.media.clientHeight) return;
    const availableHeight = Math.max(40, Math.floor(state.media.clientHeight));
    for (const figure of state.figures) {
        if (figure.hidden) continue;
        const caption = figure.querySelector(".hxd-display-dimensions");
        const visual = figure.querySelector(".hxd-display-visual");
        const image = figure.querySelector("img,video");
        if (!visual || !image) continue;
        const captionShowing = caption && !caption.hidden;
        const availW = availableWidth;
        const availH = Math.max(40, availableHeight - (captionShowing ? 14 : 0));
        const iw = image.tagName === "IMG" ? image.naturalWidth : image.videoWidth || availW;
        const ih = image.tagName === "IMG" ? image.naturalHeight : image.videoHeight || availH;
        if (!iw || !ih) continue;
        const scale = Math.min(availW / iw, availH / ih, 1);
        const dw = Math.max(1, Math.floor(iw * scale));
        const dh = Math.max(1, Math.floor(ih * scale));
        figure.style.width = `${dw}px`;
        figure.style.height = captionShowing ? `${dh + 14}px` : `${dh}px`;
        figure.style.left = "0";
        figure.style.right = "0";
        figure.style.top = "0";
        figure.style.bottom = "0";
        figure.style.margin = "auto";
        visual.style.width = `${dw}px`;
        visual.style.height = `${dh}px`;
        visual.style.margin = "0 auto";
        image.style.width = `${dw}px`;
        image.style.height = `${dh}px`;
        image.style.left = "50%";
        image.style.top = "50%";
        image.style.transform = "translate(-50%, -50%)";
    }
}

function revealImagePreview(state) {
    if (!state.imagePreviewPending || state.imagePreviewFrame) return;
    const images = state.figures.map(figure => figure.querySelector("img")).filter(Boolean);
    if (!images.length || images.some(image => !image._hxdPreviewReady)) return;
    // Let the DOM widget mount and settle before exposing any intermediate layout.
    state.imagePreviewFrame = requestAnimationFrame(() => {
        layoutGallery(state);
        layoutDimensions(state);
        state.imagePreviewFrame = requestAnimationFrame(() => {
            state.imagePreviewFrame = null;
            if (!state.media.clientWidth || !state.media.clientHeight) return;
            layoutGallery(state);
            layoutDimensions(state);
            for (const image of images) {
                image.style.visibility = "";
                image.closest("figure").style.visibility = "";
            }
            state.imagePreviewPending = false;
        });
    });
}

function selectGalleryItem(state, index) {
    state.galleryIndex = index;
    const grid = index === null && state.figures.length > 1;
    state.media.classList.toggle("hxd-gallery-grid", grid);
    if (!grid) state.media.style.gap = "";
    state.figures.forEach((figure, position) => {
        figure.hidden = !grid && position !== (index ?? 0);
        const video = figure.querySelector("video");
        if (video) {
            video.controls = !grid;
            if (grid || figure.hidden) video.pause();
        }
    });
    state.galleryClose.hidden = state.galleryNext.hidden = grid || state.figures.length < 2;
    state.galleryNext.textContent = `${(index ?? 0) + 1}/${state.figures.length}`;
    layoutGallery(state);
    layoutDimensions(state);
}

function setPreviewText(element, value, isBoolean) {
    // Translation extensions scan light-DOM text and turn True/False into 是/否.
    if (isBoolean) element.attachShadow({ mode: "open" }).textContent = value;
    else element.textContent = value;
}

function renderPreview(node, payload) {
    const state = node._hxdDisplay;
    if (!state) return;
    cancelAnimationFrame(state.imagePreviewFrame);
    state.imagePreviewFrame = null;
    state.imagePreviewPending = false;
    stopMedia(state);
    state.galleryResize.disconnect();
    state.media.replaceChildren();
    state.figures = [];
    state.galleryIndex = null;
    state.galleryClose.hidden = state.galleryNext.hidden = true;
    state.media.classList.remove("hxd-gallery-grid");
    state.media.style.gridTemplateColumns = state.media.style.gridTemplateRows = "";
    state.media.style.gap = state.media.style.gridAutoRows = "";
    state.text.replaceChildren();
    state.text.classList.remove("hxd-display-single");
    clearTimeout(state.pathTimer);
    state.pathBar.classList.remove("hxd-path-done");
    state.pathBar.hidden = true;
    state.root.classList.remove("hxd-has-pathbar");
    state.cacheBadge.classList.toggle("on", !!payload?.from_cache);
    state.tempPaths = [];
    const hasMedia = ["images", "audio", "video"].some(key => payload?.[key]?.some(reference => reference?.filename));
    applyHeightLimit(node, hasMedia);
    const isText = !hasMedia && ["STRING", "TEXT"].includes(payload?.type);
    let batchTexts = Array.isArray(payload?.texts) && payload.texts.length ? payload.texts : [payload?.text ?? "等待执行…"];
    if (payload?.type === "BOOLEAN") {
        batchTexts = batchTexts.map(value => {
            const text = String(value).trim();
            if (text === "是" || /^true$/i.test(text)) return "True";
            if (text === "否" || /^false$/i.test(text)) return "False";
            return value;
        });
    }
    if (batchTexts.length > 1) {
        state.toolbar.hidden = true;
        batchTexts.forEach((value, index) => {
            const block = document.createElement("span");
            block.className = "hxd-display-batch";
            setPreviewText(block, value + (index < batchTexts.length - 1 ? "\n\n" : ""), payload?.type === "BOOLEAN");
            state.text.append(block);
        });
    } else {
        state.toolbar.hidden = !isText;
        const lines = String(batchTexts[0]).split("\n");
        state.text.classList.toggle("hxd-display-single", true);
        const firstLine = document.createElement("span");
        firstLine.className = "hxd-display-first-line";
        setPreviewText(firstLine, lines.shift() || "", payload?.type === "BOOLEAN");
        state.text.append(firstLine);
        if (lines.length) {
            const rest = document.createElement("span");
            rest.className = "hxd-display-rest-line";
            rest.textContent = "\n" + lines.join("\n");
            state.text.append(rest);
        }
    }
    state.text.hidden = hasMedia;
    state.toolbar.hidden = !isText || batchTexts.length > 1;
    state.root.classList.toggle("hxd-copy-visible", isText && batchTexts.length === 1);
    state.root.classList.toggle("hxd-has-batch", batchTexts.length > 1);
    state.root.classList.toggle("hxd-has-media", hasMedia);
    for (const [key, tag] of [["images", "img"], ["audio", "audio"], ["video", "video"]]) {
        for (const reference of payload?.[key] || []) {
            if (!reference?.filename) continue;
            const element = document.createElement(tag);
            if (tag === "img") {
                element.loading = "eager";
                element.style.visibility = "hidden";
                element.alt = payload.type === "MASK" ? "遮罩预览" : "图像预览";
            } else {
                element.controls = true;
                element.preload = "metadata";
                if (tag === "video") element.playsInline = true;
            }
            let container = element;
            let caption;
            if (tag !== "audio") {
                container = document.createElement("figure");
                if (tag === "img") {
                    container.style.visibility = "hidden";
                    state.imagePreviewPending = true;
                }
                const visual = document.createElement("div");
                visual.className = "hxd-display-visual";
                visual.append(element);
                caption = document.createElement("figcaption");
                caption.className = "hxd-display-dimensions";
                caption.hidden = true;
                container.append(visual, caption);
                state.figures.push(container);
                element.addEventListener(tag === "img" ? "load" : "loadedmetadata", () => {
                    const width = tag === "img" ? element.naturalWidth : element.videoWidth;
                    const height = tag === "img" ? element.naturalHeight : element.videoHeight;
                    if (width && height) {
                        caption.textContent = `${width} × ${height}`;
                        caption.hidden = false;
                    }
                    if (tag === "img") {
                        const ready = () => {
                            if (container.parentElement !== state.media) return;
                            element._hxdPreviewReady = true;
                            revealImagePreview(state);
                        };
                        element.decode().then(ready, ready);
                    } else {
                        layoutGallery(state);
                        layoutDimensions(state);
                    }
                }, { once: true });
            }
            element.addEventListener("error", () => {
                const failedIndex = state.figures.indexOf(container);
                container.remove();
                if (failedIndex < 0) return;

                const selectedIndex = state.galleryIndex;
                state.figures.splice(failedIndex, 1);
                let nextIndex = selectedIndex;
                if (nextIndex !== null) {
                    if (failedIndex < nextIndex) nextIndex--;
                    else if (failedIndex === nextIndex) nextIndex = Math.min(nextIndex, state.figures.length - 1);
                }
                selectGalleryItem(state, state.figures.length > 1 ? nextIndex : state.figures.length ? 0 : null);

                if (tag !== "img") return;
                if (state.figures.some(figure => figure.querySelector("img"))) revealImagePreview(state);
                else state.imagePreviewPending = false;
            }, { once: true });
            element.src = mediaUrl(reference);
            state.media.append(container);
        }
    }
    if (state.figures.length) selectGalleryItem(state, state.figures.length > 1 ? null : 0);
    if (state.figures.length) state.galleryResize.observe(state.media);
    // 临时图片绝对路径条：后端 payload.paths 与 images 一一对应，只 IMAGE/MASK 有值。
    const paths = Array.isArray(payload?.paths) ? payload.paths.filter((p) => typeof p === "string" && p) : [];
    if (hasMedia && paths.length) {
        state.tempPaths = paths;
        state.pathBar.textContent = (payload?.from_cache ? "[缓存快照] " : "") + paths.join("   |   ");
        state.pathBar.hidden = false;
        state.root.classList.add("hxd-has-pathbar");
    }
    applyTextStyle(node, payload?.type);
    syncPorts(node);
}

function syncPorts(node, visited = new Set()) {
    if (visited.has(node)) return;
    visited.add(node);
    const input = node.inputs?.find((slot) => slot.name === "Any");
    let detected = "ANY";
    if (input?.link != null) {
        const link = node.graph?.links?.[input.link];
        const source = link && node.graph.getNodeById(link.origin_id);
        const type = source?.outputs?.[link.origin_slot]?.type;
        if (type && !["*", "COMFY_MATCHTYPE_V3"].includes(type)) detected = String(type).toUpperCase();
        else {
            const slot = source?.outputs?.[link.origin_slot];
            const name = slot?.label || slot?.localized_name || slot?.name;
            if (/^(文本|字符串|text|string)$/i.test(name || "")) detected = "STRING";
            else if (["STRING", "TEXT"].includes(node.properties?.hxd_display_preview?.type)) detected = "STRING";
        }
    }
    const label = LABELS[detected] || detected;
    if (input) {
        input.type = detected === "ANY" ? "*" : detected;
        input.label = label;
    }
    const output = node.outputs?.[0];
    if (output) {
        output.type = detected === "ANY" ? "*" : detected;
        output.name = "Any";
        output.label = label;
    }
    // 上游断开时沿用缓存清单里的类型，保证端口类型与「图片路径」出口不退化。
    const preview = node.properties?.hxd_display_preview;
    const cachedType = cacheTypeOf(preview);
    if (input?.link == null && cachedType && cachedType !== "ANY") detected = cachedType;
    // 第二个「图片路径」出口只在真正有路径可给（IMAGE/MASK）时才有意义。
    // 其他类型输出恒为空串，留着只会误导（还诱导用户连出无效链路），故动态移除。
    // 安全约束：removeOutput 会 disconnectOutput，若该口已有连线（用户已连到
    // Load Image (path)）则必须保留，绝不破坏既有连线；只有无连线时才移除。
    // 判据以「输入连线推断的 detected」为主：连线一变立即生效，不受上一次
    // 执行的旧 payload 拖累（否则从图像改成文本后路径口会残留到下次执行）。
    // 只有连线无法判断（detected === "ANY"）时才用执行后的 payload 兜底。
    const wantsPathOutput = detected === "IMAGE" || detected === "MASK"
        || (detected === "ANY" && (
            preview?.type === "IMAGE" || preview?.type === "MASK"
            || (Array.isArray(preview?.paths) && preview.paths.length > 0)));
    const pathIndex = node.outputs?.findIndex((slot) => slot?.name === PATH_OUTPUT_NAME) ?? -1;
    if (wantsPathOutput && pathIndex === -1 && node.outputs?.length) {
        node.addOutput?.(PATH_OUTPUT_NAME, "STRING");
    } else if (!wantsPathOutput && pathIndex > 0 && !(node.outputs[pathIndex]?.links?.length)) {
        node.removeOutput?.(pathIndex);
    }
    const typeWidget = node.widgets?.find((widget) => widget.name === "hxd_input_type");
    if (typeWidget) typeWidget.value = detected;
    node.setDirtyCanvas?.(true, true);
    for (const linkId of output?.links || []) {
        const link = node.graph?.links?.[linkId];
        const downstream = link && node.graph.getNodeById(link.target_id);
        if (downstream?.type === NODE_TYPE) syncPorts(downstream, visited);
    }
}

function createPreview(node) {
    if (node._hxdDisplay) return;
    addStyles();
    node.properties ??= {};
    node.properties.hxd_font_size ??= DEFAULT_TEXT_FONT_SIZE;
    node.properties.hxd_font_color ??= DEFAULT_TEXT_FONT_COLOR;
    if (typeof node.properties.hxd_text_style_customized !== "boolean") {
        const size = Number(node.properties.hxd_font_size);
        const color = String(node.properties.hxd_font_color || "").toUpperCase();
        node.properties.hxd_text_style_customized = size !== DEFAULT_TEXT_FONT_SIZE
            || color !== DEFAULT_TEXT_FONT_COLOR;
    }
    for (const name of ["hxd_input_type", CACHE_WIDGET_NAME]) {
        const widget = node.widgets?.find((item) => item.name === name);
        if (!widget) continue;
        widget.options ??= {};
        widget.options.socketless = true;
        widget.type = "hidden";
        widget.hidden = true;
        widget.computeSize = () => [0, 0];
        widget.draw = () => {};
        widget.mouse = () => false;
    }
    node.serialize_widgets = true;
    const root = document.createElement("div");
    root.className = "hxd-display-any";
    root.tabIndex = -1;
    const toolbar = document.createElement("div");
    toolbar.className = "hxd-display-toolbar";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "hxd-display-copy";
    copy.textContent = "复制";
    copy.title = "";
    toolbar.append(copy);
    const body = document.createElement("div");
    body.className = "hxd-display-body";
    const media = document.createElement("div");
    media.className = "hxd-display-media";
    const text = document.createElement("pre");
    text.className = "hxd-display-text";
    const galleryClose = document.createElement("button");
    galleryClose.type = "button";
    galleryClose.className = "hxd-display-gallery-button hxd-display-gallery-close";
    galleryClose.textContent = "×";
    galleryClose.title = "返回缩略图";
    const galleryNext = document.createElement("button");
    galleryNext.type = "button";
    galleryNext.className = "hxd-display-gallery-button hxd-display-gallery-index";
    galleryNext.title = "下一张（← / → 切换）";
    const pathBar = document.createElement("div");
    pathBar.className = "hxd-display-pathbar";
    pathBar.hidden = true;
    pathBar.title = "临时图片绝对路径，点击复制（可粘贴到 Load Image (path) 再次读取）";
    const cacheBadge = document.createElement("span");
    cacheBadge.className = "hxd-display-cache-badge";
    cacheBadge.textContent = "缓存快照";
    cacheBadge.title = "上游已断开，正在读取本节点缓存供给下游";
    body.append(media, text, galleryClose, galleryNext, pathBar, cacheBadge);
    root.append(toolbar, body);
    // 关键：文本/JSON 给 widget 一个高度上限（=节点高度，跟随拖拽），长内容才会溢出到 body 触发滚动条；
    // 否则 DOMWidgetImpl.computeLayoutSize() 的 maxHeight=undefined 会按内容把
    // 整个节点撑到 JSON 那么高，body 无溢出、滑动条永不出现。
    // 媒体模式不设上限，保留拖拽节点看大图的能力（见 applyHeightLimit）。
    const initialLimit = textLimitFor(node);
    const widget = node.addDOMWidget("hxd_display_preview", "hxd_display", root, {
        serialize: false, hideOnZoom: false, getMinHeight: () => TEXT_MIN_HEIGHT,
        getMaxHeight: () => initialLimit,
        surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    });
    // Vue/Nodes 2.0 布局走实例级 computeLayoutSize，必须一并给上限才能收住高度。
    // 上限闭包读实时 node.size，拖拽节点时 onResize 会再刷新（见 registerExtension 的 onResize 钩子）。
    widget.computeLayoutSize = () => ({ minHeight: TEXT_MIN_HEIGHT, maxHeight: textLimitFor(node), minWidth: 1 });
    if (widget?.visibility?.surfaces) {
        widget.visibility.surfaces.canvas = "shown";
        widget.visibility.surfaces.panel = "never";
        widget.visibility.surfaces.vueNode = "shown";
    }
    widget.serialize = false;
    widget.options ??= {};
    widget.options.minNodeSize = [250, 200];
    const state = { root, toolbar, copy, body, media, text, widget, galleryClose, galleryNext, pathBar, cacheBadge, figures: [], galleryIndex: null, copyTimer: null, contextMedia: null, tempPaths: [] };
    state.flashContextItem = (element, label, isError = false) => {
        if (!element) return;
        const overlay = document.createElement("div");
        overlay.textContent = label;
        overlay.style.cssText = `position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:5;padding:6px 12px;border-radius:6px;font:13px sans-serif;color:${isError ? "#ff8f8f" : "#d4f5e3"};background:${isError ? "#3b1f24" : "#1f3a2d"}cc;pointer-events:none;transition:opacity .25s;`;
        const host = element.closest("figure") || element.parentElement || state.body;
        const posHost = host === state.body ? state.body : host;
        if (getComputedStyle(posHost).position === "static") posHost.style.position = "relative";
        posHost.append(overlay);
        setTimeout(() => { overlay.style.opacity = "0"; }, 900);
        setTimeout(() => overlay.remove(), 1200);
    };
    state.galleryResize = new ResizeObserver(() => {
        layoutGallery(state);
        layoutDimensions(state);
        revealImagePreview(state);
    });
    node._hxdDisplay = state;
    const openFigure = (event) => {
        if (state.galleryIndex !== null || state.figures.length < 2) return;
        const index = state.figures.indexOf(event.target.closest("figure"));
        if (index < 0) return;
        selectGalleryItem(state, index);
        root.focus({ preventScroll: true });
    };
    // Image taps use the pointer bridge so dragging a thumbnail still moves the node.
    media.addEventListener("click", (event) => { if (event.target.closest("video")) openFigure(event); });
    galleryClose.addEventListener("click", () => { selectGalleryItem(state, null); root.focus({ preventScroll: true }); });
    galleryNext.addEventListener("click", () => { selectGalleryItem(state, (state.galleryIndex + 1) % state.figures.length); root.focus({ preventScroll: true }); });
    root.addEventListener("keydown", (event) => {
        if (state.galleryIndex === null || state.figures.length < 2 || event.ctrlKey || event.metaKey || event.altKey) return;
        if (!["ArrowLeft", "ArrowRight", "Escape"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        selectGalleryItem(state, event.key === "Escape" ? null : (state.galleryIndex + (event.key === "ArrowLeft" ? -1 : 1) + state.figures.length) % state.figures.length);
    }, true);
    copy.addEventListener("pointerenter", () => {
        clearTimeout(state.copyTimer);
        copy.classList.remove("hxd-copy-done");
        copy.textContent = "复制";
    });
    copy.addEventListener("pointerdown", (event) => {
        const selection = window.getSelection?.();
        state.selectedText = selection && selection.rangeCount && state.text.contains(selection.anchorNode)
            && state.text.contains(selection.focusNode) ? selection.toString() : "";
        event.stopPropagation();
    });
    copy.addEventListener("click", (event) => {
        event.stopPropagation();
        copyText(state);
    });
    pathBar.addEventListener("click", async (event) => {
        event.stopPropagation();
        const paths = state.tempPaths || [];
        if (!paths.length) return;
        // 单张复制那一条；多张复制全部（每行一个），方便分别接到多个 Load Image (path)。
        const text = paths.length === 1 ? paths[0] : paths.join("\n");
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
            } else {
                const field = document.createElement("textarea");
                field.value = text;
                field.style.cssText = "position:fixed;left:-10000px;top:0";
                document.body.append(field);
                field.select();
                const copied = document.execCommand("copy");
                field.remove();
                if (!copied) throw new Error("复制未成功");
            }
            pathBar.textContent = paths.length === 1 ? "✓ 已复制路径" : `✓ 已复制 ${paths.length} 条路径`;
            pathBar.classList.add("hxd-path-done");
            clearTimeout(state.pathTimer);
            state.pathTimer = setTimeout(() => {
                pathBar.classList.remove("hxd-path-done");
                pathBar.textContent = paths.join("   |   ");
            }, 1200);
        } catch (_e) {
            pathBar.textContent = "复制失败，请手动选取路径文字";
        }
    });
    const overInteractive = (event) => !!event.target.closest("button,input,textarea,select,.hxd-display-settings,.hxd-display-gallery-button,.hxd-display-pathbar,audio,video");
    const overMedia = (event) => !!event.target.closest(".hxd-display-media,img,figure,.hxd-display-visual");
    const overText = (event) => !!event.target.closest(".hxd-display-text");
    root.addEventListener("wheel", (event) => {
        if (state.text.offsetParent === null) return;
        if (overMedia(event) && !overText(event)) return;
        if (body.scrollHeight <= body.clientHeight + 1) return;
        if (event.ctrlKey || event.metaKey) return;
        const atTop = body.scrollTop <= 0;
        const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
        const goingDown = event.deltaY > 0;
        const goingUp = event.deltaY < 0;
        if ((goingDown && atBottom) || (goingUp && atTop)) return;
        event.stopImmediatePropagation();
        event.preventDefault();
        body.scrollTop += event.deltaY;
    }, { capture: true, passive: false });
    installNativeNodePointerBridge(root, {
        getWidget: () => widget,
        shouldForwardLeft: (event) => overMedia(event) || (!overInteractive(event) && !overText(event)),
        onTap: openFigure,
        forwardWheel: true,
    });
    root.addEventListener("contextmenu", (event) => {
        let mediaEl = event.target.closest("img,video,audio");
        if (!mediaEl || !state.media.contains(mediaEl)) {
            // 右键在非媒体区域时，单图预览模式下取当前正在显示的那一个
            if (state.galleryIndex !== null && state.figures[state.galleryIndex]) {
                mediaEl = state.figures[state.galleryIndex].querySelector("img,video");
            } else if (!state.figures.length) {
                mediaEl = state.media.querySelector("audio,video");
            } else {
                mediaEl = null;
            }
        }
        state.contextMedia = mediaEl;
        event.preventDefault();
        event.stopPropagation();
        app.canvas?.adjustMouseEvent?.(event);
        app.canvas?.processContextMenu?.(node, event);
    });
    for (const name of ["click", "dblclick"]) root.addEventListener(name, (event) => { if (!overMedia(event) && !overText(event)) event.stopPropagation(); });
    renderPreview(node, node.properties.hxd_display_preview);
}

// 显示名锁：ComfyUI-Global-Translation 按注册名 DisplayAny 查表（其
// ComfyUI_essentials.json 恰有同名条目），会在 setup 后把 nodeType.title 与实例
// title 覆盖成「显示任意值」。这里借它自己的豁免机制：_translation_custom_title
// = true 让它认定为用户自定义标题而跳过；并把 nodeType.title 锁回 DISPLAY_LABEL。
// 不改注册名 DisplayAny，旧工作流的 type 仍可解析。
function forceDisplayLabel(node) {
    if (!node) return;
    node._translation_custom_title = true;
    if (node.title !== DISPLAY_LABEL) {
        // 走 setTitle 以保持与翻译层 patch 的语义一致（它会在 title !=
        // constructor.title 时再打一次豁免标记）。
        try { node.setTitle?.(DISPLAY_LABEL); } catch { node.title = DISPLAY_LABEL; }
    }
}

function registeredNodeType() {
    return window.LiteGraph?.registered_node_types?.[NODE_TYPE];
}

function lockDisplayTitle() {
    const nodeType = registeredNodeType();
    if (nodeType) {
        // 1.61 的翻译层/Nodes2.0 会给 nodeType.title 注入 setter，setter 内部
        // 读「已跟踪节点」状态；节点类型尚未挂到 graph 时该状态是 undefined，
        // 赋值即抛 TypeError: reading 'title'。这里隔离掉，保证后面的
        // prototype 与已打开实例纠正照常执行（抛错会让它们被跳过）。
        try { nodeType.title = DISPLAY_LABEL; } catch (e) { /* 内部 setter 未就绪，忽略 */ }
        if (nodeType.prototype) {
            try { nodeType.prototype.title = DISPLAY_LABEL; } catch (e) { /* 同上 */ }
        }
    }
    // 已打开的实例（含恢复的工作流）也一并纠正。
    for (const node of (app?.graph?._nodes || [])) {
        if (node?.type === NODE_TYPE) forceDisplayLabel(node);
    }
}

// 新前端（Nodes 2.0）菜单搜索项读 nodeDef.display_name，翻译层在
// beforeRegisterVueAppNodeDefs 里把它改成「显示任意值」。用同样的访问器钉死。
function lockVueNodeDefs(nodeDefs) {
    for (const def of (nodeDefs || [])) {
        if (def?.name !== NODE_TYPE) continue;
        try {
            Object.defineProperty(def, "display_name", {
                configurable: true, enumerable: true,
                get: () => DISPLAY_LABEL,
                set: () => {},
            });
        } catch (_e) {
            def.display_name = DISPLAY_LABEL;
        }
    }
}

app.registerExtension({
    name: "HXD.DisplayAny",
    beforeRegisterVueAppNodeDefs(nodeDefs) {
        lockVueNodeDefs(nodeDefs);
    },
    async setup() {
        lockVueNodeDefs(app.nodeDefsByName ? Object.values(app.nodeDefsByName) : []);
        installConnectionMenuEntry(app.canvas);
        // 翻译层 setup 在其扩展内同步执行并改写 nodeType.title；排队到其后纠正。
        setTimeout(lockDisplayTitle, 0);
        // 守护轮询兜底：翻译层的 setTitle patch 会在恢复时改回，这里再压回去。
        if (!window._hxdDisplayTitleGuard) {
            window._hxdDisplayTitleGuard = setInterval(() => {
                const nodeType = registeredNodeType();
                if (nodeType && nodeType.title !== DISPLAY_LABEL) nodeType.title = DISPLAY_LABEL;
                for (const node of (app?.graph?._nodes || [])) {
                    if (node?.type === NODE_TYPE && node.title !== DISPLAY_LABEL) forceDisplayLabel(node);
                }
            }, 1500);
        }
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        installConnectionMenuEntry(app.canvas);
        if (nodeData.name !== NODE_TYPE) return;
        // 显示名钉死：翻译层在 registerNodeDef 回调 + 自身 setup 里反复把
        // nodeType.title 赋成「显示任意值」，普通赋值会被它后写覆盖（菜单搜索项
        // 正是读 nodeType.title）。用访问器：getter 恒返回 DISPLAY_LABEL、setter
        // 吞掉一切写入，不依赖执行时序；实例自定义标题不受影响（走 forceDisplayLabel）。
        try {
            Object.defineProperty(nodeType, "title", {
                configurable: true, enumerable: true,
                get: () => DISPLAY_LABEL,
                set: () => {},
            });
        } catch (_e) {
            nodeType.title = DISPLAY_LABEL;
        }
        // Hidden metadata must never become a connectable STRING input.
        nodeData.input.required.hxd_input_type[1].socketless = true;
        if (nodeData.input.required[CACHE_WIDGET_NAME]?.[1]) {
            nodeData.input.required[CACHE_WIDGET_NAME][1].socketless = true;
        }
        const addInput = nodeType.prototype.addInput;
        nodeType.prototype.addInput = function (name) {
            if (name === "hxd_input_type" || name === CACHE_WIDGET_NAME) return null;
            return addInput.apply(this, arguments);
        };
        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = created?.apply(this, arguments);
            forceDisplayLabel(this);
            createPreview(this);
            this.setSize([320, 260]);
            requestAnimationFrame(() => syncPorts(this));
            return result;
        };
        // 拖拽改变节点高度时，文本模式上限需跟随重算（媒体模式保持不设上限）。
        // addDOMWidget 内部已包装 onResize（afterResize），这里叠加不覆盖原逻辑。
        const resized = nodeType.prototype.onResize;
        nodeType.prototype.onResize = function () {
            const result = resized?.apply(this, arguments);
            if (this._hxdDisplay) {
                const hasMedia = this._hxdDisplay.root?.classList.contains("hxd-has-media") || false;
                applyHeightLimit(this, hasMedia);
            }
            return result;
        };
        const configured = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const result = configured?.apply(this, arguments);
            forceDisplayLabel(this);
            for (let index = (this.inputs?.length || 0) - 1; index >= 0; index--) {
                const input = this.inputs[index];
                if (input.name === "hxd_input_type") {
                    this.removeInput(index);
                } else if (input.name === CACHE_WIDGET_NAME) {
                    // 旧工作流若把上游 STRING 误连到隐藏缓存口，迁移到 Any 口再移除该口。
                    const linkId = input.link;
                    const links = this.graph?.links;
                    const link = linkId == null ? null
                        : (links?.get ? links.get(linkId) : links?.[linkId]);
                    if (link) {
                        let anyInput = this.inputs.find((item) => item.name === "Any");
                        if (!anyInput) anyInput = this.addInput("Any", "*");
                        if (anyInput) {
                            input.link = null;
                            anyInput.link = linkId;
                            link.target_id = this.id;
                            link.target_slot = this.inputs.indexOf(anyInput);
                        }
                    }
                    this.removeInput(index);
                }
            }
            createPreview(this);
            renderPreview(this, this.properties.hxd_display_preview);
            requestAnimationFrame(() => syncPorts(this));
            return result;
        };
        const connected = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            const result = connected?.apply(this, arguments);
            requestAnimationFrame(() => syncPorts(this));
            return result;
        };
        const executed = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            const result = executed?.apply(this, arguments);
            const values = message?.hxd_display;
            const payload = values?.length > 1 ? {
                type: values.every(value => value.type === values[0].type) ? values[0].type : "ANY",
                text: values.map(value => value.text).join("\n\n"),
                texts: values.map(value => value.text),
                images: values.flatMap(value => value.images || []),
                audio: values.flatMap(value => value.audio || []),
                video: values.flatMap(value => value.video || []),
                paths: values.flatMap(value => value.paths || []),
                cache: values.map(value => value.cache).find(value => typeof value === "string" && value) || "",
                from_cache: values.some(value => value.from_cache),
            } : values?.[0];
            if (payload) {
                createPreview(this);
                this.properties.hxd_display_preview = payload;
                writeCacheWidget(this, payload.cache);
                renderPreview(this, payload);
            }
            return result;
        };
        const entered = nodeType.prototype.onMouseEnter;
        nodeType.prototype.onMouseEnter = function () {
            this._hxdDisplay?.root.classList.add("hxd-hover");
            return entered?.apply(this, arguments);
        };
        const left = nodeType.prototype.onMouseLeave;
        nodeType.prototype.onMouseLeave = function () {
            this._hxdDisplay?.root.classList.remove("hxd-hover");
            return left?.apply(this, arguments);
        };
        const menu = nodeType.prototype.getExtraMenuOptions;
        nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
            const result = menu?.apply(this, arguments);
            const st = this._hxdDisplay;
            options.push(null, { content: "展示文本设置…", className: "hxd-menu-text-settings", callback: () => showTextSettings(this) });
            if (st?.contextMedia) {
                const kind = mediaKindOf(st.contextMedia);
                const copyLabel = kind === "image" ? "复制图像" : kind === "video" ? "复制视频地址" : "复制音频地址";
                const saveLabel = kind === "image" ? "保存图像" : kind === "video" ? "保存视频" : "保存音频";
                options.push(
                    { content: copyLabel, callback: () => copyMediaToClipboard(st) },
                    { content: saveLabel, callback: () => saveMediaToDisk(st) },
                );
            }
            return result;
        };
        const removed = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            if (this._hxdDisplay) {
                cancelAnimationFrame(this._hxdDisplay.imagePreviewFrame);
                stopMedia(this._hxdDisplay);
                clearTimeout(this._hxdDisplay.copyTimer);
                this._hxdDisplay.galleryResize.disconnect();
                this._hxdDisplay.closeSettings?.();
                this._hxdDisplay.root.remove();
                this._hxdDisplay = null;
            }
            return removed?.apply(this, arguments);
        };
    },
});
