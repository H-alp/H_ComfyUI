"""Qwen-Image-2.1 viggle-turbo Sigmas scheduler (HXD port).

Ported from Qwen-Image-2.1-viggle-turbo/viggle_turbo.py (ViggleTurboSigmas).
Algorithm is verbatim; only the class name, node id and menu category are
namespaced to HXD. The accompanying LoRA node is intentionally NOT ported
(it needs the runtime model-hook wrapper and is specific to that model).

ViggleTurboSigmas: same schedule as diffusers QwenImage21Pipeline(sigmas=nodes):
FlowMatchEulerDiscreteScheduler with dynamic exponential shift,
mu = calculate_shift(tokens, 256, 8192, 0.5, 0.9), no shift_terminal, final 0.
tokens = (H/16) * (W/16) of the image being sampled, read from the latent that
goes into the sampler.

Source: https://github.com/RiverSide71/Qwen-Image-2.1-viggle-turbo
License: Qwen Research License (derivative work of Qwen/Qwen-Image-2.1).
"""

import math

import torch


class ViggleSigmas:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "latent": ("LATENT", {"tooltip": "The latent passed to the sampler; its size sets the resolution shift."}),
                "nodes": ("STRING", {"default": "1.0, 0.9375, 0.875, 0.75, 0.5, 0.25",
                                     "tooltip": "Raw (unshifted) student nodes. v0.3 LoRA: 1.0, 0.9375, 0.875, 0.75, 0.5, 0.25 (6 steps). Add or remove steps at the high-noise end only (5: 1.0, 0.875, ...; 7: 1.0, 0.9583, 0.9167, 0.875, ...); keep 0.875, 0.75, 0.5, 0.25."}),
            }
        }

    RETURN_TYPES = ("SIGMAS",)
    FUNCTION = "get_sigmas"
    CATEGORY = "⚙️ HXD/🔀 Logic & Flow"

    def get_sigmas(self, latent, nodes):
        s = latent["samples"]
        r = latent.get("downscale_ratio_spacial", 16) / 16   # EmptyLatentImage is /8, the sampler resizes it to /16
        tokens = round(s.shape[-2] * r) * round(s.shape[-1] * r)
        mu = 0.5 + (0.9 - 0.5) * (tokens - 256) / (8192 - 256)
        t = torch.tensor([float(x) for x in nodes.split(",")], dtype=torch.float64)
        sigmas = math.exp(mu) / (math.exp(mu) + (1 / t - 1))
        return (torch.cat([sigmas, sigmas.new_zeros(1)]).float(),)


NODE_CLASS_MAPPINGS = {
    "ViggleSigmas": ViggleSigmas,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ViggleSigmas": "Qwen-Image-2.1 Viggle Turbo Sigmas",
}
