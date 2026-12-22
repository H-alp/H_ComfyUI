# -*- coding: utf-8 -*-
"""模型预览覆盖 + 逐帧 IMAGE 出口 —— 移植自 ComfyUI-KJNodes。

GPL-3.0 衍生作品 · 源仓库 https://github.com/kijai/ComfyUI-KJNodes
Copyright (C) kijai / ComfyUI-KJNodes contributors。许可证全文见
licenses/ComfyUI-KJNodes-LICENSE.txt。

相对源实现的改动：
  1. V3 io.ComfyNode -> V1 schema（本插件统一 V1 映射）；用 hidden
     unique_id 定位节点画板（源用 V3 hidden.dynprompt 处理子图显示 ID）；
  2. 注册名 ModelPreviewOverrideKJ/GetPreviewOverrideFramesKJ ->
     ModelPreviewOverride⚙️ HXD/GetPreviewOverrideFramesHXD，显示名加 (HXD)，
     菜单 KJNodes/sampling -> ⚙️ HXD/🖼️ Image（源插件仍在加载，避免键冲突）；
  3. WS 事件 hxd_preview_override -> hxd_preview_override、wrapper key 同步改，
     前端 CSS 类 kj-pov-* -> hxd-pov-*、扩展名/属性名同步改——KJNodes 仍装在本机，
     不隔离会两套插件互相串台；
  4. tiny_vae.py -> hxd_tiny_vae.py（相对导入随注册名改）；
  5. 核心抓帧/解码/抑制默认预览逻辑逐字保留，仅换日志命名空间。
"""
import base64
import fractions
import io as pyio
import logging
import queue
import threading
import time

import numpy as np
import torch

import comfy.model_base
import comfy.model_management
import comfy.utils
import comfy.patcher_extension
try:
    import comfy.model_prefetch
except Exception:
    comfy.model_prefetch = None
import folder_paths
import latent_preview
try:
    from comfy_api.latest import io  # 仅源 V3 类残留引用兼容；本文件已全改 V1
except ImportError:
    io = None
from PIL import Image, ImageOps

from .any_exists import ANY
from .hxd_tiny_vae import load_tiny_vae_decoder

try:
    from .hxd_preview_ltx import WrappedPreviewer as _LTXWrappedPreviewer, get_ltx_rgb_factors as _ltx_rgb_factors
except Exception as e:
    logging.warning(f"[HXD PreviewOverride] LTX preview helpers unavailable ({e}); LTX previews disabled.")
    _LTXWrappedPreviewer = None
    _ltx_rgb_factors = None


try:
    from server import PromptServer
except ImportError:
    PromptServer = None

def _suppressed_preview_image(self_, preview_format, x0):
    return None


class _AsyncPreviewEncoder:
    """Off-thread encoder. Bounded FIFO drops-on-full so the sampler never blocks on us."""

    _STOP = object()

    def __init__(self, max_in_flight=2):
        self.q = queue.Queue(maxsize=max_in_flight)
        self.thread = threading.Thread(target=self._run, name="hxd_preview_encoder", daemon=True)
        self.thread.start()

    def submit(self, fn):
        try:
            self.q.put_nowait(fn)
            return True
        except queue.Full:
            return False

    def _run(self):
        while True:
            item = self.q.get()
            if item is self._STOP:
                return
            try:
                item()
            except Exception:
                logging.exception("[HXD Preview Override] async encoder error")

    def shutdown(self, drain_timeout=5.0):
        try:
            self.q.put(self._STOP, timeout=drain_timeout)
        except queue.Full:
            pass
        self.thread.join(timeout=drain_timeout)


def _get_core_previewer(load_device, latent_format):
    # Walk past custom-node hooks on get_previewer to reach the unwrapped core function.
    fn = latent_preview.get_previewer
    seen = set()
    while hasattr(fn, "__wrapped__") and id(fn) not in seen:
        seen.add(id(fn))
        fn = fn.__wrapped__
    return fn(load_device, latent_format)


def _decode_video_frames_l2rgb(x0, latent_format, max_frames, stride=1):
    # Bulk-blocking GPU→CPU copy (not per-frame non_blocking) avoids torn frames at high res.
    if x0.ndim != 5:
        return []
    rgb_factors = getattr(latent_format, "latent_rgb_factors", None)
    if rgb_factors is None:
        return []
    try:
        reshape = getattr(latent_format, "latent_rgb_factors_reshape", None)
        if reshape is not None:
            x0 = reshape(x0)
        bias = getattr(latent_format, "latent_rgb_factors_bias", None)
        factors = torch.tensor(rgb_factors, device=x0.device, dtype=x0.dtype).transpose(0, 1)
        bias_t = torch.tensor(bias, device=x0.device, dtype=x0.dtype) if bias is not None else None
        x = x0[0]
        if stride > 1:
            x = x[:, ::stride]
        t_total = x.shape[1]
        if max_frames > 0 and max_frames < t_total:
            indices = np.linspace(0, t_total - 1, max_frames).round().astype(int).tolist()
            x = x[:, indices]
        x = x.movedim(0, -1)
        rgb = torch.nn.functional.linear(x, factors, bias=bias_t)
        rgb.add_(1.0).mul_(127.5).clamp_(0, 255)
        rgb_cpu = rgb.to(torch.uint8).cpu().numpy()
        return [Image.fromarray(rgb_cpu[i]) for i in range(rgb_cpu.shape[0])]
    except Exception:
        return []


def _probe_codec(name):
    try:
        import av  # noqa
        av.Codec(name, "w")
        return True
    except Exception:
        return False

# --disable-api-nodes installs a CSP with no media-src
def _csp_blocks_video():
    try:
        from comfy.cli_args import args as _args
        return bool(getattr(_args, "disable_api_nodes", False))
    except Exception:
        return False

# CPU x264 first: at ultrafast it encodes a preview clip in ~0.1s and needs no CUDA context, while
# NVENC's ffmpeg wrapper time-slices against the saturated sampling context and takes seconds per step.
# The candidates are (codec, options, min_w, min_h); NVENC rejects sub-145x49 inputs at avcodec_open2.
_MP4_CANDIDATES = [c for c in (
    ("libx264", {"preset": "ultrafast", "tune": "zerolatency", "crf": "28"}, 2, 2),
    ("h264_nvenc", {"preset": "p1", "rc": "vbr", "cq": "23"}, 145, 49),
    ("h264_nvenc", {"preset": "p1"}, 145, 49),
) if _probe_codec(c[0])]
_HAS_MP4 = bool(_MP4_CANDIDATES)
_MP4_AVAILABLE = _HAS_MP4 and not _csp_blocks_video()
if _HAS_MP4 and not _MP4_AVAILABLE:
    logging.info("[HXD PreviewOverride] --disable-api-nodes blocks blob: video, using WebP for animated previews.")

_mp4_warned = False


def _encode_mp4(frames, fps, max_res, audio=None):
    # Fragmented MP4 so the browser can decode mid-download. Returns (None, 0, 0) when every
    # candidate fails (including too-small frames), so caller falls through to WebP.
    # audio: optional ([2, L] float32 in [-1, 1], sample_rate) muxed as an AAC track; fps may be a
    # Fraction so the clip's duration matches the audio
    global _mp4_warned
    if not frames:
        return None, 0, 0
    try:
        import av
    except Exception:
        return None, 0, 0
    # arrays arrive already at the preview size from _frames_to_arrays and go straight into the
    # encoder plane; PIL frames from the other previewers are resized here
    pil_frames = []
    for f in frames:
        if isinstance(f, np.ndarray):
            pil_frames.append(f)
            continue
        pf = f if f.mode == "RGB" else f.convert("RGB")
        if max_res and max_res > 0 and (pf.width > max_res or pf.height > max_res):
            pf = ImageOps.contain(pf, (max_res, max_res), Image.LANCZOS)
        pil_frames.append(pf)
    # yuv420p requires even dimensions.
    f0 = pil_frames[0]
    w0, h0 = (f0.shape[1], f0.shape[0]) if isinstance(f0, np.ndarray) else (f0.width, f0.height)
    out_w, out_h = w0 & ~1, h0 & ~1
    if (out_w, out_h) != (w0, h0):
        pil_frames = [pf[:out_h, :out_w] if isinstance(pf, np.ndarray) else pf.resize((out_w, out_h), Image.LANCZOS)
                      for pf in pil_frames]
    last_err = None
    for codec, opts, min_w, min_h in _MP4_CANDIDATES:
        if out_w < min_w or out_h < min_h:
            continue
        buf = pyio.BytesIO()
        try:
            container = av.open(
                buf, mode="w", format="mp4",
                options={"movflags": "frag_keyframe+empty_moov+default_base_moof"},
            )
            rate = fps if isinstance(fps, fractions.Fraction) else int(max(1, fps))
            stream = container.add_stream(codec, rate=rate)
            stream.width = out_w
            stream.height = out_h
            stream.pix_fmt = "yuv420p"
            stream.options = opts
            # every stream must exist before the first mux writes the header
            astream = container.add_stream("aac", rate=int(audio[1]), layout="stereo") if audio is not None else None
            for pf in pil_frames:
                vf = av.VideoFrame.from_ndarray(np.ascontiguousarray(pf), format="rgb24") if isinstance(pf, np.ndarray) \
                    else av.VideoFrame.from_image(pf)
                for pkt in stream.encode(vf):
                    container.mux(pkt)
            for pkt in stream.encode():
                container.mux(pkt)
            if astream is not None:
                _mux_aac(container, av, astream, audio[0], audio[1])
            container.close()
            return base64.b64encode(buf.getvalue()).decode("ascii"), out_w, out_h
        except Exception as e:
            last_err = e
            continue
    if not _mp4_warned and last_err is not None:
        _mp4_warned = True
        logging.warning(f"[HXD PreviewOverride] MP4 encode failed, using WebP fallback: {last_err}")
    return None, 0, 0


def _mux_aac(container, av, astream, wave, sample_rate):
    # wave [2, L] float32 in [-1, 1]; mirrors core's VideoFromComponents.save_to: one whole-clip
    # frame at pts 0, the codec's own FIFO does the AAC framing
    frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(wave, dtype=np.float32), format="fltp", layout="stereo")
    frame.sample_rate = int(sample_rate)
    frame.pts = 0
    container.mux(astream.encode(frame))
    container.mux(astream.encode(None))


def _encode_animated_webp(frames, fps, quality, max_res):
    if not frames:
        return None, 0, 0
    pil_frames = []
    for f in frames:
        pf = _as_pil(f)
        if pf.mode != "RGB":
            pf = pf.convert("RGB")
        if max_res and max_res > 0 and (pf.width > max_res or pf.height > max_res):
            pf = ImageOps.contain(pf, (max_res, max_res), Image.LANCZOS)
        pil_frames.append(pf)
    duration_ms = max(1, int(round(1000 / max(1, fps))))
    buf = pyio.BytesIO()
    try:
        pil_frames[0].save(
            buf,
            format="WEBP",
            save_all=True,
            append_images=pil_frames[1:],
            duration=duration_ms,
            loop=0,
            quality=quality,
            method=4,
        )
    except Exception as e:
        logging.warning(f"Animated WebP encode failed: {e}")
        return None, 0, 0
    return base64.b64encode(buf.getvalue()).decode("ascii"), pil_frames[0].width, pil_frames[0].height


def _interp_db_curve(t, xs, ys):
    # Mirrors sampler_nodes._interp_curve.
    if t <= xs[0]:
        return ys[0]
    if t >= xs[-1]:
        return ys[-1]
    for i in range(len(xs) - 1):
        if xs[i] <= t <= xs[i + 1]:
            span = xs[i + 1] - xs[i]
            if span <= 0:
                return ys[i]
            f = (t - xs[i]) / span
            return ys[i] + f * (ys[i + 1] - ys[i])
    return 0.0


def _detect_detail_boost_curve(sampler, model_patcher, sigmas_list):
    # Amount is already baked into ys by the editor, so peak ys == user-set amount.
    try:
        extra = getattr(sampler, "extra_options", None) or {}
        xs = extra.get("db_curve_xs")
        ys = extra.get("db_curve_ys")
        if "db_wrapped_sampler" not in extra or not xs or not ys or len(xs) != len(ys) or len(xs) < 2:
            return None
        ms = model_patcher.get_model_object("model_sampling")
        start_sigma = float(ms.percent_to_sigma(extra.get("db_start_percent", 0.0)))
        end_sigma = float(ms.percent_to_sigma(extra.get("db_end_percent", 1.0)))
        # None outside the gate so JS can distinguish "inactive" from "active with value 0".
        out = []
        for s in sigmas_list:
            sig = float(s)
            if sig <= 0 or start_sigma <= end_sigma or sig >= start_sigma or sig <= end_sigma:
                out.append(None)
                continue
            t = (start_sigma - sig) / (start_sigma - end_sigma)
            out.append(_interp_db_curve(t, xs, ys))
        return out
    except Exception as e:
        logging.warning(f"[HXD PreviewOverride] DB curve detection failed: {e}")
        return None


def _ltx_decode_to_pil(ltx_previewer, x0_5d, max_frames=None, stride=1):
    # Pre-shape (B, C, T, H, W) → (B*T, C, H, W); WrappedPreviewer adds the sequence-batch dim.
    if ltx_previewer is None or x0_5d.ndim != 5:
        return []
    if stride > 1:
        x0_5d = x0_5d[:, :, ::stride]
    x_moved = x0_5d.movedim(2, 1)  # (B, T, C, H, W) — must take shape AFTER movedim
    x_in = x_moved.reshape((-1,) + x_moved.shape[-3:])
    rgb = ltx_previewer.decode_latent_to_preview(x_in)
    if rgb is None:
        return []
    if rgb.ndim == 3:
        rgb = rgb.unsqueeze(0)
    if rgb.ndim != 4:
        return []
    t_total = rgb.shape[0]
    if max_frames is not None and 0 < max_frames < t_total:
        indices = np.linspace(0, t_total - 1, max_frames).round().astype(int).tolist()
        rgb = rgb[indices]
    u8 = (rgb * 255).clamp(0, 255).to(torch.uint8).cpu().numpy()
    return [Image.fromarray(u8[i]) for i in range(u8.shape[0])]


def _ltx_full_vae_decode_to_pil(vae, x0_5d, max_frames=None, stride=1):
    # vae.decode handles device + tiling. Slow vs TAEHV but full quality. Output shape
    # varies by VAE; we accept (B, T, H, W, C) or (T, H, W, C) and normalize.
    if vae is None or x0_5d.ndim != 5:
        return []
    if stride > 1:
        x0_5d = x0_5d[:, :, ::stride]
    try:
        images = vae.decode(x0_5d)
    except Exception as e:
        logging.warning(f"[HXD PreviewOverride] LTX VAE decode failed: {e}")
        return []
    if images.ndim == 5:
        images = images[0]
    if images.ndim != 4:
        return []
    t_total = images.shape[0]
    if max_frames is not None and 0 < max_frames < t_total:
        indices = np.linspace(0, t_total - 1, max_frames).round().astype(int).tolist()
        images = images[indices]
    u8 = (images.float() * 255).clamp(0, 255).to(torch.uint8).cpu().numpy()
    return [Image.fromarray(u8[i]) for i in range(u8.shape[0])]


def _frame_to_pil(frame):
    # [3, H, W] on any device, float in [0, 1] or uint8. Copies before the in-place math so a view into
    # a shared batch is never scaled twice; fp16 elementwise on the CPU is slow, so it goes through fp32
    if frame.dtype != torch.uint8:
        frame = frame.to(torch.float32, copy=True).clamp_(0, 1).mul_(255).to(torch.uint8)
    return Image.fromarray(frame.movedim(0, -1).contiguous().cpu().numpy())


def _contain_size(w, h, max_res):
    # ImageOps.contain sizing, rounded down to even so the yuv420p encode never needs a second resize;
    # frames that already fit stay at native size
    if not max_res or max_res <= 0 or (w <= max_res and h <= max_res):
        return w, h
    if w >= h:
        tw, th = max_res, round(h / w * max_res)
    else:
        tw, th = round(w / h * max_res), max_res
    return max(2, tw & ~1), max(2, th & ~1)


def _frames_to_arrays(frames, max_res, budget_bytes=256 << 20):
    # [T, 3, H, W] on the CPU -> [H, W, 3] uint8 arrays at the preview size. One antialiased tensor
    # resize per chunk replaces a LANCZOS pass per frame in PIL, which dominated the preview latency
    # on long clips; the chunk follows a byte budget so peak RAM stays flat across resolutions
    h, w = frames.shape[-2:]
    tw, th = _contain_size(w, h, max_res)
    resize = (tw, th) != (w, h)
    chunk = max(1, budget_bytes // (3 * h * w * 4))
    out = []
    for i in range(0, frames.shape[0], chunk):
        x = frames[i:i + chunk]
        if x.dtype != torch.uint8 or resize:
            # copy: the batch may be an inference tensor from the sampler thread, in-place would raise
            x = x.to(torch.float32, copy=True)
            if frames.dtype == torch.uint8:
                x.div_(255)
            if resize:
                x = torch.nn.functional.interpolate(x, size=(th, tw), mode="bilinear", antialias=True, align_corners=False)
            x = x.clamp_(0, 1).mul_(255).to(torch.uint8)
        u8 = x.permute(0, 2, 3, 1).contiguous().numpy()
        out.extend(u8[j] for j in range(u8.shape[0]))
    return out


def _tiny_vae_decode_frames(decoder, x0, max_frames=None, compile_preview=False):
    # Raises on failure so the caller can disable the decoder instead of retrying every step.
    # Returns the whole [T, 3, H, W] clip on the CPU (uint8 from the 2D decoder, model dtype from
    # TAEHV) or None. The compiler treats GPU allocations it did not plan as rogue and pays for them
    # every step, so the decode joins the sampler thread's allocation graph and every GPU tensor is
    # gone before the scope closes. Needs a core with per-thread graphs; older cores skip it.
    if x0.ndim not in (4, 5):
        return None, None
    compiled = compile_preview and comfy.model_prefetch is not None and comfy.model_prefetch.malloc_graph_enabled(x0.device)
    if compiled:
        comfy.model_prefetch.malloc_graph_begin(x0.device)
    try:
        span = None
        if x0.ndim == 4:
            frames = decoder.decode(x0[:1])
        else:
            indices = list(range(x0.shape[2]))
            if max_frames is not None and 0 < max_frames < len(indices):
                picks = np.linspace(0, len(indices) - 1, max_frames).round().astype(int).tolist()
                indices = [indices[i] for i in picks]
            frames = decoder.decode_video(x0[:1], frame_indices=indices)
            span = (indices[0], indices[-1])
        frames = None if frames is None or frames.shape[0] == 0 else frames.cpu()
    finally:
        if compiled:
            comfy.model_prefetch.malloc_graph_end()
    return frames, span


def _materialize_frames(frames, max_res=0):
    # a tensor batch comes from the tiny VAE and is converted here on the encoder thread into
    # [H, W, 3] uint8 arrays; the other previewers already hand over PIL
    if isinstance(frames, torch.Tensor):
        return _frames_to_arrays(frames, max_res)
    return list(frames)


def _upscale_stored_frame(pil, max_res=0):
    """把将存入 self.frames 的帧放大到 max_res 见方（画板发送路径原本才做，取帧路径漏了）。

    Latent2RGB 解码结果只有 latent 分辨率（SD1.5 为 64x64），直接取帧保存会糊；
    这里与画板 `_encode_and_send` 的 ImageOps.contain 同口径放大。max_res<=0 或图已够大则原样返回。
    """
    if not max_res or max_res <= 0 or not isinstance(pil, Image.Image):
        return pil
    if pil.width >= max_res or pil.height >= max_res:
        return pil
    return ImageOps.contain(pil, (max_res, max_res), Image.LANCZOS)


def _decode_noise_frame(noise, sigmas, latent_format, tiny_vae, ltx_previewer,
                        latent_shapes, num_keyframes, compile_preview):
    """把采样起点的噪声 latent 解码成 PIL（step 0 预览），供画板与取帧首帧共用。

    与 __call__ 内 init_payload 的解码逻辑同源（tiny VAE → LTX → Latent2RGB）；
    抽成纯函数便于离线验证"噪点首帧"行为。失败返回 None，不抛异常。
    """
    try:
        rgb_factors = getattr(latent_format, "latent_rgb_factors", None)
        if sigmas is not None and len(sigmas) > 0:
            s0 = sigmas[0].to(noise.device) if hasattr(sigmas[0], "to") else sigmas[0]
            init_latent = noise * s0
        else:
            init_latent = noise
        init_latent = _normalize_packed_x0(init_latent, latent_shapes, num_keyframes)
        if tiny_vae is not None:
            pil_frames = _tiny_vae_decode_to_pil(tiny_vae, init_latent, max_frames=1, compile_preview=compile_preview)
            pil = pil_frames[0] if pil_frames else None
        elif ltx_previewer is not None and init_latent.ndim == 5:
            pil_frames = _ltx_decode_to_pil(ltx_previewer, init_latent, max_frames=1)
            pil = pil_frames[0] if pil_frames else None
        elif rgb_factors is not None:
            noise_previewer = latent_preview.Latent2RGBPreviewer(
                rgb_factors,
                getattr(latent_format, "latent_rgb_factors_bias", None),
                getattr(latent_format, "latent_rgb_factors_reshape", None),
            )
            out = noise_previewer.decode_latent_to_preview(init_latent)
            pil = out if isinstance(out, Image.Image) else None
        else:
            pil = None
        if pil is not None and pil.mode != "RGB":
            pil = pil.convert("RGB")
        return pil
    except Exception as e:
        logging.warning(f"Initial noise preview failed: {e}")
        return None


def _as_pil(frame):
    return frame if isinstance(frame, Image.Image) else Image.fromarray(frame)


def _should_store_callback_frame(step, stride=1):
    """某个 callback step 是否入帧列表。

    ComfyUI 把初始噪声混成 noise*sigma + latent_image（img2img/续帧场景 latent_image
    就是上一轮生成的图），因此 step 0 的 x0=denoised 几乎等于输入图，而不是本次
    去噪的产物。取帧时 #1 已经用 noise*s0 存了真正的噪点起点，若再把 step 0 存入，
    拼图 #2 就会是"上一轮存留"的输入帧回显。故 step 0 只用于画板预览，不入帧。

    stride=1（默认）每步都存；stride=N 时每隔 N 步存一张（step 1, 1+N, 1+2N …），
    第一张去噪帧 step 1 始终保留。只作用于每步去噪帧，不影响噪点首帧与末帧最终图。
    """
    stride = max(1, int(stride))
    return step > 0 and (step - 1) % stride == 0


def _decode_final_latent_frame(output, previewer, fallback_previewer, tiny_vae,
                               ltx_previewer, latent_shapes, num_keyframes,
                               compile_preview, max_res):
    """把采样返回的最终 latent 解码成 PIL，作为帧序列末帧。

    callback 的最后一帧是最后一步 x+=d*dt **之前** 的 denoised（k_diffusion 在更新 x
    之前回调），不等于 final output；ancestral/SDE 采样器最后一步还会注入噪声，差别
    更明显。用 executor 返回的真正 output 再解一帧，保证末帧 = 保存的最终图内容。
    解码路径与 produce_frames 同源（tiny VAE → LTX → 活动预览器 → Latent2RGB），
    失败静默返回 None，绝不破坏采样返回值。
    """
    try:
        x0 = _normalize_packed_x0(output, latent_shapes, num_keyframes)
        if tiny_vae is not None:
            frames, _ = _tiny_vae_decode_frames(tiny_vae, x0, max_frames=1, compile_preview=compile_preview)
            if frames is not None:
                return _upscale_stored_frame(_frame_to_pil(frames[0]), max_res)
        if ltx_previewer is not None and x0.ndim == 5:
            pil_frames = _ltx_decode_to_pil(ltx_previewer, x0, max_frames=1)
            if pil_frames:
                return _upscale_stored_frame(pil_frames[0], max_res)
        for prev in (previewer, fallback_previewer):
            if prev is None:
                continue
            try:
                out = prev.decode_latent_to_preview(x0)
            except Exception:
                continue
            if isinstance(out, Image.Image):
                if out.mode != "RGB":
                    out = out.convert("RGB")
                return _upscale_stored_frame(out, max_res)
    except Exception as e:
        logging.warning(f"[HXD PreviewOverride] final frame decode failed: {e}")
    return None


def _tiny_vae_decode_to_pil(decoder, x0, max_frames=None, compile_preview=False):
    frames, _ = _tiny_vae_decode_frames(decoder, x0, max_frames, compile_preview)
    return [] if frames is None else [_as_pil(a) for a in _frames_to_arrays(frames, 0)]


def _is_ltx_latent_format(latent_format):
    return "LTX" in type(latent_format).__name__


def _is_ltx2_diffusion_model(model_patcher):
    # Same probe as ltxv_nodes.OuterSampleCallbackWrapper.
    try:
        dm = model_patcher.model.diffusion_model
        return not getattr(dm, "caption_projection_first_linear", True)
    except Exception:
        return False


def _ltx_num_keyframes(guider):
    try:
        positive = guider.conds.get("positive") if hasattr(guider, "conds") else None
        if positive and len(positive) > 0:
            kf = positive[0].get("keyframe_idxs")
            if kf is not None:
                return int(torch.unique(kf[0, 0, :, 0]).numel())
    except Exception:
        pass
    return 0


def _is_av_model(model):
    # core marks audio+video models by model type; other packed latents (e.g. shape + camera) are not audio
    flow_av = getattr(comfy.model_base.ModelType, "FLOW_AV", None)
    return flow_av is not None and getattr(model, "model_type", None) == flow_av


def _packed_audio_latent(x0, latent_shapes):
    # AV models pack every stream into one [B, 1, N] tensor; the audio stream is the last entry, as
    # core's vae_decode_audio picks it
    if x0.ndim != 3 or not latent_shapes or len(latent_shapes) < 2:
        return None
    try:
        return comfy.utils.unpack_latents(x0, latent_shapes)[-1]
    except Exception:
        return None


def _frames_per_token(latent_format):
    # pixel frames each latent token stands for, cycled: MiniMax H3 codes 17 frames per 5 tokens,
    # the causal VAEs one frame then temporal_downscale_ratio per token
    if type(latent_format).__name__.startswith("MiniMaxH3"):
        return (1, 4, 4, 4, 4)
    return (1, max(1, int(getattr(latent_format, "temporal_downscale_ratio", 1))))


def _token_span_fraction(span, n_tokens, pattern):
    # fraction of the clip covered by latent tokens [first, last]; the audio latent spans the whole clip
    if span is None or n_tokens <= 1:
        return 0.0, 1.0
    def frames(k):
        if len(pattern) == 2:
            return 0 if k <= 0 else 1 + (k - 1) * pattern[1]
        return sum(pattern[i % len(pattern)] for i in range(k))
    first, last = span
    total = frames(n_tokens)
    return frames(first) / total, min(1.0, frames(last + 1) / total)


_SPEC_LUT = None
_HANN = {}


def _spec_colormap():
    # black -> purple -> orange -> yellow -> white, 256 entries
    global _SPEC_LUT
    if _SPEC_LUT is None:
        anchors = np.array([[0, 0, 0], [60, 10, 90], [180, 50, 60], [240, 130, 30], [250, 210, 60], [255, 255, 230]], dtype=np.float32)
        pos = np.linspace(0, 1, len(anchors))
        x = np.linspace(0, 1, 256)
        _SPEC_LUT = np.stack([np.interp(x, pos, anchors[:, c]) for c in range(3)], axis=1).astype(np.uint8)
    return _SPEC_LUT


def _strip_to_png(mag, width=512, height=64):
    # mag [rows, cols] >= 0, low rows = low frequency; drawn bottom-up, normalized per strip
    mag = np.asarray(mag, dtype=np.float32)
    if mag.ndim != 2 or mag.size == 0:
        return None
    hi = float(np.percentile(mag, 99.5))
    norm = np.clip(mag / hi, 0, 1) ** 0.6 if hi > 0 else np.zeros_like(mag)
    img = Image.fromarray(_spec_colormap()[(norm[::-1] * 255).astype(np.uint8)], "RGB")
    img = img.resize((width, height), Image.BILINEAR)
    buf = pyio.BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _wave_strip(wave, sample_rate, bands=64):
    # [2, L] -> log-magnitude STFT folded into log-spaced bands
    x = torch.as_tensor(wave, dtype=torch.float32).mean(0)
    n_fft = 1024
    hop = max(256, x.shape[0] // 800)
    window = _HANN.get(n_fft)
    if window is None:
        window = _HANN[n_fft] = torch.hann_window(n_fft)
    spec = torch.stft(x, n_fft, hop_length=hop, window=window, return_complex=True).abs()
    edges = np.unique(np.geomspace(1, spec.shape[0] - 1, bands + 1).round().astype(int))
    rows = [spec[edges[i]:max(edges[i + 1], edges[i] + 1)].mean(0) for i in range(len(edges) - 1)]
    mag = torch.log1p(torch.stack(rows) * 10).numpy()
    return _strip_to_png(mag)


def _normalize_packed_x0(x0, latent_shapes, num_keyframes):
    # Restore standard video latents from flattened packs
    if latent_shapes and len(latent_shapes) > 0:
        target = latent_shapes[0]
        if x0.ndim == 3 and len(target) >= 3:
            cut = 1
            for d in target[1:]:
                cut *= int(d)
            x0 = x0[:, :, :cut].reshape([x0.shape[0]] + list(target)[1:])
    if num_keyframes > 0 and x0.ndim == 5:
        x0 = x0[:, :, :-num_keyframes]
    return x0


class _PreviewOverrideWrapper:
    def __init__(self, max_resolution, node_id, jpeg_quality, suppress_default, preview_frames=1, preview_fps=12, vae=None, tiny_vae="none", audio_vae=None, frame_stride=1):
        self.max_resolution = max_resolution
        self.node_id = str(node_id) if node_id is not None else None
        self.jpeg_quality = jpeg_quality
        self.suppress_default = suppress_default
        self.preview_frames = preview_frames
        self.preview_fps = preview_fps
        self.frame_stride = max(1, int(frame_stride))
        self.vae = vae
        self.tiny_vae = tiny_vae
        self.audio_vae = audio_vae
        self.frames = []

    def __call__(self, executor, noise, latent_image, sampler, sigmas, denoise_mask, callback, disable_pbar, seed, latent_shapes):
        guider = executor.class_obj
        model_patcher = guider.model_patcher

        is_ltx = _is_ltx_latent_format(model_patcher.model.latent_format)
        is_ltx2 = is_ltx and _is_ltx2_diffusion_model(model_patcher)
        num_keyframes = _ltx_num_keyframes(guider) if is_ltx else 0

        # Tiny VAE from models/vae_approx
        tiny_vae = None
        if self.tiny_vae and self.tiny_vae != "none" and load_tiny_vae_decoder is not None:
            tiny_vae = load_tiny_vae_decoder(self.tiny_vae, max_res=self.max_resolution)
            if tiny_vae is not None and latent_shapes and len(latent_shapes[0]) >= 2:
                channels = int(latent_shapes[0][1])
                if channels != tiny_vae.latent_channels:
                    logging.warning(
                        f"[HXD PreviewOverride] '{self.tiny_vae}' decodes {tiny_vae.latent_channels}-channel "
                        f"latents but this model's are {channels}-channel; ignoring it."
                    )
                    tiny_vae = None

        # LTX reuses the LTX-specific node's WrappedPreviewer; we call decode_latent_to_preview
        # directly per step, bypassing its decode_latent_to_preview_image rate-limiting.
        # If a non-TAEHV VAE is supplied, decode via vae.decode() for full quality (slower).
        ltx_previewer = None
        ltx_full_vae = None
        vae_restore_device = None
        if is_ltx:
            try:
                factors, bias = _ltx_rgb_factors(is_ltx2)
                taeltx = None
                if self.vae is not None:
                    if self.vae.first_stage_model.__class__.__name__ == "TAEHV":
                        # TAEHV-LTX decode needs the VAE on GPU; restored at end of __call__.
                        target_device = comfy.model_management.get_torch_device()
                        try:
                            for p in self.vae.first_stage_model.parameters():
                                vae_restore_device = p.device
                                break
                            self.vae.first_stage_model.to(target_device)
                            taeltx = self.vae
                        except Exception as e:
                            logging.warning(f"[HXD PreviewOverride] Could not move TAEHV-LTX to GPU, skipping: {e}")
                    else:
                        # Comfy VAE.decode manages its own device — no pin-to-GPU needed.
                        ltx_full_vae = self.vae
                ltx_previewer = _LTXWrappedPreviewer(factors, bias, rate=8, taeltx=taeltx)
            except Exception as e:
                logging.warning(f"[HXD PreviewOverride] LTX previewer setup failed: {e}")

        previewer = _get_core_previewer(model_patcher.load_device, model_patcher.model.latent_format)
        # Latent2RGB fallback — used when the active previewer returns a non-PIL result
        # (e.g. TAEHV/TAESD on a 5D latent). LTX skips this and goes through ltx_previewer.
        fallback_previewer = None
        try:
            lf = model_patcher.model.latent_format
            rgb_factors = getattr(lf, "latent_rgb_factors", None)
            if rgb_factors is not None:
                fallback_previewer = latent_preview.Latent2RGBPreviewer(
                    rgb_factors,
                    getattr(lf, "latent_rgb_factors_bias", None),
                    getattr(lf, "latent_rgb_factors_reshape", None),
                )
        except Exception:
            pass

        original_callback = callback
        node_id = self.node_id
        max_res = self.max_resolution
        quality = self.jpeg_quality
        frame_stride = self.frame_stride
        self.frames = []

        # N+1 boundaries for N steps: keep them all so the step marker advances through each.
        sigmas_list = sigmas.detach().cpu().tolist() if sigmas is not None else []
        # Pre-seed so step 1 has a measurable Δ (model's first transformation from noise → x0).
        compile_preview = getattr(model_patcher.model.latent_format, "compile_preview", False)
        initial_seed_cpu = None
        try:
            if sigmas is not None and len(sigmas) > 0:
                # sigmas often lives on CPU while noise is on CUDA — align before the multiply.
                s0 = sigmas[0].to(noise.device) if hasattr(sigmas[0], "to") else sigmas[0]
                seeded = _normalize_packed_x0(noise * s0, latent_shapes, num_keyframes)
                initial_seed_cpu = seeded.detach().float().cpu()
        except Exception as e:
            logging.warning(f"[HXD PreviewOverride] initial seed Δ pre-fill failed: {e}")
        state = {"last_x0_cpu": initial_seed_cpu, "last_time": None, "step_ms_window": []}
        total_steps_init = max(0, len(sigmas_list) - 1)

        # Step-0 noise is the real sampling start. Decode it once, outside the board gate,
        # so Get Preview Frames always gets the noise first frame even with no frontend board.
        # Same source as the board preview (shared decoder): tiny VAE -> LTX -> Latent2RGB.
        pil_init = _decode_noise_frame(
            noise, sigmas, model_patcher.model.latent_format, tiny_vae, ltx_previewer,
            latent_shapes, num_keyframes, compile_preview,
        )
        if pil_init is not None:
            # Store it as the FIRST frame (previously only sent to JS, so frame #1 was step 1).
            self.frames.append(_upscale_stored_frame(pil_init, max_res))

        # Boundary-0 message: sigmas (required by JS hover handler) plus optional noise preview.
        if node_id is not None and PromptServer is not None:
            init_payload = {
                "node_id": node_id,
                "step": 0,
                "total": total_steps_init,
                "sigma": sigmas_list[0] if sigmas_list else None,
                "sigmas": sigmas_list,
            }
            db_curve = _detect_detail_boost_curve(sampler, model_patcher, sigmas_list)
            if db_curve is not None:
                init_payload["db_curve"] = db_curve
            if pil_init is not None:
                pil_send = pil_init
                if max_res and max_res > 0 and (pil_send.width > max_res or pil_send.height > max_res):
                    pil_send = ImageOps.contain(pil_send, (max_res, max_res), Image.LANCZOS)
                ibuf = pyio.BytesIO()
                pil_send.save(ibuf, format="JPEG", quality=quality)
                init_payload["image"] = base64.b64encode(ibuf.getvalue()).decode("ascii")
                init_payload["w"] = pil_send.width
                init_payload["h"] = pil_send.height
            PromptServer.instance.send_sync("hxd_preview_override", init_payload, PromptServer.instance.client_id)

        encoder = _AsyncPreviewEncoder()
        animate_video = self.preview_frames > 1
        anim_frames = self.preview_frames
        anim_fps = self.preview_fps


        # audio: with an audio VAE and an animated preview the audio latent is decoded each step,
        # muxed into the MP4 in real time, and its spectrogram drawn under the graphs
        has_audio_latent = _is_av_model(model_patcher.model) and _packed_audio_latent(noise, latent_shapes) is not None
        audio_vae = self.audio_vae if (has_audio_latent and animate_video) else None
        audio_rate = 0
        frame_pattern = _frames_per_token(model_patcher.model.latent_format)
        # the sampler carries audio scaled by audio_scale; object patches aren't applied yet, so read through get_model_object
        audio_scale = 1.0
        if has_audio_latent:
            sampling_audio_scale = getattr(model_patcher.get_model_object("model_sampling"), "audio_scale", None)
            if sampling_audio_scale is None:
                logging.warning("[HXD PreviewOverride] model_sampling has no audio_scale; audio preview disabled")
                audio_vae = None
            else:
                audio_scale = float(sampling_audio_scale)
        if audio_vae is not None:
            # core's vae_decode_audio prefers the output rate; the LTX audio VAE only sets that one
            audio_rate = int(getattr(audio_vae, "audio_sample_rate_output", None) or getattr(audio_vae, "audio_sample_rate", 0) or 0)
            if audio_rate <= 0:
                logging.warning("[HXD PreviewOverride] audio_vae has no sample rate; audio preview disabled")
                audio_vae = None
        if audio_vae is not None:
            # VAE.decode runs model management on every call (gc sweep, cache flush); load once here and
            # go through the raw model per step instead
            try:
                audio_shape = tuple(_packed_audio_latent(noise, latent_shapes).shape)
                comfy.model_management.load_models_gpu(
                    [audio_vae.patcher], memory_required=audio_vae.memory_used_decode(audio_shape, audio_vae.vae_dtype),
                    force_full_load=getattr(audio_vae, "disable_offload", False))
            except Exception as e:
                logging.warning(f"[HXD PreviewOverride] could not load audio_vae, audio preview disabled: {e}")
                audio_vae = None

        def decode_audio(audio_latent):
            # mirrors VAE.decode minus the batching: [B, 32, 2, T] -> [B, 2, L] -> [2, L] float32 CPU, with
            # core's VAEDecodeAudio level trim
            z = (audio_latent / audio_scale).to(device=audio_vae.device, dtype=audio_vae.vae_dtype)
            wave = audio_vae.process_output(audio_vae.first_stage_model.decode(z))
            wave = wave[:1].float().cpu()
            std = torch.std(wave, dim=[1, 2], keepdim=True) * 5.0
            std[std < 1.0] = 1.0
            return (wave / std)[0].clamp_(-1, 1).numpy()

        def produce_frames(x0_view):
            # (frames, span): a [T, 3, H, W] CPU tensor from the tiny VAE, else a PIL list from
            # whichever previewer applies, else []; span = latent tokens (first, last) the frames cover
            nonlocal tiny_vae
            max_pil = anim_frames if animate_video else 1
            if tiny_vae is not None:
                try:
                    frames, span = _tiny_vae_decode_frames(tiny_vae, x0_view, max_frames=max_pil, compile_preview=compile_preview)
                    if frames is not None:
                        return frames, span
                except Exception as e:
                    # OOM at 16x upscale is the likely cause — drop to the cheap paths for good.
                    logging.warning(f"[HXD PreviewOverride] tiny VAE decode failed, falling back: {e}")
                    tiny_vae = None
            pil_frames = []
            if ltx_full_vae is not None and x0_view.ndim == 5:
                pil_frames = _ltx_full_vae_decode_to_pil(ltx_full_vae, x0_view, max_frames=max_pil)
            if not pil_frames and ltx_previewer is not None and x0_view.ndim == 5:
                try:
                    pil_frames = _ltx_decode_to_pil(ltx_previewer, x0_view, max_frames=max_pil)
                except Exception as e:
                    logging.warning(f"LTX preview decode failed: {e}")
            if not pil_frames and animate_video and x0_view.ndim == 5 and ltx_previewer is None:
                pil_frames = _decode_video_frames_l2rgb(
                    x0_view, model_patcher.model.latent_format, anim_frames,
                )

            if not pil_frames:
                for prev in (previewer, fallback_previewer):
                    if prev is None:
                        continue
                    try:
                        out = prev.decode_latent_to_preview(x0_view)
                    except Exception as e:
                        if prev is previewer:
                            logging.warning(f"Active previewer raised, trying Latent2RGB fallback: {e}")
                        continue
                    if isinstance(out, Image.Image):
                        pil_frames = [out]
                        break
                    elif prev is previewer:
                        logging.warning(
                            f"Preview override: {type(previewer).__name__} returned "
                            f"{type(out).__name__} instead of PIL.Image — falling back to Latent2RGB."
                        )
            return pil_frames, None

        def new_callback(step, x0, x, total_steps_):
            if previewer is not None or fallback_previewer is not None or ltx_previewer is not None or tiny_vae is not None:
                try:
                    # NEVER rebind x0 — the sampler reuses the same tensor downstream
                    # (unpack_latents reshapes it). Preview mutations stay on x0_view.
                    x0_view = _normalize_packed_x0(x0, latent_shapes, num_keyframes)
                    frames, span = produce_frames(x0_view)

                    if isinstance(frames, torch.Tensor):
                        pil_first = _frame_to_pil(frames[0])
                    elif frames:
                        pil_first = frames[0]
                        if pil_first.mode != "RGB":
                            pil_first = pil_first.convert("RGB")
                            frames[0] = pil_first
                    else:
                        if original_callback is not None:
                            original_callback(step, x0, x, total_steps_)
                        return
                    # Consumed by GetPreviewOverrideFramesHXD. Upscale to max_res so saved
                    # frames match the board's apparent size (Latent2RGB outputs 64x64 raw).
                    # Skip step 0: its denoised is the img2img input latent (previous run's
                    # image), not a product of this sampling — storing it puts a stale frame
                    # at #2. Step 0 is still drawn on the board; #1 is the noise frame.
                    if _should_store_callback_frame(step, frame_stride):
                        self.frames.append(_upscale_stored_frame(pil_first, max_res))

                    if node_id is not None and PromptServer is not None:
                        # x0_view (not x0) so LTX keyframe padding doesn't dampen the Δ norm; copied
                        # off the GPU before the float cast so nothing is allocated on the device
                        x0_cpu_now = x0_view.detach().cpu().float()
                        prev_x0_cpu = state["last_x0_cpu"]
                        state["last_x0_cpu"] = x0_cpu_now

                        audio_wave = None
                        n_tokens = int(x0_view.shape[2]) if x0_view.ndim == 5 else 1
                        if audio_vae is not None:
                            audio_latent = _packed_audio_latent(x0, latent_shapes)
                            if audio_latent is not None:
                                try:
                                    audio_wave = decode_audio(audio_latent)
                                except Exception as e:
                                    logging.warning(f"[HXD PreviewOverride] audio decode failed: {e}")

                        now = time.perf_counter()
                        step_ms = None
                        if state["last_time"] is not None:
                            step_ms = (now - state["last_time"]) * 1000.0
                            w = state["step_ms_window"]
                            w.append(step_ms)
                            if len(w) > 8:
                                w.pop(0)
                        state["last_time"] = now
                        avg_step_ms = (sum(state["step_ms_window"]) / len(state["step_ms_window"])) if state["step_ms_window"] else None
                        sigma_val = sigmas_list[step] if 0 <= step < len(sigmas_list) else None
                        sent_step = step + 1

                        def _encode_and_send(
                            frames=frames, span=span, x0_cpu_now=x0_cpu_now, prev_x0_cpu=prev_x0_cpu,
                            audio_wave=audio_wave, n_tokens=n_tokens,
                            step_ms=step_ms, avg_step_ms=avg_step_ms, sigma_val=sigma_val,
                            sent_step=sent_step, total_steps_=total_steps_,
                        ):
                            frames = _materialize_frames(frames, max_res)
                            frac = _token_span_fraction(span, n_tokens, frame_pattern)
                            audio = None
                            fps_out = anim_fps
                            if audio_wave is not None and len(frames) > 1:
                                total = audio_wave.shape[1]
                                s0 = int(frac[0] * total)
                                s1 = max(int(frac[1] * total), s0 + audio_rate // 10)
                                clip = audio_wave[:, s0:s1]
                                if clip.shape[1] > 0:
                                    audio = (clip, audio_rate)
                                    fps_out = fractions.Fraction(len(frames) * audio_rate, clip.shape[1]).limit_denominator(1000)
                            spec_b64 = None
                            if audio is not None:
                                try:
                                    spec_b64 = _wave_strip(audio[0], audio_rate)
                                except Exception as e:
                                    logging.warning(f"[HXD PreviewOverride] spectrogram failed: {e}")

                            if len(frames) > 1:
                                # MP4 is far faster and smaller than PIL WebP when an encoder is available.
                                b64, w_, h_, mime = None, 0, 0, None
                                if _MP4_AVAILABLE:
                                    b64, w_, h_ = _encode_mp4(frames, fps_out, max_res, audio=audio)
                                    if b64:
                                        mime = "video/mp4"
                                if not b64:
                                    audio = None
                                    fps_out = anim_fps
                                    b64, w_, h_ = _encode_animated_webp(frames, anim_fps, quality, max_res)
                                    mime = "image/webp"
                            else:
                                pil_send = _as_pil(frames[0])
                                if max_res and max_res > 0 and (pil_send.width > max_res or pil_send.height > max_res):
                                    pil_send = ImageOps.contain(pil_send, (max_res, max_res), Image.LANCZOS)
                                buf = pyio.BytesIO()
                                pil_send.save(buf, format="JPEG", quality=quality)
                                b64 = base64.b64encode(buf.getvalue()).decode("ascii")
                                w_, h_ = pil_send.width, pil_send.height
                                mime = "image/jpeg"

                            if not b64:
                                return

                            delta_v = None
                            if prev_x0_cpu is not None and prev_x0_cpu.shape == x0_cpu_now.shape:
                                diff = x0_cpu_now - prev_x0_cpu
                                delta_v = (diff.norm() / max(1, diff.numel()) ** 0.5).item()

                            PromptServer.instance.send_sync(
                                "hxd_preview_override",
                                {
                                    "node_id": node_id,
                                    "image": b64,
                                    "mime": mime,
                                    "w": w_,
                                    "h": h_,
                                    "step": sent_step,
                                    "total": total_steps_,
                                    "sigma": sigma_val,
                                    "sigmas": None,
                                    "delta": delta_v,
                                    "step_ms": step_ms,
                                    "avg_step_ms": avg_step_ms,
                                    "fps": float(fps_out) if mime in ("video/mp4", "image/webp") else None,
                                    "audio": audio is not None,
                                    "audio_spec": spec_b64,
                                },
                                PromptServer.instance.client_id,
                            )

                        encoder.submit(_encode_and_send)
                except Exception as e:
                    logging.warning(f"Preview override failed: {e}")
            if original_callback is not None:
                original_callback(step, x0, x, total_steps_)

        # Patch every concrete decode_latent_to_preview_image — subclasses like VHS's
        # WrappedPreviewer override it and would otherwise still emit previews of their own.
        prev_methods = []
        if self.suppress_default:
            targets = [latent_preview.LatentPreviewer]
            stack = list(latent_preview.LatentPreviewer.__subclasses__())
            while stack:
                cls = stack.pop()
                targets.append(cls)
                stack.extend(cls.__subclasses__())
            for cls in targets:
                if "decode_latent_to_preview_image" in cls.__dict__:
                    prev_methods.append((cls, cls.__dict__["decode_latent_to_preview_image"]))
                    cls.decode_latent_to_preview_image = _suppressed_preview_image
        try:
            # Seeds step 1's duration measurement (sampling-start → end of step 1).
            state["last_time"] = time.perf_counter()
            output = executor(noise, latent_image, sampler, sigmas, denoise_mask, new_callback, disable_pbar, seed, latent_shapes=latent_shapes)
            # Last frame must be the REAL final output, not the pre-update denoised of
            # the last callback. BUT executor() returns the latent AFTER process_latent_out
            # (VAE space). The step frames' x0 come from the sampler's INNER space. For
            # models with a non-identity latent normalization (Qwen-Image 2.1: x*std+mean,
            # std~3-5) feeding VAE-space output straight to the previewer blows it up and
            # gives a washed-out, off-style frame. Convert back to inner space first so
            # the last frame uses the exact same value domain as every step frame.
            final_src = output
            try:
                # Unpack first: Qwen-Image 2.1 latents are packed 3D [B, seq, 64] while
                # process_latent_in's mean/std are 4D [1, 64, 1, 1].
                final_src = _normalize_packed_x0(output, latent_shapes, num_keyframes)
                process_in = getattr(model_patcher.model, "process_latent_in", None)
                if process_in is not None:
                    final_src = process_in(final_src)
            except Exception as e:
                logging.warning(f"[HXD PreviewOverride] process_latent_in on final output failed, using raw: {e}")
                final_src = output
            final_pil = _decode_final_latent_frame(
                final_src, previewer, fallback_previewer, tiny_vae, ltx_previewer,
                latent_shapes, num_keyframes, compile_preview, max_res,
            )
            if final_pil is not None:
                self.frames.append(final_pil)
            return output
        finally:
            encoder.shutdown(drain_timeout=5.0)
            for cls, prev in prev_methods:
                cls.decode_latent_to_preview_image = prev
            if torch.cuda.is_available():
                # the decode grows torch's pool and the pool keeps it; under dynamic VRAM that reservation
                # displaces weight pages for every later prompt, so hand it back before returning
                torch.cuda.empty_cache()
            if vae_restore_device is not None and self.vae is not None:
                try:
                    self.vae.first_stage_model.to(vae_restore_device)
                except Exception:
                    pass


class ModelPreviewOverrideHXD:
    """采样前挂 wrapper：每步把 x0 解码成 PIL 帧存入 wrapper.frames。

    V3 -> V1：原 ModelPreviewOverrideKJ 的 hidden dynprompt 在 V1 无对应物；
    用 hidden unique_id 定位节点画板（子图场景退化为执行 ID，自用场景无影响）。
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL", {"tooltip": "Model to attach the preview override to."}),
                "max_resolution": ("INT", {"default": 256, "min": 0, "max": 8192, "step": 8,
                    "tooltip": "Max preview side in pixels. 0 = full sampler resolution."}),
                "jpeg_quality": ("INT", {"default": 80, "min": 30, "max": 100, "step": 1,
                    "tooltip": "JPEG quality for the live preview transport."}),
                "suppress_default_preview": ("BOOLEAN", {"default": True,
                    "tooltip": "Suppress the standard sampler preview overlay while sampling."}),
                "frame_stride": ("INT", {"default": 1, "min": 1, "max": 64, "step": 1,
                    "tooltip": "Store every Nth denoise step as a saved frame (1=every step, 2=every other). "
                               "The noise first frame and the final output frame are always kept."}),
                "preview_frames": ("INT", {"default": 1, "min": 1, "max": 1024, "step": 1,
                    "tooltip": "Frames sampled per video step for animated preview; 1 for image models."}),
                "preview_fps": ("INT", {"default": 12, "min": 1, "max": 60, "step": 1,
                    "tooltip": "Playback FPS for animated preview."}),
            },
            "optional": {
                "vae": ("VAE", {"tooltip": "Optional LTX VAE for true-RGB previews."}),
                # vae_approx 目录同时存放 *_encoder/*.decoder；本节点只解码，
                # encoder 选了会在 TinyVAEDecoder 构造时失败并静默回退到 Latent2RGB。
                "tiny_vae": (["none"] + [n for n in folder_paths.get_filename_list("vae_approx")
                                         if "encoder" not in n.lower()],
                    {"default": "none", "tooltip": "Tiny VAE decoder from models/vae_approx. Encoders are hidden."}),
                "audio_vae": ("VAE", {"tooltip": "Optional audio VAE for audio+video models."}),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("model",)
    FUNCTION = "attach"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"
    DESCRIPTION = ("模型预览覆盖（HXD）：节点内全分辨率实时预览 + 每步抓帧；"
                   "配合 Get Preview Frames (HXD) 把不同步数预览图输出成 IMAGE 供保存。")

    def attach(self, model, max_resolution, jpeg_quality, suppress_default_preview,
               preview_frames, preview_fps, vae=None, tiny_vae="none", audio_vae=None,
               frame_stride=1, unique_id=None):
        m = model.clone()
        m.add_wrapper_with_key(
            comfy.patcher_extension.WrappersMP.OUTER_SAMPLE,
            "hxd_preview_override",
            _PreviewOverrideWrapper(
                max_resolution, unique_id, jpeg_quality, suppress_default_preview,
                preview_frames, preview_fps, vae, tiny_vae, audio_vae, frame_stride,
            ),
        )
        return (m,)


class GetPreviewOverrideFramesHXD:
    """采样后取回 wrapper.frames 输出 IMAGE batch —— 这就是"加的出口"。

    原版 GetPreviewOverrideFramesKJ 已具备此能力，本移植保留并改名隔离。
    after_sample 用 ANY 通配（V1 无 V3 MultiType），接采样器之后的 LATENT 或 IMAGE，
    值本身被忽略，只用于强制执行顺序：必须在采样完成后才能取到帧。
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL", {"tooltip": "The model output by Preview Override (HXD)."}),
                "after_sample": (ANY, {"tooltip": "Anything from after the sampler (LATENT/IMAGE). Ignored — forces execution order."}),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("frames",)
    FUNCTION = "get_frames"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"
    DESCRIPTION = ("取回 Preview Override (HXD) 在最近一次采样中抓取的预览帧，输出 IMAGE batch，"
                   "可直接连 Save Image (path) 保存。第 1 张=起点噪点；从第 2 张起为本次采样各步去噪结果"
                   "（img2img/续帧时不含输入 latent 的回显帧）。")

    def get_frames(self, model, after_sample):
        wrappers = model.get_wrappers(comfy.patcher_extension.WrappersMP.OUTER_SAMPLE, "hxd_preview_override")
        if not wrappers:
            raise RuntimeError("Get Preview Frames (HXD): no Preview Override (HXD) wrapper found on this model.")
        frames = wrappers[-1].frames
        if not frames:
            raise RuntimeError("Get Preview Frames (HXD): no frames captured. Ensure the sampler ran with this model.")
        tensors = []
        for pil in frames:
            arr = np.asarray(pil, dtype=np.float32) / 255.0
            tensors.append(torch.from_numpy(arr))
        return (torch.stack(tensors, dim=0),)


NODE_CLASS_MAPPINGS = {
    "ModelPreviewOverrideHXD": ModelPreviewOverrideHXD,
    "GetPreviewOverrideFramesHXD": GetPreviewOverrideFramesHXD,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "ModelPreviewOverrideHXD": "Model Preview Override (HXD)",
    "GetPreviewOverrideFramesHXD": "Get Preview Frames (HXD)",
}
