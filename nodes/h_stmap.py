# -*- coding: utf-8 -*-
"""H_STMap —— 按 UV / 位移图变形源图（对标 Nuke STMap / C_STMap / IDistort）。

一个变形执行器（apply），两种 map 语义：
  * displacement（IDistort 式）：map 的 R/G 是编码后的相对位移 dx,dy，
    输出像素 (x,y) 去 source 的 (x+dx, y+dy) 采样。可直接吃 H_FlowPass.flow_rgb
    （R=0.5+dx/(2*flow_range)，零位移 0.5）。
  * absolute_uv（STMap 式）：map 的 R/G 是归一化绝对 UV (u,v)，按 Nuke 约定
    左下原点（v 向上），图像坐标 = (u*(W-1), (1-v)*(H-1))；flip_v=False 时
    v 向下。

变形走 torch.nn.functional.grid_sample，全程 GPU、零 numpy 往返（对标 C_STMap
的显卡加速）。输出画布 = map 画布；source 取首帧。另出 coverage MASK（界外 0），
接 H_Merge / H_PanoramaBlend 防止图外黑边污染融合。

纯计算节点，零前端、无新增依赖；异常输入一律兜底不抛异常。
"""
import json

import torch
import torch.nn.functional as F

MAP_MODES = ["displacement", "absolute_uv"]
# Nuke STMap/IDistort 的 filter 旋钮脚本名：cubic / bilinear / impulse
FILTERS = ["cubic", "bilinear", "impulse"]
_TORCH_FILTER = {"cubic": "bicubic", "bilinear": "bilinear", "impulse": "nearest"}


def _first_rgb(img):
    """[B,H,W,C] tensor -> [1,3,H,W] float32（取首帧，砍到 RGB，转 channel-first）。
    grid_sample 要求 input 为 [B,C,H,W]，故此处 permute。失败 None。"""
    if not isinstance(img, torch.Tensor) or img.numel() == 0:
        return None
    t = img
    if t.dim() == 3:
        t = t.unsqueeze(0)
    if t.dim() != 4 or t.shape[-1] < 3:
        return None
    return t[0:1, :, :, :3].to(dtype=torch.float32).permute(0, 3, 1, 2)


class HStMap:
    DESCRIPTION = (
        "按 UV/位移图变形源图（Nuke STMap / C_STMap / IDistort 的 apply 步）。\n\n"
        "displacement 模式：map 的 R/G 是编码位移 dx,dy，直接吃 H_FlowPass.flow_rgb，"
        "解码 dx=(R-0.5)*2*flow_range，采样 source 的 (x+dx,y+dy)。\n"
        "absolute_uv 模式：map 的 R/G 是归一化 UV，按 Nuke 左下原点翻 V。\n"
        "输出画布=map 尺寸；warped 为变形图，coverage 为可靠区 MASK（界外 0），"
        "接 H_Merge / H_PanoramaBlend 防黑边。全程 grid_sample GPU 加速。"
    )
    CATEGORY = "⚙️ HXD/🧪 Beta"
    FUNCTION = "warp"
    RETURN_TYPES = ("IMAGE", "MASK", "STRING")
    RETURN_NAMES = ("warped", "coverage", "diagnostic")
    OUTPUT_TOOLTIPS = (
        "变形结果 IMAGE（画布=map 尺寸，图外填黑）。",
        "覆盖度 MASK：采样落在 source 内的像素为 1（边界软过渡），界外为 0。",
        "诊断 JSON：模式、滤波、位移范围、翻V、画布尺寸、实际变形标记。",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "source": ("IMAGE", {"tooltip": "被变形的源图（取首帧）；displacement 模式通常是 H_FlowPass 的 target"}),
                "map": ("IMAGE", {"tooltip": "采样图（取首帧）：displacement=flow_rgb；absolute_uv=归一化 UV 图；R/G 为数据通道"}),
            },
            "optional": {
                "map_mode": (MAP_MODES, {
                    "default": "displacement",
                    "tooltip": "displacement=编码位移(IDistort式，直接吃 H_FlowPass)；absolute_uv=归一化绝对UV(STMap式)",
                }),
                "flow_range": ("FLOAT", {
                    "default": 256.0, "min": 8.0, "max": 4096.0, "step": 8.0,
                    "tooltip": "仅 displacement 模式：解码 dx=(R-0.5)*2*flow_range；须与 H_FlowPass 一致",
                }),
                "flip_v": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "仅 absolute_uv 模式：True=Nuke 左下原点(v向上，翻V)；False=左上原点(v向下)",
                }),
                "filter": (FILTERS, {
                    "default": "cubic",
                    "tooltip": "Nuke 脚本旋钮 filter：cubic 平滑 / bilinear 快 / impulse 保硬边",
                }),
            },
        }

    def warp(self, source, map, map_mode="displacement", flow_range=256.0,
             flip_v=True, filter="cubic"):
        diag = {
            "source": "none", "map_mode": str(map_mode), "filter": str(filter),
            "flip_v": bool(flip_v), "flow_range": float(flow_range),
            "canvas": None, "source_canvas": None, "deformed": False,
        }
        src = _first_rgb(source)
        mp = _first_rgb(map)
        fallback_dev = src.device if src is not None else (
            map.device if isinstance(map, torch.Tensor) else "cpu")
        if src is None or mp is None:
            diag["reason"] = "empty_input"
            z = torch.zeros((1, 8, 8, 3), dtype=torch.float32, device=fallback_dev)
            cov = torch.zeros((1, 8, 8), dtype=torch.float32, device=fallback_dev)
            return (z, cov, json.dumps(diag, ensure_ascii=False))

        try:
            dev = src.device
            mp = mp.to(device=dev)
            _, _, hs, ws = src.shape
            _, _, hm, wm = mp.shape
            if hm < 1 or wm < 1 or hs < 1 or ws < 1:
                diag["reason"] = "bad_size"
                return (src.permute(0, 2, 3, 1),
                        torch.ones((1, hs, ws), dtype=torch.float32, device=dev),
                        json.dumps(diag, ensure_ascii=False))
            diag["canvas"] = {"height": int(hm), "width": int(wm)}
            diag["source_canvas"] = {"height": int(hs), "width": int(ws)}

            # 输出像素中心的整数网格（像素索引 0..W-1 / 0..H-1）
            ys = torch.arange(hm, device=dev, dtype=torch.float32)
            xs = torch.arange(wm, device=dev, dtype=torch.float32)
            yy, xx = torch.meshgrid(ys, xs, indexing="ij")  # [hm,wm]
            r = mp[0, 0, :, :]
            g = mp[0, 1, :, :]

            if str(map_mode) == "absolute_uv":
                # Nuke: u 左->右 0..1, v 底->顶 0..1；图像 y 向下
                gx = 2.0 * r - 1.0
                gy = (1.0 - 2.0 * g) if bool(flip_v) else (2.0 * g - 1.0)
            else:
                fr = float(flow_range)
                if not torch.isfinite(torch.tensor(fr)) or fr <= 0:
                    fr = 256.0
                dx = (r - 0.5) * 2.0 * fr
                dy = (g - 0.5) * 2.0 * fr
                sx = xx + dx
                sy = yy + dy
                # align_corners=True: 索引 0 -> -1, 索引 W-1 -> +1
                gx = 2.0 * sx / float(max(1, ws - 1)) - 1.0
                gy = 2.0 * sy / float(max(1, hs - 1)) - 1.0

            grid = torch.stack([gx, gy], dim=-1).unsqueeze(0)  # [1,hm,wm,2]
            fmode = _TORCH_FILTER.get(filter, "bicubic")
            warped = F.grid_sample(src, grid, mode=fmode,
                                   padding_mode="zeros", align_corners=True)
            warped = warped.permute(0, 2, 3, 1).clamp(0.0, 1.0)  # [1,hm,wm,3]

            # coverage：全 1 图同样采样，界外 0、边界软过渡
            ones = torch.ones((1, 3, hs, ws), dtype=torch.float32, device=dev)
            cov = F.grid_sample(ones, grid, mode="bilinear",
                                padding_mode="zeros", align_corners=True)
            cov = cov[0, 0, :, :].clamp(0.0, 1.0).unsqueeze(0)  # [1,hm,wm]

            diag.update({
                "source": "grid_sample", "deformed": True,
                "mean_coverage": float(cov.mean().detach().cpu().item()),
                "grid_x_range": [float(gx.min().detach().cpu().item()),
                                 float(gx.max().detach().cpu().item())],
                "grid_y_range": [float(gy.min().detach().cpu().item()),
                                 float(gy.max().detach().cpu().item())],
            })
            return (warped, cov, json.dumps(diag, ensure_ascii=False))
        except Exception as exc:
            diag["reason"] = "exception"
            diag["error"] = str(exc)
            z = torch.zeros((1, 8, 8, 3), dtype=torch.float32, device=dev)
            cov = torch.zeros((1, 8, 8), dtype=torch.float32, device=dev)
            return (z, cov, json.dumps(diag, ensure_ascii=False))


NODE_CLASS_MAPPINGS = {"H_STMap": HStMap}
NODE_DISPLAY_NAME_MAPPINGS = {"H_STMap": "H_STMap"}
