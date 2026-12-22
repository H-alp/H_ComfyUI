"""Qwen Image 2.1 text encoder, negative prompt disabled (HXD port).

Copied from ComfyUI core comfy_extras/nodes_qwen.py::TextEncodeQwenImage21
(V3 io.ComfyNode schema), with a single behavioral change: the negative
conditioning reuses `positive` instead of running a second Qwen text/vision
encoding pass (the same trick used by Goohaitools-comfyui's GH node).

Rationale: for CFG=1 / no-classifier-free-guidance workflows (e.g. Qwen-Image-2.1
viggle-turbo, 6-step distilled) ComfyUI skips the unconditional branch at
sampling time, so encoding the negative prompt is wasted work. The useless
negative_prompt INPUT widget is removed entirely (nothing to type into). The
negative OUTPUT port is kept because downstream samplers require a conditioning
there; it simply mirrors positive. If CFG is raised above 1 downstream, negative
guidance will intentionally have no effect.

Everything else (reference image sizing, VAE reference latents, keep_vision,
latent output) is verbatim from the official node.

Note: V3 nodes can live in the V1 NODE_CLASS_MAPPINGS dict — core detects
issubclass(node, _ComfyNodeInternal) at server/execution time, independent of
the registration path. Verified in nodes.py:2305 / server.py:845 / execution.py:165.
"""

import math

import comfy.model_management
import comfy.utils
import node_helpers
import torch
from comfy_api.latest import io
from typing_extensions import override


class QwenTextEncodeNoNegative(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="QwenTextEncodeNoNegative",
            display_name="Text Encode Qwen Image 2.1 (No Negative)",
            category="⚙️ HXD/🔀 Logic & Flow",
            inputs=[
                io.Clip.Input("clip"),
                io.String.Input("prompt", multiline=True, dynamic_prompts=True),
                io.Vae.Input("vae", optional=True),
                io.Int.Input("resolution", default=1024, min=0, max=4096, step=32,
                             tooltip="Reference images are resized to about resolution x resolution pixels, at multiples of 32, preserving aspect ratio. 0 keeps each reference at its own size, rounded to a multiple of 32."),
                io.Autogrow.Input(
                    "images",
                    template=io.Autogrow.TemplateNames(
                        io.Image.Input("image"),
                        names=[f"image_{i}" for i in range(1, 17)],
                        min=0,
                    ),
                    tooltip="Reference images, seen by the text encoder and spliced into the sequence as VAE latents.",
                ),
            ],
            outputs=[
                io.Conditioning.Output(display_name="positive"),
                io.Conditioning.Output(display_name="negative"),
                io.Latent.Output(display_name="latent",
                                 tooltip="Empty latent on the first reference image's size, to match with sampling as any other size shifts the edit."),
            ],
        )

    @classmethod
    @override
    def execute(cls, clip, prompt, vae=None, resolution=1024, images: io.Autogrow.Type = None) -> io.NodeOutput:
        ref_latents = []
        images_vl = []
        images = images or {}
        latent_w = latent_h = resolution or 1024
        for name in sorted(images, key=lambda n: int(n.rsplit("_", 1)[-1])):
            image = images[name]
            if image is None:
                continue
            # same resize for the text encoder and the VAE, so every vision slot covers 2x2 latents; one image per input
            samples = image[:1].movedim(-1, 1)
            if resolution > 0:
                ratio = samples.shape[3] / samples.shape[2]
                width = round(math.sqrt(resolution * resolution * ratio) / 32) * 32
                height = round(math.sqrt(resolution * resolution / ratio) / 32) * 32
            else:
                width, height = round(samples.shape[3] / 32) * 32, round(samples.shape[2] / 32) * 32
            width, height = max(32, width), max(32, height)
            if (width, height) == (samples.shape[3], samples.shape[2]):
                s = image[:1]
            else:
                s = comfy.utils.common_upscale(samples, width, height, "lanczos", "disabled").movedim(1, -1)
            if not images_vl:
                latent_w, latent_h = width, height
            rgb = s[:, :, :, :3]
            if s.shape[-1] > 3:
                rgb = rgb * s[:, :, :, 3:] + (1.0 - s[:, :, :, 3:])  # the vision tower sees alpha over white, the vae keeps all four
            images_vl.append(rgb)
            if vae is not None:
                ref_latents.append(vae.encode(s))

        keep_vision = len(ref_latents) == 0
        positive = clip.encode_from_tokens_scheduled(clip.tokenize(prompt, images=images_vl, keep_vision=keep_vision, prevent_empty_text=True))
        # HXD change: skip the second Qwen text/vision encoding pass. For CFG=1
        # workflows the unconditional branch is never sampled, so `negative`
        # intentionally mirrors `positive`. The negative_prompt widget was
        # removed; the negative OUTPUT stays because samplers need a
        # conditioning there and has no effect under CFG=1.
        negative = positive
        if len(ref_latents) > 0:
            positive = node_helpers.conditioning_set_values(positive, {"reference_latents": ref_latents}, append=True)
            negative = node_helpers.conditioning_set_values(negative, {"reference_latents": ref_latents}, append=True)
        latent = torch.zeros([1, 64, latent_h // 16, latent_w // 16], device=comfy.model_management.intermediate_device())
        return io.NodeOutput(positive, negative, {"samples": latent})


NODE_CLASS_MAPPINGS = {
    "QwenTextEncodeNoNegative": QwenTextEncodeNoNegative,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "QwenTextEncodeNoNegative": "Text Encode Qwen Image 2.1 (No Negative)",
}
