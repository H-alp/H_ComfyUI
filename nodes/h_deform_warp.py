# -*- coding: utf-8 -*-
"""H_DeformWarp —— TPS 薄板样条非刚性变形对齐（光流自动取点 + 手动点优先）。

对标 Nuke CaraVR 的 C_GlobalWarp / 视差矢量：把待对齐图**变形**贴合参考图，
不再像单应那样整图共用一个刚性矩阵。多对应点各自带不同位移，TPS 求一个
平滑位移场，控制点处精确重合、其余区域平滑传播——重叠区相同内容贴得更紧，
缝合重影更少。

对应点两条来源：
  * 手动点：points_json（与 H_ManualAlign / H_ImageAlign manual 同格式，
    键 "2"，src=待对齐图坐标、dst=参考图坐标）优先，达到 min_points 时
    只用手动点，尊重用户意图。
  * 光流：Farneback 在参考图↔待对齐图上自动取点（梯度/限幅/前后向一致性
    三道过滤），点数不足或 use_flow 时补足。

公开标准算法自研（TPS / Farneback），无商业许可负担；纯计算节点，零前端。
铁律：连线输入恒 None / 脏 JSON 一律兜底不抛异常，避免 NaN 触发全图重跑。
"""
import json

import numpy as np
import torch

from .helpers.nuke_resample import to_rgba_numpy, remap_image
from .helpers.panorama_engine import (
    cv2, parse_points, optical_flow_points, tps_fit, tps_map, merge_correspondences,
)


def _gray(frame_rgba):
    """[H,W,4|3] float RGBA 首帧 -> uint8 灰度；失败返回 None，不抛。"""
    try:
        a = np.asarray(frame_rgba, dtype=np.float32)
        if a.ndim != 3:
            return None
        rgb = a[:, :, :3]
        lum = rgb[:, :, 0] * 0.299 + rgb[:, :, 1] * 0.587 + rgb[:, :, 2] * 0.114
        return np.ascontiguousarray(np.clip(lum * 255.0, 0, 255).astype(np.uint8))
    except Exception:
        return None


class HDeformWarp:
    DESCRIPTION = (
        "TPS 非刚性变形对齐：把待对齐图变形贴合参考图，多对应点各自带位移、整体平滑弯曲，"
        "重叠区相同内容精确贴合，缝合重影更少（对标 Nuke C_GlobalWarp / 视差矢量）。\n\n"
        "对应点：手动 points_json 优先（H_ManualAlign 输出可直接接）；点数不足或开 use_flow "
        "时用 Farneback 光流自动补点（梯度+前后向一致性过滤）。输出变形图与原样覆盖度 MASK，"
        "可直接接 H_ColourMatch → H_PanoramaBlend 完成缝合。诊断 JSON 写明点来源/数量/TPS 参数。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "warp"
    RETURN_TYPES = ("IMAGE", "MASK", "STRING")
    RETURN_NAMES = ("IMAGE", "coverage", "diagnostic")
    OUTPUT_TOOLTIPS = (
        "变形贴合参考图的单帧 IMAGE（画布=参考图尺寸，图外黑边 coverage=0）。",
        "覆盖度 MASK：变形采样落在待对齐图内的像素为 1，图外为 0；接下游融合节点防黑边污染。",
        "诊断 JSON：点来源(manual/manual+flow/flow)、各来源点数、TPS 正则、画布尺寸。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "reference": ("IMAGE", {"tooltip": "参考图（基准坐标系）；取首帧"}),
                "target": ("IMAGE", {"tooltip": "待对齐图；取首帧，变形贴合参考图"}),
            },
            "optional": {
                "points_json": ("STRING", {"default": "", "multiline": True,
                                           "tooltip": "手动对应点（H_ManualAlign 输出），键 \"2\"，"
                                                      "src=待对齐图、dst=参考图坐标；留空则纯光流"}),
                "use_flow": ("BOOLEAN", {"default": True,
                                         "tooltip": "手动点不足时是否用 Farneback 光流自动补点"}),
                "min_points": ("INT", {"default": 12, "min": 3, "max": 200, "step": 1,
                                       "tooltip": "手动点达到此数就只用手动（不补光流）；TPS 最少 3 点"}),
                "grid_step": ("INT", {"default": 16, "min": 6, "max": 128, "step": 2,
                                      "tooltip": "光流取点网格步长（像素）；越小点越密但越慢"}),
                "regularization": ("FLOAT", {"default": 1e-3, "min": 0.0, "max": 1.0, "step": 1e-4,
                                             "tooltip": "TPS 正则 λ：越大越平滑但控制点不再严格重合"}),
                "filter": (["cubic", "linear", "nearest"], {"default": "cubic",
                                                            "tooltip": "重采样滤波器"}),
            },
        }

    def warp(self, reference, target, points_json="", use_flow=True, min_points=12,
             grid_step=16, regularization=1e-3, filter="cubic"):
        diag = {
            "source": "none", "manual_points": 0, "flow_points": 0, "used_points": 0,
            "regularization": float(regularization), "canvas": None,
            "cv2": cv2 is not None, "deformed": False,
        }
        # 连线输入恒 None 兜底：原样返回参考图尺寸的黑图 + 空覆盖 + 诊断
        if (not isinstance(reference, torch.Tensor) or reference.numel() == 0 or
                not isinstance(target, torch.Tensor) or target.numel() == 0):
            diag["reason"] = "empty_input"
            # 铁律：原样返回输入（None 就是 None），下游 Node 自行判空跳过。
            any_t = reference if isinstance(reference, torch.Tensor) else (
                target if isinstance(target, torch.Tensor) else None)
            zeros = torch.zeros((1, 1, 1), dtype=torch.float32,
                                device=any_t.device) if any_t is not None else None
            return (reference, zeros, json.dumps(diag, ensure_ascii=False))

        ref_arr = to_rgba_numpy(reference)   # [B,H,W,4]
        tgt_arr = to_rgba_numpy(target)
        rh, rw = ref_arr.shape[1], ref_arr.shape[2]   # H,W（shape[0] 是 batch）
        diag["canvas"] = {"height": int(rh), "width": int(rw)}

        # 手动点：points_json 里键 "2" 的 src/dst
        parsed = parse_points(points_json)
        manual = None
        if 2 in parsed:
            p = parsed[2]
            src, dst = p["src"], p["dst"]
            if src.shape[0] >= 4:
                manual = (src, dst)
        diag["manual_points"] = int(len(manual[0])) if manual is not None else 0

        # 光流点：参考图灰度 vs 待对齐图灰度（首帧）
        flow = None
        if use_flow and cv2 is not None:
            g_ref, g_tgt = _gray(ref_arr[0]), _gray(tgt_arr[0])
            if g_ref is not None and g_tgt is not None:
                flow = optical_flow_points(
                    g_ref, g_tgt, grid_step=grid_step,
                    img_size=(tgt_arr.shape[1], tgt_arr.shape[2]))
        diag["flow_points"] = int(len(flow[0])) if flow is not None else 0

        src, dst, tag = merge_correspondences(manual, flow, min_points=min_points)
        diag["source"] = tag
        diag["used_points"] = int(len(src)) if src is not None else 0

        if src is None or dst is None or len(src) < 3:
            diag["reason"] = "no_points"
            # 无可用的几何：参考图原样 + 参考图尺寸全 1 覆盖（视觉上等于没变形）
            out_img = torch.from_numpy(np.ascontiguousarray(ref_arr[0, :, :, :3])).to(reference.device)
            out_img = out_img[None, :, :, :].clamp(0.0, 1.0)
            cov = torch.ones((1, rh, rw), dtype=torch.float32, device=reference.device)
            return (out_img, cov, json.dumps(diag, ensure_ascii=False))

        params = tps_fit(src, dst, regularization=regularization)
        maps = tps_map(params, rh, rw) if params is not None else None
        if maps is None:
            diag["reason"] = "tps_failed"
            out_img = torch.from_numpy(np.ascontiguousarray(ref_arr[0, :, :, :3])).to(reference.device)
            out_img = out_img[None, :, :, :].clamp(0.0, 1.0)
            cov = torch.ones((1, rh, rw), dtype=torch.float32, device=reference.device)
            return (out_img, cov, json.dumps(diag, ensure_ascii=False))

        mx, my = maps
        warped = remap_image(tgt_arr[0], mx, my, filter, black_outside=True)  # [H,W,4]
        out_img = torch.from_numpy(np.ascontiguousarray(warped[:, :, :3])).to(target.device)[None, :, :, :]
        out_img = out_img.clamp(0.0, 1.0)
        cov = torch.from_numpy(np.ascontiguousarray(warped[:, :, 3])).to(target.device)[None, :, :]
        diag["deformed"] = True
        return (out_img, cov, json.dumps(diag, ensure_ascii=False))


NODE_CLASS_MAPPINGS = {"H_DeformWarp": HDeformWarp}
NODE_DISPLAY_NAME_MAPPINGS = {"H_DeformWarp": "H_DeformWarp"}
