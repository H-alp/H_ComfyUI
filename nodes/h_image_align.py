# -*- coding: utf-8 -*-
"""H_ImageAlign —— 平面全景多图对齐（整叠单入口 stack）。

唯一图像入口 image_batch：接图像组（不同尺寸图片列表）或同尺寸 IMAGE batch。
INPUT_IS_LIST=True 整包收到不逐帧展开；帧0=图1、帧1=图2…。画布自动扩展到所有图
warp 后四角的并集包围盒（真正全景尺寸），各图重采样到这块大画布。
输出对齐后 IMAGE batch、每图单应矩阵 JSON、每帧覆盖度 MASK。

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

from .helpers.image_inputs import as_scalar, frames_from_input
from .helpers.nuke_resample import to_rgba_numpy
from .helpers.panorama_engine import (
    parse_points, solve_homography_n, auto_homography, warp_to_canvas, union_canvas,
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


class HImageAlign:
    # 上游图像组（OUTPUT_IS_LIST）一次整包收到；不展开成逐帧调用。
    INPUT_IS_LIST = True

    DESCRIPTION = (
        "平面全景多图对齐：画布自动扩展到所有图的并集包围盒（输出比单张图大）。"
        "输出对齐后的 IMAGE batch、每图单应矩阵 JSON、每帧覆盖度 MASK。\n\n"
        "唯一图像入口 image_batch：把主图在内的所有图用 ComfyUI ImageBatch 合成"
        "整叠接进来，帧0=图1、帧1=图2…，帧数自动识别，不用手填。与 "
        "H_ManualAlign 的 stack 同名同接法。\n\n"
        "两种打法：\n"
        "  · mode=auto 且不接 edge_json：SIFT + RANSAC 把各图自动对齐到参考帧；\n"
        "  · 接了 edge_json（H_ManualAlign 两两打点输出）：按边建 view graph，"
        "从 reference_index 沿边连乘求单应，不要求每张图都和参考帧重叠，只要图连通；\n"
        "  · mode=manual 且不接 edge_json：读 points_json 星形打点 "
        "{\"2\":{\"src\":[[x,y]..],\"dst\":[[x,y]..]},...}，src 是待对齐图上的点、"
        "dst 是参考图上的同名点，至少 4 对，dst 用参考图原始坐标即可。\n\n"
        "参考帧由 reference_index 指定（1..N，默认图1），可为任意帧；换参考只整体"
        "乘一个固定单应、图间相对几何不变。edge_json 格式 {\"reference\":1,"
        "\"edges\":[{\"a\":1,\"b\":2,\"src\":[图b的点],\"dst\":[图a的点]},...]}。\n\n"
        "motion 拼接模型（打点图时有效）：\n"
        "  · planar（默认）——平面单应 + 全局一致化（用所有边联合校正 BFS 链式"
        "累积误差，类似 CaraVR 全局解算）。相机有平移/挪动手机拍的选这个；\n"
        "  · spherical——纯旋转球面模型 H=K·R·K⁻¹（fov 填水平视角，手机主摄约 65°）。"
        "相机原地不动只转角度时用它，单应平移有界，不会出现链式平移爆炸；"
        "若相机挪动过则不适用。\n\n"
        "诊断 JSON 的 _diagnostic.graph 给出回路误差、不连通图；graph.edge_health "
        "逐边报重投影误差、逐点标可疑同名点、检查消失线穿图；unhealthy_frames "
        "还会标出平移爆炸帧（累计单应 h33 漂移、平移远超图尺寸，是画布撑爆元凶）。"
        "病态写进顶层 reason。打点不准或画布撑爆时看它定位。\n"
        "coverage 口接 H_ColourMatch / H_PanoramaBlend，保证只在真实重叠区校色与融合。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "align"
    RETURN_TYPES = ("IMAGE", "STRING", "MASK")
    RETURN_NAMES = ("IMAGE", "homographies", "coverage")
    OUTPUT_TOOLTIPS = (
        "对齐后的 IMAGE batch（首帧为参考图，RGB，重采样到并集画布尺寸）。",
        "每图单应矩阵 JSON（键为图序号，值为 3x3 行主序矩阵，已含画布平移；另含 "
        "_canvas 元信息）。",
        "每帧覆盖度 MASK [N,H,W]，1=有效像素，供校色/融合只在重叠区统计加权。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image_batch": ("IMAGE", {"forceInput": True,
                                          "tooltip": "唯一图像入口：图像组（不同尺寸图片列表）或整叠 IMAGE batch，帧0=图1、帧1=图2…；帧数自动识别"}),
                "mode": (MODES, {"default": "auto",
                                 "tooltip": "auto=SIFT 自动对齐；manual=按 points_json 星形打点（不接 edge_json 时有效）"}),
                "filter": (FILTERS, {"default": "cubic", "tooltip": "重采样滤波器"}),
                "ratio": ("FLOAT", {"default": 0.75, "min": 0.5, "max": 1.0, "step": 0.01,
                                    "tooltip": "auto：kNN ratio 筛选阈值"}),
                "reproj": ("FLOAT", {"default": 5.0, "min": 0.5, "max": 50.0, "step": 0.5,
                                     "tooltip": "auto：RANSAC 重投影阈值（像素）"}),
                "points_json": ("STRING", {"default": "", "multiline": True,
                                           "tooltip": "manual 星形打点：对应点 JSON，键为图序号(2..N)，src=待对齐图点、dst=参考图同名点"}),
                "reference_index": ("INT", {"default": 1, "min": 1, "max": 100, "step": 1,
                                            "tooltip": "参考帧序号(1..N)，默认图1；改成 2 即以图2 为坐标系原点，图间相对关系不变"}),
                "motion": (["planar", "spherical"], {
                    "default": "planar",
                    "tooltip": "拼接模型（接 edge_json 打点图时有效）。planar=平面单应+全局一致化，适合相机有平移（挪动手机拍）；spherical=纯旋转球面模型，适合相机原地不动只转角度。原地转选 spherical 不会出现平移爆炸"}),
                "fov": ("FLOAT", {"default": 65.0, "min": 20.0, "max": 150.0, "step": 1.0,
                                  "tooltip": "spherical 模式的水平视场角(度)：手机主摄约 60-75，广角约 90-110。planar 模式忽略"}),
            },
            "optional": {
                # forceInput：STRING 否则渲染成文本框 widget，看不到可连线的入口。
                "edge_json": ("STRING", {"forceInput": True,
                                         "tooltip": "两两打点拓扑：接 H_ManualAlign 的 edges_json 输出即走 view graph；不接则按 mode 自动/星形打点"}),
            },
        }

    def align(self, image_batch=None, mode=None, filter=None, ratio=None,
              reproj=None, points_json=None, reference_index=None, edge_json=None,
              motion=None, fov=None):
        # INPUT_IS_LIST=True：所有入参都是 list，widget/hidden 取首项归一。
        # 图像组（不同尺寸图片列表）与同尺寸 batch 统一还原成逐帧列表。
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

        # 第二遍：并集画布（只算已连接帧），把全部 H 前乘画布平移。
        active_sizes = [(np.asarray(frames[i]).shape[0], np.asarray(frames[i]).shape[1])
                        for i in range(len(frames)) if connected[i]]
        active_homos = [homos[i] for i in range(len(homos)) if connected[i]]
        hc, wc, shifted_active, canvas_info = union_canvas(
            active_sizes, active_homos, return_info=True)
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

        # 诊断：画布为何没放大直接写进 JSON，别让用户对着尺寸猜。
        active_count = int(sum(1 for ok in connected if ok))
        missing = [str(i + 1) for i, ok in enumerate(connected) if not ok]
        reason = canvas_info["reason"]
        if missing:
            hint = ("图 %s 无有效像素（不参与并集），画布只按已连接的 %d 张图算"
                    % (",".join(missing), active_count))
            reason = (reason + "；" + hint) if reason else hint
        homographies["_diagnostic"] = {
            "bbox": canvas_info["bbox"],
            "fallback": bool(canvas_info["fallback"]),
            "reason": reason,
            "max_side": canvas_info["max_side"],
            "input_mode": "stack",
            "input_kind": "list" if isinstance(image_batch, (list, tuple)) else "batch",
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


NODE_CLASS_MAPPINGS = {"H_ImageAlign": HImageAlign}
NODE_DISPLAY_NAME_MAPPINGS = {"H_ImageAlign": "H_ImageAlign"}
