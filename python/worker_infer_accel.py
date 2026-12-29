"""Windows SDPA layout guard. The kernel owns inference parameters and precision."""

from __future__ import annotations

import os
import sys
from typing import Any


def _env_flag(name: str) -> bool | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _is_hip_build(torch_mod: Any) -> bool:
    return bool(getattr(getattr(torch_mod, "version", None), "hip", None))


def _install_windows_sdpa_contiguous_guard(
    model: Any,
    *,
    device_type: str,
    torch_mod: Any,
    platform: str,
) -> int:
    """Ensure Q/K/V tensors are contiguous before SDPA on Windows XPU/ROCm.

    Non-contiguous transpose views passed into fused SDPA kernels are a known
    trigger for native 0xC0000005 access violations on Windows GPU drivers.
    """
    if platform != "win32" or _env_flag("PYMSS_STUDIO_WIN_SDPA_GUARD") is False:
        return 0
    if not (device_type == "xpu" or (device_type == "cuda" and _is_hip_build(torch_mod))):
        return 0
    if model is None or not hasattr(model, "modules"):
        return 0
    wrapped = 0
    for module in model.modules():
        if getattr(module, "_studio_contiguous_sdpa_guarded", False):
            continue
        attn_fn = getattr(module, "_attention", None)
        if not callable(attn_fn) or not hasattr(module, "flash"):
            continue

        def _make_guarded(original):
            def _guarded_attention(q, k, v):
                if hasattr(q, "is_contiguous") and not q.is_contiguous():
                    q = q.contiguous()
                if hasattr(k, "is_contiguous") and not k.is_contiguous():
                    k = k.contiguous()
                if hasattr(v, "is_contiguous") and not v.is_contiguous():
                    v = v.contiguous()
                return original(q, k, v)
            return _guarded_attention

        module._attention = _make_guarded(attn_fn)
        module._studio_contiguous_sdpa_guarded = True
        wrapped += 1
    return wrapped


def optimize_separator_inference(
    separator: Any,
    *,
    logger: Any = None,
    torch_mod: Any = None,
    platform: str | None = None,
) -> dict[str, int]:
    active_platform = platform or sys.platform
    count = 0
    if active_platform == "win32":
        # The separator has already initialized its backend. Avoid loading Torch for other runtimes.
        torch_mod = torch_mod or sys.modules.get("torch")
        device_type = str(getattr(separator, "device", "cpu")).partition(":")[0].lower()
        count = _install_windows_sdpa_contiguous_guard(
            getattr(separator, "model", None), device_type=device_type, torch_mod=torch_mod, platform=active_platform,
        )
        if count and logger is not None:
            logger.info("Windows SDPA layout guard (%s): %d", device_type, count)
    return {"winSdpaGuardCount": count}
