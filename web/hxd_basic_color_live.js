// H_Saturation / H_BrightnessContrast / H_Levels 通用「实时刷新」：
// 按钮 + 状态栏置顶在参数顶部；参数写回后防抖局部重跑本链，默认关，
// 且由 hxd_shared/live_refresh.mjs 统一在执行下一条命令 / 保存 / 重开工作流时关闭。
import { app } from "../../scripts/app.js";
import { attachLiveRefresh } from "./hxd_shared/live_refresh.mjs?v=20261224d";

console.log("[HXD.BasicColorLive] v3 relaxed-exit loaded");

const SPECS = {
  H_Saturation: {
    prop: "hxd_sat_live",
    watch: ["saturation", "luma_mode", "mix"],
  },
  H_BrightnessContrast: {
    prop: "hxd_bc_live",
    watch: ["brightness", "contrast", "mix"],
  },
  H_Levels: {
    prop: "hxd_lv_live",
    watch: ["in_black", "in_white", "gamma", "out_black", "out_white", "channel", "mix"],
  },
};

app.registerExtension({
  name: "HXD.BasicColorLive",
  beforeRegisterNodeDef(nodeType, nodeData) {
    const spec = SPECS[nodeData?.name];
    if (!spec) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = created?.apply(this, arguments);
      try {
        const live = attachLiveRefresh(this, spec);
        this._hxdBasicColorLive = live;
        const origRemove = this.onRemove?.bind(this);
        this.onRemove = function (...a) { live.dispose(); return origRemove?.(...a); };
      } catch (err) {
        console.error("[HXD.BasicColorLive] onNodeCreated 失败", err);
      }
      return r;
    };
  },
});
