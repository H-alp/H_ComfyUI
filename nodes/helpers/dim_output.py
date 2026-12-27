"""把节点执行时真实宽高推送给前端，供输出口旁标注（不改节点返回值）。

X1 节点在 run() 内调用 emit_dimensions(unique_id, width, height)；
前端通过自定义 ws 事件 hxd_dimensions 收听，只改 node.outputs[i].label，
不改 name/type，连线与序列化零影响。离线测试无 PromptServer 时静默跳过。
"""


def emit_dimensions(unique_id, width, height):
    try:
        from server import PromptServer
        srv = PromptServer.instance
        if srv is None or unique_id is None or not getattr(srv, "loop", None):
            return
        srv.send_sync("hxd_dimensions", {
            "node": str(unique_id),
            "width": int(width),
            "height": int(height),
        })
    except Exception:
        pass
