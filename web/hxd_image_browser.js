// HXD Image Browser - Load Image (path) / Save Image (path) 共用的目录浏览器。
// 完全自包含：不依赖 Pixaroma 的任何前端模块。后端走 /hxd/api/folders/*。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const CLASS_LOAD = "LoadImagePath";  // 显示名 Load Image (path)
const CLASS_SAVE = "SaveImagePath";  // 显示名 Save Image (path)
const CLASS_ANY = new Set([CLASS_LOAD, CLASS_SAVE]);
// 保存预览可缩到的最小高度。LiteGraph 的 _arrangeWidgets 把这个值当作
// 不可再缩的下限，并据此分配剩余空间；给小值才能拖右下角缩小节点。
const SAVE_PREVIEW_MIN_HEIGHT = 60;
// 加载节点预览可缩到的最小高度，与保存预览同款（LiteGraph 分配剩余空间）。
const LOAD_PREVIEW_MIN_HEIGHT = 60;

/* ---------------- 小工具 ---------------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

async function apiGet(path) {
  const r = await fetch(path, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function apiPost(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
const thumbURL = (folder, file) =>
  `/hxd/api/folders/thumb?path=${encodeURIComponent(folder)}&file=${encodeURIComponent(file)}`;

/* ---------------- 浏览器弹窗 ---------------- */
let _current = null; // { close() }

function closeBrowser() {
  if (_current) { _current.close(); _current = null; }
}

function openBrowser(node) {
  closeBrowser();

  const isSave = node?.comfyClass === CLASS_SAVE;
  // 两个节点都用 STRING「path」控件：加载时是来源文件，保存时是目标文件/目录。
  const imageWidget = node.widgets?.find((w) => w.name === "path");
  if (!imageWidget) { toast("该节点没有 path 控件"); return; }

  const overlay = document.createElement("div");
  overlay.className = "hxd-browser-overlay";
  if (isSave) overlay.classList.add("hxd-browser-save");
  else overlay.classList.add("hxd-browser-load");
  overlay.innerHTML = `
    <div class="hxd-browser" role="dialog" aria-label="HXD Image Browser">
      <div class="hxd-bar">
        <span class="hxd-title">${isSave ? "💾 选择保存位置" : "🖼 HXD 图像浏览器"}</span>
        <span class="hxd-crumb"></span>
        <button class="hxd-up" title="返回上一级目录">↑ 上一级</button>
        <button class="hxd-add" title="添加其他位置的文件夹">+ Folder</button>
        <button class="hxd-x" title="关闭">✕</button>
      </div>
      <div class="hxd-msg"></div>
      <div class="hxd-body">
        <div class="hxd-side"><div class="hxd-side-head">目录</div><div class="hxd-dirs"></div></div>
        <div class="hxd-main"><div class="hxd-grid"></div></div>
      </div>
      <div class="hxd-foot">
        <label class="hxd-multi-label" title="勾选后点图片=多选，点「使用所选」一次性输出图像组"><input type="checkbox" class="hxd-multi"> 多选（图像组）</label>
        <label><input type="checkbox" class="hxd-rec"> 包含子目录</label>
        <button class="hxd-use-dir" title="把当前目录写进 path，整组读入">使用当前目录</button>
        <button class="hxd-use-picked" title="把勾选的图片整组写进 path 并自动打开图像组">使用所选 <span class="hxd-picked-count">0</span> 张</button>
        <span class="hxd-count"></span>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const $ = (sel) => overlay.querySelector(sel);
  const elDirs = $(".hxd-dirs"), elGrid = $(".hxd-grid");
  const elCrumb = $(".hxd-crumb"), elMsg = $(".hxd-msg"), elCount = $(".hxd-count");
  let currentFolder = "";  // 上一轮加多选时误删声明：严格模式下 loadFolder 直接抛
  const chkRec = $(".hxd-rec");
  const chkMulti = $(".hxd-multi");
  const btnPicked = $(".hxd-use-picked");
  const elPickedCount = $(".hxd-picked-count");

  // 多选状态：key=绝对路径，value=文件名；用 Map 保用户勾选顺序。
  const picked = new Map();
  const multiOn = () => !isSave && !!chkMulti.checked;
  const joinPath = (folder, file) =>
    String(folder).replace(/[\\/]+$/, "") + "/" + String(file).replace(/^[\\/]+/, "");
  const refreshPicked = () => {
    elPickedCount.textContent = String(picked.size);
    overlay.classList.toggle("hxd-multi-on", multiOn());
    // 重新编号徽标（用户可能取消中间某一项），并同步选中态。
    let i = 1;
    for (const el of elGrid.querySelectorAll(".hxd-item")) {
      if (picked.has(el.dataset.path)) {
        el.classList.add("hxd-selected");
        const b = el.querySelector(".hxd-pick-badge");
        if (b) { b.style.display = "block"; b.textContent = String(i); }
        i += 1;
      } else {
        el.classList.remove("hxd-selected");
        const b = el.querySelector(".hxd-pick-badge");
        if (b) b.style.display = "none";
      }
    }
  };
  // 打开节点上的图像组开关，省得用户再手动勾一次。
  function enableNodeMulti() {
    const w = node.widgets?.find((x) => x.name === "multi");
    if (!w || w.value === true) return;
    try { setWidgetValue(w, node, true); }
    catch (_) { w.value = true; w.callback?.(true); }
  }

  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  _current = { close };

  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  $(".hxd-x").addEventListener("click", close);

  function msg(text, isErr) {
    elMsg.textContent = text || "";
    elMsg.style.display = text ? "block" : "none";
    elMsg.style.color = isErr ? "#f87171" : "#9ca3af";
  }

  function crumb(folder) {
    elCrumb.textContent = folder ? folder : "— 选择一个目录 —";
  }

  // path 控件当前值：新前端 Vue 节点的 widget.value 可能滞后，优先读 DOM
  // input / onWidgetChanged 缓存，最后退回 widget.value。图像组 path 可能是
  // 分号拼接的多路径，浏览器定位只看第一段。
  function readPathValue() {
    const candidates = [];
    try {
      const root = document.querySelector(`[data-node-id="${node?.id}"]`);
      const input = root?.querySelector?.('[data-widget-name="path"] input');
      if (input?.value) candidates.push(input.value);
    } catch (_) {}
    candidates.push(node?._hxdPathValue, imageWidget?.value);
    for (const c of candidates) {
      const v = String(c ?? "").trim().replace(/^["']|["']$/g, "");
      if (!v) continue;
      return v.split(/[;|\n]/, 1)[0].trim();
    }
    return "";
  }

  // 打开时若 path 控件已贴入路径，自动定位到它所在的目录：
  // 文件→父目录并高亮该文件，目录→直接进入。失败/空值由调用方回退根目录。
  async function locatePasted() {
    const raw = readPathValue();
    if (!raw) return false;
    try {
      const loc = await apiPost("/hxd/api/folders/locate", { path: raw });
      if (!loc.ok || !loc.folder) {
        console.warn("[HXD] locate failed", loc?.message || raw);
        return false;
      }
      await loadFolder(loc.folder);
      if (loc.file) highlightFile(loc.file);
      return true;
    } catch (e) {
      console.warn("[HXD] locate error", e);
      return false;
    }
  }

  // 在已渲染的网格里给指定文件加高亮并滚动到可见处（贴入的是完整文件路径时）。
  function highlightFile(name) {
    for (const el of elGrid.querySelectorAll(".hxd-item")) {
      if (el.title === name || el.title.endsWith("/" + name) || el.title.endsWith("\\" + name)) {
        el.classList.add("hxd-picked");
        el.scrollIntoView?.({ block: "nearest" });
        break;
      }
    }
  }

  async function loadRoots() {
    msg("");
    elDirs.innerHTML = '<div class="hxd-loading">加载目录…</div>';
    try {
      const data = await apiGet("/hxd/api/folders/roots");
      if (!data.ok) throw new Error(data.message || "加载失败");
      if (!data.roots.length) {
        elDirs.innerHTML = '<div class="hxd-empty">还没有目录。<br>点右上角 + Folder 添加一个。</div>';
        return;
      }
      elDirs.innerHTML = "";
      for (const root of data.roots) {
        const el = document.createElement("div");
        el.className = "hxd-dir";
        el.textContent = "📁 " + root.name;
        el.title = root.path;
        el.addEventListener("click", () => loadFolder(root.path));
        elDirs.appendChild(el);
      }
    } catch (e) { elDirs.innerHTML = ""; msg("加载根目录失败: " + e.message, true); }
  }

  async function loadFolder(folder) {
    msg("");
    currentFolder = folder;
    crumb(folder);
    elGrid.innerHTML = '<div class="hxd-loading">读取中…</div>';
    elCount.textContent = "";
    try {
      const rec = chkRec.checked ? "1" : "0";
      const data = await apiGet(
        `/hxd/api/folders/list?path=${encodeURIComponent(folder)}&recursive=${rec}`
      );
      if (!data.ok) {
        elGrid.innerHTML = "";
        msg(data.message || "无法读取目录", true);
        if (data.denied) loadRoots();
        return;
      }
      // 子目录（递归模式下后端也会返回，作为快捷方式列出）
      elGrid.innerHTML = "";
      for (const d of data.dirs) {
        const full = folder.replace(/[\\/]+$/, "") + "/" + d.path;
        const el = document.createElement("div");
        el.className = "hxd-item hxd-folder";
        el.innerHTML = `<div class="hxd-thumb">📁</div><div class="hxd-name">${esc(d.name)}</div>`;
        el.title = full;
        el.addEventListener("click", () => loadFolder(full));
        elGrid.appendChild(el);
      }
      for (const f of data.files) {
        const el = document.createElement("div");
        el.className = "hxd-item";
        el.innerHTML =
          `<div class="hxd-thumb"><img loading="lazy" src="${thumbURL(folder, f.file)}" alt=""></div>` +
          `<div class="hxd-name">${esc(f.name)}</div>` +
          `<div class="hxd-pick-badge" style="display:none"></div>`;
        el.title = f.file;
        el.dataset.path = joinPath(folder, f.file);
        el.addEventListener("click", () => {
          if (multiOn()) {
            if (picked.has(el.dataset.path)) picked.delete(el.dataset.path);
            else picked.set(el.dataset.path, f.name);
            refreshPicked();
          } else {
            pick(folder, f.file, f.name);
          }
        });
        elGrid.appendChild(el);
      }
      refreshPicked();  // 保留跨目录勾选的状态并刷新徽标
      elCount.textContent = `${data.dirs.length} 个目录 · ${data.files.length} 张图片`;
      if (!data.dirs.length && !data.files.length) {
        elGrid.innerHTML = '<div class="hxd-empty">这个目录里没有图片。</div>';
      }
    } catch (e) { elGrid.innerHTML = ""; msg("读取目录失败: " + e.message, true); }
  }

  function writePath(value, message) {
    setWidgetValue(imageWidget, node, value);
    node.setDirtyCanvas?.(true, true);
    toast(message);
    close();
  }

  // 保存模式：只把选中的纯目录写回 path，文件名交给 filename_prefix 前缀生成。
  // 加载模式：把当前目录写成图像组（勾上 multi），整组读入。
  function useCurrentFolder() {
    if (!currentFolder) { msg("请先选一个目录", true); return; }
    const dir = String(currentFolder).replace(/[\\/]+$/, "");
    if (isSave) {
      writePath(dir, "已设置保存目录: " + dir + "（文件名由 filename_prefix 前缀生成）");
    } else {
      enableNodeMulti();
      picked.clear();
      writePath(dir, "已设为图像组目录: " + dir + "（整组读入，image_group 出整包）");
    }
  }

  // 多选：把所有勾选图的绝对路径用 ; 拼进 path，并自动打开节点的 multi 开关。
  // resolve_group_paths 按 ; 拆分逐张解码，每张保留原尺寸。
  function usePicked() {
    if (!picked.size) { msg("请先勾选图片（点缩略图打勾）", true); return; }
    const values = Array.from(picked.keys());
    enableNodeMulti();
    writePath(values.join(";"),
              "已选 " + values.length + " 张图 → image_group 整包（multi 已自动打开）");
  }

  async function pick(folder, file, name) {
    msg("正在定位…");
    try {
      const data = await apiPost("/hxd/api/folders/resolve", { folder, file });
      if (!data.ok) { msg(data.message || "定位失败", true); return; }
      // 加载：写回原图绝对路径（零复制）；保存：写回目标文件，Run 时会覆盖。
      writePath(data.path, isSave
        ? "已选择目标文件（Run 时覆盖，扩展名需与 format 一致）: " + name
        : "已选择（直接读取，未复制）: " + name);
    } catch (e) { msg("选择失败: " + e.message, true); }
  }

  // 返回上一级：路径可能混用 \ 与 /（子目录用 / 拼），统一按两种分隔符找父级；
  // 到系统根（C:\、/、UNC 共享根）就不再上溯。
  function goUp() {
    if (!currentFolder) { msg("请先选一个目录", true); return; }
    const s = String(currentFolder).replace(/[\\/]+$/, "");
    const cut = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    if (cut <= 0) { msg("已经在根目录了", true); return; }
    let parent = s.slice(0, cut);
    // Windows 盘符根：C: → C:\ ；UNC \\host\share\dir → \\host\share
    if (/^[A-Za-z]:$/.test(parent)) parent += "\\";
    if (parent === s) { msg("已经在根目录了", true); return; }
    loadFolder(parent);
  }

  async function addFolder() {
    msg("正在打开文件夹选择框…");
    try {
      const start = currentFolder || "";
      const data = await apiGet(`/hxd/api/folders/pick?path=${encodeURIComponent(start)}`);
      if (data.unavailable) {
        msg("无法弹出系统文件夹框（远程连接或不支持）。请在 ComfyUI 所在电脑上操作。", true);
        return;
      }
      if (data.cancelled) { msg("已取消"); return; }
      if (!data.ok) { msg(data.message || "添加失败", true); return; }
      if (data.remembered === false) {
        msg("目录已选择，但未能保存授权，请检查 ComfyUI 用户目录权限。", true);
      }
      await loadRoots();
      await loadFolder(data.path);
      toast("已添加目录: " + data.path);
    } catch (e) { msg("添加目录失败: " + e.message, true); }
  }

  $(".hxd-add").addEventListener("click", addFolder);
  $(".hxd-up").addEventListener("click", goUp);
  $(".hxd-use-dir").addEventListener("click", useCurrentFolder);
  btnPicked.addEventListener("click", usePicked);
  chkRec.addEventListener("change", () => { if (currentFolder) loadFolder(currentFolder); });
  chkMulti.addEventListener("change", () => {
    if (!chkMulti.checked) picked.clear();
    refreshPicked();
    msg(chkMulti.checked
        ? "多选模式：点缩略图勾选，可跨目录；完成后点「使用所选」"
        : "已回到单图模式：点一张图即写回并关闭");
  });

  // 贴了路径就直接到该位置；空路径/未授权/解析失败回退根目录列表。
  locatePasted().then((ok) => { if (!ok) loadRoots(); });
}

function toast(text) {
  // 1.59 的 toast.add 接收对象，直接传字符串会弹出空白条。
  try { app.extensionManager?.toast?.add?.({ severity: "info", summary: text, life: 3000 }); } catch (_) {}
  console.log("[HXD]", text);
}

// 新前端 1.59+ BaseWidget.setValue(value, { e, node, canvas }) 内部会读
// canvas.graph_mouse；只传 { node } 会抛 "Cannot read properties of undefined
// (reading 'graph_mouse')"。setValue 内部已调用 callback，勿重复调用。
function setWidgetValue(widget, node, value) {
  if (typeof widget.setValue === "function") {
    const canvas = app.canvas || undefined;
    widget.setValue(value, canvas ? { node, canvas } : { node });
    return;
  }
  widget.value = value;
  widget.callback?.(value);
}

/* ---------------- 样式 ---------------- */
const CSS = `
.hxd-browser-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10000;
  display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;}
.hxd-browser{width:min(880px,92vw);height:min(620px,88vh);background:#1e1e22;color:#e5e7eb;
  border:1px solid #3a3a42;border-radius:10px;display:flex;flex-direction:column;overflow:hidden;
  box-shadow:0 18px 60px rgba(0,0,0,.6);}
.hxd-bar{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid #33333b;}
.hxd-title{font-weight:600;font-size:14px;white-space:nowrap;}
.hxd-crumb{flex:1;font-size:12px;color:#9ca3af;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.hxd-bar button{background:#2c2c34;color:#e5e7eb;border:1px solid #45454e;border-radius:6px;
  padding:5px 11px;cursor:pointer;font-size:12px;}
.hxd-bar button:hover{background:#3a3a44;}
.hxd-add{color:#7dd3fc!important;}
.hxd-up{color:#c4b5fd!important;}
.hxd-x{padding:5px 9px!important;}
.hxd-msg{padding:7px 14px;font-size:12px;display:none;}
.hxd-body{flex:1;display:flex;min-height:0;}
.hxd-side{width:210px;border-right:1px solid #33333b;overflow:auto;background:#1a1a1e;}
.hxd-side-head{padding:8px 12px;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em;}
.hxd-dir{padding:8px 12px;font-size:13px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hxd-dir:hover{background:#2a2a32;}
.hxd-main{flex:1;overflow:auto;padding:12px;}
.hxd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:10px;}
.hxd-item{border:1px solid #33333b;border-radius:7px;overflow:hidden;cursor:pointer;background:#24242a;}
.hxd-item:hover{border-color:#7dd3fc;}
.hxd-item.hxd-picked{border-color:var(--primary,#0b8ce9);box-shadow:0 0 0 2px var(--primary,#0b8ce9) inset;}
.hxd-item.hxd-picked .hxd-name{color:var(--primary,#0b8ce9);font-weight:600;}
.hxd-thumb{height:82px;background:#141417;display:flex;align-items:center;justify-content:center;
  font-size:30px;overflow:hidden;}
.hxd-thumb img{width:100%;height:100%;object-fit:cover;display:block;}
.hxd-name{padding:5px 6px;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hxd-loading,.hxd-empty{color:#6b7280;font-size:13px;padding:18px;text-align:center;grid-column:1/-1;}
.hxd-foot{display:flex;align-items:center;gap:14px;padding:8px 14px;border-top:1px solid #33333b;
  font-size:12px;color:#9ca3af;}
.hxd-foot .hxd-count{margin-left:auto;}
.hxd-use-dir{display:none;background:#374151;color:#e5e7eb;border:1px solid #45454e;
  border-radius:6px;padding:5px 11px;cursor:pointer;font-size:12px;}
.hxd-use-dir:hover{filter:brightness(1.12);}
.hxd-browser-save .hxd-use-dir{display:inline-block;background:var(--primary,#0b8ce9);color:#fff;border-color:transparent;}
/* 多选：加载节点才显示勾选开关与「使用所选」，保存节点维持原状。 */
.hxd-multi-label,.hxd-use-picked{display:none;}
.hxd-browser-load .hxd-multi-label{display:inline-flex;align-items:center;gap:5px;
  color:#7dd3fc;cursor:pointer;user-select:none;}
.hxd-multi-label input{accent-color:var(--primary,#0b8ce9);cursor:pointer;width:14px;height:14px;}
.hxd-browser-load.hxd-multi-on .hxd-use-picked{display:inline-block;background:var(--primary,#0b8ce9);
  color:#fff;border:1px solid transparent;border-radius:6px;padding:5px 11px;cursor:pointer;font-size:12px;}
.hxd-browser-load.hxd-multi-on .hxd-use-picked:hover{filter:brightness(1.12);}
.hxd-browser-load.hxd-multi-on .hxd-use-dir{display:inline-block;}
/* 多选时图片右上角的勾选序号徽标 */
.hxd-item{position:relative;}
.hxd-pick-badge{position:absolute;top:4px;right:4px;z-index:2;min-width:18px;height:18px;
  padding:0 4px;border-radius:9px;background:var(--primary,#0b8ce9);color:#fff;
  font:600 11px/18px system-ui,sans-serif;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.5);}
.hxd-item.hxd-selected{border-color:var(--primary,#0b8ce9);box-shadow:0 0 0 2px var(--primary,#0b8ce9) inset;}
.hxd-item.hxd-selected .hxd-name{color:var(--primary,#0b8ce9);font-weight:600;}
/* SaveImagePath 的 path 输入框右端：纯图标按钮。不占独立 widget 行。 */
[data-widget-name="path"]{position:relative;}
/* 给右端图标留白：1.59 Vue 行 input 文字也铺满整行，不加 padding 会被压住。 */
[data-widget-name="path"] input{padding-right:32px;}
.hxd-path-folder-icon{position:absolute;right:5px;top:50%;transform:translateY(-50%);z-index:6;
  box-sizing:border-box;width:22px;height:20px;padding:0;border:1px solid var(--primary,#0b8ce9);
  border-radius:5px;background:#24242a;color:var(--primary,#0b8ce9);font-size:12px;line-height:1;
  cursor:pointer;}
.hxd-path-folder-icon:hover{filter:brightness(1.18);}
/* 保存节点执行后的内嵌预览（复用 DisplayAny 的 hxd_display 图片引用协议） */
.hxd-save-preview{position:relative;box-sizing:border-box;width:100%;height:100%;min-height:0;
  display:flex;flex-wrap:wrap;align-content:flex-start;justify-content:center;gap:4px;padding:6px;
  overflow:auto;background:rgba(0,0,0,.14);border-radius:6px;}
.hxd-save-preview:empty::before{content:"执行后这里显示刚保存的图片";color:#6b7280;
  font:12px/1.6 system-ui,sans-serif;position:absolute;left:0;right:0;top:50%;
  transform:translateY(-50%);text-align:center;pointer-events:none;}
/* 图片高度跟着 widget 实际分配高度走：节点拖小就缩小，拖大就放大。 */
.hxd-save-preview-figure{margin:0;display:flex;flex-direction:column;align-items:center;
  justify-content:center;max-width:100%;max-height:100%;min-height:0;gap:2px;}
/* 给下方 caption 留 14px：图片上限减掉这段，避免文字挤出容器。 */
.hxd-save-preview img{display:block;max-width:100%;max-height:calc(100% - 14px);min-height:0;
  object-fit:contain;border-radius:3px;-webkit-user-drag:none;user-select:none;}
.hxd-save-preview-caption{flex:0 0 auto;font:10px/1.2 system-ui,sans-serif;color:#b8bcc4;
  text-align:center;white-space:nowrap;}
/* LoadImagePath 的执行前内嵌预览（DOMWidget，随节点缩放）。样式同 save 预览。 */
.hxd-load-preview{position:relative;box-sizing:border-box;width:100%;height:100%;min-height:0;
  display:flex;align-items:center;justify-content:center;overflow:hidden;background:#141417;
  border-radius:6px;}
.hxd-load-preview-figure{margin:0;display:flex;flex-direction:column;align-items:center;
  justify-content:center;max-width:100%;max-height:100%;min-height:0;gap:2px;}
.hxd-load-preview img{display:block;max-width:100%;max-height:calc(100% - 14px);min-height:0;
  object-fit:contain;border-radius:3px;-webkit-user-drag:none;user-select:none;}
.hxd-load-preview-caption{flex:0 0 auto;font:10px/1.2 system-ui,sans-serif;color:#b8bcc4;
  text-align:center;white-space:nowrap;}
.hxd-load-preview-empty{color:#6b7280;font:12px system-ui,sans-serif;text-align:center;}
`;

function injectCSS() {
  if (document.getElementById("hxd-browser-css")) return;
  const s = document.createElement("style");
  s.id = "hxd-browser-css";
  s.textContent = CSS;
  document.head.appendChild(s);
}

/* ---------------- 路径扩展名 ↔ format 双向联动 ---------------- */
// FORMAT_PATH_SYNC BEGIN
// 纯函数：只认路径最后一段的已知扩展名；目录路径、数字后缀（.0328）都不算格式。
const HXD_FORMAT_BY_EXT = Object.freeze({
  png: "png", jpg: "jpg", jpeg: "jpg", exr: "exr", avif: "avif",
});
const HXD_EXT_BY_FORMAT = Object.freeze({
  png: ".png", jpg: ".jpg", exr: ".exr", avif: ".avif",
});
function hxdPathExt(path) {
  const s = String(path ?? "");
  if (!s || /[\\/]$/.test(s)) return "";
  const name = s.split(/[\\/]/).pop() || "";
  const m = name.match(/\.([A-Za-z0-9]+)$/);
  return m ? m[1].toLowerCase() : "";
}
function hxdFormatFromPath(path) {
  return HXD_FORMAT_BY_EXT[hxdPathExt(path)] || "";
}
// 仅当原路径带已知图片扩展名时替换；无扩展名/目录路径保持原样（后端自动按 format 补）。
function hxdPathWithFormat(path, format) {
  const ext = HXD_EXT_BY_FORMAT[format];
  const old = hxdPathExt(path);
  if (!ext || !old) return String(path ?? "");
  const s = String(path ?? "");
  return s.slice(0, s.length - old.length - 1) + ext;
}

// 用户在 path 里写 .jpg → format 自动切 jpg；切 format → 路径里的扩展名跟着换。
function attachFormatPathSync(node) {
  if (node?.comfyClass !== "SaveImagePath") return;
  if (node._hxdFormatPathSync) return;
  const pathWidget = node.widgets?.find((w) => w.name === "path");
  const formatWidget = node.widgets?.find((w) => w.name === "format");
  if (!pathWidget || !formatWidget) return;
  node._hxdFormatPathSync = true;

  let syncing = false;
  // V3 DynamicCombo 的 value 在不同前端版本可能是 key 字符串，也可能是 {format:...} 对象，两种都兜住。
  const readFormat = () => {
    const v = formatWidget.value;
    if (typeof v === "string") return v;
    if (v && typeof v === "object") return String(v.format ?? v.key ?? "");
    return String(v ?? "");
  };
    const writeFormat = (key) => {
      if (readFormat() === key) return;
      syncing = true;
      try {
        if (formatWidget.value && typeof formatWidget.value === "object") {
          formatWidget.value = { ...formatWidget.value, format: key };
        } else {
          formatWidget.value = key;
        }
        // 不主动调 widget.callback / node.onWidgetChanged：
        // Nodes 2.0(Vue)下 node.onWidgetChanged 被 installNodeHooks 包装成
        // (node,name,value,widgetSpec) 4 参，内部读 widgetSpec.options.min；
        // 我们只传 2 参会拿到 undefined → "Cannot read properties of undefined
        // (reading 'options')"。V3 提交时 graphToPrompt 直接读 widget.value，
        // 改值即可生效；Vue 响应由框架自身触发，经典模式靠 setDirtyCanvas 重绘。
        node.setDirtyCanvas?.(true, true);
      } finally { syncing = false; }
    };
  const pathToFormat = (raw) => {
    if (syncing) return;
    const key = hxdFormatFromPath(raw);
    if (key) writeFormat(key);
  };
  const formatToPath = () => {
    if (syncing) return;
    const raw = String(pathWidget.value ?? "");
    const next = hxdPathWithFormat(raw, readFormat());
    if (next === raw) return;
    syncing = true;
    try {
      pathWidget.value = next;
      // 同 writeFormat：不主动触发 callback/onWidgetChanged（Vue 4 参签名会崩），
      // 只改 value + 重绘；graphToPrompt 提交时读的就是 widget.value。
      node.setDirtyCanvas?.(true, true);
    } finally { syncing = false; }
  };

  const origPathCb = pathWidget.callback;
  pathWidget.callback = function () {
    const r = origPathCb?.apply(this, arguments);
    pathToFormat(pathWidget.value);
    return r;
  };
  const origFormatCb = formatWidget.callback;
  formatWidget.callback = function () {
    const r = origFormatCb?.apply(this, arguments);
    formatToPath();
    return r;
  };
  const origChanged = node.onWidgetChanged;
  node.onWidgetChanged = function (name, value) {
    const r = origChanged ? origChanged.apply(this, arguments) : undefined;
    if (syncing) return r;
    if (name === "path") pathToFormat(value);
    else if (name === "format") formatToPath();
    return r;
  };
  // 工作流恢复后 path/format 可能不同步（旧工作流），configure 完再对一次。
  const origConfigure = node.onConfigure;
  node.onConfigure = function () {
    const r = origConfigure?.apply(this, arguments);
    pathToFormat(pathWidget.value);
    return r;
  };
}
// FORMAT_PATH_SYNC END

/* ---------------- 节点上的按钮控件 ---------------- */
// 新前端节点仍画在 canvas 上，用自定义 widget 的 draw/mouse 实现可靠按钮。
// 浏览器不能启动本地程序：读 path 控件当前值，交给后端用系统文件管理器打开。
async function openPathFolder(node) {
  const pathWidget = node.widgets?.find((w) => w.name === "path");
  const raw = String(pathWidget?.value ?? "");
  try {
    const data = await apiPost("/hxd/api/folders/open", { path: raw });
    if (data?.ok) return;
    if (data?.unavailable) toast("只能在运行 ComfyUI 的电脑上打开文件夹");
    else toast("打开文件夹失败：" + (data?.message || "未知错误"));
  } catch (error) {
    toast("打开文件夹失败：" + (error?.message || error));
  }
}

// SaveImagePath 的文件夹图标画在 path 那一行的右端（LiteGraph NODE_WIDGET_HEIGHT=20）。
// 早先做成独立 widget，结果按钮被排到节点底部、还带一行文字；这里改为
// 在原 path 控件绘制完成后叠加一个小图标，不新增任何 widget 行。
const FOLDER_ICON_W = 22;
const FOLDER_ICON_H = 20;

function attachPathFolderIcon(node) {
  if (node.comfyClass !== CLASS_SAVE) return;
  const pathWidget = node.widgets?.find((w) => w.name === "path");
  if (!pathWidget || pathWidget._hxdFolderIcon) return;

  // drawWidgets 每帧把当前行 y 写进 widget.last_y，叠加绘制时直接复用。
  const iconRect = () => {
    // 目标位置是节点右边缘的输入框旁空档，按节点宽度算而不是 widget.width
    // （后者可能被设成比节点窄，会把图标推回输入框里面）。
    const w = node.size?.[0] || node.renderingSize?.[0] || pathWidget.width || 210;
    const y = pathWidget.last_y ?? 0;
    return { x: Math.max(2, w - FOLDER_ICON_W - 4), y: y + 1, w: FOLDER_ICON_W, h: FOLDER_ICON_H - 2 };
  };

  const originalDrawWidgets = node.drawWidgets;
  node.drawWidgets = function () {
    // 经典 STRING widget 文字 rightPadding=0，会铺满整行压在图标下面。
    // 绘制这一帧临时收窄宽度给图标留位，画完恢复，不影响点击/序列化。
    const savedWidth = pathWidget.width;
    let result;
    try {
      pathWidget.width = Math.max(40, (savedWidth || node.size?.[0] || 210) - FOLDER_ICON_W - 8);
      result = originalDrawWidgets?.apply(this, arguments);
    } finally {
      pathWidget.width = savedWidth;
    }
    const ctx = arguments[0];
    if (!ctx) return result;
    const { x, y, w, h } = iconRect();
    const primary = (getComputedStyle(document.documentElement)
      .getPropertyValue("--primary") || "").trim() || "#0b8ce9";
    ctx.save();
    ctx.fillStyle = "#222";
    ctx.strokeStyle = primary;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect?.(x, y, w, h, 4);
    if (!ctx.roundRect) ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = primary;
    ctx.font = "12px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("📁", x + w / 2, y + h / 2 + 0.5);
    ctx.restore();
    return result;
  };

  // 1.59 的 processWidgetClick 先查 POJO 上的 onPointerDown；命中就消费掉，
  // 否则会落到 TextWidget.onClick 弹出输入框。鼠标坐标是画布全局坐标。
  pathWidget.onPointerDown = (pointer, target) => {
    const n = target || node;
    const { x, y, w, h } = iconRect();
    const px = pointer?.canvasX - n.pos[0];
    const py = pointer?.canvasY - n.pos[1];
    if (px >= x && px <= x + w && py >= y && py <= y + h) {
      openPathFolder(n);
      return true;
    }
    return false;
  };
  pathWidget._hxdFolderIcon = true;
}

// Nodes 2.0 / Vue 渲染下节点是 DOM，画布叠加图标不可见：往 path 那一行
// 注入同位置的纯图标按钮。节点重建/重排后由 MutationObserver 补回来。
const VUE_FOLDER_CLASS = "hxd-path-folder-icon";
function injectVueFolderIcons() {
  if (window.__hxdVueFolderIcons) return;
  window.__hxdVueFolderIcons = true;
  let timer = 0;
  const ensure = () => {
    for (const root of document.querySelectorAll("[data-node-id]")) {
      const id = Number(root.getAttribute("data-node-id"));
      let node;
      try { node = app.graph?.getNodeById?.(id); } catch (e) { continue; }
      if (node?.comfyClass !== CLASS_SAVE) continue;
      const row = root.querySelector('[data-widget-name="path"]');
      if (!row || row.querySelector(`.${VUE_FOLDER_CLASS}`)) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = VUE_FOLDER_CLASS;
      btn.textContent = "📁";
      btn.title = "打开所在文件夹";
      btn.dataset.hxdNodeId = String(id);
      row.appendChild(btn);
    }
  };
  new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(ensure, 60);
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("pointerdown", (event) => {
    const btn = event.target?.closest?.(`.${VUE_FOLDER_CLASS}`);
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const node = app.graph?.getNodeById?.(Number(btn.dataset.hxdNodeId));
    if (node) openPathFolder(node);
  }, true);
  ensure();
}

// 新前端文本控件改值走 node.onWidgetChanged（与 widget.callback 不是同一个
// 实例），缓存一份给浏览器定位用；同时把后端 advanced=True 的 4 个控件在
// 经典画布上也标成高级——后端 registration 标记只折叠 Vue/面板，经典画布
// 要靠运行时 widget.advanced 才会收进右键「Show Advanced」菜单。
function trackPathAndAdvanced(node) {
  if (!CLASS_ANY.has(node.comfyClass)) return;
  const orig = node.onWidgetChanged;
  node.onWidgetChanged = function (name, value) {
    if (name === "path") node._hxdPathValue = String(value ?? "");
    return orig ? orig.apply(this, arguments) : undefined;
  };
  if (node.comfyClass !== CLASS_LOAD || node._hxdAdvancedMarked) return;
  for (const name of ["multi", "index", "limit", "sort_by"]) {
    const w = node.widgets?.find((x) => x.name === name);
    if (!w) continue;
    try { w.advanced = true; } catch (e) { /* 老前端不支持则保持普通显示 */ }
  }
  node._hxdAdvancedMarked = true;
}

function addBrowseButton(node) {
  if (!CLASS_ANY.has(node.comfyClass)) return;
  // 防重复注入（刷新/重载时 nodeCreated 可能重入）
  if (node._hxdBrowseBtn) return;

  const isSave = node.comfyClass === CLASS_SAVE;
  const label = isSave ? "💾 浏览保存位置…" : "🖼 浏览图片（直接读取 · 不复制）…";
  const btn = node.addCustomWidget({
    name: "hxd_browse_button",
    type: "hxd_browse_button",
    // value 必须留空：新前端 V3 节点的自定义 widget 值会串进相邻 STRING 控件，
    // 曾导致 filename_prefix 显示为「💾 浏览保存位置…」。文字只由 draw 用常量画。
    value: "",
    options: { serialize: false }, // 不进工作流参数，后端 INPUT_TYPES 无此字段
    draw(ctx, wnode, width, y, height) {
      const pad = 6;
      const primary = (getComputedStyle(document.documentElement)
        .getPropertyValue("--primary") || "").trim() || "#0b8ce9";
      ctx.save();
      ctx.fillStyle = isSave ? primary : "#2d6a4f";
      ctx.strokeStyle = isSave ? primary : "#52b788";
      ctx.lineWidth = 1;
      const r = 6, x = pad, bw = width - pad * 2, bh = height - 4;
      ctx.beginPath();
      ctx.roundRect?.(x, y + 2, bw, bh, r);
      if (!ctx.roundRect) ctx.rect(x, y + 2, bw, bh);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isSave ? "#fff" : "#eafff4";
      ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, x + bw / 2, y + 2 + bh / 2);
      ctx.restore();
    },
    mouse(event, pos, wnode) {
      // litegraph 只在指针落在本 widget 区域时才调用其 mouse
      if (event.type === "pointerdown" || event.type === "mousedown") {
        openBrowser(wnode || node);
        return true;
      }
      return false;
    },
  });
  node._hxdBrowseBtn = btn;
}

/* ---------------- 节点上的预览控件 ---------------- */
// 原生 LoadImage 的预览靠 image_upload combo + 前端 /view 路由，只认
// input/output/temp。LoadImagePath 读任意绝对路径、零复制，无法接 /view，
// 故自绘一个 canvas widget：读 path 控件 → 走自有 preview 路由取原图 → drawImage。
function addPreviewWidget(node) {
  if (node.comfyClass !== CLASS_LOAD) return;  // 预览只给加载节点，保存节点不需要
  if (node._hxdPreviewWidget) return;

  const state = { path: null, img: null, loading: false };
  node._hxdPreviewState = state;

  // DOMWidget 容器：图 + 下方「宽 × 高」caption，样式与 save 预览同款。
  // 高度随 widget 实际分配走（拖节点缩放），不再用 canvas 自绘固定 210px。
  const root = document.createElement("div");
  root.className = "hxd-load-preview";
  const empty = document.createElement("div");
  empty.className = "hxd-load-preview-empty";
  empty.textContent = "选择图片后这里显示预览";
  root.replaceChildren(empty);

  function renderPreview() {
    root.replaceChildren();
    if (state.img) {
      const figure = document.createElement("figure");
      figure.className = "hxd-load-preview-figure";
      const img = state.img;
      img.alt = "加载的图像";
      img.loading = "eager";
      const caption = document.createElement("figcaption");
      caption.className = "hxd-load-preview-caption";
      caption.textContent = `${Math.round(img.naturalWidth)} × ${Math.round(img.naturalHeight)}`;
      figure.append(img, caption);
      root.append(figure);
    } else {
      empty.textContent = state.loading ? "加载预览…" : "选择图片后这里显示预览";
      root.append(empty);
    }
  }

  // 路径变化即主动加载：改 path widget 不会自动触发画布重绘，这里由
  // path callback + onWidgetChanged 驱动；工作流恢复 / 连线输入靠 onExecuted
  // 与创建时读一次补兜底（DOMWidget 无 draw，不再寄生在绘制里）。
  function loadPreview(p) {
    if (p === state.path) return;
    state.path = p;
    state.img = null;
    state.loading = false;
    // 路径变了先清掉旧图，避免加载完成前 Mask Editor 拿到上一张图。
    if (node.imgs) node.imgs = undefined;
    if (p) {
      state.loading = true;
      const img = new Image();
      img.onload = () => {
        if (state.path === p) state.img = img;
        state.loading = false;
        // 与官方图像预览一致：node.imgs / previewMediaType 供 Mask Editor 用。
        // 靠 hideOutputImages + 哑 widget 挡官方渲染层，避免画第二张。
        if (state.img) {
          node.imgs = [state.img];
          node.imageIndex = 0;
        }
        if (node.previewMediaType !== "image") node.previewMediaType = "image";
        renderPreview();
        node.setDirtyCanvas?.(true, true);
      };
      img.onerror = () => {
        state.loading = false;
        if (!state.img && node.imgs) node.imgs = undefined;
        renderPreview();
        node.setDirtyCanvas?.(true, true);
      };
      // URL 带 filename 供官方 Mask Editor 的 parseImageRef 识别。
      const basename = p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "image.png";
      img.src = `/hxd/api/folders/preview?path=${encodeURIComponent(p)}&filename=${encodeURIComponent(basename)}`;
    }
    renderPreview(); // 清图/加载中也要刷新 DOM
    node.setDirtyCanvas?.(true, true);
  }
  const pathWidget0 = node.widgets?.find((w) => w.name === "path");
  if (pathWidget0) {
    const originalCallback = pathWidget0.callback;
    pathWidget0.callback = function () {
      const result = originalCallback?.apply(this, arguments);
      loadPreview(String(pathWidget0.value ?? ""));
      return result;
    };
  }
  // ComfyUI 1.59 新前端：文本控件改值统一走 node.onWidgetChanged(name, value)，
  // 与 node.widgets[i].callback 并非同一个实例（后者 hook 不到），这是"改路径
  // 要动一下节点才显示"的根因。这里挂实例方法，手动改 path 文本框立即加载。
  const origWidgetChanged = node.onWidgetChanged;
  node.onWidgetChanged = function (name, value) {
    if (name === "path") loadPreview(String(value ?? ""));
    return origWidgetChanged ? origWidgetChanged.apply(this, arguments) : undefined;
  };
  // 预览是本节点最后一个 widget，允许拖四角拉伸节点，图片等比跟随放大。
  node.resizable = true;
  // 关键：自绘 widget 画一张，官方渲染层还会把 node.imgs 再画一张 → 出现两个图。
  // 用 litegraph 官方开关（ImageCompositor/ImageCropV2/Painter 同款）关掉后者：
  // node.imgs 数据仍在，Mask Editor 的 isImageNode / getNodeImageUrl 照常可用。
  node.hideOutputImages = true;
  // 经典渲染器还有第二条路：ComfyUI 的 onDrawBackground → showCanvasImagePreview
  // 会把 node.imgs 注入一个 $$canvas-image-preview widget（该 widget
  // surfaces.vueNode='never'，所以 Nodes 2.0 下不会出现、只有经典模式重复）。
  // 预置同名哑 widget 让官方 find() 命中，阻止第二次绘制；serialize:false
  // 不进工作流，0 高度 + 空绘制不占空间。node.imgs 数据保留供 Mask Editor。
  if (!(node.widgets || []).some((w) => w.name === "$$canvas-image-preview")) {
    node.addCustomWidget({
      name: "$$canvas-image-preview",
      type: "hxd_preview_blocker",
      value: "",
      options: { serialize: false },
      computeSize() { return [0, 0]; },
      draw() {},
    });
  }

  // 与 save 预览同款 DOMWidget：computeLayoutSize 给小下限，节点拖大图片等比放大。
  // DOMWidget 走 DOM 布局，不受 canvas widget「y>bodyHeight 自动加高」正反馈影响。
  const widget = node.addDOMWidget("hxd_preview", "hxd_preview", root, {
    serialize: false, // 不进工作流参数
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    computeLayoutSize: () => ({ minHeight: LOAD_PREVIEW_MIN_HEIGHT, minWidth: 1 }),
  });
  node._hxdPreviewWidget = widget;
  // 创建时读一次已恢复的 widget 值：工作流恢复 / 直接改 value 不走 callback 时，
  // 靠这里 + onWidgetChanged 兜底加载（原来靠 draw 兜底，DOMWidget 无 draw）。
  const pathWInit = node.widgets?.find((w) => w.name === "path");
  if (pathWInit) loadPreview(String(pathWInit.value ?? ""));
  // 创建时 nodeCreated 早于 configure：此刻读到的还是默认空 path。configure
  // 直接写 widget.value 既不触发 callback 也不触发 onWidgetChanged，canvas
  // 时代靠 draw() 下一帧补读，DOMWidget 没有 draw。用 rAF 下一帧补一次，
  // 覆盖"打开工作流、还没执行"就要看预览的场景。
  requestAnimationFrame?.(() => {
    try {
      const w = node.widgets?.find((ww) => ww.name === "path");
      if (w) loadPreview(String(w.value ?? ""));
    } catch (e) { console.warn("[HXD] load preview rAF sync failed", e); }
  });
  // 工作流恢复 / 连线输入兜底：只要节点跑过一次，就从当前 path 值补一次加载。
  // 这样"下游是通的、预览却空"的恢复场景也能显示（与 save 预览同款机制）。
  const originalLoadExecuted = node.onExecuted;
  node.onExecuted = function (message) {
    const result = originalLoadExecuted?.apply(this, arguments);
    try {
      const w = this.widgets?.find((ww) => ww.name === "path");
      if (w) loadPreview(String(w.value ?? ""));
    } catch (e) { console.warn("[HXD] load preview sync failed", e); }
    return result;
  };
  node.setDirtyCanvas?.(true, true);
}

/* ---------------- 保存节点执行后预览 ---------------- */
// 保存目标可能是任意绝对路径，官方 /view 不认；后端把图另写一份到 temp，
// 用与 DisplayAny 相同的 hxd_display 图片引用回传，这里渲染成节点内缩略图。
function addSavePreviewWidget(node) {
  if (node.comfyClass !== CLASS_SAVE) return;
  if (node._hxdSavePreview) return;

  const root = document.createElement("div");
  root.className = "hxd-save-preview";
  const widget = node.addDOMWidget("hxd_save_preview", "hxd_save_preview", root, {
    serialize: false,
    surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    // 旧值 300 + CSS min-height:220 会把节点顶回默认高度：LiteGraph 在
    // _arrangeWidgets 里按 minHeight 分配空间，y>bodyHeight 再 setSize 撑大，
    // 于是拖右下角只能变大。给小下限后，剩余空间仍会自动分给预览区。
    computeLayoutSize: () => ({ minHeight: SAVE_PREVIEW_MIN_HEIGHT, minWidth: 1 }),
  });
  widget.serialize = false;
  node._hxdSavePreview = { root, widget };
  node.resizable = true;
  // 实例级 onExecuted：与节点注册路径（V1/V3）无关，只要本节点执行就收到 ui。
  // 先调原型原方法，保住 ComfyUI 默认对 ui.images 的处理。
  const original = node.onExecuted;
  node.onExecuted = function (message) {
    const result = original?.apply(this, arguments);
    try { renderSavePreview(this, message); } catch (e) { console.warn("[HXD] save preview failed", e); }
    return result;
  };
  node.setDirtyCanvas?.(true, true);
}

function renderSavePreview(node, message) {
  const state = node._hxdSavePreview;
  if (!state) return;
  const values = message?.hxd_display;
  const refs = Array.isArray(values) ? values.flatMap((v) => v?.images || []) : [];
  state.root.replaceChildren();
  for (const ref of refs) {
    if (!ref?.filename) continue;
    // 与官方图像预览一致：图下方显示「宽 × 高」。用 figure 包 img + figcaption，
    // 尺寸从图片解码后的 naturalWidth/Height 读取，加载失败则显示占位符。
    const figure = document.createElement("figure");
    figure.className = "hxd-save-preview-figure";
    const img = document.createElement("img");
    const caption = document.createElement("figcaption");
    caption.className = "hxd-save-preview-caption";
    caption.textContent = "… × …";
    img.addEventListener("load", () => {
      caption.textContent = `${Math.round(img.naturalWidth)} × ${Math.round(img.naturalHeight)}`;
    });
    img.addEventListener("error", () => { caption.textContent = "图片加载失败"; });
    img.src = api.apiURL(`/view?${new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder || "",
      type: ref.type || "temp",
    })}`);
    img.alt = "已保存的图像";
    img.loading = "eager";
    figure.append(img, caption);
    state.root.append(figure);
  }
  node.setDirtyCanvas?.(true, true);
}

/* ---------------- 注册 ---------------- */
app.registerExtension({
  name: "HXD.ImageBrowser",
  async setup() { injectCSS(); injectVueFolderIcons(); },
  async nodeCreated(node) {
    try { trackPathAndAdvanced(node); } catch (e) { console.warn("[HXD] advanced inputs failed", e); }
    try { attachFormatPathSync(node); } catch (e) { console.warn("[HXD] format/path sync failed", e); }
    try { attachPathFolderIcon(node); } catch (e) { console.warn("[HXD] open folder icon failed", e); }
    try { addBrowseButton(node); } catch (e) { console.warn("[HXD] browse button failed", e); }
    try { addPreviewWidget(node); } catch (e) { console.warn("[HXD] preview widget failed", e); }
    try { addSavePreviewWidget(node); } catch (e) { console.warn("[HXD] save preview failed", e); }
  },
  getNodeMenuItems(node) {
    const cls = node?.comfyClass;
    if (!CLASS_ANY.has(cls)) return [];
    const items = [{
      content: cls === CLASS_SAVE ? "💾 浏览保存位置" : "🖼 浏览图片目录（其他位置）",
      callback: () => openBrowser(node),
    }];
    if (cls === CLASS_SAVE) {
      items.push({ content: "📁 打开所在文件夹", callback: () => openPathFolder(node) });
    }
    return items;
  },
});
