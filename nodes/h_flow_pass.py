# -*- coding: utf-8 -*-
"""H_FlowPass —— 导出稠密光流通道（对标 Nuke VectorGenerator/SmartVector 的 vector pass）。

把参考图与待对齐图的 Farneback 稠密位移场编码成普通 IMAGE：
  R = 0.5 + dx/(2·flow_range)，G = 0.5 + dy/(2·flow_range)，B = confidence（前后向一致性）。
零位移为 0.5；解码 dx=(R-0.5)·2·flow_range。可直接 PreviewImage/SaveImage 观察，
也能与 Nuke/Silhouette 的 vector pass/STMap 互转（方向语义见 direction 输入说明）。

Nuke 旋钮名对齐：vectorDetail=计算分辨率(1.0逐像素)；strength=Farneback iterations；
smoothness=poly_sigma；weightRed/Green/Blue=luminance 通道权重。
direction/flow_range/consistency/min_grad 为节点扩展，Nuke 无同名旋钮。
纯计算节点，零前端、无新增依赖；异常输入兜底不抛异常。
"""
import json

import numpy as np
import torch

from .helpers.nuke_resample import to_rgba_numpy
from .helpers.panorama_engine import cv2, dense_optical_flow


def _gray(frame_rgba, weights=None):
    """[H,W,4|3] float RGBA -> uint8 灰度；失败返回 None，不抛。
    weights=(wr,wg,wb) 对标 Nuke Weight Red/Green/Blue；None 用 Rec.601。"""
    try:
        a = np.asarray(frame_rgba, dtype=np.float32)
        if a.ndim != 3:
            return None
        rgb = a[:, :, :3]
        lum = rgb[:, :, 0] * 0.299 + rgb[:, :, 1] * 0.587 + rgb[:, :, 2] * 0.114
        if weights is not None:
            try:
                wr, wg, wb = (float(x) for x in weights)
                s = wr + wg + wb
                if np.isfinite(s) and s > 1e-6:
                    lum = (rgb[:, :, 0] * wr + rgb[:, :, 1] * wg + rgb[:, :, 2] * wb) / s
            except Exception:
                pass
        return np.ascontiguousarray(np.clip(lum * 255.0, 0, 255).astype(np.uint8))
    except Exception:
        return None


def _detail_to_scale(detail):
    """Nuke Vector Detail(0..1) -> 底层采样缩放(0.25..1)。
    detail=1.0 -> 1.0（逐像素）；detail=0.3 -> 0.3。仅夹紧范围。"""
    d = float(detail)
    if not np.isfinite(d) or d <= 0:
        return 0.3
    return float(np.clip(d, 0.25, 1.0))


class HFlowPass:
    DESCRIPTION = (
        "导出稠密光流为 IMAGE 通道：R/G 编码 dx,dy（0.5=零位移），B 为前后向一致性置信度。"
        "另有 MASK 输出单独给 confidence，可直接喂融合节点做遮挡降权。\n\n"
        "Nuke 旋钮名对齐：vectorDetail=向量场密度（1.0 逐像素 / 0.3 默认）；"
        "strength→匹配迭代（贴细节）；smoothness→多项式平滑；weightRed/Green/Blue=灰度通道权重。"
        "direction/flow_range/consistency/min_grad 为本节点扩展，Nuke 无同名旋钮。"
        "direction=ref_to_target：每个参考图像素记录到待对齐图的位移，可直接作为把 target "
        "warp 到参考画布的采样图（map_x = x + dx）；target_to_ref 为反向。"
        "对标 Nuke VectorGenerator / SmartVector 的 vector pass。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "export"
    RETURN_TYPES = ("IMAGE", "MASK", "STRING")
    RETURN_NAMES = ("flow_rgb", "confidence", "diagnostic")
    OUTPUT_TOOLTIPS = (
        "光流 RGB：R=0.5+dx/(2*flow_range)，G=0.5+dy/(2*flow_range)，B=confidence。",
        "置信度 MASK [B,H,W]：前后向一致性越好越接近 1，可用于融合降权。",
        "诊断 JSON：方向、编码范围、vectorDetail/strength/smoothness/weightRed/Green/Blue、位移统计、裁剪比例。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "reference": ("IMAGE", {"tooltip": "参考图（基准坐标系）；取首帧"}),
                "target": ("IMAGE", {"tooltip": "待对齐图；取首帧，与参考图比较得到位移场"}),
            },
            "optional": {
                "direction": (["ref_to_target", "target_to_ref"], {
                    "default": "ref_to_target",
                    "tooltip": "ref_to_target=参考图每点到待对齐图的位移（默认，可直接 remap target）；"
                               "target_to_ref=反向，数组仍按参考画布尺寸索引。",
                }),
                "flow_range": ("FLOAT", {"default": 256.0, "min": 8.0, "max": 4096.0,
                                         "step": 8.0,
                                         "tooltip": "编码范围（像素）；dx/dy 裁剪到 ±flow_range，"
                                                    "解码 dx=(R-0.5)*2*flow_range"}),
                "vectorDetail": ("FLOAT", {"default": 0.3, "min": 0.25, "max": 1.0,
                                           "step": 0.05,
                                           "tooltip": "Nuke 脚本旋钮 vectorDetail：向量场密度/计算分辨率。"
                                                      "1.0=逐像素（最细最慢）；0.3≈1/3 分辨率（默认）。"}),
                "consistency": ("FLOAT", {"default": 2.5, "min": 0.0, "max": 64.0,
                                          "step": 0.5,
                                          "tooltip": "本节点扩展：前后向一致性阈值（像素）；"
                                                     "误差越大置信度越低，0=关闭"}),
                "min_grad": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 255.0,
                                       "step": 1.0,
                                       "tooltip": "参考图梯度低于此值的平坦区置信度置 0；0=不启用"}),
                "strength": ("FLOAT", {"default": 1.5, "min": 0.0, "max": 10.0,
                                       "step": 0.1,
                                       "tooltip": "Nuke Strength：像素匹配强度 → Farneback iterations。"
                                                  "越大越贴合细节但场更锯齿；0=用默认5次。"}),
                "smoothness": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0,
                                         "step": 0.05,
                                         "tooltip": "Nuke Smoothness：平滑度 → Farneback poly_sigma。"
                                                    "越大越平滑但丢细节；0.5=默认1.5。"}),
                "weightRed": ("FLOAT", {"default": 0.3, "min": 0.0, "max": 1.0,
                                        "step": 0.05,
                                        "tooltip": "Nuke 脚本旋钮 weightRed：灰度转换红通道权重（Tolerances）。"}),
                "weightGreen": ("FLOAT", {"default": 0.6, "min": 0.0, "max": 1.0,
                                          "step": 0.05,
                                          "tooltip": "Nuke 脚本旋钮 weightGreen：灰度转换绿通道权重。"}),
                "weightBlue": ("FLOAT", {"default": 0.1, "min": 0.0, "max": 1.0,
                                         "step": 0.05,
                                         "tooltip": "Nuke 脚本旋钮 weightBlue：灰度转换蓝通道权重。"}),
            },
        }

    def export(self, reference, target, direction="ref_to_target", flow_range=256.0,
               vectorDetail=0.3, consistency=2.5, min_grad=0.0,
               strength=1.5, smoothness=0.5,
               weightRed=0.3, weightGreen=0.6, weightBlue=0.1):
        # Nuke 脚本旋钮名 → 内部参数；vectorDetail 是唯一计算密度来源
        det = float(vectorDetail)
        eff_ds = _detail_to_scale(det)
        st = float(strength)
        iters = 5 if (not np.isfinite(st) or st <= 0) else int(np.clip(round(st * 3.33), 1, 20))
        sm = float(smoothness)
        psig = 1.5 if not np.isfinite(sm) else float(np.clip(0.5 + sm * 2.0, 0.1, 5.0))
        weights = (weightRed, weightGreen, weightBlue)

        diag = {
            "source": "none", "direction": str(direction), "cv2": cv2 is not None,
            "flow_range": float(flow_range), "calc_scale": float(eff_ds),
            "vectorDetail": det, "strength": st, "smoothness": sm,
            "iterations": iters, "poly_sigma": psig,
            "weightRed": float(weightRed), "weightGreen": float(weightGreen),
            "weightBlue": float(weightBlue),
            "consistency": float(consistency), "min_grad": float(min_grad),
            "canvas": None, "deformed": False,
        }
        any_t = reference if isinstance(reference, torch.Tensor) else (
            target if isinstance(target, torch.Tensor) else None)
        if (not isinstance(reference, torch.Tensor) or reference.numel() == 0 or
                not isinstance(target, torch.Tensor) or target.numel() == 0):
            diag["reason"] = "empty_input"
            if any_t is None:
                return (None, None, json.dumps(diag, ensure_ascii=False))
            zeros_img = torch.zeros((1, 8, 8, 3), dtype=torch.float32, device=any_t.device)
            zeros_mask = torch.zeros((1, 8, 8), dtype=torch.float32, device=any_t.device)
            return (zeros_img, zeros_mask, json.dumps(diag, ensure_ascii=False))

        try:
            ref_arr = to_rgba_numpy(reference)
            tgt_arr = to_rgba_numpy(target)
            rh, rw = ref_arr.shape[1], ref_arr.shape[2]
            diag["canvas"] = {"height": int(rh), "width": int(rw)}
            g_ref, g_tgt = _gray(ref_arr[0], weights), _gray(tgt_arr[0], weights)
            if g_ref is None or g_tgt is None:
                diag["reason"] = "gray_failed"
                return (reference[:, :1, :1, :3], torch.ones((1, 1, 1), dtype=torch.float32,
                        device=reference.device), json.dumps(diag, ensure_ascii=False))

            dense = dense_optical_flow(g_ref, g_tgt, downsample=eff_ds,
                                       consistency=consistency, min_grad=min_grad,
                                       iterations=iters, poly_sigma=psig, weights=weights)
            if dense is None:
                diag["reason"] = "flow_failed"
                zeros_img = torch.zeros((1, rh, rw, 3), dtype=torch.float32, device=reference.device)
                zeros_img[:, :, :, 0] = 0.5
                zeros_img[:, :, :, 1] = 0.5
                zeros_mask = torch.zeros((1, rh, rw), dtype=torch.float32, device=reference.device)
                return (zeros_img, zeros_mask, json.dumps(diag, ensure_ascii=False))

            flow = dense["flow_f" if str(direction) != "target_to_ref" else "flow_b"]
            conf = dense["confidence"]
            rng = float(flow_range)
            if not np.isfinite(rng) or rng <= 0:
                rng = 256.0
            enc = np.empty((rh, rw, 3), dtype=np.float32)
            enc[:, :, 0] = np.clip(0.5 + flow[:, :, 0] / (2.0 * rng), 0.0, 1.0)
            enc[:, :, 1] = np.clip(0.5 + flow[:, :, 1] / (2.0 * rng), 0.0, 1.0)
            enc[:, :, 2] = np.clip(conf, 0.0, 1.0)

            out_img = torch.from_numpy(np.ascontiguousarray(enc)).to(
                device=reference.device, dtype=torch.float32)[None, :, :, :]
            out_mask = torch.from_numpy(np.ascontiguousarray(conf)).to(
                device=reference.device, dtype=torch.float32)[None, :, :]

            mag = np.sqrt(flow[:, :, 0] ** 2 + flow[:, :, 1] ** 2)
            diag.update({
                "source": "flow_f" if str(direction) != "target_to_ref" else "flow_b",
                "deformed": True,
                "mean_flow_px": float(mag.mean()),
                "max_flow_px": float(mag.max()),
                "clipped_ratio": float((mag > rng).mean()),
                "mean_confidence": float(conf.mean()),
                "confidence_gt_0.5": float((conf > 0.5).mean()),
                "decode": "dx=(R-0.5)*2*flow_range, dy=(G-0.5)*2*flow_range, conf=B",
            })
            return (out_img, out_mask, json.dumps(diag, ensure_ascii=False))
        except Exception as exc:
            diag["reason"] = "exception"
            diag["error"] = str(exc)
            zeros_img = torch.zeros((1, 8, 8, 3), dtype=torch.float32,
                                    device=any_t.device if any_t is not None else "cpu")
            zeros_img[:, :, :, 0] = 0.5
            zeros_img[:, :, :, 1] = 0.5
            zeros_mask = torch.zeros((1, 8, 8), dtype=torch.float32,
                                     device=any_t.device if any_t is not None else "cpu")
            return (zeros_img, zeros_mask, json.dumps(diag, ensure_ascii=False))


NODE_CLASS_MAPPINGS = {"H_FlowPass": HFlowPass}
NODE_DISPLAY_NAME_MAPPINGS = {"H_FlowPass": "H_FlowPass"}
