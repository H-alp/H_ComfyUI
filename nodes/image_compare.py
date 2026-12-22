# H_ComfyUI · Image Compare（图像对比，节点内嵌滑杆）
#
# 移植自 ComfyUI 官方节点 comfy_extras/nodes_image_compare.py::ImageCompare
# 与前端包 WidgetImageCompare.vue / useImageCompareImages.ts（GPL-3.0 衍生作品）。
# 原作版权归 ComfyUI 贡献者所有；许可证全文见 licenses/ComfyUI-LICENSE.txt。
#
# 相对原作的改动：
#   1. V3 io.ComfyNode -> V1 schema（本插件统一 V1 映射，且 V3 entrypoint 在
#      已有 V1 mapping 时会被 ComfyUI 忽略）；
#   2. 注册名 ImageCompare -> ImageCompareHXD（官方核心节点仍在加载，同名冲突）；
#   3. 菜单 image -> ⚙️ HXD/🖼️ Image，显示名 Compare Images (HXD)；
#   4. 新增 A / B 两个 IMAGE 输出口，原样透传输入张量（官方节点无输出口）；
#   5. ui key a_images/b_images -> hxd_compare.{a_images,b_images}；
#   6. 前端由 Vue widget 改为自绘 DOM widget（web/hxd_image_compare.js），
#      仍保留官方的 clip-path 叠加 + 鼠标位置驱动滑杆交互。
"""官方图像对比节点的 V1 移植：两图叠加滑杆对比，并把 A/B 原样输出。"""

import nodes
import torch

NODE_TYPE = "ImageCompareHXD"


class ImageCompareHXD:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "image_a": ("IMAGE", {"tooltip": "滑杆左侧的 A 图；可只接一边预览"}),
                "image_b": ("IMAGE", {"tooltip": "滑杆右侧的 B 图；可只接一边预览"}),
            },
        }

    # 两个输出口把输入张量原样透传，便于对比后继续接下游节点。
    RETURN_TYPES = ("IMAGE", "IMAGE")
    RETURN_NAMES = ("A", "B")
    FUNCTION = "compare"
    CATEGORY = "⚙️ HXD/🖼️ Image"
    OUTPUT_NODE = True
    DESCRIPTION = (
        "A/B 两图叠加，鼠标在预览区移动即可推拉滑杆对比（左侧 A、右侧 B）。"
        "A、B 两个输出口把输入图像原样透传，可继续连接下游节点；"
        "端口会标注当前页图像的真实尺寸（如 1024x1024 A），翻页时同步切换。"
        "两侧各支持批量图片翻页；未连接的一侧留空。"
    )

    @staticmethod
    def _frame_sizes(images):
        """从 IMAGE 张量 [B,H,W,C] 提取每帧 "宽x高" 字符串。

        供前端把真实尺寸标注到 A/B 输出口（renderingLabel）。批量时逐帧返回，
        与 a_images / b_images 预览一一对应，前端翻页时同步切换标注。
        未连接/空张量返回空列表，前端回退到纯 "A" / "B"。
        """
        if images is None or len(images) == 0:
            return []
        sizes = []
        for frame in images:
            try:
                height = int(frame.shape[0])
                width = int(frame.shape[1])
                sizes.append(f"{width}x{height}")
            except Exception:
                sizes.append("")
        return sizes

    def compare(self, image_a=None, image_b=None):
        result = {
            "a_images": [], "b_images": [],
            "a_sizes": self._frame_sizes(image_a),
            "b_sizes": self._frame_sizes(image_b),
        }
        preview_node = nodes.PreviewImage()

        if image_a is not None and len(image_a) > 0:
            result["a_images"] = preview_node.save_images(image_a, "hxd.compare.a")["ui"]["images"]
        if image_b is not None and len(image_b) > 0:
            result["b_images"] = preview_node.save_images(image_b, "hxd.compare.b")["ui"]["images"]

        # 未连接的输入侧给 1×1 占位张量：输出口保持合法 IMAGE 类型，
        # 下游误连时也不会拿到 None 而在执行期抛难懂的类型错误。
        placeholder = torch.zeros((1, 1, 1, 3), dtype=torch.float32)
        output_a = image_a if image_a is not None and len(image_a) > 0 else placeholder
        output_b = image_b if image_b is not None and len(image_b) > 0 else placeholder
        # execution.get_output_from_returns() 会把每个 ui 值再展开一层：
        #   ui = {k: [y for x in uis for y in x[k]] ...}
        # 所以这里必须回传 dict 列表；直接回传嵌套 dict 会被折叠成
        # ["a_images", "b_images"]，前端拿不到任何图片引用（已实测）。
        return {
            "ui": {"hxd_compare": [result]},
            "result": (output_a, output_b),
        }


NODE_CLASS_MAPPINGS = {NODE_TYPE: ImageCompareHXD}
NODE_DISPLAY_NAME_MAPPINGS = {NODE_TYPE: "Compare Images (HXD)"}
