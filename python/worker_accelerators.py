"""Inventory of the inference accelerators the active runtime can use.

Studio sends the ``backend`` of an entry as the separation ``device`` (``rocm`` is
mapped to ``cuda`` by the front end), together with one device id. Vendor stacks
that register their own torch device type are discovered from pymss-core's device
table, so a backend added there is listed without changes here.
"""
from __future__ import annotations

import importlib.util
import sys
from typing import Any

# Cloud-only accelerators are not offered by the desktop application. torch_tpu also
# starts the libtpu runtime on import, which an inventory probe must not do.
_EXCLUDED_VENDORS = frozenset({"tpu"})


def _device_list(count: int, named: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return one entry per device id, keeping the details that could be read."""
    by_id = {int(item["id"]): item for item in named if isinstance(item.get("id"), int)}
    if count < 1:
        count = max(by_id, default=-1) + 1 or 1
    return [dict(by_id.get(index, {"id": index})) for index in range(count)]


def _cuda_vendor(backend: str, available: bool) -> str:
    """Name the vendor behind torch's CUDA API, which several domestic stacks also use."""
    fallback = "rocm" if backend == "rocm" else "nvidia"
    if not available:
        return fallback
    try:
        from pymss_core.device import detect_vendor
        vendor = str(detect_vendor("cuda") or "")
    except Exception:
        return fallback
    return vendor or fallback


def _vendor_backends() -> list[tuple[str, str, str]]:
    """List ``(alias, vendor, plugin)`` for vendors whose torch extension adds a device type."""
    try:
        from pymss_core.device import DEVICE_ALIASES, profile_for_alias
    except Exception:
        return []
    backends: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for alias in DEVICE_ALIASES:
        profile = profile_for_alias(alias)
        if profile is None or not profile.plugin or profile.vendor in seen or profile.vendor in _EXCLUDED_VENDORS:
            continue
        seen.add(profile.vendor)
        backends.append((alias, profile.vendor, profile.plugin))
    return backends


def _plugin_installed(plugin: str) -> bool:
    try:
        return importlib.util.find_spec(plugin) is not None
    except (ImportError, ValueError):
        return False


def _probe_vendor(torch_module: Any, alias: str, vendor: str, plugin: str) -> dict[str, Any] | None:
    """Probe a vendor backend whose extension is installed. Returns ``None`` when it is absent."""
    if not _plugin_installed(plugin):
        return None
    entry: dict[str, Any] = {"backend": alias, "vendor": vendor, "available": False, "devices": []}
    try:
        from pymss_core.device import prepare_device_alias
        device_type = prepare_device_alias(alias)
    except Exception as exc:
        entry["error"] = f"{type(exc).__name__}: {exc}"
        return entry
    if device_type == "cuda":
        # Older stacks expose their devices through the CUDA API, which is listed separately.
        return None
    module = getattr(torch_module, device_type, None) or sys.modules.get(plugin)
    try:
        is_available = getattr(module, "is_available", None)
        if callable(is_available) and is_available() is not True:
            return entry
        counter = getattr(module, "device_count", None)
        count = max(0, int(counter())) if callable(counter) else 1
    except Exception as exc:
        entry["error"] = f"{type(exc).__name__}: {exc}"
        return entry
    if count < 1:
        return entry
    devices: list[dict[str, Any]] = []
    for index in range(count):
        item: dict[str, Any] = {"id": index}
        try:
            item["name"] = str(module.get_device_name(index))
        except Exception:
            pass
        try:
            total = int(getattr(module.get_device_properties(index), "total_memory", 0) or 0)
            if total > 0:
                item["totalMemoryBytes"] = total
        except Exception:
            pass
        devices.append(item)
    entry["available"] = True
    entry["devices"] = devices
    return entry


def accelerator_inventory(torch_module: Any, env: dict[str, Any]) -> list[dict[str, Any]]:
    """Build the accelerator list from the probed ``env_info`` fields and vendor extensions."""
    accelerators: list[dict[str, Any]] = []
    backend = env.get("torchBackend")
    if backend in ("cuda", "rocm"):
        available = env.get("cudaAvailable") is True
        accelerators.append({
            "backend": backend,
            "vendor": _cuda_vendor(backend, available),
            "available": available,
            "devices": _device_list(int(env.get("cudaDeviceCount") or 0), env.get("cudaDevices") or []) if available else [],
        })
    if backend == "xpu":
        available = env.get("xpuAvailable") is True
        accelerators.append({
            "backend": "xpu",
            "vendor": "xpu",
            "available": available,
            "devices": _device_list(int(env.get("xpuDeviceCount") or 0), env.get("xpuDevices") or []) if available else [],
        })
    if torch_module is not None:
        for alias, vendor, plugin in _vendor_backends():
            entry = _probe_vendor(torch_module, alias, vendor, plugin)
            if entry is not None:
                accelerators.append(entry)
    if env.get("mlxAvailable") is True:
        accelerators.append({"backend": "mlx", "vendor": "mps", "available": True, "devices": []})
    if env.get("mpsAvailable") is True:
        accelerators.append({"backend": "mps", "vendor": "mps", "available": True, "devices": []})
    return accelerators
