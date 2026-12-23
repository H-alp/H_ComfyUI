# -*- coding: utf-8 -*-
"""H_Backdrop —— 画布背板 / 便签节点（Nuke BackdropNode 风格的轻量实现）。

无输入无输出、不进执行队列：Python 端保持 noop（同 RunTimer），全部视觉与
交互在 web/hxd_backdrop.js —— 一个可四角拉伸的大色板，顶部写标题、正文
写多行笔记，可选颜色与字号。节点本体即"托盘"，四角/四边缩放走 1.61 前端
litegraph 的原生 resize（findContainingCorner → NW/NE/SW/SE），不另做命中。

状态载体：一个隐藏的 STRING widget（state）存 JSON，随工作流 widgets_values
序列化；前端 DOM 面板读写它并镜像到 node.properties，onConfigure 延后回读。
后端 parse 仅做兜底校验，绝不抛异常（1.59 验证阶段可能传 None）。
"""
import json

CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

_DEFAULTS = {
    "title": "",
    "note": "",
    "color": "",
    # 标题栏 / 背景色与透明度（前端面板写入，随工作流保存；color 为旧版兼容字段）
    "titleColor": "#4a4a4e",
    "bodyColor": "#242629",
    "titleAlpha": 0.92,
    "bodyAlpha": 0.48,
    "font": 22,
    # Group 替代增强：徽章符号 / 文字对齐 / 编号短标签 / 文字样式
    "badge": "",          # 标题栏徽章，如 "⚑" "★" "❶" 或短 emoji
    "align": "left",      # left / center / right（标题与笔记）
    "label": "",          # 编号短标签，单独一行更醒目，如 "STEP 1"
    "textStyle": "plain", # plain / outline / shaded（描边 / 底色块）
    "zOrder": 0,          # 背板层次（Nuke 语义：越小越靠后，越大越靠前）
}

_ALIGN = ("left", "center", "right")
_TEXT_STYLES = ("plain", "outline", "shaded")


def parse_state(raw):
    """把 STRING widget 的状态 JSON 规范成 dict；None/脏数据全部回退默认。

    绝不抛异常：1.59/1.61 验证阶段隐藏输入可能传 None，抛异常会被吞成 NaN
    使全图缓存永久失效（项目铁律）。
    """
    out = dict(_DEFAULTS)
    if not isinstance(raw, str) or not raw.strip():
        return out
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return out
    if not isinstance(data, dict):
        return out
    for key in ("title", "note", "color", "badge", "label", "titleColor", "bodyColor"):
        val = data.get(key)
        if isinstance(val, str):
            out[key] = val
    for key in ("titleAlpha", "bodyAlpha"):
        val = data.get(key)
        if not isinstance(val, bool) and isinstance(val, (int, float)):
            out[key] = float(max(0.05, min(1.0, val)))
    font = data.get("font")
    if isinstance(font, bool):
        font = None
    if isinstance(font, (int, float)):
        out["font"] = int(max(10, min(64, font)))
    align = data.get("align")
    if isinstance(align, str) and align in _ALIGN:
        out["align"] = align
    ts = data.get("textStyle")
    if isinstance(ts, str) and ts in _TEXT_STYLES:
        out["textStyle"] = ts
    zo = data.get("zOrder")
    if not isinstance(zo, bool) and isinstance(zo, (int, float)):
        out["zOrder"] = int(max(-99, min(99, round(zo))))
    return out


class H_Backdrop:
    """画布背板 / 便签：四角拉伸的色板 + 标题 + 多行笔记。

    不连线、不参与执行，放到画布即可。标题、笔记、颜色、字号存在隐藏的
    state widget 里，随工作流保存。前端见 web/hxd_backdrop.js。
    """

    DESCRIPTION = (
        "画布背板 / 便签：真正的 LGraphGroup，可四角、四边拉伸的大色板（像 Nuke 的 Backdrop），"
        "垫在节点下方不盖连线。选好节点后按 Ctrl+G（或从菜单拖出本节点）即可自动框住它们、"
        "四周大一圈、顶部留空间显示文字，若压到其他节点会把它们下移让位。双击背板即在文字区就地编辑"
        "（输入框贴合背板、不弹面板，# 标题 / **粗体** / *斜体* / `代码` / - 列表 / > 引用 / [链接](url) / "
        "--- 分割线，实时显示，Ctrl+S 完成）。拖动背板带走框内节点；右键可 Bypass / Always / Never 框内节点、"
        "选中或适配框内节点。替代并强于原生 Group，字号更大、可对齐、加徽章与编号标签、描边/底色。"
        "右键背板选「设置颜色」可改标题栏/背景色与透明度（含预设配色），改色即时预览。"
        "所有状态随工作流保存。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "state": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "背板状态 JSON（标题/笔记/颜色/字号），由节点面板自动维护，一般不要手动改。",
                }),
            },
        }

    RETURN_TYPES = ()
    FUNCTION = "noop"
    CATEGORY = CATEGORY

    def noop(self, state=""):
        return ()


NODE_CLASS_MAPPINGS = {"H_Backdrop": H_Backdrop}
NODE_DISPLAY_NAME_MAPPINGS = {"H_Backdrop": "H_Backdrop"}
