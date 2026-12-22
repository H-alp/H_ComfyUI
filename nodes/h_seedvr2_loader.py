# -*- coding: utf-8 -*-
"""H_seedVR2 Loader —— 让 SeedVR2 3B/7B 的 GGUF 与 safetensors 都能加载成
ComfyUI 原生 SeedVR2 MODEL，喂给内置 TESpeedSeedVR2Integrated 保留帧加速/流式 VAE/分块。

内置 Loader 在编译后的 integrated.pyd 里，加载链硬编码 safetensors，不认 GGUF
（下拉里直接隐藏）。本节点纯 Python 新实现，不改 pyd：
- GGUF：自写精简 reader，绕开 ComfyUI-GGUF 对 general.architecture="seedvr" 的白名单拒绝；
  张量包装成 GGMLTensor 保留量化信息，交核心 GGMLOps 做量化 matmul。
- 核心加载：comfy.sd.load_diffusion_model_state_dict(sd, custom_operations=GGMLOps)；
  GGUF 缺 conditioning，加载前注入随插件内置的 pos_emb.pt/neg_emb.pt。
- 输出 MODEL 用 GGUFModelPatcher.clone 包一层（量化 patch/mmap 释放需要）。
- safetensors：走核心原生加载，checkpoint 自带 conditioning 就不注入。
- VAE：comfy.sd.VAE(sd)，核心已识别 seedvr2 VAE（16 通道视频 latent）。

依赖 ComfyUI-GGUF 插件与 gguf 库，仅 import 复用不复制源码；缺失时 load() 明确报错。
"""
import os
import sys
import warnings
import importlib

import torch
import folder_paths
import comfy.sd
import comfy.utils

# 模型目录：优先取 folder_paths 注册的 SEEDVR2 搜索路径（extra_model_paths.yaml /
# --extra-model-paths-config / 内置 pyd 均可 add_model_folder_path 注入），再补
# models_dir/SEEDVR2 兜底。真实进程里 main.py:242 apply_custom_paths() 早于
# main.py:653 加载 custom node，故节点 import 时 yaml 里的 SEEDVR2 条目已注册好。
# 不缓存目录列表：INPUT_TYPES 本就实时列目录，运行期若有插件新注册路径也能立即生效。
def _seedvr2_dirs():
    """返回全部 SEEDVR2 搜索目录（注册路径优先 + 默认兜底，去重保序）。"""
    dirs, seen = [], set()

    def _add(p):
        if not p:
            return
        norm = os.path.normpath(os.path.abspath(p))
        key = norm.lower() if os.name == "nt" else norm
        if key not in seen:
            seen.add(key)
            dirs.append(norm)

    try:
        registered = folder_paths.get_folder_paths("SEEDVR2") or []
    except KeyError:
        registered = []
    for p in registered:
        _add(p)
    # 兜底：yaml 未配 SEEDVR2 时保持旧的 models/SEEDVR2 单路径行为
    _add(os.path.join(folder_paths.models_dir, "SEEDVR2"))
    return dirs


def _seedvr2_dir():
    """兼容旧调用：返回首个搜索目录。"""
    return _seedvr2_dirs()[0]


def _list_models():
    """列出全部 SEEDVR2 目录下的 DiT 与 VAE（.safetensors / .gguf），跨路径同名去重。"""
    dit, vae, seen = [], [], set()
    for root in _seedvr2_dirs():
        if not os.path.isdir(root):
            continue
        for name in sorted(os.listdir(root)):
            path = os.path.join(root, name)
            if not os.path.isfile(path):
                continue
            low = name.lower()
            if not (low.endswith(".safetensors") or low.endswith(".gguf")):
                continue
            if low in seen:  # 同名文件跨路径只保留先出现的（路径顺序即优先级）
                continue
            seen.add(low)
            if "vae" in low:
                vae.append(name)
            else:
                dit.append(name)
    if not dit:
        dit = ["<no SeedVR2 DiT found in models/SEEDVR2>"]
    if not vae:
        vae = ["<no SeedVR2 VAE found in models/SEEDVR2>"]
    return dit, vae


def _resolve(name, kind):
    """路径解析：拒绝占位符与目录穿越，在全部 SEEDVR2 搜索目录中定位文件。"""
    if not name or name.startswith("<") or "/" in name or "\\" in name:
        raise ValueError("H_seedVR2 Loader: 无效的 %s 文件名 %r" % (kind, name))
    for root in _seedvr2_dirs():
        root_abs = os.path.abspath(root)
        path = os.path.abspath(os.path.join(root_abs, name))
        if os.path.dirname(path) == root_abs and os.path.isfile(path):
            return path
    raise ValueError("H_seedVR2 Loader: 找不到 %s 文件 %r" % (kind, name))


def _conditioning_dirs():
    """返回 conditioning 来源目录（按顺序）：内置 TE 资产 + custom_nodes 下独立安装的 TE-Speed-SeedVR2。

    独立插件（如放在禁闭2 的那份）移入 custom_nodes 即可被本 loader 发现，
    读它的 pos_emb.pt / neg_emb.pt，无需把二进制塞回本插件。目录名匹配不区分
    大小写前缀，且用 __file__ 相对推导 custom_nodes，不写死盘符。
    """
    here = os.path.dirname(os.path.abspath(__file__))
    inner = os.path.join(here, "te_speed_seedvr2")
    dirs = [inner]
    custom_nodes = os.path.dirname(os.path.dirname(here))
    if os.path.isdir(custom_nodes):
        for name in sorted(os.listdir(custom_nodes)):
            low = name.lower()
            if not ("te-speed-seedvr2" in low or "te_speed_seedvr2" in low):
                continue
            p = os.path.join(custom_nodes, name)
            if os.path.isfile(os.path.join(p, "pos_emb.pt")):
                dirs.append(p)
    return dirs


def _conditioning_from_safetensors(model_dir):
    """从模型目录里带 conditioning 的 safetensors 读取（自足来源，无需 TE 资产）。"""
    try:
        from safetensors import safe_open
    except ImportError:
        return None
    if not os.path.isdir(model_dir):
        return None
    for name in sorted(os.listdir(model_dir)):
        if not name.lower().endswith(".safetensors"):
            continue
        path = os.path.join(model_dir, name)
        try:
            with safe_open(path, framework="pt", device="cpu") as f:
                keys = list(f.keys())
            if "positive_conditioning" in keys and "negative_conditioning" in keys:
                with safe_open(path, framework="pt", device="cpu") as f:
                    pos = f.get_tensor("positive_conditioning")
                    neg = f.get_tensor("negative_conditioning")
                return ({"positive_conditioning": pos, "negative_conditioning": neg},
                        "模型目录 safetensors: %s" % name)
        except Exception:
            continue
    return None


def _resolve_conditioning(dit_path):
    """三级回退求 conditioning：模型目录 safetensors → 内置/独立 TE 的 .pt。

    实测 TE 的 pos_emb.pt / neg_emb.pt 与 seedvr2 safetensors 自带的
    positive_conditioning / negative_conditioning 逐字节一致（shape/dtype 相同，
    最大差值 0.0），所以 safetensors 优先可在完全不带 TE 二进制时自足加载。
    """
    r = _conditioning_from_safetensors(os.path.dirname(dit_path))
    if r:
        return r
    tried = []
    for d in _conditioning_dirs():
        pos_path = os.path.join(d, "pos_emb.pt")
        neg_path = os.path.join(d, "neg_emb.pt")
        tried.append(d)
        if not (os.path.isfile(pos_path) and os.path.isfile(neg_path)):
            continue
        try:
            pos = torch.load(pos_path, map_location="cpu", weights_only=True)
            neg = torch.load(neg_path, map_location="cpu", weights_only=True)
            return ({"positive_conditioning": pos, "negative_conditioning": neg},
                    "TE .pt: %s" % d)
        except Exception:
            continue
    raise RuntimeError(
        "H_seedVR2 Loader: GGUF 缺少 conditioning，且模型目录无带 conditioning 的 "
        "safetensors、内置与独立 TE 插件目录均未提供 pos_emb.pt/neg_emb.pt。"
        "已尝试: %s。请把 TE-Speed-SeedVR2 插件放入 custom_nodes，"
        "或在模型目录放一个带 conditioning 的 safetensors。" % (tried or "<无>")
    )


def _inject_conditioning(sd, dit_path=None):
    """GGUF 缺 conditioning buffer 时注入，避免 NaDiT 拿到空 buffer。"""
    if "positive_conditioning" in sd and "negative_conditioning" in sd:
        return sd
    bundle, source = _resolve_conditioning(dit_path or "")
    for key, value in bundle.items():
        if key not in sd:
            sd[key] = value
    print("[H_seedVR2 Loader] conditioning 来源: %s" % source)
    return sd


def _find_gguf_modules():
    """遍历 sys.modules 定位已加载的 ComfyUI-GGUF 子模块。

    ComfyUI-GGUF 的模块名带连字符（ComfyUI-GGUF），在真实 ComfyUI 进程里既不在
    sys.path、sys.modules 的 key 也不是干净的包名，importlib.import_module(
    "ComfyUI-GGUF.ops") 会 ModuleNotFoundError。离线测试因为把 custom_nodes 加进
    sys.path 才碰巧通过——这正是此前只测不报、实机报错的根因。
    改为按 __file__ 路径 + 各模块独有符号识别（KJNodes / qwen3vl_te_patch.py 同款，
    已在实机验证），不依赖模块名，也不依赖 sys.path。
    """
    found = {}
    for m in list(sys.modules.values()):
        if not hasattr(m, "__dict__"):
            continue
        d = m.__dict__
        path = (d.get("__file__") or "").replace("\\", "/")
        if path.endswith("/ops.py") and "GGMLTensor" in d and "GGMLOps" in d:
            found["ops"] = m
        elif path.endswith("/loader.py") and "gguf_clip_loader" in d and "get_orig_shape" in d:
            found["loader"] = m
        elif path.endswith("/nodes.py") and "CLIPLoaderGGUF" in d and "GGUFModelPatcher" in d:
            found["nodes"] = m
        elif path.endswith("/dequant.py") and "dequantize_tensor" in d:
            found["dequant"] = m
    return found


def _gguf_backend():
    """取 ComfyUI-GGUF 的底层组件（优先从已加载模块定位，见 _find_gguf_modules）。

    真实 ComfyUI 启动时已 import ComfyUI-GGUF，sys.modules 里直接有，绝不会按名
    import；这正是本次实机崩溃（按名 import 带连字符包名失败）的修复点。
    """
    mods = _find_gguf_modules()
    if not all(k in mods for k in ("ops", "loader", "nodes")):
        # 当前进程尚未加载 ComfyUI-GGUF（离线测试 / 独立脚本）。此分支在真实 ComfyUI
        # 里走不到；仅当 sys.path 含 custom_nodes 时才能成功，属测试兜底路径。
        for name in ("ComfyUI-GGUF.ops", "ComfyUI-GGUF.loader",
                     "ComfyUI-GGUF.nodes", "ComfyUI-GGUF.dequant"):
            try:
                importlib.import_module(name)
            except Exception:
                pass
        mods = _find_gguf_modules()
    if not all(k in mods for k in ("ops", "loader", "nodes")):
        # 预期位置从本插件相对路径推导，不写死本机盘符（换电脑仍给出正确提示）
        try:
            _custom_nodes = os.path.dirname(os.path.dirname(
                os.path.dirname(os.path.abspath(__file__))))
            _hint = os.path.join(_custom_nodes, "ComfyUI-GGUF")
        except Exception:
            _hint = "custom_nodes/ComfyUI-GGUF"
        raise ImportError(
            "H_seedVR2 Loader 加载 GGUF 需要 ComfyUI-GGUF 插件（提供 "
            "GGMLTensor/GGMLOps），但当前进程未找到它已加载的 ops/loader/nodes 模块。"
            "请确认该插件已安装（预期位置：%s）、在 ComfyUI 启动时无报错，并重启 ComfyUI。" % _hint
        )
    ops_mod, nodes_mod, loader_mod = mods["ops"], mods["nodes"], mods["loader"]
    return (ops_mod.GGMLTensor, ops_mod.GGMLOps,
            nodes_mod.GGUFModelPatcher, loader_mod.get_orig_shape,
            mods.get("dequant"))


def _load_gguf_state_dict(path):
    """精简 GGUF reader：输出与 ComfyUI-GGUF.gguf_sd_loader 同构的 state dict。

    与上游唯一差别：不做 general.architecture 白名单校验。用户的 SeedVR2 GGUF
    arch="seedvr" 不在上游 IMG_ARCH_LIST，直接被拒；但权重 key 与核心 NaDiT
    完全一致，核心 model_detection 能正确识别 3B/7B。
    """
    import gguf
    GGMLTensor, _GGMLOps, _Patcher, get_orig_shape, dequant_mod = _gguf_backend()
    reader = gguf.GGUFReader(path)
    sd = {}
    qtype_dict = {}
    for tensor in reader.tensors:
        name = tensor.name
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message="The given NumPy array is not writable")
            raw = torch.from_numpy(tensor.data)  # mmap，不复制
        shape = get_orig_shape(reader, name)
        if shape is None:
            shape = torch.Size(tuple(int(v) for v in reversed(tensor.shape)))
        if tensor.tensor_type in (gguf.GGMLQuantizationType.F32, gguf.GGMLQuantizationType.F16):
            raw = raw.view(*shape)
        sd[name] = GGMLTensor(raw, tensor_type=tensor.tensor_type, tensor_shape=shape)
        # 1D BF16 反量化为 fp32（上游同款修正）；dequant 模块随后端一并定位，
        # 不再按名 import（带连字符包名在真实进程里同样找不到）
        if len(shape) <= 1 and tensor.tensor_type == gguf.GGMLQuantizationType.BF16:
            if dequant_mod is None:
                raise ImportError("H_seedVR2 Loader: 未找到 ComfyUI-GGUF 的 dequant 模块，无法反量化 BF16 张量")
            sd[name] = dequant_mod.dequantize_tensor(sd[name], dtype=torch.float32)
        tname = getattr(tensor.tensor_type, "name", repr(tensor.tensor_type))
        qtype_dict[tname] = qtype_dict.get(tname, 0) + 1
    # 标记最大量化张量供显存估计（上游同款）
    quantized = {k: v for k, v in sd.items() if getattr(v, "tensor_type", None) not in
                 (None, gguf.GGMLQuantizationType.F32, gguf.GGMLQuantizationType.F16)}
    if quantized:
        max_key = max(quantized, key=lambda k: quantized[k].numel())
        sd[max_key].is_largest_weight = True
    return sd, qtype_dict


class HSeedVR2Loader:
    """加载 SeedVR2 DiT（safetensors / GGUF）与 VAE，输出原生 MODEL + VAE。"""

    @classmethod
    def INPUT_TYPES(cls):
        dit, vae = _list_models()
        return {
            "required": {
                "dit_name": (dit, {"tooltip": "models/SEEDVR2 下的 DiT：safetensors 与 GGUF(Q4_K_M 等) 均可。"}),
                "vae_name": (vae, {"tooltip": "同目录下的 SeedVR2 VAE（16 通道视频 latent）。"}),
            }
        }

    RETURN_TYPES = ("MODEL", "VAE")
    RETURN_NAMES = ("model", "vae")
    FUNCTION = "load"
    CATEGORY = "⚙️ HXD/🦙 Loaders"

    def load(self, dit_name, vae_name):
        dit_path = _resolve(dit_name, "DiT")
        vae_path = _resolve(vae_name, "VAE")
        is_gguf = dit_path.lower().endswith(".gguf")

        if is_gguf:
            sd, qtypes = _load_gguf_state_dict(dit_path)
            _GGMLTensor, GGMLOps, GGUFModelPatcher, _get_shape, _dequant = _gguf_backend()
            _inject_conditioning(sd, dit_path)
            model = comfy.sd.load_diffusion_model_state_dict(
                sd, model_options={"custom_operations": GGMLOps()},
            )
            if model is None:
                raise RuntimeError("H_seedVR2 Loader: 无法识别该 GGUF 的 SeedVR2 架构 %r" % dit_name)
            model = GGUFModelPatcher.clone(model)
            del sd
            print("[H_seedVR2 Loader] GGUF 量化张量: %s" % qtypes)
        else:
            sd = comfy.utils.load_torch_file(dit_path, safe_load=False)
            _inject_conditioning(sd, dit_path)
            model = comfy.sd.load_diffusion_model_state_dict(sd)
            if model is None:
                raise RuntimeError("H_seedVR2 Loader: 无法识别该 safetensors 的 SeedVR2 架构 %r" % dit_name)
            del sd

        vae_sd = comfy.utils.load_torch_file(vae_path, safe_load=True)
        vae = comfy.sd.VAE(vae_sd)
        print("[H_seedVR2 Loader] 已加载 %s + %s" % (dit_name, vae_name))
        return (model, vae)


NODE_CLASS_MAPPINGS = {"HSeedVR2Loader": HSeedVR2Loader}
NODE_DISPLAY_NAME_MAPPINGS = {"HSeedVR2Loader": "H_seedVR2 Loader"}
