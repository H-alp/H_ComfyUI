# -*- coding: utf-8 -*-
"""文件夹图片统计 —— 移植自 Goohaitools-comfyui 的「文件夹图片统计.py」。

Derivative work of Goohaitools-comfyui, licensed under the GNU General
Public License v3.0. This file is a derivative work: the image extension
set, single-level (os.scandir) and recursive (os.walk) counting logic, the
seed-as-refresh-trigger semantics and the zero-on-error fallback are all
preserved from the original `nodes/文件夹图片统计.py`. The GPL-3.0 notice
is retained (see LICENSE of the original plugin).

HXD changes:
  - node id LoneSeaImageCounter -> ImageFolderCounter (avoid duplicate
    registration with the source plugin, which stays loaded)
  - display name -> "Image Folder Counter"; output name 图片数量 -> count
  - category -> ⚙️ HXD/🖼️ Image; boolean labels -> English (translation friendly)
  - DESCRIPTION added for the node-info sidebar (beginner guidance)
"""
import os

IMAGE_EXTS = {'.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tiff', '.tif', '.gif'}


class ImageFolderCounter:
    """统计文件夹里的图片数量；seed 只作刷新触发器，不参与计算。"""

    DESCRIPTION = (
        "文件夹图片统计：数一个文件夹里有多少张图片（jpg/jpeg/png/webp/bmp/tiff/tif/gif，"
        "扩展名不区分大小写）。\n\n"
        "folder_path 填文件夹路径（绝对路径最稳）。include_subdirs 打开时递归统计所有子"
        "文件夹，关闭时只数这一层。seed 不参与计算，只用来触发刷新——文件夹里的图片增删"
        "后，点一下 seed 的随机/改个数字，节点就会重新数一遍。\n\n"
        "路径为空、不存在或读不到时输出 0，不会报错中断工作流。\n\n"
        "典型用法：把输出的数量接到循环次数/判断节点，批量处理某个文件夹里的图。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "folder_path": ("STRING", {"default": "", "multiline": False}),
                "include_subdirs": ("BOOLEAN", {"default": False,
                                                "label_on": "yes",
                                                "label_off": "no"}),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff}),
            },
        }

    RETURN_TYPES = ("INT",)
    RETURN_NAMES = ("count",)
    FUNCTION = "count_images"
    CATEGORY = "⚙️ HXD/🖼️ Image"

    def count_images(self, folder_path, include_subdirs, seed):
        # seed 不参与实际计算，仅用于触发刷新
        clean_path = (folder_path or "").strip()
        if not clean_path:
            return (0,)

        try:
            if include_subdirs:
                count = 0
                for _root, _dirs, files in os.walk(clean_path):
                    count += sum(1 for f in files
                                 if os.path.splitext(f)[1].lower() in IMAGE_EXTS)
            else:
                with os.scandir(clean_path) as entries:
                    count = sum(1 for entry in entries
                                if entry.is_file()
                                and os.path.splitext(entry.name)[1].lower() in IMAGE_EXTS)
        except Exception as exc:
            print(f"[HXD ImageFolderCounter] invalid path: {exc}")
            return (0,)

        return (count,)


NODE_CLASS_MAPPINGS = {
    "ImageFolderCounter": ImageFolderCounter,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ImageFolderCounter": "Image Folder Counter",
}
