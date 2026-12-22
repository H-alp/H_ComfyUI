// HXD 万能是否存在（Any Exists）—— 动态 Any 插槽类型检测 / 类型透传。
// 移植自 Goohaitools-comfyui 的 goohai_any_exists.js
// （GPL-3.0 衍生作品，保留许可声明；原仓库 LICENSE 见源插件根目录）。
//
// HXD 改动（相对原作）：
//   - 注册名 GoohaiAnyExists -> AnyExists（避免与原插件重复注册）
//   - 扩展名 goohaitools.any_exists -> HXD.AnyExists
//   - 全部 gh_ / _gh 前缀 -> hxd_ / _hxd（hidden widget gh_input_type -> hxd_input_type、
//     properties、私有属性与方法名）
//   - import 路径 ../../scripts/app.js（web/ 根目录层级）
//
import { app } from "../../scripts/app.js";

app.registerExtension({
    name: "HXD.AnyExists",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "AnyExists") return;

        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            originalCreated?.apply(this, arguments);
            this._hxdAnyType = "ANY";
            this.size[0] = Math.max(this.size[0] || 0, 210);
            this._hxdEnsureTypeWidget?.();
            requestAnimationFrame(() => this._hxdSyncAnyType?.());
        };

        nodeType.prototype._hxdEnsureTypeWidget = function () {
            let widget = this.widgets?.find((w) => w.name === "hxd_input_type");
            if (!widget) {
                this.addWidget("text", "hxd_input_type", this.properties?.hxd_input_type || "ANY", () => {});
                widget = this.widgets?.find((w) => w.name === "hxd_input_type");
            }
            if (widget) {
                widget.type = "hidden";
                widget.hidden = true;
                widget.computeSize = () => [0, 0];
                widget.draw = () => {};
                widget.mouse = () => false;
            }
            this.serialize_widgets = true;
            return widget;
        };

        const originalConnections = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (type, index, connected, linkInfo) {
            originalConnections?.apply(this, arguments);
            // LiteGraph 触发本事件时，graph.links 可能尚未完成写入。
            requestAnimationFrame(() => this._hxdSyncAnyType?.());
        };

        nodeType.prototype._hxdSyncAnyType = function () {
            // 旧版脚本曾修改 input.name，刷新后 ComfyUI 会按后端定义再补一个
            // “Any”输入。优先保留已连接的插槽，并移除其余重复插槽。
            const aliases = new Set([
                "Any", "图像", "遮罩", "音频", "视频", "模型", "CLIP", "VAE",
                "字符串", "条件", "Latent", "整数", "浮点", "布尔"
            ]);
            const candidates = (this.inputs || [])
                .map((slot, index) => ({ slot, index }))
                .filter(({ slot }) => aliases.has(slot.name) || aliases.has(slot.label));
            let kept = candidates.find(({ slot }) => slot.link != null) || candidates[0];
            for (let i = candidates.length - 1; i >= 0; i--) {
                const candidate = candidates[i];
                if (kept && candidate.slot !== kept.slot && candidate.slot.link == null) {
                    this.removeInput(candidate.index);
                }
            }
            const input = kept?.slot || this.inputs?.[0];
            let detected = "ANY";
            if (input?.link != null && this.graph?.links) {
                const link = this.graph.links[input.link];
                const origin = link && this.graph.getNodeById(link.origin_id);
                const output = origin?.outputs?.[link.origin_slot];
                if (output?.type && output.type !== "*") detected = String(output.type).toUpperCase();
            }
            this._hxdAnyType = detected;
            const labelMap = {
                IMAGE: "图像", MASK: "遮罩", AUDIO: "音频", VIDEO: "视频",
                MODEL: "模型", CLIP: "CLIP", VAE: "VAE", STRING: "字符串",
                CONDITIONING: "条件", LATENT: "Latent", INT: "整数", FLOAT: "浮点",
                BOOLEAN: "布尔", ANY: "Any"
            };
            const label = labelMap[detected] || detected;
            if (input) {
                input.type = detected === "ANY" ? "*" : detected;
                input.name = "Any";
                input.label = label;
            }
            if (this.outputs) {
                const anyOutput = this.outputs[0];
                if (anyOutput) {
                    anyOutput.type = detected === "ANY" ? "*" : detected;
                    anyOutput.name = "Any";
                    anyOutput.label = label;
                }
            }
            const widget = this._hxdEnsureTypeWidget?.();
            if (widget) widget.value = detected;
            this.properties = this.properties || {};
            this.properties.hxd_input_type = detected;
            this.size[0] = Math.max(this.size[0] || 0, 210);
            this.setDirtyCanvas?.(true, true);
        };

        const originalConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            originalConfigure?.apply(this, arguments);
            this._hxdEnsureTypeWidget?.();
            requestAnimationFrame(() => this._hxdSyncAnyType?.());
        };
    },
});
