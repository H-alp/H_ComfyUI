# -*- coding: utf-8 -*-
"""H_FaceLandmarks —— 从两张人脸图自动提取 TPS 对应点与脸部蒙版。

用 MediaPipe Face Landmarker 在 reference / target 上各检测 478 点，
抽取一组跨图稳定的紧凑关键点（眼角、鼻尖、嘴角、脸部轮廓），输出
H_DeformWarp 可直接消费的 points_json（src=target, dst=reference），
同时输出以 reference 脸部轮廓生成、羽化后的 MASK，供 H_Merge 把 TPS
变形结果只贴在脸部，背景保持不变。

依赖：mediapipe.tasks.vision.FaceLandmarker + face_landmarker.task 模型。
模型默认放在插件根 models/face_landmarker.task；可用 model_path 覆盖。
模型路径请避开中文目录（MediaPipe 在 Windows 中文路径下可能打不开）。
失败一律兜底：空 points_json + 全 0 mask + 诊断说明，不抛异常。
"""
import json
import os

import numpy as np
import torch

# 紧凑对应点：脸部轮廓 + 双眼角 + 鼻尖 + 嘴角/唇中 + 眉心
PICK_INDICES = [10, 152, 234, 454, 33, 133, 362, 263, 1, 61, 291, 13, 14, 168]
# MediaPipe Face Mesh 脸部外轮廓（478 点模型）
FACE_OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
             397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
             172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109]

_MODULE_DIR = os.path.dirname(os.path.abspath(__file__))
_BUNDLED_MODEL = os.path.normpath(os.path.join(
    os.path.dirname(_MODULE_DIR), "models", "face_landmarker.task"))

_DETECTOR_CACHE = {}


def _resolve_model(path):
    """优先用户路径，缺省回插件 models 目录。"""
    cand = str(path or "").strip() or _BUNDLED_MODEL
    if os.path.isfile(cand):
        return cand
    if os.path.isfile(_BUNDLED_MODEL):
        return _BUNDLED_MODEL
    return cand


def _get_detector(model_path, min_conf):
    """缓存 FaceLandmarker，避免每次执行重复初始化 / 析构噪音。"""
    key = (model_path, float(min_conf))
    if key in _DETECTOR_CACHE:
        return _DETECTOR_CACHE[key]
    import mediapipe as mp
    from mediapipe.tasks import python
    from mediapipe.tasks.python import vision
    opts = vision.FaceLandmarkerOptions(
        base_options=python.BaseOptions(model_asset_path=model_path),
        running_mode=vision.RunningMode.IMAGE,
        num_faces=1,
        min_face_detection_confidence=float(min_conf),
        min_face_presence_confidence=float(min_conf),
    )
    det = vision.FaceLandmarker.create_from_options(opts)
    _DETECTOR_CACHE[key] = (det, mp)
    return _DETECTOR_CACHE[key]


def _first_rgb(tensor):
    """[B,H,W,C] 首帧 -> uint8 RGB HWC；脏输入返回 None。"""
    try:
        if not isinstance(tensor, torch.Tensor) or tensor.numel() == 0 or tensor.dim() != 4:
            return None
        a = tensor[0, :, :, :3].detach().cpu().numpy()
        a = np.clip(a, 0.0, 1.0)
        return np.ascontiguousarray((a * 255.0).astype(np.uint8))
    except Exception:
        return None


def _detect(det, mp, rgb):
    """返回 [N,2] 像素坐标（float32）；检测失败返回 None。"""
    try:
        h, w = rgb.shape[:2]
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        result = det.detect(image)
        if not result.face_landmarks:
            return None
        lm = result.face_landmarks[0]
        pts = np.asarray([[float(p.x) * w, float(p.y) * h] for p in lm], dtype=np.float32)
        return pts if pts.shape[0] > max(max(PICK_INDICES), max(FACE_OVAL)) else None
    except Exception:
        return None


def _picked(pts):
    return [[round(float(pts[i][0]), 1), round(float(pts[i][1]), 1)]
            for i in PICK_INDICES if i < len(pts)]


def _face_mask(pts, h, w, feather, mask_expand=0.0):
    """以参考脸轮廓生成「外扩 + 羽化」MASK [1,H,W]。

    FACE_OVAL 凸包切在脸轮廓内侧，发际线/下颌角天然落在 mask 之外，
    贴回时会在脸上留一圈重影。先按脸跨度(包围盒较大边)比例膨胀，
    把边界推到背景，再做高斯羽化，使合成边界落在背景而非脸上。

    返回 (tensor[1,H,W], ndarray[H,W], info)；info 含实际膨胀像素与脸跨度。
    """
    import cv2
    poly = np.round(pts[FACE_OVAL]).astype(np.int32)
    face_span = float(max(np.ptp(poly[:, 0]), np.ptp(poly[:, 1])))
    expand_px = int(round(face_span * float(mask_expand)))
    mask = np.zeros((int(h), int(w)), dtype=np.uint8)
    cv2.fillConvexPoly(mask, poly, 255)
    if expand_px > 0:
        kernel = cv2.getStructuringElement(
            cv2.MORPH_ELLIPSE, (2 * expand_px + 1, 2 * expand_px + 1))
        mask = cv2.dilate(mask, kernel)
    k = int(feather)
    if k > 0:
        mask = cv2.GaussianBlur(mask, (0, 0), float(k))
    m = np.clip(mask.astype(np.float32) / 255.0, 0.0, 1.0)
    info = {"expand_px": expand_px, "face_span": round(face_span, 1)}
    return torch.from_numpy(m[None, ...]), m, info


class HFaceLandmarks:
    DESCRIPTION = (
        "人脸关键点 -> H_DeformWarp 对应点 + 脸部蒙版。\n\n"
        "reference 接基准脸、target 接待对齐脸；自动检测 478 点后抽取眼角/鼻尖/"
        "嘴角/轮廓等稳定点，输出 points_json（src=target, dst=reference），"
        "直接接 H_DeformWarp.points_json。face_mask 由参考脸轮廓羽化生成，默认贴脸不碰背景；"
        "mask_expand 默认 0（不外扩），调大虽能盖住脸边缘重影，但会把 target 的背景一起贴进来，慎用。"
        "把 H_DeformWarp 的结果接 H_Merge.A、原图接 B、本蒙版接 mask，即可只贴脸不弄花背景。\n\n"
        "模型默认读插件 models/face_landmarker.task；Windows 中文路径可能打不开，请放英文路径。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "extract"
    RETURN_TYPES = ("STRING", "MASK", "STRING")
    RETURN_NAMES = ("points_json", "face_mask", "diagnostic")
    OUTPUT_TOOLTIPS = (
        "H_DeformWarp 可直接消费的对应点 JSON（键 2，src=target、dst=reference）。",
        "参考脸轮廓外扩+羽化蒙版 [1,H,W]，供 H_Merge 只合成脸部。",
        "诊断 JSON：模型路径、两图检测点数、取点数、蒙版尺寸、外扩像素与失败原因。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "reference": ("IMAGE", {"tooltip": "基准脸；取首帧，mask 也按这张图尺寸生成"}),
                "target": ("IMAGE", {"tooltip": "待对齐脸；取首帧，points_json 的 src 来自这张图"}),
            },
            "optional": {
                "model_path": ("STRING", {"default": _BUNDLED_MODEL, "multiline": False,
                                          "tooltip": "face_landmarker.task 路径；留空用插件 models 目录"}),
                "feather": ("INT", {"default": 15, "min": 0, "max": 128, "step": 1,
                                    "tooltip": "脸部蒙版高斯羽化半径(px)；0=硬边"}),
                "mask_expand": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 0.3, "step": 0.01,
                                          "tooltip": "按脸宽比例外扩蒙版(默认0=贴脸轮廓、不碰背景；调大虽能盖住重影但会把 target 的背景一起贴进来，慎用)"}),
                "min_confidence": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0, "step": 0.05,
                                             "tooltip": "MediaPipe 人脸检测置信度阈值"}),
            },
        }

    def extract(self, reference, target, model_path="", feather=15, mask_expand=0.0,
                min_confidence=0.5):
        diag = {
            "model": str(model_path or ""), "resolved_model": "", "exists": False,
            "ref_points": 0, "target_points": 0, "picked": 0,
            "canvas": None, "feather": int(feather), "mask_expand": float(mask_expand),
            "expand_px": 0, "face_span": 0.0, "ok": False, "reason": "",
        }
        rgb_r = _first_rgb(reference)
        rgb_t = _first_rgb(target)
        if rgb_r is None or rgb_t is None:
            diag["reason"] = "empty_input"
            return ("", None, json.dumps(diag, ensure_ascii=False))
        h, w = rgb_r.shape[:2]
        diag["canvas"] = {"height": int(h), "width": int(w)}

        model = _resolve_model(model_path)
        diag["resolved_model"] = model
        diag["exists"] = os.path.isfile(model)
        if not diag["exists"]:
            diag["reason"] = "model_not_found"
            zero = torch.zeros((1, h, w), dtype=torch.float32, device=reference.device)
            return ("", zero, json.dumps(diag, ensure_ascii=False))

        try:
            det, mp = _get_detector(model, min_confidence)
        except Exception as e:
            diag["reason"] = "detector_init_failed: %s" % type(e).__name__
            zero = torch.zeros((1, h, w), dtype=torch.float32, device=reference.device)
            return ("", zero, json.dumps(diag, ensure_ascii=False))

        pts_r = _detect(det, mp, rgb_r)
        pts_t = _detect(det, mp, rgb_t)
        diag["ref_points"] = int(len(pts_r)) if pts_r is not None else 0
        diag["target_points"] = int(len(pts_t)) if pts_t is not None else 0
        if pts_r is None or pts_t is None:
            diag["reason"] = "face_not_detected"
            zero = torch.zeros((1, h, w), dtype=torch.float32, device=reference.device)
            return ("", zero, json.dumps(diag, ensure_ascii=False))

        src, dst = _picked(pts_t), _picked(pts_r)
        diag["picked"] = len(src)
        pj = json.dumps({"2": {"src": src, "dst": dst}}, ensure_ascii=False)
        mask, _, minfo = _face_mask(pts_r, h, w, feather, mask_expand)
        mask = mask.to(reference.device)
        diag["expand_px"] = minfo["expand_px"]
        diag["face_span"] = minfo["face_span"]
        diag["ok"] = True
        return (pj, mask, json.dumps(diag, ensure_ascii=False))


NODE_CLASS_MAPPINGS = {"H_FaceLandmarks": HFaceLandmarks}
NODE_DISPLAY_NAME_MAPPINGS = {"H_FaceLandmarks": "H_FaceLandmarks"}
