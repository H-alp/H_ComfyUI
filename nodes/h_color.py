# -*- coding: utf-8 -*-
"""调色节点集 —— 对标 Nuke（Grade/Saturation/Invert/Premult/Glow/Constant/Mirror/
Blur/Defocus）与 Photoshop（色阶/亮度对比度）的常用调色操作。

自研公开标准算法，无第三方许可证负担。全部纯计算（torch），零前端依赖。

统一约定：
  · 每个节点都有 mix（全局强度 0=原图、1=全效）与可选 mask（局部权重）；
  · 最终混合 = lerp(原图, 处理后, mix × mask)；
  · mask 缺省视为全 1，形状 [B,H,W] 或 [B,H,W,1] 均可，尺寸不符自动缩放。
  · H_Premult 的 alpha 口是必填的 α 源（ComfyUI IMAGE 为 3 通道无 α）。
"""
import torch

from .helpers.color_engine import (
    as_bhwc, apply_mix, gaussian_blur, luma, parse_hex_color,
    round_up_to_multiple,
)
from .helpers.defocus_engine import defocus_blur

# 与 H_Image_Crop 同款简单 INT 下拉（8/16/32/64）
MULTIPLE_CHOICES = [8, 16, 32, 64]

CAT_COLOR = "⚙️ HXD/🎨 Color"
CAT_FILTER = "⚙️ HXD/✨ Filter"
CAT_COMPOSITE = "⚙️ HXD/🎬 Composite"

AXES = ["horizontal", "vertical", "both"]
INVERT_CH = ["rgb", "r", "g", "b"]
PREMULT_OP = ["premult", "unpremult"]
LUMA_MODES = ["rec709", "rec601"]
LEVEL_CH = ["rgb", "r", "g", "b"]


def _prep(image, mask):
    """返回 (image, mask_bhwc)；统一 dtype float32。"""
    img = image
    b, h, w = img.shape[0], img.shape[1], img.shape[2]
    m = as_bhwc(mask, b, h, w, img.device, img.dtype)
    return img, m


class HMirror:
    DESCRIPTION = (
        "镜像翻转图像（对标 Nuke Mirror）。axis=horizontal 左右翻、vertical 上下翻、"
        "both 两者都翻。带 mix 与可选 mask：mix 控制全局强度，mask 控制局部生效区域，"
        "最终 = lerp(原图, 镜像, mix × mask)。"
    )
    CATEGORY = CAT_COMPOSITE
    FUNCTION = "mirror"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "axis": (AXES, {"default": "horizontal", "tooltip": "horizontal=左右，vertical=上下，both=两者"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全镜像"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def mirror(self, image, axis, mix=1.0, mask=None):
        img, m = _prep(image, mask)
        dims = {"horizontal": (2,), "vertical": (1,), "both": (1, 2)}.get(axis, (2,))
        out = torch.flip(img, dims=dims)
        return (apply_mix(img, out, mix, m),)


class HInvert:
    DESCRIPTION = (
        "反相（对标 Nuke Invert）。channels 可选 rgb（全通道）/ r / g / b 单通道反相："
        "out = 1 − x。带 mix 与可选 mask，最终 = lerp(原图, 反相, mix × mask)。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "invert"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "channels": (INVERT_CH, {"default": "rgb", "tooltip": "反相通道：rgb 全通道或单通道"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全反相"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def invert(self, image, channels="rgb", mix=1.0, mask=None):
        img, m = _prep(image, mask)
        out = img.clone()
        if channels == "rgb":
            out = 1.0 - out
        else:
            idx = {"r": 0, "g": 1, "b": 2}[channels]
            out[..., idx:idx + 1] = 1.0 - out[..., idx:idx + 1]
        return (apply_mix(img, out, mix, m),)


class HConstant:
    DESCRIPTION = (
        "生成纯色图像（对标 Nuke Constant）。color 填 #RRGGBB 十六进制，alpha 决定输出"
        "MASK 的灰度值。宽高可按 round_to_multiple 向上取整到 8/16/32/64 的倍数"
        "（与 H_Image_Crop 同款简单下拉）。batch_size 是输出帧数：IMAGE 为 [B,H,W,3]、MASK 为 [B,H,W]，"
        "B=batch_size，各帧内容完全相同。Constant 是生成节点、无原图，故不带 mix/mask。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "make"
    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "MASK")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "color": ("STRING", {"default": "#000000", "tooltip": "颜色 #RRGGBB，如 #FF8000"}),
                "alpha": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                    "tooltip": "输出 MASK 的灰度值"}),
                "width": ("INT", {"default": 512, "min": 1, "max": 8192, "step": 1, "tooltip": "输出宽度"}),
                "height": ("INT", {"default": 512, "min": 1, "max": 8192, "step": 1, "tooltip": "输出高度"}),
                "round_to_multiple": (MULTIPLE_CHOICES, {"default": 8, "tooltip":
                                      "宽高向上取整到该倍数（8/16/32/64，与 H_Image_Crop 同款）"}),
                "batch_size": ("INT", {"default": 1, "min": 1, "max": 64, "step": 1,
                                       "tooltip": "输出帧数 B：IMAGE=[B,H,W,3]、MASK=[B,H,W]，各帧同色"}),
            },
        }

    def make(self, color="#000000", alpha=1.0, width=512, height=512,
             round_to_multiple=8, batch_size=1):
        w = round_up_to_multiple(width, round_to_multiple)
        h = round_up_to_multiple(height, round_to_multiple)
        r, g, b = parse_hex_color(color)
        img = torch.empty((batch_size, h, w, 3), dtype=torch.float32)
        img[..., 0], img[..., 1], img[..., 2] = r, g, b
        mask = torch.full((batch_size, h, w), float(alpha), dtype=torch.float32)
        return (img, mask)


class HPremult:
    DESCRIPTION = (
        "预乘/反预乘 alpha（对标 Nuke Premult）。ComfyUI 的 IMAGE 为 3 通道无 α，"
        "故 alpha 口（MASK）作为 α 源：premult 做 rgb×α，unpremult 做 rgb÷max(α,ε)。"
        "带 mix 与可选 mask（局部权重），最终 = lerp(原图, 结果, mix × mask)。"
    )
    CATEGORY = CAT_COMPOSITE
    FUNCTION = "premult"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "alpha": ("MASK", {"tooltip": "α 源 [B,H,W]：premult 乘、unpremult 除"}),
                "operation": (PREMULT_OP, {"default": "premult", "tooltip": "premult=乘 α，unpremult=除 α"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全作用"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def premult(self, image, alpha, operation="premult", mix=1.0, mask=None):
        img, m = _prep(image, mask)
        b, h, w = img.shape[0], img.shape[1], img.shape[2]
        a = as_bhwc(alpha, b, h, w, img.device, img.dtype)
        if operation == "premult":
            out = img * a
        else:
            out = img / a.clamp_min(1e-4)
            out = out.clamp(0.0, 1.0)
        return (apply_mix(img, out, mix, m),)


class HSaturation:
    DESCRIPTION = (
        "饱和度调整（对标 Nuke Saturation）。先把图像按 Rec709/Rec601 转亮度，"
        "再按 saturation 在灰度与彩色间插值：out = luma + (x − luma) × saturation。"
        "saturation=0 全灰、1 原图、>1 过饱和。带 mix 与可选 mask。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "saturate"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "saturation": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 3.0, "step": 0.01,
                                         "tooltip": "0=灰度，1=原图，>1 过饱和"}),
                "luma_mode": (LUMA_MODES, {"default": "rec709", "tooltip": "亮度权重：rec709（默认）/rec601"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全作用"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def saturate(self, image, saturation=1.0, luma_mode="rec709", mix=1.0, mask=None):
        img, m = _prep(image, mask)
        y = luma(img, luma_mode)
        out = y + (img - y) * float(saturation)
        out = out.clamp(0.0, 1.0)
        return (apply_mix(img, out, mix, m),)


class HBrightnessContrast:
    DESCRIPTION = (
        "亮度/对比度（对标 Photoshop 亮度对比度）。out = (x−0.5)×(1+contrast)+0.5+brightness。"
        "brightness −1~1（负值变暗、正值变亮），contrast −1~1（负降对比、正增对比）。"
        "带 mix 与可选 mask。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "adjust"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "brightness": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                         "tooltip": "亮度：负变暗、正变亮"}),
                "contrast": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                       "tooltip": "对比度：负降、正增"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全作用"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def adjust(self, image, brightness=0.0, contrast=0.0, mix=1.0, mask=None):
        img, m = _prep(image, mask)
        out = (img - 0.5) * (1.0 + float(contrast)) + 0.5 + float(brightness)
        out = out.clamp(0.0, 1.0)
        return (apply_mix(img, out, mix, m),)


class HLevels:
    DESCRIPTION = (
        "色阶（对标 Photoshop 色阶）。输入黑场/白场决定取样范围，gamma 调中间调，"
        "输出黑场/白场决定映射区间：x=(x−in_black)/(in_white−in_black) → x^(1/gamma) → "
        "out_black + x×(out_white−out_black)。channel 可只作用于 rgb/r/g/b。"
        "带 mix 与可选 mask。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "levels"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "in_black": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                       "tooltip": "输入黑场：低于此值映射为 0"}),
                "in_white": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                       "tooltip": "输入白场：高于此值映射为 1"}),
                "gamma": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 1.0, "step": 0.01,
                                    "tooltip": "中间调：1=中性，<1 压暗（提亮请用 gain/white）"}),
                "out_black": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                        "tooltip": "输出黑场"}),
                "out_white": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                        "tooltip": "输出白场"}),
                "channel": (LEVEL_CH, {"default": "rgb", "tooltip": "作用通道：rgb 或单通道"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全作用"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def levels(self, image, in_black=0.0, in_white=1.0, gamma=1.0,
               out_black=0.0, out_white=1.0, channel="rgb", mix=1.0, mask=None):
        img, m = _prep(image, mask)
        span = max(float(in_white) - float(in_black), 1e-4)
        x = ((img - float(in_black)) / span).clamp(0.0, 1.0)
        x = x.pow(1.0 / max(float(gamma), 1e-4))
        mapped = float(out_black) + x * (float(out_white) - float(out_black))
        out = img.clone()
        if channel == "rgb":
            out = mapped.clamp(0.0, 1.0)
        else:
            idx = {"r": 0, "g": 1, "b": 2}[channel]
            out[..., idx:idx + 1] = mapped[..., idx:idx + 1].clamp(0.0, 1.0)
        return (apply_mix(img, out, mix, m),)


class HGrade:
    DESCRIPTION = (
        "调色（全量对齐 Nuke Grade 官方 7 参数与公式，Foundry Grade.cpp）："
        "A = multiply×(gain−lift)/(whitepoint−blackpoint)，B = offset+lift−A×blackpoint，"
        "out = pow(A×x+B, 1/gamma)。blackpoint/whitepoint=黑白平衡采样点；"
        "lift=抬黑保白、gain=抬白保黑、multiply=保黑整体乘、offset=加性、gamma=中间调，全部默认中性。"
        "「高级」里五组色轮各自调 r/g/b 三通道（0-1 浮点）：黑白场（blackpoint/whitepoint）"
        "与增益电平（lift/gain/gamma），各自参数下展开；multiply 为全局标量无色轮。"
        "black_clamp/white_clamp 为输出暗部/亮部截断开关（默认开黑截、关白截，同 Nuke）。"
        "带 mix 与可选 mask。"
    )
    CATEGORY = CAT_COLOR
    FUNCTION = "grade"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        # widget 从上到下顺序：blackpoint/whitepoint/lift/gain/gamma/
        # multiply/offset/mix/black_clamp/white_clamp；15 个分通道 + mask 收在 optional 尾部（隐藏）。
        # ComfyUI 按名字传参，grade() 签名顺序与 widget 顺序无关。
        return {
            "required": {
                # 10 个可见 widget：从上到下顺序即此 dict 顺序（image 为输入口，不占 widget 行）。
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "blackpoint": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                         "tooltip": "黑场采样点（Nuke blackpoint）：输入低于此值视为纯黑，默认 0"}),
                "whitepoint": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                         "tooltip": "白场采样点（Nuke whitepoint）：输入高于此值视为纯白，默认 1"}),
                "lift": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                   "tooltip": "抬黑保白（Nuke lift，0=中性）"}),
                "gain": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 4.0, "step": 0.01,
                                   "tooltip": "抬白保黑（Nuke gain，真增益，1=中性；非旧乘性位）"}),
                "gamma": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 1.0, "step": 0.01,
                                    "tooltip": "中间调（Nuke gamma，1=中性；公式取 1/gamma 次幂）"}),
                "multiply": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 4.0, "step": 0.01,
                                       "tooltip": "乘性（Nuke multiply，保黑点整体乘，1=中性；旧 gain 位）"}),
                "offset": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "加性偏置（Nuke offset，0=中性）"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全作用"}),
                "black_clamp": ("BOOLEAN", {"default": True,
                                            "tooltip": "暗部截断：输出 <0 夹到 0（Nuke black clamp，默认开）"}),
                "white_clamp": ("BOOLEAN", {"default": False,
                                            "tooltip": "亮部截断：输出 >1 夹到 1（Nuke white clamp，默认关）"}),
            },
            "optional": {
                # 15 个分通道（永久隐藏，色轮替代显示）+ mask 输入口，顺序保持旧工作流兼容。
                # -1=跟随全局哨兵；lift/gain 默认 -1 让旧工作流全局值生效；multiply 无分通道。
                "blackpoint_r": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                           "tooltip": "blackpoint-R 通道；-1=跟随全局"}),
                "blackpoint_g": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                           "tooltip": "blackpoint-G 通道；-1=跟随全局"}),
                "blackpoint_b": ("FLOAT", {"default": 0.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                           "tooltip": "blackpoint-B 通道；-1=跟随全局"}),
                "whitepoint_r": ("FLOAT", {"default": 1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                           "tooltip": "whitepoint-R 通道；-1=跟随全局"}),
                "whitepoint_g": ("FLOAT", {"default": 1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                           "tooltip": "whitepoint-G 通道；-1=跟随全局"}),
                "whitepoint_b": ("FLOAT", {"default": 1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                           "tooltip": "whitepoint-B 通道；-1=跟随全局"}),
                "gamma_r": ("FLOAT", {"default": 1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                      "tooltip": "gamma-R 通道；-1=跟随全局"}),
                "gamma_g": ("FLOAT", {"default": 1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                      "tooltip": "gamma-G 通道；-1=跟随全局"}),
                "gamma_b": ("FLOAT", {"default": 1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                      "tooltip": "gamma-B 通道；-1=跟随全局"}),
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
                "lift_r": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "lift-R 通道；-1=跟随全局（默认）"}),
                "lift_g": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "lift-G 通道；-1=跟随全局（默认）"}),
                "lift_b": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "lift-B 通道；-1=跟随全局（默认）"}),
                "gain_r": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 4.0, "step": 0.01,
                                     "tooltip": "gain-R 通道；-1=跟随全局（默认）"}),
                "gain_g": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 4.0, "step": 0.01,
                                     "tooltip": "gain-G 通道；-1=跟随全局（默认）"}),
                "gain_b": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 4.0, "step": 0.01,
                                     "tooltip": "gain-B 通道；-1=跟随全局（默认）"}),
            },
        }

    def grade(self, image, blackpoint=0.0, whitepoint=1.0, gamma=1.0, multiply=1.0,
              offset=0.0, mix=1.0,
              blackpoint_r=0.0, blackpoint_g=0.0, blackpoint_b=0.0,
              whitepoint_r=1.0, whitepoint_g=1.0, whitepoint_b=1.0,
              gamma_r=1.0, gamma_g=1.0, gamma_b=1.0, mask=None,
              lift=0.0, gain=1.0,
              lift_r=-1.0, lift_g=-1.0, lift_b=-1.0,
              gain_r=-1.0, gain_g=-1.0, gain_b=-1.0,
              black_clamp=True, white_clamp=False):
        img, m = _prep(image, mask)

        def pick(ch, glob):
            """通道值 >=0 用之，否则（-1 哨兵）跟随全局。"""
            v = float(ch)
            return v if v >= 0 else float(glob)

        # 每通道独立取五参数：-1 哨兵跟随全局；multiply 无分通道，整体用全局值。
        bps = [pick(blackpoint_r, blackpoint), pick(blackpoint_g, blackpoint), pick(blackpoint_b, blackpoint)]
        wps = [pick(whitepoint_r, whitepoint), pick(whitepoint_g, whitepoint), pick(whitepoint_b, whitepoint)]
        gms = [pick(gamma_r, gamma), pick(gamma_g, gamma), pick(gamma_b, gamma)]
        lifts = [pick(lift_r, lift), pick(lift_g, lift), pick(lift_b, lift)]
        gains = [pick(gain_r, gain), pick(gain_g, gain), pick(gain_b, gain)]
        mul = float(multiply)

        # Nuke 官方 Grade.cpp：A = multiply*(gain-lift)/(whitepoint-blackpoint)
        #                      B = offset + lift - A*blackpoint
        #                      out = pow(A*x+B, 1/gamma)
        # 负值不受 gamma 影响（Nuke 语义）：只对 y>=0 取幂，其余原样保留。
        # 截断与 Nuke 同款可切换：black_clamp（默认开）夹 <0，white_clamp（默认关）夹 >1。
        off = float(offset)
        out = torch.empty_like(img)
        for c in range(3):
            span = max(wps[c] - bps[c], 1e-4)
            A = mul * (gains[c] - lifts[c]) / span
            B = off + lifts[c] - A * bps[c]
            y = A * img[..., c:c + 1] + B
            g = max(gms[c], 1e-4)
            mapped = torch.where(y >= 0, y.clamp_min(0.0).pow(1.0 / g), y)
            if black_clamp:
                mapped = mapped.clamp_min(0.0)
            if white_clamp:
                mapped = mapped.clamp_max(1.0)
            out[..., c:c + 1] = mapped
        return (apply_mix(img, out, mix, m),)


class HGlow:
    DESCRIPTION = (
        "辉光（对标 Nuke Glow）：提取高于 threshold 的亮部（soft 做软阈值过渡），"
        "高斯模糊后按 gain 加回原图：out = x + blur(bright)×gain×gain_rgb。"
        "gain 是总强度，gain 参数下展开的 gain_r/g/b 是逐通道染色权重（0-1 浮点，默认 1 中性），"
        "可让辉光偏色（如只让红通道发光）。size 为模糊尺度，threshold 为发光阈值，soft 为过渡宽度。"
        "带 mix 与可选 mask。"
    )
    CATEGORY = CAT_FILTER
    FUNCTION = "glow"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "size": ("FLOAT", {"default": 8.0, "min": 0.0, "max": 128.0, "step": 0.5,
                                   "tooltip": "辉光模糊尺度（高斯 sigma）"}),
                "threshold": ("FLOAT", {"default": 0.8, "min": 0.0, "max": 1.0, "step": 0.01,
                                        "tooltip": "发光阈值：只有高于此亮度的部分发光"}),
                "soft": ("FLOAT", {"default": 0.1, "min": 0.001, "max": 1.0, "step": 0.01,
                                   "tooltip": "阈值软过渡宽度"}),
                "gain": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 8.0, "step": 0.01,
                                   "tooltip": "辉光总强度（高级里的 gain_r/g/b 做逐通道染色）"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全作用"}),
            },
            "optional": {
                "gain_r": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "辉光-R 通道染色权重，0-1 浮点；1=中性"}),
                "gain_g": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "辉光-G 通道染色权重，0-1 浮点；1=中性"}),
                "gain_b": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                     "tooltip": "辉光-B 通道染色权重，0-1 浮点；1=中性"}),
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def glow(self, image, size=8.0, threshold=0.8, soft=0.1, gain=1.0, mix=1.0,
             gain_r=1.0, gain_g=1.0, gain_b=1.0, mask=None):
        img, m = _prep(image, mask)
        y = luma(img, "rec709")
        # 软阈值：threshold 处为 0，threshold+soft 处为 1
        bright_mask = ((y - float(threshold)) / max(float(soft), 1e-4)).clamp(0.0, 1.0)
        bright = img * bright_mask
        # gaussian_blur 需要 BCHW
        blur = gaussian_blur(bright.permute(0, 3, 1, 2), float(size)).permute(0, 2, 3, 1)
        # 逐通道染色：总强度 gain × 各通道权重（默认 1 中性，旧行为不变）
        ch = torch.tensor([float(gain_r), float(gain_g), float(gain_b)],
                          device=img.device, dtype=img.dtype).view(1, 1, 1, 3)
        out = (img + blur * float(gain) * ch).clamp(0.0, 1.0)
        return (apply_mix(img, out, mix, m),)


class HGaussianBlur:
    DESCRIPTION = (
        "高斯模糊（对标 Nuke Blur）。sigma 为水平方向标准差，sigma_y=-1 表示跟随 sigma（各向同性）；"
        "sigma=0 原样返回。带 mix 与可选 mask，最终 = lerp(原图, 模糊, mix × mask)。"
    )
    CATEGORY = CAT_FILTER
    FUNCTION = "blur"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "sigma": ("FLOAT", {"default": 4.0, "min": 0.0, "max": 128.0, "step": 0.5,
                                    "tooltip": "水平高斯 sigma：0=不模糊，越大越虚"}),
                "sigma_y": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 128.0, "step": 0.5,
                                      "tooltip": "垂直 sigma：-1=跟随 sigma，>=0 则独立设置（各向异性）"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全模糊"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=模糊，黑=保留原图"}),
            },
        }

    def blur(self, image, sigma=4.0, sigma_y=-1.0, mix=1.0, mask=None):
        img, m = _prep(image, mask)
        sy = float(sigma) if sigma_y is None or float(sigma_y) < 0 else float(sigma_y)
        out = gaussian_blur(img.permute(0, 3, 1, 2), float(sigma), sy).permute(0, 2, 3, 1)
        return (apply_mix(img, out, mix, m),)


class HDefocus:
    DESCRIPTION = (
        "散焦（对标 Nuke Defocus）：椭圆高斯核，size=长轴 sigma，aspect=短轴/长轴(0~1)，"
        "angle=长轴角度。aspect=1 退化为普通高斯（旋转不变），angle=0 直接各向异性卷积；"
        "带 mix 与可选 mask，最终 = lerp(原图, 散焦, mix × mask)。"
    )
    CATEGORY = CAT_FILTER
    FUNCTION = "defocus"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE", {"tooltip": "输入图像 [B,H,W,3]"}),
                "size": ("FLOAT", {"default": 10.0, "min": 0.0, "max": 128.0, "step": 0.5,
                                   "tooltip": "散焦长轴 sigma：0=原图"}),
                "angle": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 180.0, "step": 1.0,
                                    "tooltip": "椭圆长轴角度（度）：0=水平"}),
                "aspect": ("FLOAT", {"default": 1.0, "min": 0.05, "max": 1.0, "step": 0.01,
                                     "tooltip": "短轴/长轴：1=圆形，越小越扁"}),
                "mix": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                                  "tooltip": "全局强度：0=原图，1=完全散焦"}),
            },
            "optional": {
                "mask": ("MASK", {"tooltip": "局部权重 [B,H,W]：白=生效，黑=保留原图"}),
            },
        }

    def defocus(self, image, size=10.0, angle=0.0, aspect=1.0, mix=1.0, mask=None):
        img, m = _prep(image, mask)
        out = defocus_blur(img, size, angle, aspect)
        return (apply_mix(img, out, mix, m),)


NODE_CLASS_MAPPINGS = {
    "H_Mirror": HMirror,
    "H_Invert": HInvert,
    "H_Constant": HConstant,
    "H_Premult": HPremult,
    "H_Saturation": HSaturation,
    "H_BrightnessContrast": HBrightnessContrast,
    "H_Levels": HLevels,
    "H_Grade": HGrade,
    "H_Glow": HGlow,
    "H_GaussianBlur": HGaussianBlur,
    "H_Defocus": HDefocus,
}
NODE_DISPLAY_NAME_MAPPINGS = {k: k for k in NODE_CLASS_MAPPINGS}
