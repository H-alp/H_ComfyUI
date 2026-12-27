# -*- coding: utf-8 -*-
"""H_ImageAlign —— 平面全景多图对齐（V3 Autogrow 逐图输入）。

图像入口照官方 Autogrow：接入 image_1（参考图）后自动出现 image_2、image_3…；
每个槽接一张图（也兼容整叠图像组/同尺寸 batch）。image_1 固定不动，其余图对齐到
参考帧坐标；画布原点固定为参考帧左上角，只向右下扩展（越出左上负区的部分裁掉并
写进诊断）。默认参考帧=图1，reference_index 可换参考帧。

打法由 mode/edge_json 决定：mode=auto 用 SIFT+RANSAC 对齐到参考帧；
接 edge_json（H_ManualAlign 打点边 JSON）建 view graph，从 reference_index 沿边连乘求单应
（不要求每图都与参考重叠）；mode=manual 不接 edge_json 则读 points_json 星形打点。
参考帧可为任意帧号，换参考只整体乘一个固定单应，图间相对几何不变。
公开算法自研（单应 DLT 含 Hartley 归一化、SIFT+RANSAC），重采样复用 nuke_resample。

输出 0=IMAGE、1=homographies、2=coverage(MASK)，coverage 供下游只在真实重叠区统计加权。
"""
import json
import logging

import numpy as np
import torch
from comfy_api.latest import io

from .helpers.image_inputs import as_scalar, frames_from_input
from .helpers.nuke_resample import to_rgba_numpy
from .helpers.panorama_engine import (
    parse_points, solve_homography_n, auto_homography, warp_to_canvas, anchor_canvas,
    parse_edges, solve_graph, diagnose_graph_edges,
)

logger = logging.getLogger(__name__)

MODES = ["auto", "manual"]
FILTERS = ["cubic", "lanczos", "impulse", "area"]


def _to_gray(rgba):
    """[H,W,4] RGBA -> uint8 灰度（供 SIFT）。无 alpha 影响，按 sRGB 权重。"""
    rgb = np.clip(rgba[:, :, :3], 0.0, 1.0)
    lum = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    return (lum * 255.0).astype(np.uint8)


def _align_frames(image_batch=None, mode=None, filter=None, ratio=None,
                  reproj=None, points_json=None, reference_index=None,
                  edge_json=None, motion=None, fov=None):
    """对齐核心：入参可以是 Autogrow dict / 图像组 list / 同尺寸 batch。"""
    # 入参可能是 list（上游图像组）、dict（Autogrow 槽）或单张 tensor，统一拆帧。
    mode = as_scalar(mode, "auto")
    filter = as_scalar(filter, "cubic")
    ratio = float(as_scalar(ratio, 0.75))
    reproj = float(as_scalar(reproj, 5.0))
    points_json = as_scalar(points_json, "") or ""
    edge_json = as_scalar(edge_json, "") or ""
    motion = as_scalar(motion, "planar") or "planar"
    fov = float(as_scalar(fov, 65.0) or 65.0)
    reference_index = int(as_scalar(reference_index, 1) or 1)

    homographies = {"1": np.eye(3, dtype=np.float64).tolist()}
    graph_info = None
    graph_homos = {}

    frames_src = frames_from_input(image_batch)
    if not frames_src:
        # 保持旧契约：None / 空输入原样回传三元组，不抛异常（1.59 铁律）。
        return (image_batch, json.dumps(homographies), image_batch)
    n = len(frames_src)
    device = frames_src[0].device
    ref_idx = max(1, min(reference_index, n))

    # 按图序号(1-based)准备各帧尺寸：球面模式求单应、诊断消失线都要用。
    sizes = []
    for fs in frames_src:
        try:
            shp = np.asarray(fs).shape
            sizes.append((int(shp[0]), int(shp[1])))
        except Exception:
            sizes.append((1, 1))

    # 接了 edge_json 就走两两打点图拓扑；否则按 mode 走自动或星形打点。
    edges_raw = edge_json or ""
    use_graph = bool(str(edges_raw).strip())
    if use_graph:
        edges, ref_from_json = parse_edges(edges_raw)
        ref = ref_idx if reference_index != 1 else int(ref_from_json or 1)
        ref = max(1, min(ref, n))
        ref_idx = ref
        graph_homos, graph_info = solve_graph(
            edges, n, reference=ref_idx, motion=motion, fov=fov, sizes=sizes)
        graph_info["reference"] = ref_idx

    # 逐边/逐点健康诊断：用各帧尺寸检测消失线/平移爆炸。
    graph_health = None
    if use_graph:
        graph_health = diagnose_graph_edges(edges, graph_homos, sizes, n)

    ref = to_rgba_numpy(frames_src[ref_idx - 1])[0]
    ref_gray = _to_gray(ref)
    pts = parse_points(points_json) if (mode == "manual" and not use_graph) else {}

    # 第一遍：每帧 RGBA 与 img->参考帧 单应。
    frames, homos, connected = [], [], []
    for idx in range(1, n + 1):
        src_t = frames_src[idx - 1]
        if not isinstance(src_t, torch.Tensor) or src_t.numel() == 0:
            frames.append(None)
            homos.append(np.eye(3, dtype=np.float64))
            connected.append(False)
            continue
        img = to_rgba_numpy(src_t)[0]
        if idx == ref_idx:
            H = np.eye(3, dtype=np.float64)
        elif use_graph:
            H = np.asarray(graph_homos.get(idx, np.eye(3)), dtype=np.float64)
        elif mode == "manual" and idx in pts:
            H = solve_homography_n(pts[idx]["src"], pts[idx]["dst"])
        else:
            H = auto_homography(ref_gray, _to_gray(img), ratio=ratio, reproj=reproj)
        if H is None:
            logger.warning("[H_ImageAlign] 图 %d 单应求解失败，退回未变换", idx)
            H = np.eye(3, dtype=np.float64)
        frames.append(img)
        homos.append(np.asarray(H, dtype=np.float64))
        connected.append(True)

    # 第二遍：参考帧锚定画布（参考图原地不动，只向右下扩展）。
    active_idx = [i for i in range(len(frames)) if connected[i]]
    active_sizes = [(np.asarray(frames[i]).shape[0], np.asarray(frames[i]).shape[1])
                    for i in active_idx]
    active_homos = [homos[i] for i in active_idx]
    if active_idx and (ref_idx - 1) in active_idx:
        ref_active = active_idx.index(ref_idx - 1)
    else:
        ref_active = 0
    hc, wc, shifted_active, canvas_info = anchor_canvas(
        active_sizes, active_homos, ref_index=ref_active, return_info=True)
    anchored_frame = (active_idx[ref_active] + 1) if active_idx else 0
    shifted = []
    ai = 0
    for ok in connected:
        if ok:
            shifted.append(shifted_active[ai])
            ai += 1
        else:
            shifted.append(np.eye(3, dtype=np.float64))

    aligned = []
    coverage = []
    for i, (img, H) in enumerate(zip(frames, shifted)):
        if img is None:
            aligned.append(np.zeros((hc, wc, 3), dtype=np.float32))
            coverage.append(np.zeros((hc, wc), dtype=np.float32))
        else:
            warped = warp_to_canvas(img, H, hc, wc, filter)
            aligned.append(warped[:, :, :3])
            coverage.append(warped[:, :, 3])
        homographies[str(i + 1)] = np.asarray(H, dtype=np.float64).tolist()
    homographies["_canvas"] = {"height": int(hc), "width": int(wc)}

    # 诊断：画布为何没放大、参考图负向裁剪直接写进 JSON，别让用户对着尺寸猜。
    active_count = int(len(active_idx))
    missing = [str(i + 1) for i, ok in enumerate(connected) if not ok]
    reason = canvas_info["reason"]
    if missing:
        hint = ("图 %s 无有效像素（不参与并集），画布只按已连接的 %d 张图算"
                % (",".join(missing), active_count))
        reason = (reason + "；" + hint) if reason else hint
    clipped = canvas_info.get("clipped") or {"left": 0, "top": 0}
    if clipped.get("left") or clipped.get("top"):
        chint = ("画布以参考图(图%d)为原点固定不动，其余图落到负坐标的部分已裁掉"
                 "（左 %dpx / 上 %dpx）" % (anchored_frame, clipped.get("left", 0),
                                          clipped.get("top", 0)))
        reason = (reason + "；" + chint) if reason else chint
    homographies["_diagnostic"] = {
        "bbox": canvas_info["bbox"],
        "fallback": bool(canvas_info["fallback"]),
        "reason": reason,
        "max_side": canvas_info["max_side"],
        "canvas_anchor": {"mode": "reference", "frame": int(anchored_frame)},
        "clipped": clipped,
        "input_mode": "stack",
        "input_kind": ("autogrow" if isinstance(image_batch, dict)
                       else ("list" if isinstance(image_batch, (list, tuple)) else "batch")),
        "active_count": active_count,
        "total_count": len(connected),
        "missing_images": missing,
        "reference": ref_idx,
        "topology": "graph" if use_graph else ("manual" if mode == "manual" else "auto"),
    }
    if use_graph and graph_info is not None:
        homographies["_diagnostic"]["graph"] = {
            "reference": graph_info.get("reference"),
            "edges_used": graph_info.get("edges_used"),
            "max_hops": graph_info.get("max_hops"),
            "loop_error": round(float(graph_info.get("loop_error", 0.0)), 3),
            "unreachable": graph_info.get("unreachable", []),
        }
        if graph_health is not None:
            homographies["_diagnostic"]["graph"]["edge_health"] = graph_health
            # 病态帧/边提到顶层 reason，用户不用展开 graph 也能看到。
            hint = graph_health.get("hint") or ""
            if hint and hint != "所有边健康":
                homographies["_diagnostic"]["reason"] = (
                    (homographies["_diagnostic"]["reason"] or "") +
                    "；" + hint)
        if graph_info.get("unreachable"):
            u = ",".join(str(x) for x in graph_info["unreachable"])
            homographies["_diagnostic"]["reason"] = (
                (homographies["_diagnostic"]["reason"] or "") +
                "；图 %s 与参考帧不连通，无法对齐" % u)

    batch = np.stack(aligned, axis=0)  # [N,hc,wc,3]
    result = torch.from_numpy(np.ascontiguousarray(batch)).to(device).clamp(0.0, 1.0)
    cov = torch.from_numpy(np.ascontiguousarray(np.stack(coverage, axis=0))).to(device).clamp(0.0, 1.0)
    return (result, json.dumps(homographies, ensure_ascii=False), cov)


DESCRIPTION = (
    "平面全景多图对齐：image_1 是参考图、固定不动，其余图对齐到参考图坐标；"
    "画布原点固定在参考图左上角，只向右下扩展（超出参考图左上负区的部分裁掉并写进诊断）。"
    "输出对齐后的 IMAGE batch、每图单应矩阵 JSON、每帧覆盖度 MASK。\n\n"
    "入口自适应：接入 image_1 后自动出现 image_2、image_3…（最多 50），每槽接一张图，"
    "不同尺寸也行；整叠图像组（如 Load Image (path) 的 image_group）或同尺寸 batch "
    "也可整包接在 image_1。帧序按槽号 image_1、image_2…。\n\n"
    "两种打法：\n"
    "  · mode=auto 且不接 edge_json：SIFT + RANSAC 把各图自动对齐到参考帧；\n"
    "  · 接了 edge_json（H_ManualAlign 两两打点输出）：按边建 view graph，"
    "从参考帧沿边连乘求单应，不要求每张图都和参考帧重叠，只要图连通；\n"
    "  · mode=manual 且不接 edge_json：读 points_json 星形打点 "
    "{\"2\":{\"src\":[[x,y]..],\"dst\":[[x,y]..]},...}，src 是待对齐图上的点、"
    "dst 是参考图上的同名点，至少 4 对，dst 用参考图原始坐标即可。\n\n"
    "参考帧由 reference_index 指定（1..N，默认图1），可为任意帧；参考帧在输出画布中"
    "保持原位不动，换参考只整体乘一个固定单应、图间相对几何不变。\n\n"
    "motion 拼接模型（打点图时有效）：\n"
    "  · planar（默认）——平面单应 + 全局一致化（用所有边联合校正 BFS 链式"
    "累积误差，类似 CaraVR 全局解算）。相机有平移/挪动手机拍的选这个；\n"
    "  · spherical——纯旋转球面模型 H=K·R·K⁻¹（fov 填水平视角，手机主摄约 65°）。"
    "相机原地不动只转角度时用它，单应平移有界，不会出现链式平移爆炸；"
    "若相机挪动过则不适用。\n\n"
    "诊断 JSON 的 _diagnostic.graph 给出回路误差、不连通图；graph.edge_health "
    "逐边报重投影误差、逐点标可疑同名点、检查消失线穿图；unhealthy_frames "
    "还会标出平移爆炸帧（累计单应 h33 漂移、平移远超图尺寸，是画布撑爆元凶）。"
    "病态写进顶层 reason；_diagnostic.clipped 记录参考图左上被裁的像素量。"
    "打点不准或画布撑爆时看它定位。"
    "coverage 口接 H_ColourMatch / H_PanoramaBlend，保证只在真实重叠区校色与融合。"
)


class HImageAlign(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        template = io.Autogrow.TemplateNames(
            io.Image.Input(
                "image",
                tooltip="单张图：image_1 是参考图（不动），接入后自动出现 image_2、image_3…",
            ),
            names=["image_%d" % i for i in range(1, 51)],
            min=1,
        )
        return io.Schema(
            node_id="H_ImageAlign",
            display_name="H_ImageAlign",
            category="⚙️ HXD/🧪 Beta",
            description=DESCRIPTION,
            # 整包接收（图像组/无限定 list 不逐帧展开），与 H_ManualAlign 一致。
            is_input_list=True,
            inputs=[
                io.Autogrow.Input(
                    "images", template=template, display_name="images",
                    tooltip="图包：image_1 是参考图（固定不动），接入后自动出现 image_2、image_3…（最多 50）",
                ),
                io.Combo.Input("mode", options=MODES, default="auto",
                               tooltip="auto=SIFT 自动对齐；manual=按 points_json 星形打点（不接 edge_json 时有效）"),
                io.Combo.Input("filter", options=FILTERS, default="cubic",
                               tooltip="重采样滤波器"),
                io.Float.Input("ratio", default=0.75, min=0.5, max=1.0, step=0.01,
                               tooltip="auto：kNN ratio 筛选阈值"),
                io.Float.Input("reproj", default=5.0, min=0.5, max=50.0, step=0.5,
                               tooltip="auto：RANSAC 重投影阈值（像素）"),
                io.String.Input("points_json", default="", multiline=True,
                                tooltip="manual 星形打点：对应点 JSON，键为图序号(2..N)，src=待对齐图点、dst=参考图同名点"),
                io.Int.Input("reference_index", default=1, min=1, max=100, step=1,
                             tooltip="参考帧序号(1..N)，默认图1（参考图固定不动，其余图对齐它）；改成 2 即以图2 坐标系为准，图间相对关系不变"),
                io.Combo.Input("motion", options=["planar", "spherical"], default="planar",
                               tooltip="拼接模型（接 edge_json 打点图时有效）。planar=平面单应+全局一致化，适合相机有平移（挪动手机拍）；spherical=纯旋转球面模型，适合相机原地不动只转角度。原地转选 spherical 不会出现平移爆炸"),
                io.Float.Input("fov", default=65.0, min=20.0, max=150.0, step=1.0,
                               tooltip="spherical 模式的水平视场角(度)：手机主摄约 60-75，广角约 90-110。planar 模式忽略"),
                io.String.Input("edge_json", optional=True, force_input=True,
                                tooltip="两两打点拓扑：接 H_ManualAlign 的 edges_json 输出即走 view graph；不接则按 mode 自动/星形打点"),
            ],
            outputs=[
                io.Image.Output(
                    display_name="IMAGE",
                    tooltip="对齐后的 IMAGE batch（首帧为参考图，参考图保持原位不动，重采样到并集画布尺寸）。",
                ),
                io.String.Output(
                    display_name="homographies",
                    tooltip="每图单应矩阵 JSON（键为图序号，值为 3x3 行主序矩阵，已含画布坐标；另含 _canvas 元信息）。",
                ),
                io.Mask.Output(
                    display_name="coverage",
                    tooltip="每帧覆盖度 MASK [N,H,W]，1=有效像素，供校色/融合只在重叠区统计加权。",
                ),
            ],
        )

    def align(self, image_batch=None, mode=None, filter=None, ratio=None,
              reproj=None, points_json=None, reference_index=None, edge_json=None,
              motion=None, fov=None):
        return _align_frames(image_batch, mode, filter, ratio, reproj,
                             points_json, reference_index, edge_json, motion, fov)

    @classmethod
    def execute(cls, images=None, mode=None, filter=None, ratio=None, reproj=None,
                points_json=None, reference_index=None, motion=None, fov=None,
                edge_json=None):
        return io.NodeOutput(*_align_frames(
            images, mode, filter, ratio, reproj, points_json,
            reference_index, edge_json, motion, fov))


NODE_CLASS_MAPPINGS = {"H_ImageAlign": HImageAlign}
NODE_DISPLAY_NAME_MAPPINGS = {"H_ImageAlign": "H_ImageAlign"}
