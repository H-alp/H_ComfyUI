"""逻辑节点：计时器。

RunTimer 是前端控制节点：Python 端保持 noop（不被 ComfyUI 调度），
全部行为在 web/hxd_run_timer.js——监听 execution_start/success 事件计时、
canvas 绘制时钟、底部 Free VRAM / Unload models 按钮（走核心 /free）、
右键设置与运行历史。
"""

CATEGORY = "⚙️ HXD/🔀 Logic & Flow"


class RunTimer:
    """全流程计时器：Run 开始归零并实时计时，结束冻结并显示，可选提示音。

    无输入输出、不连线；放到画布上即可。设置（提示音/音量/精度/颜色）在
    节点右键菜单，运行历史存浏览器 localStorage。前端见 web/hxd_run_timer.js。
    """

    DESCRIPTION = (
        "计时整个工作流的运行时间：按 Run 时归零并实时走动，完成时冻结总时长"
        "（可选提示音）。无需连线，放到画布即可。节点底部两个按钮可直接释放显存"
        "（Free VRAM）或卸载模型（Unload models），等同 ComfyUI 菜单项。右键节点可"
        "开关提示音、选音效、调音量与精度、改时钟颜色，还能查看运行历史。拖动节点"
        "右下角可放大时钟。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {}}

    RETURN_TYPES = ()
    FUNCTION = "noop"
    CATEGORY = CATEGORY

    def noop(self):
        return ()


NODE_CLASS_MAPPINGS = {"RunTimer": RunTimer}
NODE_DISPLAY_NAME_MAPPINGS = {"RunTimer": "Run Timer"}
