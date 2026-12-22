"""内嵌画板图源：节点执行时把收到的上游 IMAGE 存成固定名 temp 图。

设计：
  * 缓存按节点 id 挂钩，文件名固定 hxd_panel_src_<nodeid>.png，重渲染直接覆盖。
    绝不每次执行/预览都写一张 ComfyUI_temp_*.png（曾一次会话堆积几十张）。
  * 节点只管自己的事：run(image) 执行时本来就已经拿到上游图，顺手存一份即可；
    画板前端只被动接收本节点的 executed 输出，绝不自己 POST /prompt 去重跑上游链。
    真要刷新上游，由用户自己按「运行工作流」触发。
  * unique_id 由 ComfyUI 作为 hidden 输入自动注入（execution.py Hidden.unique_id）；
    验证阶段可能为 None，此时退化为不存图，绝不抛异常（1.59 铁律）。
"""
import os
import re

import torch

try:
    import folder_paths
except Exception:
    folder_paths = None

# 前端画板与后端一致的 ui payload key（旧弹窗编辑器仍读 hxd_crop_source，一并回传兼容）。
SOURCE_KEY = "hxd_panel_source"
_FILENAME_RE = re.compile(r"[^A-Za-z0-9_-]")


def _safe_id(node_id):
    raw = "" if node_id is None else str(node_id)
    return _FILENAME_RE.sub("_", raw)[:64].strip("_") or "0"


def panel_filename(node_id):
    """节点"收到的输入图"固定名（一节点一文件，跨执行覆盖）。"""
    return "hxd_panel_src_%s.png" % _safe_id(node_id)


def panel_frame_filename(node_id, index):
    """stack 打点画板逐帧图固定名（一节点多文件、按帧号覆盖，不堆积）。"""
    try:
        idx = max(0, int(index))
    except (TypeError, ValueError):
        idx = 0
    return "hxd_panel_frame_%s_%d.png" % (_safe_id(node_id), idx)


def save_panel_frames(images, node_id, max_frames=64):
    """把图像组 / IMAGE batch 逐帧存成固定名 temp 图，返回按帧序排列的 ref 列表。

    供 H_ManualAlign stack 模式翻页画板读取：前端按 panel_frame_filename 规则
    直接拼 /view URL，无需后端逐帧回传。接受两种来源：
      * list of tensor（INPUT_IS_LIST 汇聚的图像组，各帧可不同尺寸）；
      * 单个 4D batch tensor（同尺寸整叠）。
    best-effort，失败的帧返回 None 占位，绝不抛异常（1.59 铁律）。
    上限 max_frames 防一次会话堆积过多文件。
    """
    if folder_paths is None or node_id is None:
        return []
    if isinstance(images, torch.Tensor):
        if images.dim() != 4 or images.shape[0] == 0:
            return []
        frames = [images[i:i + 1] for i in range(int(images.shape[0]))]
    elif isinstance(images, (list, tuple)):
        frames = []
        for im in images:
            if not isinstance(im, torch.Tensor) or im.numel() == 0:
                continue
            if im.dim() == 3:
                im = im.unsqueeze(0)
            if im.dim() != 4:
                continue
            frames.extend(im[i:i + 1] for i in range(int(im.shape[0])))
    else:
        return []
    refs = []
    for i, frame in enumerate(frames[:int(max_frames)]):
        refs.append(_save(frame, node_id, panel_frame_filename(node_id, i)))
    return refs


def panel_output_filename(node_id):
    """节点"产出/输出图"固定名——下游画板连本节点输出时应显示这张。

    与 panel_filename 分开：Crop/InpaintCrop/Outpaint 等节点的输入≠输出，
    下游画板要的是输出图（裁剪后/扩展后），旧弹窗编辑器要的是输入原图。
    """
    return "hxd_panel_out_%s.png" % _safe_id(node_id)


def _save(image, node_id, fname):
    """把 IMAGE 的 batch[0] 存到 temp/<fname>（原子覆盖），返回标准 ref 或 None。

    best-effort：任何失败都吞掉返回 None，不影响主链路；验证阶段的 None image / None
    node_id 也不能抛异常。os.replace 原子落盘，前端读到的一定是完整图。
    """
    if folder_paths is None or node_id is None:
        return None
    if not isinstance(image, torch.Tensor) or image.dim() != 4 or image.shape[0] == 0:
        return None
    try:
        import numpy as np
        from PIL import Image as PILImage

        arr = image[0].clamp(0.0, 1.0).detach().cpu().numpy()
        arr = (arr * 255.0 + 0.5).astype(np.uint8)
        if arr.ndim == 3 and arr.shape[-1] == 1:
            arr = arr[..., 0]
        temp_dir = folder_paths.get_temp_directory()
        os.makedirs(temp_dir, exist_ok=True)
        path = os.path.join(temp_dir, fname)
        tmp = path + ".tmp"
        PILImage.fromarray(arr).save(tmp, "PNG")
        os.replace(tmp, path)
        return {"filename": fname, "subfolder": "", "type": "temp"}
    except Exception as e:
        print("[HXDPanel] source temp save failed: %s" % e)
        return None


def save_panel_source(image, node_id):
    """存节点的输入图（旧编辑器 + 画板自执行时用）。"""
    return _save(image, node_id, panel_filename(node_id))


def save_panel_output(image, node_id):
    """存节点的输出图（下游画板连本节点输出时读取）。"""
    return _save(image, node_id, panel_output_filename(node_id))


def panel_ui(image, node_id, result, out_image=None, extra=None):
    """把源图 ref 包成同时兼容新旧两种 key 的 ui payload。

    - hxd_panel_source：新内嵌画板订阅本节点 executed 时读取。
    - hxd_crop_source：旧弹窗编辑器（hxd_sketch_editor / hxd_outpaint_editor）仍读它。
    - 若给 out_image，额外存一份输出图（hxd_panel_out_<id>.png），供下游画板读取；
      二者都是固定名覆盖、不堆积。失败则原样返回 result，零回归。
    - extra：附加 ui 字段（dict），例如布局框的 incoming 框。即使没有源图 ref 也会回传，
      供无背景图节点随 executed 传递结构化数据。extra 为空时行为与旧版完全一致。
    """
    ref = save_panel_source(image, node_id)
    if out_image is not None and node_id is not None:
        save_panel_output(out_image, node_id)
    ui = {}
    if ref:
        ui[SOURCE_KEY] = [ref]
        ui["hxd_crop_source"] = [ref]
    if isinstance(extra, dict):
        ui.update(extra)
    if ui:
        return {"ui": ui, "result": result}
    return result
