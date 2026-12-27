// 共享引擎加载器的 llama-cpp-python 版本提醒、更新与回退按钮。
// 按钮不进 widgets_values，仅在有新版 / 缺依赖 / 有回退记录时出现。
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const STATUS_ROUTE = "/hxd/api/qwen_prompt/llama_status";
const INSTALL_ROUTE = "/hxd/api/qwen_prompt/install_llama";
const ROLLBACK_ROUTE = "/hxd/api/qwen_prompt/rollback_llama";
const STATUS_TTL_MS = 60 * 1000;

export function hxdLlamaVersionActions(status) {
  const s = status || {};
  const actions = [];
  const installed = s.installed_version || "";
  const rollback = s.rollback_version || "";
  if (s.needs_install) {
    actions.push({
      key: "install",
      label: "llama-cpp需0.3.48以上，点击自动安装",
      target: s.latest_version || "",
      verified: false,
    });
  } else if (s.upgrade_available && s.latest_version) {
    actions.push({
      key: "upgrade",
      label: `llama-cpp 有新版 ${s.latest_version}（${s.latest_version === s.verified_version ? "已验证兼容" : "未验证兼容性"}）`,
      target: s.latest_version,
      verified: s.latest_version === s.verified_version,
    });
  }
  if (rollback && rollback !== installed) {
    actions.push({
      key: "rollback",
      label: `回退到 llama-cpp ${rollback}${s.rollback_local ? "（本地离线）" : ""}`,
      target: rollback,
      verified: rollback === s.verified_version,
      local: Boolean(s.rollback_local),
    });
  }
  return actions;
}

function showMessage(text, isError = false) {
  const escaped = String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const content = isError
    ? `<div style="color:#f5a3a3;white-space:pre-wrap">${escaped}</div>`
    : escaped;
  if (app.ui?.dialog?.show) app.ui.dialog.show(content);
  else window.alert(text);
}

function readStatus(node) {
  return api.fetchApi(STATUS_ROUTE, { cache: "no-store" }).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });
}

function confirmAction(action, status) {
  const current = status.installed_version || "未安装";
  const target = action.target || "最新版本";
  const line = action.key === "rollback"
    ? `当前 llama-cpp-python：${current}\n目标回退版本：${target}`
    : `当前 llama-cpp-python：${current}\n目标版本：${target}${action.verified ? "（已验证兼容）" : "（未验证兼容性，升级后请确认 Qwen 链路可用）"}`;
  return window.confirm(
    `${line}\n\n将使用当前 ComfyUI 的 Python 从 GitHub 下载匹配的 wheel。`
    + (action.key === "upgrade" ? "安装前会记录当前版本以便回退。" : "")
    + "\n安装会覆盖正在加载的 DLL，请先让执行队列空闲，装完必须完全重启 ComfyUI。\n是否继续？"
  );
}

export function attachLlamaVersionButtons(node, fetchStatus = readStatus) {
  if (!node || node._hxdLlamaVersionAttached) return;
  node._hxdLlamaVersionAttached = true;
  node._hxdLlamaVersionWidgets = [];
  node._hxdLlamaVersionStatus = null;
  node._hxdLlamaVersionBusy = false;
  node._hxdLlamaVersionFetchedAt = 0;

  function setWidgets(actions) {
    if (node._hxdLlamaVersionBusy) {
      actions = [{
        key: "restart",
        label: "已安装，请完全重启 ComfyUI",
        target: "",
        verified: false,
      }];
    } else if (actions.some((a) => a.key === "rollback")) {
      const open = Boolean(node._hxdLlamaVersionRollbackOpen);
      const primary = actions.filter((a) => a.key !== "rollback");
      const toggle = {
        key: "toggle-rollback",
        label: open ? "收起版本管理 ▾" : "llama-cpp 版本管理 ▸",
        target: "",
        verified: false,
        toggle: true,
      };
      actions = open ? [...primary, actions.find((a) => a.key === "rollback"), toggle] : [...primary, toggle];
    }
    const signature = actions.map((a) => `${a.key}|${a.label}`).join(";;");
    if (signature === node._hxdLlamaVersionSignature) return;
    node._hxdLlamaVersionSignature = signature;
    for (const old of node._hxdLlamaVersionWidgets) {
      const index = (node.widgets || []).indexOf(old);
      if (index >= 0) node.widgets.splice(index, 1);
    }
    node._hxdLlamaVersionWidgets = [];
    for (const action of actions) {
      const widget = node.addWidget("button", action.label, null, () => {
        if (node._hxdLlamaVersionBusy) {
          showMessage("请完全重启 ComfyUI 后再使用 llama-cpp 引擎。");
          return;
        }
        if (action.toggle) {
          node._hxdLlamaVersionRollbackOpen = !node._hxdLlamaVersionRollbackOpen;
          setWidgets(hxdLlamaVersionActions(node._hxdLlamaVersionStatus || {}));
          return;
        }
        const status = node._hxdLlamaVersionStatus || {};
        if (!confirmAction(action, status)) return;
        const route = action.key === "rollback" ? ROLLBACK_ROUTE : INSTALL_ROUTE;
        node._hxdLlamaVersionBusy = true;
        widget.name = "正在安装 llama-cpp...";
        widget.label = widget.name;
        node.setDirtyCanvas?.(true, true);
        api.fetchApi(route, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }).then(async (response) => {
          const result = await response.json();
          if (!response.ok || !result.success) {
            throw new Error(result.message || `HTTP ${response.status}`);
          }
          node._hxdLlamaVersionBusy = true;
          node._hxdLlamaVersionRollbackOpen = false;
          setWidgets(hxdLlamaVersionActions(status));
          node._hxdLlamaVersionFetchedAt = 0;
          showMessage(`${result.message}\n\n已安装：${result.wheel || action.target || "匹配 wheel"}`);
        }).catch((error) => {
          node._hxdLlamaVersionBusy = false;
          setWidgets(hxdLlamaVersionActions(status));
          showMessage(
            `llama-cpp-python 安装/回退失败：\n${error?.message || error}`
            + `\n\n可前往发布页手动安装：\n${status.release_url || "https://github.com/JamePeng/llama-cpp-python/releases"}`,
            true
          );
        });
      });
      widget.key = action.key;
      widget.serialize = false;
      widget.options = { ...(widget.options || {}), serialize: false };
      node._hxdLlamaVersionWidgets.push(widget);
    }
    node.setDirtyCanvas?.(true, true);
  }

  node._hxdLlamaVersionSync = async (force = false) => {
    const now = Date.now();
    if (!force && now - node._hxdLlamaVersionFetchedAt < STATUS_TTL_MS) return;
    try {
      const status = await fetchStatus(node);
      node._hxdLlamaVersionStatus = status;
      node._hxdLlamaVersionFetchedAt = now;
      if (!node._hxdLlamaVersionBusy) setWidgets(hxdLlamaVersionActions(status));
    } catch {
      // 网络或接口不可用时静默跳过，不阻塞节点加载与执行
    }
  };
}

app.registerExtension({
  name: "HXD.QwenEngineLoaderVersion",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "HQwenEngineLoader") return;
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      originalCreated?.apply(this, arguments);
      attachLlamaVersionButtons(this);
      this._hxdLlamaVersionSync?.(false);
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      originalConfigure?.apply(this, arguments);
      attachLlamaVersionButtons(this);
      this._hxdLlamaVersionSync?.(true);
    };
  },
});
