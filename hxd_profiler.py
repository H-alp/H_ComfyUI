# -*- coding: utf-8 -*-
"""HXD 节点执行耗时统计（右下角时间徽章的后端）。

不新增节点、不改注册，import 时挂两处钩子：
1. PromptServer.send_sync 拦截 execution_start/executing，记录每个 exec id 的开始时刻；
2. execution.execute wrapper 算出实际耗时，写内存表并经 WS 事件 hxd.profiler.executed 推前端。

ComfyUI 0.49 的 exec id/display_node 是冒号层级路径（如 54:3 = 根图节点54的子图节点3），
指向内部节点本身而非最外层容器；按原样发内部节点耗时，并把耗时累加到首段（根容器）供
容器徽章显示子图内部总和。同节点一次运行可能被 announce 多次（懒输入/异步），按 exec id 去重。
缓存命中节点不发 executing（只发 executed），拦截 executed 对未 announce 的节点补发 0ms 事件显示 cached。

另注册 GET /hxd/profiler/results 供前端刷新后恢复徽章。耗时单位毫秒。
补丁失败静默降级（debug 日志），不影响节点注册与工作流。兼容 ComfyUI 0.49。
"""
import inspect
import logging
import threading
import time

logger = logging.getLogger("hxd.profiler")

_lock = threading.Lock()
_times = {}       # display_node -> 最近一次耗时(ms)；子图容器为内部节点之和
_starts = {}      # exec_id -> perf_counter(本轮开始时刻)
_display_of = {}  # exec_id -> display_node（来自 executing 事件的官方归属字段）
_counted = set()  # 本轮已计入的 exec_id（同一节点多次 announce 去重）


def _snapshot():
    """返回最近一次运行各节点的耗时快照（ms），深拷贝避免并发改动。"""
    with _lock:
        return dict(_times)


def _was_announced(exec_id):
    """缓存命中的节点不会发 executing 事件，这类节点由 executed 分支补 0ms。"""
    with _lock:
        return str(exec_id) in _starts


def _emit_node_executed(prompt_server, display_node, elapsed_ms, cached=False):
    """写入内存表并向提交者推送单节点耗时事件。

    display_node 是 ComfyUI 官方 exec id：普通节点为自身 id，子图内部节点
    为冒号路径（如 "54:3"）。cached=True 时只发事件（前端显示 "cached"），不改表。
    """
    with _lock:
        if not cached:
            _times[display_node] = elapsed_ms
    data = {"node": display_node, "execution_time": int(elapsed_ms)}
    if cached:
        data["cached"] = True  # 前端显示 cached 而非 0ms
    try:
        _original_send_sync(
            prompt_server,
            event="hxd.profiler.executed",
            data=data,
            sid=getattr(prompt_server, "client_id", None),
        )
    except Exception as exc:  # 老前端/无 WS 时不影响主流程
        logger.debug("hxd.profiler executed event failed: %s", exc)


def _root_display_id(display):
    """子图内部节点的 display_node 是冒号路径（如 ``54:3``）；首段是根容器 id。

    ComfyUI 0.49 前端 ``executionIdToNodeLocatorId`` 明确把 exec id 定义为
    ``123:456:789`` 的层级路径；``display_node`` 指向内部节点自身，并非容器。
    """
    text = str(display)
    return text.split(":", 1)[0] if ":" in text else text


def _record_elapsed(prompt_server, exec_id, elapsed_ms):
    """按 display_node 原样归属耗时；子图内部节点额外累加到根容器。

    - 内部节点事件：node = 完整路径（如 ``54:3``），前端解析路径打在内部节点上
    - 容器汇总事件：node = 首段（如 ``54``），值为本轮子图内部耗时之和
    两个事件都不改对方的计数，避免覆盖。
    """
    exec_id = str(exec_id)
    with _lock:
        if exec_id in _counted:
            return  # 同一节点本轮已计入（懒输入/异步重复 announce）
        _counted.add(exec_id)
        display = _display_of.get(exec_id, exec_id)
    _emit_node_executed(prompt_server, display, elapsed_ms)
    root = _root_display_id(display)
    if root != display:
        with _lock:
            total = _times.get(root, 0) + elapsed_ms
        _emit_node_executed(prompt_server, root, total)


# ── Patch 1: PromptServer.send_sync ────────────────────────────────────────
try:
    import server as _server

    _original_send_sync = _server.PromptServer.send_sync

    def _patched_send_sync(self, event, data, sid=None):
        # 原事件先转发，不延迟 ComfyUI 自身处理。
        _original_send_sync(self, event=event, data=data, sid=sid)
        if not isinstance(data, dict):
            return
        try:
            if event == "execution_start":
                with _lock:
                    _times.clear()
                    _starts.clear()
                    _display_of.clear()
                    _counted.clear()
            elif event == "executing" and data.get("node") is not None:
                exec_id = str(data["node"])
                # display_node 是官方"显示归属"：子图内部节点指向容器。
                display = str(data.get("display_node") or exec_id)
                with _lock:
                    # 同一节点可能被宣布多次（懒输入/异步），以最后一次为准。
                    _starts[exec_id] = time.perf_counter()
                    _display_of[exec_id] = display
            elif event == "executed" and data.get("node") is not None:
                # 缓存命中节点不发 executing，直接发 executed；此前徽章空白。
                # 补发 0ms 事件让前端显示 "cached" 而非无计时。
                exec_id = str(data["node"])
                if _was_announced(exec_id):
                    return  # 真实执行的节点由 execute wrapper 计时，避免重复
                display = str(data.get("display_node") or exec_id)
                with _lock:
                    if exec_id in _counted:
                        return
                    _counted.add(exec_id)
                _emit_node_executed(self, display, 0, cached=True)
        except Exception as exc:
            logger.debug("hxd.profiler send_sync hook failed: %s", exc)

    _server.PromptServer.send_sync = _patched_send_sync
except Exception as exc:  # 离线导入 / 老版本无 server 模块
    logger.debug("hxd.profiler send_sync patch skipped: %s", exc)

    def _original_send_sync(*args, **kwargs):
        return None


# ── Patch 2: execution.execute ─────────────────────────────────────────────
try:
    import execution as _execution

    _original_execute = _execution.execute

    def _call_args(args, kwargs):
        """0.49 签名为 (server, dynprompt, caches, current_item, ...)。"""
        if len(args) >= 4:
            return args[0], args[3]
        return args[0] if args else None, kwargs.get("current_item")

    if inspect.iscoroutinefunction(_original_execute):
        async def _patched_execute(*args, **kwargs):
            prompt_server, unique_id = _call_args(args, kwargs)
            started = time.perf_counter()
            result = await _original_execute(*args, **kwargs)
            if unique_id is not None and _was_announced(unique_id):
                _record_elapsed(prompt_server, unique_id,
                                (time.perf_counter() - started) * 1000.0)
            return result
    else:
        def _patched_execute(*args, **kwargs):
            prompt_server, unique_id = _call_args(args, kwargs)
            started = time.perf_counter()
            result = _original_execute(*args, **kwargs)
            if unique_id is not None and _was_announced(unique_id):
                _record_elapsed(prompt_server, unique_id,
                                (time.perf_counter() - started) * 1000.0)
            return result

    _execution.execute = _patched_execute
except Exception as exc:  # 离线导入 / execution 模块结构变化
    logger.debug("hxd.profiler execute patch skipped: %s", exc)


# ── HTTP: 刷新页面后恢复徽章 ───────────────────────────────────────────────
try:
    from aiohttp import web
    from server import PromptServer as _PromptServer

    @_PromptServer.instance.routes.get("/hxd/profiler/results")
    async def _hxd_profiler_results(request):
        return web.json_response({"node_times": _snapshot()})
except Exception as exc:
    logger.debug("hxd.profiler results route skipped: %s", exc)
