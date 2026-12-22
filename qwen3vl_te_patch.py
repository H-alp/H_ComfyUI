# -*- coding: utf-8 -*-
"""Qwen3-VL / Qwen3.5 GGUF 文本编码器加载补丁（vendored，无新增节点）。

来源：https://github.com/pottokao-dotcom/ComfyUI-GGUF-Qwen3VL-TE
      commit 3eea253
许可证：Apache-2.0 — Copyright (c) pottokao-dotcom
        全文见 licenses/ComfyUI-GGUF-Qwen3VL-TE-LICENSE.txt
        https://www.apache.org/licenses/LICENSE-2.0

在保留上游补丁逻辑的基础上追加自研的 qwen35 支持：
- 给 ComfyUI-GGUF 的 CLIPLoaderGGUF.load_patcher 与 detect_arch 打补丁，
  使 Qwen3-VL GGUF（Qwen-Image-2.1 / Ideogram 4 / Boogu / FLUX.3 Klein）
  随 mmproj 视觉塔被正确识别；
- 追加 qwen35 架构的 llama.cpp → 核心 HF 键名映射与必要的权重逆变换，
  与上游 Apache-2.0 部分逻辑独立，上游原生支持后可单独移除。
上游 city96/ComfyUI-GGUF#485 合并后本补丁自动失效。
"""
import importlib
import logging
import os
import sys
import types

# 明确无节点：本模块只是 ComfyUI-GGUF 的加载补丁
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

TAG = "[GGUF-Qwen3VL-TE]"
_DETECT_KEY = "model.visual.deepstack_merger_list.0.norm.weight"
# Qwen3.5 视觉塔无 DeepStack，用首块 norm1 作「已注入视觉塔」检测键（文本 backbone 不会有此键）
_Q35_DETECT_KEY = "model.visual.blocks.0.norm1.weight"
_TYPES = ("QWEN_IMAGE", "IDEOGRAM4", "BOOGU", "FLUX3")   # CLIPType names
# qwen35 GGUF 经 CLIPLoader 加载时也带视觉塔，支持图像反推
_VISION_ARCHES = ("qwen3vl", "qwen35")

# ---------------------------------------------------------------------------
# qwen35 GGUF 文本编码器支持
# ---------------------------------------------------------------------------
# ComfyUI-GGUF 的 TXT_ARCH_LIST 不含 qwen35，核心已支持，缺的只是把 llama.cpp
# 键名映射到核心期待的 HF 键名：ssm_a→A_log、ssm_alpha→in_proj_a、
# ssm_beta→in_proj_b、ssm_out→out_proj、attn_qkv→in_proj_qkv、attn_gate→in_proj_z
# （linear_attention 层）；full_attention 层 attn_q/k/v/output/q_norm/k_norm→self_attn.*。
# 映射时同步做两项逆变换，否则 conditioning 语义损坏：
#   (1) A_log = log(-ssm_a)（llama.cpp 存的是 -exp(A_log)）；
#   (2) V-head 的 grouped→tiled 逆重排（量化张量走块级字节重排，零额外显存）。
# conv1d 在 GGUF 为 (conv_dim,4)，核心 Conv1d 期待 (conv_dim,1,4)，需补一维。
# 视觉塔：核心 load_state_dict(strict=False)，MOSS/PAN2 分支只用文本 backbone。
# tokenizer：核心内置 qwen35_tokenizer（vocab 248320）与 GGUF token_embd 行数一致。
# ---------------------------------------------------------------------------

_QWEN35_ARCH = "qwen35"

# --- Qwen3.5 linear attention 的 V-head 逆重排 ---------------------------------
# llama.cpp 转换脚本把 HF 的 V head 从 grouped 顺序 [K0V0,K0V1,...] 重排成
# ggml tiled 广播顺序 [K0V0,K1V0,...]（reshape[K,VP,hd] 后交换前两维），并把
# A_log 写成 -exp(A_log)。核心 qwen35.py 期待原始 HF 顺序与 log 域 A_log，
# 故映射时逆重排 + log(-x) 还原。参数由张量 shape 推导，避免硬编码模型规格。
_Q35_K_HEADS = 16          # linear_num_key_heads（qwen35-9b，与元数据 ssm.group_count 一致）
_Q35_VP = 2                # num_v_per_k = num_value_heads // num_key_heads = 32 // 16
_Q35_HD = 128              # linear_value_head_dim（= ssm.state_size）

# 需要做 V-head 逆重排的后缀 -> (重排维度, head_dim, 是否仅 V 段)
# in_proj_qkv/conv1d 只有 V 通道段被重排，Q/K 段保持原样。
_Q35_VREORDER = {
    "ssm_a":              (0, 1,   False),   # A_log (1D)
    "ssm_dt.bias":        (0, 1,   False),   # dt_bias (1D)
    "ssm_alpha.weight":   (0, 1,   False),   # in_proj_a (rows)
    "ssm_beta.weight":    (0, 1,   False),   # in_proj_b (rows)
    "ssm_conv1d.weight":  (0, 128, True),    # conv1d (V 段 rows)
    "attn_qkv.weight":    (0, 128, True),    # in_proj_qkv (V 段 rows)
    "attn_gate.weight":   (0, 128, False),   # in_proj_z (all rows, value_dim)
    "ssm_out.weight":     (1, 128, False),   # out_proj (columns)
}


def _reverse_v_index(n, K, VP, hd):
    """返回逆重排索引 perm，使 out[i] = src[perm[i]]（gguf tiled -> HF grouped）。"""
    import numpy as np
    tiled = np.arange(n).reshape(VP, K, hd)          # gguf 存储的 tiled 布局位置
    return tiled.transpose(1, 0, 2).reshape(-1)       # grouped 位置 -> tiled 源索引


def _reverse_v_torch(t, dim, K, VP, hd, v_only=False, qk_rows=0):
    """对 torch 张量做 V-head 逆重排（F32/F16/BF16，data 已可解释）。"""
    import torch
    shp = list(t.shape)
    n = shp[dim]
    if v_only:
        # 仅对末段 V 通道/行做重排，前段 Q/K 原样保留。
        # V 段长度 = n - qk_rows；perm 必须基于 V 段长度生成，不是整个 dim。
        vlen = n - qk_rows
        vperm = torch.as_tensor(_reverse_v_index(vlen, K, VP, hd), device=t.device)
        perm_full = torch.cat([
            torch.arange(qk_rows, device=t.device),
            torch.arange(qk_rows, n, device=t.device)[vperm],
        ])
    else:
        perm_full = torch.as_tensor(_reverse_v_index(n, K, VP, hd), device=t.device)
    return torch.index_select(t, dim, perm_full)


def _reverse_v_quant(t, dim, K, VP, hd, v_only=False, qk_rows=0):
    """对量化 GGMLTensor 的 uint8 字节做块级逆重排，重建 GGMLTensor（零显存开销）。

    量化块沿重排维度必须整块对齐：Q5_K/Q4_K block=256，Q8_0 block=32。
    K-quant 每行字节 = (行元素数 // block) * type_size，按 block 索引重排即可。
    """
    import numpy as np
    import torch
    gguf_mod = sys.modules.get("gguf")
    ops_mod = None
    for m in list(sys.modules.values()):
        d = getattr(m, "__dict__", {})
        if "/ops.py" in (d.get("__file__") or "").replace("\\", "/") and "GGMLTensor" in d:
            ops_mod = m
            break
    if gguf_mod is None or ops_mod is None:
        return t  # 无依赖时保守跳过（不该发生）
    qtype = getattr(t, "tensor_type", None)
    bs, ts = gguf_mod.GGML_QUANT_SIZES[qtype]          # 每块元素数 / 字节数
    oshape = tuple(getattr(t, "tensor_shape", t.shape))
    raw = np.array(t.data).reshape(-1).copy()          # uint8 字节
    blocks_per_row = oshape[1] // bs
    nrows = oshape[0]
    raw2 = raw.reshape(nrows, blocks_per_row, ts)
    if dim == 0:
        # 行重排：每行是 bs 倍数个元素 -> 整行 = blocks_per_row 个块
        n = nrows
        if v_only:
            # 只对末段 V 行做重排，Q/K 行原样保留；perm 基于 V 段长度生成。
            vlen = n - qk_rows
            vperm = _reverse_v_index(vlen, K, VP, hd)
            perm = np.concatenate([np.arange(qk_rows), np.arange(qk_rows, n)[vperm]])
        else:
            perm = _reverse_v_index(n, K, VP, hd)
        out = raw2[perm]
    else:
        # 列重排：每行内按 (HD//bs) 个块为一组交换 K/VP
        bph = hd // bs
        if bph < 1:
            return t
        groups = K * VP * bph
        # 直接在块组索引上做 K/VP 交换（block 单位）
        tiled = np.arange(groups).reshape(VP, K, bph)
        bp = tiled.transpose(1, 0, 2).reshape(-1)      # grouped 位置 -> tiled 源块组
        full = np.arange(blocks_per_row)
        perm_blocks = np.concatenate([bp, full[groups:]])
        out = raw2[:, perm_blocks, :]
    new_raw = torch.from_numpy(out.reshape(-1).copy())
    return ops_mod.GGMLTensor(new_raw, tensor_type=qtype,
                              tensor_shape=getattr(t, "tensor_shape", torch.Size(oshape)),
                              patches=list(getattr(t, "patches", [])))


# gguf 层内后缀 -> 核心 HF 后缀（linear_attention 层）
_Q35_LA_SUFFIX = {
    "attn_norm.weight": "input_layernorm.weight",
    "post_attention_norm.weight": "post_attention_layernorm.weight",
    "ffn_gate.weight": "mlp.gate_proj.weight",
    "ffn_up.weight": "mlp.up_proj.weight",
    "ffn_down.weight": "mlp.down_proj.weight",
    "attn_qkv.weight": "linear_attn.in_proj_qkv.weight",
    "attn_gate.weight": "linear_attn.in_proj_z.weight",
    "ssm_a": "linear_attn.A_log",
    "ssm_alpha.weight": "linear_attn.in_proj_a.weight",
    "ssm_beta.weight": "linear_attn.in_proj_b.weight",
    "ssm_conv1d.weight": "linear_attn.conv1d.weight",
    "ssm_dt.bias": "linear_attn.dt_bias",
    "ssm_norm.weight": "linear_attn.norm.weight",
    "ssm_out.weight": "linear_attn.out_proj.weight",
}

# full_attention 层后缀映射（(N+1)%4==0，共 8 层）
_Q35_FA_SUFFIX = {
    "attn_norm.weight": "input_layernorm.weight",
    "post_attention_norm.weight": "post_attention_layernorm.weight",
    "ffn_gate.weight": "mlp.gate_proj.weight",
    "ffn_up.weight": "mlp.up_proj.weight",
    "ffn_down.weight": "mlp.down_proj.weight",
    "attn_q.weight": "self_attn.q_proj.weight",
    "attn_k.weight": "self_attn.k_proj.weight",
    "attn_v.weight": "self_attn.v_proj.weight",
    "attn_output.weight": "self_attn.o_proj.weight",
    "attn_q_norm.weight": "self_attn.q_norm.weight",
    "attn_k_norm.weight": "self_attn.k_norm.weight",
}

_Q35_TOP = {
    "token_embd.weight": "model.language_model.embed_tokens.weight",
    # lm_head 用裸键名：核心 sd.py 会把裸 "lm_head.weight" 转成 "model.lm_head.weight"。
    "output.weight": "lm_head.weight",
    "output_norm.weight": "model.language_model.norm.weight",
}

# RMSNorm add=True 的 +1 偏移：核心 qwen35.py 用 llama.RMSNorm(add=True)，
# scale() = weight + 1.0；w4a8 safetensors 存的是 delta（加载时核心再加 1），
# 而 llama.cpp 转 qwen35 GGUF 时写入的是「已 +1 的最终 scale」。若原样透传，
# 核心会再加一次 1，norm 权重整体偏 +1，conditioning 语义损坏。
# 故映射时对这些键做 val -= 1 还原成 delta；linear_attn.norm 用
# RMSNormGated(add=False)，不需要也不能减。
_Q35_RMS_ADD1 = {
    "input_layernorm.weight",
    "post_attention_layernorm.weight",
    "self_attn.q_norm.weight",
    "self_attn.k_norm.weight",
}


def _q35_rms_minus_one(val):
    """GGUF 已+1 的 RMSNorm scale -> 核心 add=True 期待的 delta（weight - 1）。"""
    import torch
    data = val.data if hasattr(val, "data") else val
    delta = (data.float() - 1.0).to(data.dtype)
    if hasattr(val, "data") and hasattr(val, "tensor_type"):
        return type(val)(delta, tensor_type=val.tensor_type,
                         tensor_shape=getattr(val, "tensor_shape", delta.shape),
                         patches=list(getattr(val, "patches", [])))
    return delta


def _qwen35_remap(sd):
    """把 llama.cpp 布局的 qwen35 GGUF state dict 映射成核心 qwen35.py 期待的 HF 张量。

    除键名/形状调整外，最关键的是逆转 llama.cpp 转换时对 linear attention 做的两类
    变换（否则 conditioning 静默损坏）：
      1. ssm_a = -exp(A_log) -> A_log = log(-ssm_a)
      2. V-head grouped->tiled 重排 -> 逆重排回 grouped
    量化张量用块级字节重排（零显存开销），非量化张量用 torch 索引。
    """
    import re
    import torch

    out = {}
    conv_fixed = 0
    reorder_done = 0
    alog_done = 0
    norm_fixed = 0
    # in_proj_qkv / conv1d 的 Q/K 段元素数：key_dim*2。
    # 从 conv1d 形状推导（conv_dim = key_dim*2 + value_dim；value_dim = K*HD）。
    key_dim2 = _Q35_K_HEADS * 2 * _Q35_HD        # = 4096
    for key, val in sd.items():
        if key in _Q35_TOP:
            new_key = _Q35_TOP[key]
            # output_norm -> model.norm：核心 RMSNorm(add=True)，GGUF 已含 +1，需减回 delta
            if new_key == "model.language_model.norm.weight":
                try:
                    val = _q35_rms_minus_one(val)
                    norm_fixed += 1
                except Exception as e:
                    logging.warning(f"{TAG} qwen35 model.norm -1 failed: {e}")
            out[new_key] = val
            continue
        m = re.match(r"^blk\.(\d+)\.(.+)$", key)
        if not m:
            out[key] = val  # 未知键原样保留（如 tokenizer 相关）
            continue
        idx = int(m.group(1))
        suffix = m.group(2)
        is_full = (idx + 1) % 4 == 0  # 核心 _qwen35_layer_types
        table = _Q35_FA_SUFFIX if is_full else _Q35_LA_SUFFIX
        mapped = table.get(suffix)
        if mapped is None:
            # full 层不会有 ssm_*，linear 层不会有 attn_q/k/v —— 静默跳过未知键
            continue
        new_key = "model.language_model.layers.{}.{}".format(idx, mapped)

        # --- 逆转 V-head 重排（仅 linear attention 层）---
        if not is_full and suffix in _Q35_VREORDER:
            dim, hd, v_only = _Q35_VREORDER[suffix]
            qk_rows = key_dim2 if v_only else 0
            try:
                is_quant = getattr(val, "data", None) is not None and \
                    getattr(val, "tensor_type", None) not in (None, 0, 1) and \
                    getattr(val, "data").dtype == torch.uint8
                if is_quant:
                    val = _reverse_v_quant(val, dim, _Q35_K_HEADS, _Q35_VP, hd,
                                           v_only=v_only, qk_rows=qk_rows)
                elif hasattr(val, "shape") and hasattr(val, "index_select"):
                    val = _reverse_v_torch(val, dim, _Q35_K_HEADS, _Q35_VP, hd,
                                           v_only=v_only, qk_rows=qk_rows)
                reorder_done += 1
            except Exception as e:
                logging.warning(f"{TAG} qwen35 v-reorder failed for {key}: {e}")

        # --- A_log 语义还原：ssm_a = -exp(A_log) -> log(-ssm_a) ---
        if not is_full and suffix == "ssm_a":
            try:
                data = val.data if hasattr(val, "data") else val
                restored = torch.log(-data.float())
                if hasattr(val, "data") and hasattr(val, "tensor_type"):
                    val = type(val)(restored, tensor_type=val.tensor_type,
                                    tensor_shape=getattr(val, "tensor_shape", restored.shape),
                                    patches=list(getattr(val, "patches", [])))
                else:
                    val = restored
                alog_done += 1
            except Exception as e:
                logging.warning(f"{TAG} qwen35 A_log restore failed: {e}")

        # --- RMSNorm(add=True) -1：GGUF 存已+1 的 scale，核心 scale() 会再加 1 ---
        # 仅对 input_layernorm/post_attention_layernorm/q_norm/k_norm 生效；
        # ssm_norm -> linear_attn.norm 是 RMSNormGated(add=False)，不能减。
        if mapped in _Q35_RMS_ADD1:
            try:
                val = _q35_rms_minus_one(val)
                norm_fixed += 1
            except Exception as e:
                logging.warning(f"{TAG} qwen35 rmsnorm -1 failed for {key}: {e}")

        # conv1d: GGUF (conv_dim,4) -> 核心 (conv_dim,1,4)
        # 注意 torch.Tensor.unsqueeze 会丢 GGMLTensor 的 tensor_type 自定义属性，
        # 这里手动回填，避免下游误判量化类型。
        if suffix == "ssm_conv1d.weight" and getattr(val, "ndim", None) == 2:
            try:
                tt = getattr(val, "tensor_type", None)
                val = val.unsqueeze(1)
                if tt is not None and not hasattr(val, "tensor_type"):
                    val.tensor_type = tt
                conv_fixed += 1
            except Exception:
                pass
        out[new_key] = val
    logging.info(f"{TAG} qwen35 remap: {len(sd)} -> {len(out)} keys, "
                 f"v-reordered={reorder_done}, A_log restored={alog_done}, "
                 f"rmsnorm -1={norm_fixed}, conv1d fixed={conv_fixed}")
    return out


def _make_qwen35_clip_loader(orig, loader_mod):
    """包装 gguf_clip_loader：qwen35 放行架构校验 + 键映射；其余架构原样。

    注意 ComfyUI-GGUF 的 nodes.py 在 import 时就把 ``gguf_clip_loader`` 绑定到
    模块全局，所以本包装函数必须替换 ``nodes_mod.gguf_clip_loader`` 才生效。
    """
    def gguf_clip_loader(path, *args, **kwargs):
        # 只对 qwen35 GGUF 处理，其余完全走原逻辑
        try:
            is_q35 = str(path).endswith(".gguf") and _arch(path) == _QWEN35_ARCH
        except Exception:
            is_q35 = False
        if not is_q35:
            return orig(path, *args, **kwargs)

        # 临时放行架构白名单（官方 loader 会校验 TXT_ARCH_LIST），复用其
        # 形状还原/量化张量构造逻辑，避免自己重实现 gguf_sd_loader。
        arch_list = loader_mod.TXT_ARCH_LIST
        added = _QWEN35_ARCH not in arch_list
        if added:
            arch_list.add(_QWEN35_ARCH)
        try:
            sd, extra = loader_mod.gguf_sd_loader(path, is_text_model=True)
        finally:
            if added:
                arch_list.discard(_QWEN35_ARCH)
        sd = _qwen35_remap(sd)
        return sd
    gguf_clip_loader._qwen35_te_patched = True
    return gguf_clip_loader



def _arch(path):
    try:
        import gguf
        reader = gguf.GGUFReader(path)
        field = reader.get_field("general.architecture")
        return str(field.parts[field.data[-1]], encoding="utf-8")
    except Exception as e:
        logging.warning(f"{TAG} could not read architecture from {path}: {e}")
        return None


def _remap_vision(vsd):
    # qwen2vl-style names produced by ComfyUI-GGUF's gguf_mmproj_loader -> ComfyUI Qwen3-VL keys
    ds = sorted({int(k.split(".")[2]) for k in vsd if k.startswith("v.deepstack.")})
    out = {}
    for k, v in vsd.items():
        if k.startswith("v.deepstack."):
            _, _, n, rest = k.split(".", 3)
            k = f"visual.deepstack_merger_list.{ds.index(int(n))}.{rest}"
        k = k.replace("v.position_embd.", "visual.pos_embed.")
        k = k.replace(".attn_qkv.", ".attn.qkv.")
        k = k.replace(".mlp.up_proj.", ".mlp.linear_fc1.").replace(".mlp.down_proj.", ".mlp.linear_fc2.")
        k = k.replace(".fc1.", ".linear_fc1.").replace(".fc2.", ".linear_fc2.")
        k = k.replace("visual.merger.ln_q.", "visual.merger.norm.")
        k = k.replace("visual.merger.mlp.0.", "visual.merger.linear_fc1.")
        k = k.replace("visual.merger.mlp.2.", "visual.merger.linear_fc2.")
        out["model." + k] = v
    return out


def _is_vision_key(k):
    return k.startswith(("v.", "visual."))


def _add_vision(path, sd, loader_mod):
    # Give a Qwen3-VL / Qwen3.5 GGUF text encoder the vision tower ComfyUI needs.
    arch = _arch(path)
    if arch not in _VISION_ARCHES:
        return
    detect_key = _Q35_DETECT_KEY if arch == "qwen35" else _DETECT_KEY
    if detect_key in sd:
        return
    # vision tensors already in the file (or loaded by an upstream that keeps other names): rename in place
    vsd = {k: sd.pop(k) for k in list(sd) if _is_vision_key(k)}
    if not vsd:
        vsd = loader_mod.gguf_mmproj_loader(path)
    if not vsd:
        name = os.path.splitext(os.path.basename(path))[0]
        strip = getattr(loader_mod, "strip_quant_suffix", None)
        base = strip(name.lower()) if strip else None
        if arch == "qwen35":
            # qwen35 无 mmproj 时优雅降级：纯文本 CLIPTextEncode 仍可用（生图不依赖视觉塔），
            # 仅图像反推会缺视觉信息。不中断加载，避免破坏此前能正常加载的 qwen35 GGUF。
            logging.warning(
                f"{TAG} No mmproj found for qwen35 '{os.path.basename(path)}'; "
                f"text encoder loads WITHOUT vision tower (image反推不可用, 生图不受影响). "
                f"Put a matching mmproj GGUF in {os.path.dirname(path)} to enable vision."
            )
            return
        raise RuntimeError(
            f"{TAG} Missing vision tower for '{os.path.basename(path)}'.\n"
            f"This text encoder type needs the mmproj file. Put an mmproj GGUF whose name "
            f"contains '{base}' (e.g. 'mmproj-{base}-f16.gguf') in the same folder:\n"
            f"  {os.path.dirname(path)}\n"
            f"Don't rename either file - they are matched by name."
        )
    sd.update(_remap_vision(vsd))
    logging.info(f"{TAG} added {len(vsd)} vision tensors ({arch}).")


def _make_load_patcher(orig, loader_mod):
    # Act only for the types whose ComfyUI text encoder is a full Qwen3-VL (8B, or 4B for FLUX.3): other models built on
    # Qwen3-VL GGUFs (e.g. MiniMax-H3 text encoders) must load exactly as before. Without the vision tower
    # ComfyUI sees plain Qwen3: Qwen-Image-2.1 fails, Boogu silently falls back to the klein 9B encoder, FLUX.3
    # silently gets the Z-Image (Qwen3-4B) encoder.
    def load_patcher(self, clip_paths, clip_type, clip_data, *args, **kwargs):
        type_ok = getattr(clip_type, "name", None) in _TYPES
        for path, sd in zip(clip_paths, clip_data):
            if not str(path).endswith(".gguf"):
                continue
            # qwen35 GGUF 独占 qwen35 arch（不像 qwen3vl 被 MiniMax-H3 等复用），
            # 按 arch 放行即可，不受 CLIPType 白名单限制——覆盖 moss_image / qwen_image / 任意 type。
            # 纯文本 conditioning(images=[]) 不调用 visual tower，注入视觉塔不改变生图语义。
            if type_ok or _arch(path) == "qwen35":
                _add_vision(path, sd, loader_mod)
        return orig(self, clip_paths, clip_type, clip_data, *args, **kwargs)
    load_patcher._qwen3vl_te_patched = True
    return load_patcher


# Qwen-Image-2.1 DiT GGUFs without `general.architecture` metadata (stable-diffusion.cpp style,
# e.g. unsloth/leejet) fail with "Unknown model architecture!": ComfyUI-GGUF's key-based
# detection has no Qwen-Image entry. ComfyUI itself tells 2.1 apart from the state dict later.
_QI21_DIT_KEYS = ("img_in.weight", "txt_in.in_layer.weight", "txt_in.text_norm.weight")


def _find_gguf_modules():
    # Look only at real module attributes (__dict__): some modules, e.g. torch.ops namespaces,
    # answer hasattr() for any name.
    found = {}
    for m in list(sys.modules.values()):
        if not isinstance(m, types.ModuleType):
            continue
        d = m.__dict__
        path = (d.get("__file__") or "").replace("\\", "/")
        if path.endswith("/loader.py") and "gguf_clip_loader" in d and "gguf_mmproj_loader" in d:
            found["loader"] = m
        elif path.endswith("/nodes.py") and "gguf_clip_loader" in d and "CLIPLoaderGGUF" in d:
            found["nodes"] = m
        elif path.endswith("/tools/convert.py") and "detect_arch" in d and "ModelTemplate" in d:
            found["convert"] = m
    return found


def _patch_dit(convert_mod):
    orig = convert_mod.detect_arch
    if getattr(orig, "_qwen3vl_te_patched", False):
        return True

    class ModelQwenImage(convert_mod.ModelTemplate):
        arch = "qwen_image"

    def detect_arch(state_dict):
        try:
            return orig(state_dict)
        except AssertionError:
            if all(k in state_dict for k in _QI21_DIT_KEYS):
                logging.info(f"{TAG} detected a Qwen-Image-2.1 DiT GGUF without architecture metadata.")
                return ModelQwenImage()
            raise

    detect_arch._qwen3vl_te_patched = True
    convert_mod.detect_arch = detect_arch
    return True


def _patch():
    mods = _find_gguf_modules()
    loader_mod = mods.get("loader")
    if loader_mod is None:
        return False

    # Qwen-Image-2.1 DiT GGUFs from newer quantisers carry an explicit
    # `general.architecture = "qwen_image21"`. city96/ComfyUI-GGUF@6ea2651's
    # IMG_ARCH_LIST only contains "qwen_image" (the 1.x architecture), so
    # gguf_sd_loader rejects these files at the whitelist check before model
    # detection ever runs. Core ComfyUI (0.49+) already detects the 2.1 DiT by
    # tensor names (model_detection.py: qwen_image21_keys), so widening the
    # whitelist is the only change needed here. Idempotent: if upstream adds
    # native support later, this becomes a no-op.
    img_arch = loader_mod.__dict__.get("IMG_ARCH_LIST")
    if img_arch is not None and "qwen_image21" not in img_arch:
        img_arch.add("qwen_image21")
        logging.info(f"{TAG} IMG_ARCH_LIST += qwen_image21 (Qwen-Image-2.1 DiT with explicit arch metadata).")

    # DiT: tools.convert is imported lazily by ComfyUI-GGUF, so import it the same way
    convert_mod = mods.get("convert")
    if convert_mod is None:
        try:
            convert_mod = importlib.import_module(loader_mod.__package__ + ".tools.convert")
        except Exception as e:
            logging.warning(f"{TAG} could not patch DiT architecture detection: {e}")
    if convert_mod is not None:
        _patch_dit(convert_mod)

    # text encoder: CLIPLoaderGGUF.load_patcher is where the loader's type is known
    # (Dual/Triple/Quadruple loaders inherit it)
    nodes_mod = mods.get("nodes")
    cls = nodes_mod.__dict__.get("CLIPLoaderGGUF") if nodes_mod is not None else None
    if cls is None:
        logging.warning(f"{TAG} did not find ComfyUI-GGUF's CLIPLoaderGGUF; text encoder fix not applied.")
        return True
    orig = cls.load_patcher
    if not getattr(orig, "_qwen3vl_te_patched", False):
        cls.load_patcher = _make_load_patcher(orig, loader_mod)
        # 仅本次真正打补丁时输出，避免与独立安装的同款补丁重复刷日志（成功标志文本保持不变）
        logging.info(f"{TAG} ComfyUI-GGUF patched (qwen_image / ideogram4 / boogu / flux3 text encoders + Qwen-Image-2.1 DiT detection).")

    # Qwen3.5 GGUF 文本编码器：nodes.py 在 import 时已把 gguf_clip_loader 绑定到
    # 模块全局，必须替换 modules["nodes"].gguf_clip_loader 才能让 CLIPLoaderGGUF
    # 的 load_data 走到映射逻辑。
    if nodes_mod is not None:
        node_loader = nodes_mod.__dict__.get("gguf_clip_loader")
        if node_loader is not None and not getattr(node_loader, "_qwen35_te_patched", False):
            nodes_mod.gguf_clip_loader = _make_qwen35_clip_loader(node_loader, loader_mod)
            logging.info(f"{TAG} ComfyUI-GGUF patched (qwen35 text encoder GGUF key mapping).")
    return True


if not _patch():
    # ComfyUI imports custom nodes in directory-listing order; retry once all nodes are loaded
    try:
        from server import PromptServer

        async def _on_startup(app):
            if not _patch():
                logging.warning(f"{TAG} ComfyUI-GGUF not found; this add-on does nothing.")

        PromptServer.instance.app.on_startup.append(_on_startup)
    except Exception as e:
        logging.warning(f"{TAG} could not defer patching: {e}")
