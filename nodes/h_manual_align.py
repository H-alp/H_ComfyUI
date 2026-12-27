# -*- coding: utf-8 -*-
"""H_ManualAlign —— 整叠手动打点，两两配对建 view graph（十字放大逐点配对）。

用户在画板里翻页选任意两帧，在**同一特征**上各点一下形成一对（每对边≥4 点）。
输出的 edges_json 接 H_ImageAlign 的 edge_json，按两两配对建图求各图单应；
不要求每图都与主图重叠，只要图连通即可拼任意张。另输出边诊断 JSON 与预览图。

公开标准算法自研（DLT 见 helpers/panorama_engine.solve_homography_n），画板交互
借鉴 ComfyUI-Pixaroma 的 LayoutBoxes（MIT 衍生，见 licenses/）。图源只被动接收，
绝不 POST 重跑上游（见 web/hxd_shared/panel_source.mjs）。

铁律：连线输入恒 None / 脏状态一律兜底不抛异常，避免 NaN 触发全图重跑。
"""
import json
import math

import numpy as np
import torch
from comfy_api.latest import io

from .helpers.image_inputs import as_scalar, frames_from_input
from .helpers.panorama_engine import solve_homography_n, diagnose_edge_outliers
from .helpers.panel_source import panel_ui, save_panel_frames

MAX_PAIRS = 64
MAX_COORD = 1.0e6


def _point(v):
    """单个像素点 -> [float x, float y]；非法/非有限/超大一律 None。"""
    if not isinstance(v, (list, tuple)) or len(v) < 2:
        return None
    try:
        x, y = float(v[0]), float(v[1])
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(x) and math.isfinite(y)):
        return None
    if abs(x) > MAX_COORD or abs(y) > MAX_COORD:
        return None
    return [x, y]


def parse_points_state(raw):
    """画板隐藏状态 -> [{"ref":[x,y], "tgt":[x,y]}, ...]。永不抛异常。

    接受 {"v":1,"pairs":[[ref_xy, tgt_xy], ...]}（前端 injectedState 的形状），
    也兼容 [{"ref":..,"tgt":..}, ...] 与 pairs 为对象数组的形式。点数上限 64。
    """
    if raw is None:
        return []
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = bytes(raw).decode("utf-8", "ignore")
        except Exception:
            return []
    if isinstance(raw, str):
        if not raw.strip():
            return []
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError, RecursionError):
            return []
    if isinstance(raw, dict):
        pairs_in = raw.get("pairs")
    elif isinstance(raw, list):
        pairs_in = raw
    else:
        return []
    if not isinstance(pairs_in, list):
        return []
    out = []
    for item in pairs_in[:MAX_PAIRS]:
        if not isinstance(item, (list, tuple, dict)):
            continue
        if isinstance(item, dict):
            ref, tgt = _point(item.get("ref")), _point(item.get("tgt"))
        else:
            if len(item) < 2:
                continue
            ref, tgt = _point(item[0]), _point(item[1])
        if ref is not None and tgt is not None:
            out.append({"ref": ref, "tgt": tgt})
    return out


def parse_stack_state(raw):
    """stack 模式画板状态 -> {"edges":[{"a":int,"b":int,"pairs":[{ref,tgt}..]}],...}。

    stack 模式一次吃整叠 IMAGE batch，用户在任意两帧(a,b)间打一对同名点，
    可累积多条边。状态形状：
      {"v":2, "edges":[{"a":1,"b":2,"pairs":[[ref_xy,tgt_xy],..]}, ..]}
    其中 a/b 为 1-based 帧号，ref=图a上的点、tgt=图b上的点。
    与 pair 模式的 parse_points_state 分离，互不干扰；脏数据一律过滤不抛。
    """
    empty = {"edges": []}
    if raw is None:
        return empty
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = bytes(raw).decode("utf-8", "ignore")
        except Exception:
            return empty
    if isinstance(raw, str):
        if not raw.strip():
            return empty
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError, RecursionError):
            return empty
    if not isinstance(raw, dict):
        return empty
    raw_edges = raw.get("edges")
    if not isinstance(raw_edges, list):
        return empty
    out = []
    for item in raw_edges[:MAX_PAIRS]:
        if not isinstance(item, dict):
            continue
        try:
            a, b = int(item.get("a")), int(item.get("b"))
        except (TypeError, ValueError):
            continue
        if a < 1 or b < 1 or a > 1000 or b > 1000 or a == b:
            continue
        raw_pairs = item.get("pairs")
        if not isinstance(raw_pairs, list):
            continue
        pairs = []
        for p in raw_pairs[:MAX_PAIRS]:
            if isinstance(p, dict):
                ref, tgt = _point(p.get("ref")), _point(p.get("tgt"))
            elif isinstance(p, (list, tuple)) and len(p) >= 2:
                ref, tgt = _point(p[0]), _point(p[1])
            else:
                continue
            if ref is not None and tgt is not None:
                pairs.append({"ref": ref, "tgt": tgt})
        if pairs:
            out.append({"a": a, "b": b, "pairs": pairs})
    return {"edges": out}


def build_edges_json(stack, reference=1):
    """stack 状态 -> H_ImageAlign graph 模式的 edge JSON。

    对每条边(a,b)：src=图b 的点、dst=图a 的点，即 H_b->a 把图b搬到图a；
    与 panorama_engine.parse_edges / solve_graph 的约定一致。
    reference 写入顶层供 graph 模式读（默认1）。脏 stack 不抛，回退空边。
    """
    stack = stack if isinstance(stack, dict) else {}
    try:
        ref = int(reference)
    except (TypeError, ValueError):
        ref = 1
    if ref < 1 or ref > 1000:
        ref = 1
    edges = []
    for e in stack.get("edges", []):
        if not isinstance(e, dict):
            continue
        a, b = e.get("a"), e.get("b")
        pairs = e.get("pairs") or []
        if not (isinstance(a, int) and isinstance(b, int) and a >= 1 and b >= 1 and a != b):
            continue
        src, dst = [], []
        for p in pairs[:MAX_PAIRS]:
            if not isinstance(p, dict):
                continue
            if isinstance(p.get("ref"), list) and isinstance(p.get("tgt"), list):
                dst.append(p["ref"])  # 图a 的点
                src.append(p["tgt"])  # 图b 的点
        if len(src) >= 4:
            edges.append({"a": a, "b": b, "src": src, "dst": dst})
    return json.dumps({"reference": ref, "edges": edges}, ensure_ascii=False)


def build_points_json(pairs, target_index=2, base_json=""):
    """画板点对 -> H_ImageAlign manual 星形打点的 points_json（保留的纯函数）。

    默认写键 "2"（= 帧1 之外的第2 张图）。多图时把 target_index 设为 3 并把
    上一个节点的输出接到 base_json，即可累积出 {"2":..., "3":...}。永不抛异常：
    target_index 非法/越界回退 2，base_json 脏数据丢弃只保留合法图键。
    当前 stack 节点不用此函数，保留供边缘工具与测试复用。
    """
    pairs = pairs or []
    try:
        idx = int(target_index)
    except (TypeError, ValueError):
        idx = 2
    if idx < 2 or idx > 1000:
        idx = 2
    merged = {}
    if isinstance(base_json, (bytes, bytearray)):
        try:
            base_json = bytes(base_json).decode("utf-8", "ignore")
        except Exception:
            base_json = ""
    if isinstance(base_json, str) and base_json.strip():
        try:
            prev = json.loads(base_json)
        except (ValueError, TypeError, RecursionError):
            prev = None
        if isinstance(prev, dict):
            for k, v in prev.items():
                if not (isinstance(v, dict) and isinstance(v.get("src"), list)
                        and isinstance(v.get("dst"), list)):
                    continue
                try:
                    ki = int(k)
                except (TypeError, ValueError):
                    continue
                if 2 <= ki <= 1000:
                    merged[str(ki)] = {"src": v["src"], "dst": v["dst"]}
    merged[str(idx)] = {
        "src": [p["tgt"] for p in pairs],
        "dst": [p["ref"] for p in pairs],
    }
    return json.dumps(merged, ensure_ascii=False)


def solve_from_pairs(pairs):
    """点对 -> 3x3 单应（src=target -> dst=reference）；点数不足/失败回退 identity。"""
    pairs = pairs or []
    if len(pairs) < 4:
        return np.eye(3, dtype=np.float64)
    src = np.asarray([p["tgt"] for p in pairs], dtype=np.float64)
    dst = np.asarray([p["ref"] for p in pairs], dtype=np.float64)
    H = solve_homography_n(src, dst)
    if H is None or not np.isfinite(H).all() or abs(H[2, 2]) < 1e-12:
        return np.eye(3, dtype=np.float64)
    return H


def _frame(image):
    """IMAGE 首帧 -> uint8 HxWx3；None/空/非法返回 None，不抛。"""
    if not isinstance(image, torch.Tensor) or image.numel() == 0:
        return None
    try:
        frame = image[0].detach().clamp(0.0, 1.0).cpu().numpy()
        if frame.ndim == 2:
            frame = np.repeat(frame[..., None], 3, axis=2)
        elif frame.shape[-1] == 4:
            frame = frame[..., :3]
        elif frame.shape[-1] == 1:
            frame = np.repeat(frame, 3, axis=2)
        return np.ascontiguousarray((frame * 255.0 + 0.5).astype(np.uint8))
    except Exception:
        return None


def render_preview(ref_image, tgt_image, pairs, max_side=512):
    """两图并排，逐对画十字 + 编号，底部标注对数与求解状态；失败回退最小黑图。"""
    try:
        from PIL import Image, ImageDraw
        ref, tgt = _frame(ref_image), _frame(tgt_image)
        tiles, sizes = [], []
        for arr in (ref, tgt):
            if arr is None:
                tiles.append(None)
                sizes.append((1, 1))
                continue
            sizes.append((int(arr.shape[1]), int(arr.shape[0])))
            im = Image.fromarray(arr)
            im.thumbnail((max_side, max_side))
            tiles.append(im.convert("RGB"))
        if tiles[0] is None and tiles[1] is None:
            raise ValueError("no image")
        h = max(im.height for im in tiles if im is not None)
        pad = 8
        w = sum(im.width for im in tiles if im is not None) + pad * (len(tiles) + 1)
        canvas = Image.new("RGB", (w, h + 40), (24, 24, 28))
        draw = ImageDraw.Draw(canvas)
        ox = pad
        for t, im in enumerate(tiles):
            if im is None:
                continue
            canvas.paste(im, (ox, pad))
            color = (72, 156, 255) if t == 0 else (72, 220, 180)
            for i, p in enumerate(pairs or []):
                xy = p["ref"] if t == 0 else p["tgt"]
                iw, ih = sizes[t]
                sx = ox + xy[0] * im.width / max(1.0, float(iw))
                sy = pad + xy[1] * im.height / max(1.0, float(ih))
                draw.line([(sx - 9, sy), (sx + 9, sy)], fill=color, width=1)
                draw.line([(sx, sy - 9), (sx, sy + 9)], fill=color, width=1)
                draw.ellipse([sx - 8, sy - 8, sx + 8, sy + 8], outline=color, width=1)
                draw.text((sx + 10, sy - 6), str(i + 1), fill=color)
            ox += im.width + pad
        solved = len(pairs or []) >= 4
        draw.text((pad, h + 16),
                  "%d pairs / %s" % (len(pairs or []), "DLT ready" if solved else "need >=4"),
                  fill=(220, 220, 220))
        arr = np.asarray(canvas, dtype=np.float32) / 255.0
        return torch.from_numpy(np.ascontiguousarray(arr)).unsqueeze(0)
    except Exception:
        return torch.zeros((1, 8, 8, 3), dtype=torch.float32)


MANUAL_ALIGN_DESCRIPTION = (
    "逐图手动打点：image_1 接入后自动出现 image_2、image_3…（最多 50），每槽接一张图，"
    "不同尺寸也行；整叠图像组（如 Load Image (path) 的 image_group）或同尺寸 IMAGE batch "
    "也可整包接在 image_1。双画板翻页选任意两帧，在同一特征上各点一下形成一对（每对边≥4 点）。"
    "输出的 edges_json 接 H_ImageAlign 的 edge_json，按两两配对建 view graph 求各图单应；"
    "不要求每图都与主图重叠，只要图连通即可拼任意张。\n\n"
    "操作：先用两侧「◀ ▶」翻到要配对的相邻两帧（如 帧1↔帧2），左键先左图点特征、"
    "再右图点同一特征成一对；翻到下两帧继续打点，每配一对自动生成一条边。"
    "滚轮以光标为中心放大，拖动平移，列表逐对/逐边删除，清空全清。"
    "十字准星 + 跟随选中点的放大镜帮助精确落点，选中后按方向键逐像素微调（Shift×10）。\n"
    "运行后画板会对每条边做留一法诊断：同名关系最可疑的点在画板上标红色十字+红圈+⚠，"
    "列表行也标红并写「可疑，优先重打」；编号与列表一致（第 1 对起）。"
    "重打后重新 Run 即刷新红点。注意红点只提示点位冲突，若场景有视差/大平移，"
    "重打也未必能出大图。"
)


class HManualAlign(io.ComfyNode):
    DESCRIPTION = MANUAL_ALIGN_DESCRIPTION

    @classmethod
    def define_schema(cls):
        template = io.Autogrow.TemplateNames(
            io.Image.Input(
                "image",
                tooltip="单张图：接入 image_1 后自动出现 image_2、image_3…",
            ),
            names=["image_%d" % i for i in range(1, 51)],
            min=1,
        )
        return io.Schema(
            node_id="H_ManualAlign",
            display_name="H_ManualAlign",
            category="⚙️ HXD/🧪 Beta",
            description=MANUAL_ALIGN_DESCRIPTION,
            # 整包接收（图像组/无限定 list 不逐帧展开），与 H_ImageAlign 一致。
            is_input_list=True,
            # 前端 graphToPrompt 注入的 hidden PointsState 需一并收进 execute。
            accept_all_inputs=True,
            hidden=[io.Hidden.unique_id],
            inputs=[
                io.Autogrow.Input(
                    "images", template=template, display_name="images",
                    tooltip="逐图输入：image_1 接入后自动出现 image_2…（最多 50）；也兼容整叠图像组 / 同尺寸 batch 整包接在 image_1",
                ),
                io.Int.Input("reference_index", default=1, min=1, max=100, step=1,
                             tooltip="参考帧序号，写进 edges_json，默认图1"),
            ],
            outputs=[
                io.String.Output(
                    "points_json",
                    tooltip="保留口（当前为空）：早期 pair 模式的点对 JSON，现已不用。",
                ),
                io.String.Output(
                    "homography",
                    tooltip="多条边的诊断汇总 JSON（边数、帧数、参考帧）。",
                ),
                io.Image.Output(
                    "preview",
                    tooltip="整叠首帧的带十字编号预览。",
                ),
                io.String.Output(
                    "edges_json",
                    tooltip="两两配对边 JSON，接 H_ImageAlign 的 edge_json 口。",
                ),
            ],
        )

    @staticmethod
    def _run_core(images=None, PointsState=None, unique_id=None, reference_index=1):
        # is_input_list=True：所有入参都是 list，widget/隐藏入参取首项归一。
        PointsState = as_scalar(PointsState, None)
        unique_id = as_scalar(unique_id, None)
        reference_index = int(as_scalar(reference_index, 1) or 1)
        frames = frames_from_input(images)
        stack_frame_refs = []
        # 图像组两两翻页打点，状态里是多边集合。
        stack = parse_stack_state(PointsState)
        edges_json = build_edges_json(stack, reference_index)
        n_frames = len(frames)
        # 逐帧存 temp 图，画板按固定名翻页读取（unique_id 有效时）。
        if unique_id is not None and n_frames:
            stack_frame_refs = save_panel_frames(frames, unique_id)
        # 逐边留一法诊断坏点：src=图b(tgt)、dst=图a(ref)，与 build_edges_json /
        # H_ImageAlign 完全同构。索引 0-based，转成"a-b"帧对 -> [1-based 序号]，
        # 让画板把可疑点标红；诊断结果也在 homography 口回传便于排查。
        suspects = {}
        suspect_detail = []
        for e in stack["edges"]:
            a, b = e["a"], e["b"]
            src = [p["tgt"] for p in e["pairs"]]
            dst = [p["ref"] for p in e["pairs"]]
            for sus in diagnose_edge_outliers(src, dst):
                key = "%d-%d" % (a, b)
                suspects.setdefault(key, []).append(sus["index"] + 1)  # 1-based 给画板
                item = dict(sus)
                item["edge"] = key
                item["display_no"] = sus["index"] + 1
                suspect_detail.append(item)
        summary = {"mode": "stack", "edges": len(stack["edges"]),
                   "frames": n_frames, "saved_frames": len(stack_frame_refs),
                   "reference": reference_index,
                   "input_kind": ("autogrow" if isinstance(images, dict)
                                  else ("list" if isinstance(images, (list, tuple)) else "batch")),
                   "suspect_points": suspect_detail}
        homo_json = json.dumps(summary, ensure_ascii=False)
        # 预览取首帧（不同尺寸列表只取第一张，不 padding、不拉伸）。
        first = frames[0] if frames else None
        preview = render_preview(first, first, [])
        result = ("", homo_json, preview, edges_json)

        if unique_id is None:
            return result, None
        try:
            # ComfyUI 的 UI payload 每个值必须是可迭代 list（get_output_from_returns
            # 会做 [y for x in uis for y in x[k]]）——写标量 int 会抛
            # "'int' object is not iterable"，整节点执行失败。前端按 [0] 读取。
            extra = {"hxd_manual_align_pairs": [[]],
                     "hxd_manual_align_frames": [len(stack_frame_refs)],
                     "hxd_manual_align_suspects": [json.dumps(suspects, ensure_ascii=False)]}
            wrapped = panel_ui(first, unique_id, result, extra=extra)
            return result, wrapped.get("ui") if isinstance(wrapped, dict) else None
        except Exception:
            return result, None

    def run(self, images=None, PointsState=None, unique_id=None, reference_index=1):
        """离线测试 / 兼容入口，签名与旧版一致。"""
        return self._run_core(images, PointsState, unique_id, reference_index)[0]

    @classmethod
    def execute(cls, images=None, reference_index=None, **kwargs):
        PointsState = as_scalar(kwargs.get("PointsState"), None)
        unique_id = getattr(cls.hidden, "unique_id", None)
        if unique_id is None:
            unique_id = as_scalar(kwargs.get("unique_id"), None)
        result, ui = cls._run_core(images, PointsState, unique_id, reference_index)
        return io.NodeOutput(*result, ui=ui)


NODE_CLASS_MAPPINGS = {"H_ManualAlign": HManualAlign}
NODE_DISPLAY_NAME_MAPPINGS = {"H_ManualAlign": "H_ManualAlign"}
