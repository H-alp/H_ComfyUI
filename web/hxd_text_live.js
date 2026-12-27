// H_Text —— 实时刷新与公共精修入口（复用 hxd_shared/live_refresh.mjs 与公共动作行）。
// H_Text 是纯参数节点，精修走公共参数精修视图；动作行并排实时刷新与精修，不另写节点专属实现。
// 默认关，开启后参数改动 260ms 防抖局部重跑本链；动作行 serialize=false，不占 widgets_values；
// 打开即全局互斥关闭其他节点的实时刷新。
import { app } from "../../scripts/app.js";
import { attachLiveRefresh } from "./hxd_shared/live_refresh.mjs?v=20261227a";
import { hxdCreateActionRow } from "./hxd_shared/refine_core.mjs?v=20261227a";

const NODE_TYPE = "H_Text";

app.registerExtension({
  name: "HXD.TextLiveRefresh",
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_TYPE) return;

    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try {
        const watch = (this.widgets || [])
          .filter((w) => w.serialize !== false && w.name !== "hxd_live_status")
          .map((w) => w.name);
        const row = hxdCreateActionRow(this, { beforeWidget: "text" });
        this._hxdTextLive = attachLiveRefresh(this, {
          prop: "hxd_text_live",
          watch,
          debounce: 260,
          status: false,
          container: row.liveSlot,
          afterRun: () => {
            try { this._hxdTextLive?.onAfterRun?.(); } catch (_) {}
          },
        });
      } catch (e) {
        console.warn("[HXD] H_Text live refresh failed", e);
      }
      return r;
    };

    const configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = configured?.apply(this, arguments);
      this._hxdTextLive?.refresh();
      return r;
    };
  },
});
