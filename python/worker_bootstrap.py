from __future__ import annotations

import errno
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid
from collections import deque
from contextlib import ExitStack
from functools import partial, wraps
from pathlib import Path
from typing import Any, Callable

from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.specifiers import SpecifierSet
from pip._vendor.packaging.utils import canonicalize_name
from pip._vendor.packaging.version import Version

from worker_runtime_external import (
    EXTERNAL_BACKEND,
    apply_environment,
    external_runtime_allowed,
    read_registration,
    without_appimage_libraries,
)
from worker_runtime_lock import RuntimeLockBusy, runtime_lock
from worker_runtime_trash import move_to_trash, start_purge, trash_root
from worker_runtime_transactions import RocmTransaction, RuntimeRecoveryError, RuntimeSpaceError
from worker_platform import machine
from worker_runtime_profiles import (
    BASE_ACCELERATOR_PACKAGES,
    BASE_ACCELERATOR_PREFIXES,
    FINGERPRINT_SCHEMA_VERSION,
    RuntimeProfileError,
    assert_profile_installable,
    accelerator_constraints,
    accelerator_source_records,
    accelerator_versions,
    assert_no_accelerator_overlay,
    backend_spec,
    is_base_accelerator_package,
    recorded_accelerator_identity,
    resolve_profile_for_runtime,
    runtime_fingerprints,
    runtime_state_from_artifact_plan,
    runtime_install_plan,
    verify_accelerator_versions,
    verify_profile_accelerator_sources,
)

MANIFEST_PATH = Path(__file__).with_name("runtime-manifest.json")
RUNTIME_PROBE_MARKER = "__PYMSS_RUNTIME_PROBE__"
# Cold PyTorch imports and first-time audio initialization can each exceed a minute.
RUNTIME_PROBE_TIMEOUT_SECONDS = 180


def _default_runtime_envs_dir() -> Path:
    executable = Path(sys.executable).resolve()
    if executable.parent.name.lower() in {"scripts", "bin"}:
        env_dir = executable.parent.parent
        if (env_dir / "pyvenv.cfg").is_file():
            return env_dir.parent
        return env_dir / "runtime-envs"
    return executable.parent / "runtime-envs"


RUNTIME_ENVS_DIR = Path(os.environ.get("PYMSS_STUDIO_RUNTIME_ENVS_DIR") or _default_runtime_envs_dir())
ACTIVE_RUNTIME_FILE = Path(os.environ.get("PYMSS_STUDIO_ACTIVE_RUNTIME_FILE") or RUNTIME_ENVS_DIR / "active-runtime.json")
BUNDLED_RUNTIME_ENVS_DIR = Path(os.environ["PYMSS_STUDIO_BUNDLED_RUNTIME_ENVS_DIR"]) if os.environ.get("PYMSS_STUDIO_BUNDLED_RUNTIME_ENVS_DIR") else None
ALLOW_DEBUG_RUNTIME_OVERRIDE = os.environ.get("PYMSS_STUDIO_ALLOW_DEBUG_RUNTIME_OVERRIDE") == "1"

# Distribution name -> import name, for the manifest packages whose two names differ.
# Availability is decided with importlib, so an unmapped dashed name can never be found and the
# environment would read as permanently incomplete. Both detection paths — in-process and the
# probe script below — share this table so they can never disagree.
PACKAGE_IMPORT_NAMES = {
    "pysocks": "socks",
    "pyyaml": "yaml",
    "pymss-core": "pymss_core",
    "typing-extensions": "typing_extensions",
}


def _manifest() -> dict[str, Any]:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    for spec in manifest.get("backends", {}).values():
        override = spec.get("platformOverrides", {}).get(sys.platform)
        if isinstance(override, dict):
            spec.update(override)
    return manifest


def _pin_manifest_requirement(requirement: Any, version: str) -> str:
    """Pin a manifest requirement while retaining any extras it declares."""
    spec = str(requirement or "").strip()
    name_match = re.match(r"([A-Za-z0-9_.-]+)", spec)
    name = name_match.group(1) if name_match else "pymss"
    extras_match = re.search(r"(\[[^\]]+\])", spec)
    extras = extras_match.group(1) if extras_match else ""
    return f"{name}{extras}=={version}"


def _manifest_pinned_version(manifest: dict[str, Any], name: str) -> str:
    try:
        requirement = Requirement(str(manifest.get("common", {}).get(name) or ""))
    except Exception:
        return ""
    for specifier in requirement.specifier:
        if specifier.operator in {"==", "==="} and "*" not in specifier.version:
            return specifier.version
    return ""


def _runtime_requirement(name: str, value: Any) -> Requirement:
    requirement = Requirement(str(value))
    if name in {"pymss", "pymss-core"}:
        # Release pins define the bundled baseline, not a ceiling for core updates.
        requirement.specifier = SpecifierSet(
            ",".join(
                f">={spec.version.removesuffix('.*')}" if spec.operator in {"==", "===", "~="} else str(spec)
                for spec in requirement.specifier if spec.operator not in {"<", "<="}
            )
        )
    return requirement


def _supported_backend(backend: str, manifest: dict[str, Any] | None = None) -> tuple[str, dict[str, Any]] | None:
    normalized = str(backend or "").strip().lower()
    if not normalized or "/" in normalized or "\\" in normalized or normalized in {".", ".."}:
        return None
    manifest = manifest or _manifest()
    spec = manifest.get("backends", {}).get(normalized)
    return (normalized, backend_spec(manifest, normalized)) if isinstance(spec, dict) else None


def _emit(event_type: str, payload: dict[str, Any], task_id: str | None = None) -> None:
    from worker_protocol import emit
    emit(event_type, payload, task_id=task_id)


def _serialized_runtime_command(command: Callable[..., int], *, query: bool = False) -> Callable[[dict[str, Any]], int]:
    @wraps(command)
    def run(payload: dict[str, Any]) -> int:
        try:
            # Repairing queries hold the same lock as writers for their entire operation.
            # Read-only installations may only be observed, never repaired or recovered.
            with runtime_lock(RUNTIME_ENVS_DIR / ".runtime-management.lock", allow_read_only=query) as writable:
                if not query:
                    return command(payload)
                with ExitStack() as leases:
                    if writable and sys.platform in {"win32", "darwin", "linux"}:
                        # The console may be importing this interpreter. Keep inventory
                        # available while deferring repairs until the last CLI exits.
                        try:
                            writable = leases.enter_context(runtime_lock(
                                RUNTIME_ENVS_DIR / ".pymss-cli-query.lock", timeout=0, allow_read_only=True,
                            ))
                        except RuntimeLockBusy:
                            writable = False
                    return command(payload, repair=writable)
        except RuntimeLockBusy:
            from worker_protocol import emit_error
            return emit_error(
                "RUNTIME_BUSY",
                "Another runtime operation is in progress. Wait for it to finish and retry.",
                task_id=payload.get("taskId"),
                recoverable=True,
            )
        except RuntimeRecoveryError as exc:
            from worker_protocol import emit_error
            return emit_error("RUNTIME_RECOVERY_FAILED", str(exc), task_id=payload.get("taskId"), recoverable=True,
                              extra={"recoveryRequired": True, "recoveryError": str(exc)})
        except OSError as exc:
            if exc.errno not in {errno.EACCES, errno.EPERM, errno.EROFS}:
                raise
            from worker_protocol import emit_error
            return emit_error(
                "RUNTIME_PERMISSION_DENIED",
                "The runtime directory does not allow this operation.",
                detail=str(exc),
                task_id=payload.get("taskId"),
                recoverable=True,
            )
    return run


def _module_available(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def _resolve_runtime_state_from(file: Path) -> dict[str, Any] | None:
    """Read active-runtime.json and resolve relative pythonPath against its parent dir."""
    try:
        state = json.loads(file.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(state, dict):
        return None
    python_path = state.get("pythonPath")
    if python_path:
        if not isinstance(python_path, str):
            return None
        p = Path(python_path)
        if _reserved_runtime_path(p):
            return None
        if not p.is_absolute():
            resolved = file.parent / p
            if resolved.is_file():
                # Keep the executable link: POSIX venvs locate pyvenv.cfg through argv[0].
                state["pythonPath"] = str(resolved.parent.resolve() / resolved.name)
            else:
                return None
        elif not p.is_file():
            return None
    overlay_path = state.get("overlayPath")
    if overlay_path:
        overlay = Path(str(overlay_path))
        if not overlay.is_absolute():
            overlay = file.parent / overlay
        resolved_overlay = _overlay_path_from_state({"overlayPath": str(overlay)})
        if resolved_overlay is None:
            state.pop("overlayPath", None)
        else:
            state["overlayPath"] = str(resolved_overlay)
    state.pop("source", None)
    return state


def _read_runtime_state() -> dict[str, Any] | None:
    state = _resolve_runtime_state_from(ACTIVE_RUNTIME_FILE)
    if state and state.get("pythonPath"):
        if str(state.get("backend") or "").strip().lower() == EXTERNAL_BACKEND:
            if _external_registration(Path(str(state["pythonPath"]))):
                state["source"] = EXTERNAL_BACKEND
                return state
        supported = _supported_backend(str(state.get("backend") or ""))
        if supported:
            # Rust may persist the active interpreter using the Windows extended-path
            # prefix (``\\?\\``), while the configured runtime root can use a regular
            # drive path.  Normalize the interpreter before deriving its environment
            # directory so an otherwise valid active environment is not discarded.
            state["pythonPath"] = str(_runtime_command_path(Path(str(state["pythonPath"]))))
            try:
                env_dir = _runtime_env_dir_for_python(Path(str(state["pythonPath"])))
            except (OSError, ValueError):
                env_dir = None
            python_path = Path(str(state["pythonPath"]))
            debug_override = bool(state.get("debugOverride")) and ALLOW_DEBUG_RUNTIME_OVERRIDE
            if env_dir and (
                (env_dir.name == supported[0] and (
                    _is_user_runtime_env(env_dir)
                    or _is_bundled_runtime_env(env_dir)
                    or debug_override
                ))
                or _is_bundled_bootstrap_python(python_path)
            ):
                if _is_bundled_runtime_env(env_dir) or _is_bundled_bootstrap_python(python_path):
                    state["source"] = "bundled"
                elif debug_override:
                    state["source"] = "debug"
                return state
    if BUNDLED_RUNTIME_ENVS_DIR:
        bundled = _resolve_runtime_state_from(BUNDLED_RUNTIME_ENVS_DIR / "active-runtime.json")
        if bundled and bundled.get("pythonPath"):
            bundled["source"] = "bundled"
            return bundled
    return None


def _write_runtime_state(state: dict[str, Any]) -> None:
    ACTIVE_RUNTIME_FILE.parent.mkdir(parents=True, exist_ok=True)
    _atomic_write_json(ACTIVE_RUNTIME_FILE, state)


def _atomic_write_json(path: Path, value: dict[str, Any]) -> None:
    _atomic_write_text(path, json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def _atomic_write_text(path: Path, content: str) -> None:
    import tempfile

    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def _env_dir(backend: str) -> Path:
    return RUNTIME_ENVS_DIR / backend


def _env_python_path(backend: str) -> Path:
    env_dir = _env_dir(backend)
    # ``runtime_envs_dir`` can originate from Rust's ``canonicalize`` and therefore carry
    # Windows' ``\\\\?\\`` extended-path prefix.  Passing that path to a venv's Python makes
    # pip build script destinations such as ``Lib\\site-packages\\..\\..\\Scripts``.  The
    # Win32 path parser rejects the ``..`` components under the extended prefix and reports
    # ``[Errno 22] Invalid argument`` while installing entry points (for example ``numba``).
    # Use a normal path for the interpreter whenever it is representable by Win32; keep the
    # extended form for unusually long paths so those installations still retain long-path
    # support.
    candidate = env_dir / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    return _runtime_command_path(candidate)


def _env_state_path(backend: str) -> Path:
    return _env_dir(backend) / "pymss-runtime-state.json"


def _env_log_path(backend: str) -> Path:
    return _env_dir(backend) / "pymss-runtime-install.log"


def _recover_reinstall_backups() -> None:
    import shutil

    if not RUNTIME_ENVS_DIR.is_dir():
        return
    for backup in RUNTIME_ENVS_DIR.glob(".*.reinstalling"):
        backend = backup.name.removeprefix(".").removesuffix(".reinstalling")
        if not _supported_backend(backend):
            continue
        target = _env_dir(backend)
        try:
            state = _read_installed_env_state(backend)
            python_path = _env_python_path(backend)
            if state and python_path.is_file():
                shutil.rmtree(backup)
                continue
            if target.exists():
                shutil.rmtree(target)
            backup.rename(target)
        except OSError:
            continue


def _recover_core_update_transactions() -> None:
    """Recover directory swaps left by releases with transactional core updates.

    New updates run in place, but an older process may have stopped between its two renames.
    Never leave a hidden backup to be mistaken for an installed environment:
    validate the visible directory first, otherwise restore the original copy.
    """
    if not RUNTIME_ENVS_DIR.is_dir():
        return
    for backup in RUNTIME_ENVS_DIR.glob(".*.core-backup"):
        backend = backup.name.removeprefix(".").removesuffix(".core-backup")
        if not _supported_backend(backend):
            continue
        target = _env_dir(backend)
        staging = RUNTIME_ENVS_DIR / f".{backend}.core-updating"
        try:
            target_is_valid = False
            if target.is_dir():
                target_python = _env_python_path(backend)
                if target_python.is_file():
                    try:
                        probed = _probe_python_runtime(target_python, _backend_extra_names(_manifest(), backend))
                        target_is_valid = _runtime_probe_is_ready(backend, probed, _manifest())
                    except Exception:
                        target_is_valid = False
            if target_is_valid:
                # The process may have stopped after promoting the staged directory but before
                # committing its state files. Rebuild the cache from the promoted interpreter so
                # an otherwise successful transaction does not keep advertising the old manifest.
                recovered_state = _discover_runtime_state(
                    backend,
                    target_python,
                    _manifest(),
                    persist=True,
                )
                active_state = _resolve_runtime_state_from(ACTIVE_RUNTIME_FILE)
                if recovered_state and active_state and _same_path(active_state.get("pythonPath"), target_python):
                    _write_runtime_state({
                        **active_state,
                        **recovered_state,
                        "pythonPath": str(target_python),
                    })
                shutil.rmtree(backup, ignore_errors=True)
            else:
                if target.exists():
                    shutil.rmtree(target, ignore_errors=True)
                backup.rename(target)
            if staging.exists():
                shutil.rmtree(staging, ignore_errors=True)
        except OSError:
            # Leave the directories in place for the next startup; deleting either copy here
            # would turn a recoverable interrupted update into data loss.
            continue

    # A staging copy without its backup is never safe to activate: it may have been created
    # before pip completed.  The next update can recreate it from the visible environment.
    for staging in RUNTIME_ENVS_DIR.glob(".*.core-updating"):
        backend = staging.name.removeprefix(".").removesuffix(".core-updating")
        if _supported_backend(backend):
            shutil.rmtree(staging, ignore_errors=True)


def _recover_runtime_transactions() -> None:
    RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).recover()
    _recover_overlay_activation()
    _recover_reinstall_backups()
    _recover_core_update_transactions()


def _runtime_recovery_pending(manifest: dict[str, Any]) -> bool:
    """Observe managed transactions that this installation's recovery can complete."""
    if any((RUNTIME_ENVS_DIR / name).exists() for name in (".rocm-transaction.json", ".overlay-activation.json")):
        return True
    for backend in manifest.get("backends", {}):
        if _supported_backend(backend, manifest) and any(
            (RUNTIME_ENVS_DIR / f".{backend}.{suffix}").exists()
            for suffix in ("reinstalling", "core-backup", "core-updating")
        ):
            return True
    return False


def _bootstrap_python_path() -> Path:
    python_path = Path(os.environ.get("PYMSS_STUDIO_BOOTSTRAP_PYTHON") or sys.executable)
    return python_path if python_path.is_file() else Path(sys.executable)


# Bumped when a fixed install path starts recording trustworthy state. States below this
# version may carry another environment's torch build (see _repaired_env_state).
ENV_STATE_VERSION = 2

PYPI_MIRROR_URLS = {
    "ustc": "https://mirrors.ustc.edu.cn/pypi/web/simple",
    "tsinghua": "https://pypi.tuna.tsinghua.edu.cn/simple",
    "aliyun": "https://mirrors.aliyun.com/pypi/simple",
    "tencent": "https://mirrors.cloud.tencent.com/pypi/simple",
    "pypi": "https://pypi.org/simple",
}


def _resolve_pypi_mirror(mirror: str, locale: str) -> tuple[str, str | None]:
    selected = "ustc" if mirror == "auto" and locale.startswith("zh") else "pypi" if mirror == "auto" else mirror
    return selected, PYPI_MIRROR_URLS.get(selected)


def _backend_extra_names(manifest: dict[str, Any], backend: str | None) -> list[str]:
    return [re.split(r"[<>=!~;\[]", str(extra), maxsplit=1)[0].strip() for extra in manifest["backends"].get(backend or "", {}).get("extras", [])]


def _state_matches_backend(backend: str, state: dict[str, Any]) -> bool:
    """Whether the torch build recorded in an environment's state can belong to that environment.

    MLX ships a CPU torch build, so "cpu" is the correct recording for the mlx backend."""
    recorded = str(state.get("torchBackend") or "")
    if not recorded or recorded.startswith("error:"):
        return True  # Nothing concrete to contradict.
    return recorded == ("cpu" if backend == "mlx" else backend)


def _repaired_env_state(
    backend: str, state: dict[str, Any], *, persist: bool = True, probed: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Re-derive an environment's torch facts from its own interpreter.

    Installs used to record whatever the *active* runtime reported, so a CPU environment
    installed while a CUDA runtime was active kept "2.7.1+cu128" and acceleratorAvailable=true
    forever, and the UI faithfully showed it. Nothing rewrites the file on its own, so the lie
    has to be corrected on read."""
    repaired = dict(state)
    try:
        if probed is None:
            probed = _probe_python_runtime(_env_python_path(backend), _backend_extra_names(_manifest(), backend))
        repaired.update({
            "pythonVersion": probed.get("pythonVersion") or repaired.get("pythonVersion"),
            "torchVersion": probed.get("torchVersion"),
            "torchBackend": probed.get("torchBackend"),
            "acceleratorAvailable": bool(probed.get("acceleratorAvailable")),
            "packages": probed.get("packages") or repaired.get("packages"),
            "packageVersions": probed.get("packageVersions") or repaired.get("packageVersions"),
            "pymssVersion": probed.get("pymssVersion") or repaired.get("pymssVersion"),
            "pymssCoreVersion": probed.get("pymssCoreVersion") or repaired.get("pymssCoreVersion"),
            "stateVersion": ENV_STATE_VERSION,
        })
        if "pymssGraphAvailable" in probed:
            repaired["pymssGraphAvailable"] = bool(probed["pymssGraphAvailable"])
    except Exception:
        # The truth is unavailable (broken or vanished interpreter). Drop the claim rather than
        # repeat a false one, and leave the file untouched so the next read tries again.
        repaired.update({"torchVersion": None, "torchBackend": None, "acceleratorAvailable": False})
        return repaired
    if persist:
        try:
            _atomic_write_json(_env_state_path(backend), repaired)
        except Exception:
            pass
    return repaired


def _read_installed_env_state(
    backend: str, *, repair: bool = True, probed: dict[str, Any] | None = None, allow_probe: bool = True,
) -> dict[str, Any] | None:
    path = _env_state_path(backend)
    try:
        state = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None
    except Exception:
        return None
    if not isinstance(state, dict):
        return None
    if allow_probe and int(state.get("stateVersion") or 1) < ENV_STATE_VERSION and not _state_matches_backend(backend, state):
        state = _repaired_env_state(backend, state, persist=repair, probed=probed)
    state.pop("source", None)
    return state


def _fresh_runtime_state_from_probe(
    backend: str, manifest: dict[str, Any], probed: dict[str, Any],
) -> dict[str, Any]:
    """Project a validated probe into a new cache record, without merging or writing state."""
    manifest_version = manifest.get("manifestVersion")
    if not _manifest_versions_are_satisfied(probed, manifest, backend)[0]:
        # A directory can be runnable while still carrying an older or incomplete dependency
        # set. Do not stamp a newly discovered cache as current in that case.
        manifest_version = None
    return {
        "backend": backend,
        "manifestVersion": manifest_version,
        "stateVersion": ENV_STATE_VERSION,
        "pythonVersion": probed.get("pythonVersion"),
        "torchVersion": probed.get("torchVersion"),
        "torchBackend": probed.get("torchBackend"),
        "acceleratorAvailable": bool(probed.get("acceleratorAvailable")),
        "packages": probed.get("packages"),
        "packageVersions": probed.get("packageVersions"),
        "pymssVersion": probed.get("pymssVersion"),
        "pymssCoreVersion": probed.get("pymssCoreVersion"),
        "pymssGraphAvailable": bool(probed.get("pymssGraphAvailable")),
    }


def _discover_runtime_state(
    backend: str,
    python_path: Path,
    manifest: dict[str, Any],
    *,
    persist: bool,
    probed: dict[str, Any] | None = None,
    report_timeout: bool = False,
) -> dict[str, Any] | None:
    """Rebuild the per-environment record from the interpreter when its cache is absent.

    The directory and interpreter are the durable installation.  ``pymss-runtime-state.json``
    is a cache written after a successful install, so losing it during an overwrite must not
    make an otherwise runnable environment disappear from the environment list.
    """
    try:
        if probed is None:
            probed = _probe_python_runtime(python_path, _backend_extra_names(manifest, backend))
    except subprocess.TimeoutExpired:
        # Inventory needs to distinguish an unverified interpreter from an incomplete install.
        # Never persist this temporary status or pass it to installation and recovery.
        return {"probeTimedOut": True} if report_timeout else None
    except Exception:
        return None
    if not _runtime_probe_is_ready(backend, probed, manifest):
        return None
    state = _fresh_runtime_state_from_probe(backend, manifest, probed)
    if persist:
        try:
            _atomic_write_json(_env_state_path(backend), state)
        except OSError:
            pass
    return state


# PCI vendor IDs. Used to name the GPU vendor without depending on torch: a machine running
# a CPU-only environment reports torch.cuda.is_available() == False even with an NVIDIA card,
# which is exactly the case where a CUDA recommendation matters most.
_PCI_VENDORS = {"10de": "nvidia", "1002": "amd", "1022": "amd", "8086": "intel"}


def _vendor_from_pci_id(value: str) -> str | None:
    text = str(value or "").strip().lower()
    if text.startswith("0x"):
        text = text[2:]
    return _PCI_VENDORS.get(text[-4:]) if len(text) >= 4 else None


def _windows_gpu_adapters() -> list[tuple[str, str]]:
    """``(vendor, adapter name)`` of each display adapter with a known vendor."""
    import ctypes
    from ctypes import wintypes

    class DISPLAY_DEVICEW(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("DeviceName", wintypes.WCHAR * 32),
            ("DeviceString", wintypes.WCHAR * 128),
            ("StateFlags", wintypes.DWORD),
            ("DeviceID", wintypes.WCHAR * 128),
            ("DeviceKey", wintypes.WCHAR * 128),
        ]

    enum_display_devices = ctypes.windll.user32.EnumDisplayDevicesW
    enum_display_devices.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(DISPLAY_DEVICEW), wintypes.DWORD]
    enum_display_devices.restype = wintypes.BOOL

    adapters: list[tuple[str, str]] = []
    index = 0
    while index < 32:  # Bounded: mirroring drivers can otherwise enumerate indefinitely.
        device = DISPLAY_DEVICEW()
        device.cb = ctypes.sizeof(DISPLAY_DEVICEW)
        if not enum_display_devices(None, index, ctypes.byref(device), 0):
            break
        index += 1
        match = re.search(r"VEN_([0-9A-Fa-f]{4})", device.DeviceID or "")
        vendor = _vendor_from_pci_id(match.group(1)) if match else None
        # An adapter is listed once per output.
        if vendor and (vendor, device.DeviceString) not in adapters:
            adapters.append((vendor, device.DeviceString))
    return adapters


def _windows_gpu_vendors() -> list[str]:
    return list(dict.fromkeys(vendor for vendor, _name in _windows_gpu_adapters()))


LINUX_DRM_ROOT = Path("/sys/class/drm")


def _linux_gpu_vendors(drm_root: Path | None = None) -> list[str]:
    vendors: list[str] = []
    for path in sorted((drm_root or LINUX_DRM_ROOT).glob("card*/device/vendor")):
        try:
            vendor = _vendor_from_pci_id(path.read_text(encoding="utf-8"))
        except OSError:
            continue
        if vendor and vendor not in vendors:
            vendors.append(vendor)
    return vendors


# Device names from the PCI ID database shipped with pciutils/hwdata, searched in this order.
PCI_ID_DATABASES = (Path("/usr/share/hwdata/pci.ids"), Path("/usr/share/misc/pci.ids"), Path("/usr/share/pci.ids"))


def _linux_intel_gpu_names(drm_root: Path | None = None, databases: tuple[Path, ...] = PCI_ID_DATABASES) -> list[str]:
    """Product names of the Intel GPUs in sysfs, looked up in the PCI ID database."""
    device_ids: set[str] = set()
    for path in sorted((drm_root or LINUX_DRM_ROOT).glob("card*/device/vendor")):
        try:
            if _vendor_from_pci_id(path.read_text(encoding="utf-8")) == "intel":
                device_ids.add(path.with_name("device").read_text(encoding="utf-8").strip().lower().removeprefix("0x"))
        except OSError:
            continue
    database = next((candidate for candidate in databases if candidate.is_file()), None)
    if not device_ids or database is None:
        return []
    names: list[str] = []
    in_intel = False
    with database.open(encoding="utf-8", errors="replace") as lines:
        for line in lines:
            if not line.strip() or line.startswith("#"):
                continue
            if not line[0].isspace():
                if in_intel:
                    break
                in_intel = line.lower().startswith("8086 ")
            elif in_intel and line.startswith("\t") and not line.startswith("\t\t"):
                device_id, _, name = line.strip().partition(" ")
                if device_id.lower() in device_ids:
                    names.append(name.strip())
    return names


# PyTorch XPU is validated on Intel Arc graphics (A/B-Series cards and Core Ultra processors with
# Arc graphics) and the Data Center GPU Max Series; Iris Xe and UHD graphics are not supported.
_DISCRETE_XPU_GPU = re.compile(r"\bArc\b(?:\(TM\)|\u2122)?\s+(?:Pro\s+)?[AB]\d{2,3}[A-Z]?\b|Data Center GPU Max")
_INTEGRATED_XPU_GPU = re.compile(r"\bArc\b")


def _xpu_gpu_class(names: list[str]) -> str | None:
    """``discrete`` or ``integrated`` when one of the Intel GPU ``names`` supports PyTorch XPU."""
    if any(_DISCRETE_XPU_GPU.search(name) for name in names):
        return "discrete"
    return "integrated" if any(_INTEGRATED_XPU_GPU.search(name) for name in names) else None


def _detect_xpu_gpu() -> str | None:
    """Best-effort class of an XPU-capable Intel GPU, never raising. Unknown names yield None."""
    try:
        if sys.platform == "win32":
            return _xpu_gpu_class([name for vendor, name in _windows_gpu_adapters() if vendor == "intel"])
        if sys.platform.startswith("linux"):
            return _xpu_gpu_class(_linux_intel_gpu_names())
    except Exception:
        return None
    return None


def _detect_gpu_vendors() -> list[str]:
    """Best-effort GPU vendor list, never raising. macOS is deliberately absent: the backend
    there follows from the CPU architecture, which platform.machine() already answers."""
    try:
        if sys.platform == "win32":
            return _windows_gpu_vendors()
        if sys.platform.startswith("linux"):
            return _linux_gpu_vendors()
    except Exception:
        return []
    return []


def _dir_size_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(str(path), onerror=lambda _exc: None):
        for name in files:
            try:
                entry = Path(root) / name
                # Symlinks (common in POSIX venvs) point outside the env; don't double count.
                if entry.is_symlink():
                    continue
                total += entry.stat().st_size
            except OSError:
                continue
    return total


def _incomplete_env_backends(manifest: dict[str, Any], *, repair: bool = True) -> list[str]:
    """Backends whose venv exists but never recorded an install state.

    An interrupted or failed install leaves the venv behind (state is only written on
    success), so these directories can hold gigabytes while not counting as installed.
    Reporting them is what lets the UI offer to reclaim the space."""
    incomplete: list[str] = []
    for backend in manifest.get("backends", {}):
        python_path = _env_python_path(backend)
        if not python_path.is_file():
            continue
        state = _read_installed_env_state(backend, repair=repair)
        if state and str(state.get("backend") or "").strip().lower() in {"", backend}:
            continue
        if _discover_runtime_state(backend, python_path, manifest, persist=repair, report_timeout=True) is None:
            incomplete.append(backend)
    return incomplete


def _env_size_targets(manifest: dict[str, Any]) -> dict[str, Path]:
    """Backends that own a dedicated directory on disk, in the same priority order as
    _installed_envs(). The bootstrap interpreter is deliberately absent: it is the app's own
    runtime, not a removable environment, so reporting a size for it would be misleading."""
    targets: dict[str, Path] = {}
    for backend in manifest.get("backends", {}):
        if _env_python_path(backend).is_file():
            targets[backend] = _env_dir(backend)
    if BUNDLED_RUNTIME_ENVS_DIR and BUNDLED_RUNTIME_ENVS_DIR.is_dir():
        for backend in manifest.get("backends", {}):
            if backend in targets:
                continue
            bundled_env = BUNDLED_RUNTIME_ENVS_DIR / backend
            bundled_python = bundled_env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
            if bundled_python.is_file():
                targets[backend] = bundled_env
    return targets


def _probe_environment(
    overlay_path: Path | None = None, *, python_path: Path | None = None, environment: dict[str, Any] | None = None,
) -> dict[str, str]:
    """Environment for a runtime subprocess.

    ``environment`` is the variable delta of a registered environment's initialization script.
    It is looked up for ``python_path`` when not given; an empty delta still marks a registered
    interpreter, which must not load the libraries mounted for Studio itself.
    """
    env = os.environ.copy()
    env.pop("PYTHONHOME", None)
    if sys.platform == "darwin" and python_path and _is_bundled_bootstrap_python(python_path):
        env["PYTHONHOME"] = str(BUNDLED_RUNTIME_ENVS_DIR.parent)
    env["PYTHONNOUSERSITE"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if overlay_path:
        env["PYTHONPATH"] = str(overlay_path)
    else:
        env.pop("PYTHONPATH", None)
    roots = [RUNTIME_ENVS_DIR, *([BUNDLED_RUNTIME_ENVS_DIR] if BUNDLED_RUNTIME_ENVS_DIR else [])]
    retained = []
    for value in env.get("PATH", "").split(os.pathsep):
        path = Path(value)
        contaminated = False
        for root in roots:
            try:
                parts = path.resolve().relative_to(root.resolve()).parts
            except (ValueError, OSError):
                continue
            if any(part.lower() == "rocm" or part.lower().startswith((".rocm-", "_rocm_sdk")) for part in parts):
                contaminated = True
                break
        if not contaminated:
            retained.append(value)
    if python_path:
        target_root = _runtime_env_dir_for_python(python_path)
        if target_root.name.lower() == "rocm" and python_path.is_file():
            from worker_runtime_paths import discover_rocm_native_paths, resolve_rocm_native_paths
            state = _read_json_object(target_root / "pymss-runtime-state.json") or {}
            native = state if any(name in state for name in ("nativeToolDirs", "nativeLibraryDirs")) else discover_rocm_native_paths(target_root, python_path)
            directories = resolve_rocm_native_paths(target_root, native)
            retained = [*directories["nativeToolDirs"], *directories["nativeLibraryDirs"], *retained]
    env["PATH"] = os.pathsep.join(dict.fromkeys(retained))
    if environment is None and python_path is not None:
        registration = _external_registration(python_path)
        environment = registration["environment"] if registration else None
    if environment is not None:
        env = apply_environment(without_appimage_libraries(env), environment)
    return env


def _external_registration(python_path: Path) -> dict[str, Any] | None:
    """The registration record when ``python_path`` is the registered external interpreter."""
    if not external_runtime_allowed():
        return None
    registration = read_registration(RUNTIME_ENVS_DIR)
    if registration and _same_path(registration["pythonPath"], _runtime_command_path(python_path)):
        return registration
    return None


def _verify_runtime_audio(
    python_path: Path, overlay_path: Path | None = None, *, core_api: bool = False, environment: dict[str, Any] | None = None,
) -> None:
    """Exercise lazy imports and decoding before committing an installed environment."""
    completed = subprocess.run(
        [
            str(_runtime_command_path(python_path)),
            str(_runtime_command_path(Path(__file__).with_name("runtime_audio_probe.py"))),
            *(["--check-core"] if core_api else []),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=RUNTIME_PROBE_TIMEOUT_SECONDS,
        env={**_probe_environment(overlay_path, python_path=python_path, environment=environment), "PYTHONDONTWRITEBYTECODE": "1"},
    )
    if completed.returncode:
        lines = completed.stderr.strip().splitlines()
        reason = lines[-1][:500] if lines else f"exit code {completed.returncode}"
        label = "Runtime compatibility verification" if core_api else "Runtime audio decoder verification"
        raise RuntimeError(f"{label} failed: {reason}")


def _probe_python_runtime(
    python_path: Path,
    extras: list[str] | None = None,
    overlay_path: Path | None = None,
    *,
    environment: dict[str, Any] | None = None,
) -> dict[str, Any]:
    extras = extras or []
    package_names = list(_manifest()["common"].keys()) + extras
    script = """
import importlib.util, json, platform, sys
from importlib import metadata
if sys.platform == "win32":
    # This interpreter runs without the Studio worker directory on sys.path.
    import runpy
    runpy.run_path(%PLATFORM_HELPER%)["use_windows_platform_fallback"]()
packages = json.loads(%PACKAGES%)
mapping = json.loads(%MAPPING%)
accelerator_names = json.loads(%ACCELERATOR_NAMES%)
accelerator_prefixes = tuple(json.loads(%ACCELERATOR_PREFIXES%))
def is_accelerator(name):
    name = __import__('re').sub(r'[-_.]+', '-', name).lower()
    return name in accelerator_names or name.startswith(accelerator_prefixes)
result = {'pythonVersion': platform.python_version(), 'torchVersion': None, 'torchBackend': 'missing', 'acceleratorAvailable': False, 'packages': {}, 'packageVersions': {}, 'pymssVersion': None, 'pymssCoreVersion': None, 'pymssGraphAvailable': False}
for name in packages:
    result['packages'][name] = importlib.util.find_spec(mapping.get(name, name)) is not None
    try:
        result['packageVersions'][name] = metadata.version(name)
    except metadata.PackageNotFoundError:
        result['packageVersions'][name] = None
result['pymssVersion'] = result['packageVersions'].get('pymss')
result['pymssCoreVersion'] = result['packageVersions'].get('pymss-core')
try:
    result['pymssGraphAvailable'] = importlib.util.find_spec('pymss.graph') is not None
except Exception:
    result['pymssGraphAvailable'] = False
result['acceleratorPackages'] = {
    dist.metadata['Name']: dist.version for dist in metadata.distributions()
    if dist.metadata.get('Name') and is_accelerator(dist.metadata['Name'])
}
if importlib.util.find_spec('torch') is not None:
    try:
        import torch
        result['torchVersion'] = torch.__version__
        hip = getattr(torch.version, 'hip', None)
        cuda = getattr(torch.version, 'cuda', None)
        xpu_version = getattr(torch.version, 'xpu', None)
        package = str(getattr(torch, '__version__', '') or '')
        if isinstance(hip, str) and hip:
            result['torchBackend'] = 'rocm'
        elif isinstance(cuda, str) and cuda:
            result['torchBackend'] = 'cuda'
        elif (isinstance(xpu_version, str) and xpu_version) or '+xpu' in package:
            result['torchBackend'] = 'xpu'
        else:
            result['torchBackend'] = 'cpu'
        result['acceleratorAvailable'] = False
        if result['torchBackend'] == 'xpu':
            xpu = getattr(torch, 'xpu', None)
            is_available = getattr(xpu, 'is_available', None)
            try:
                result['acceleratorAvailable'] = bool(callable(is_available) and is_available() is True)
            except Exception:
                result['acceleratorAvailable'] = False
        else:
            result['acceleratorAvailable'] = bool(torch.cuda.is_available())
    except Exception as exc:
        result['torchBackend'] = f'error:{exc}'
print(chr(10) + %RESULT_MARKER% + json.dumps(result, ensure_ascii=False), flush=True)
""".replace("%PLATFORM_HELPER%", repr(str(Path(__file__).with_name("worker_platform.py")))) \
   .replace("%PACKAGES%", repr(json.dumps(package_names))) \
   .replace("%MAPPING%", repr(json.dumps(PACKAGE_IMPORT_NAMES))) \
   .replace("%ACCELERATOR_NAMES%", repr(json.dumps(BASE_ACCELERATOR_PACKAGES))) \
   .replace("%ACCELERATOR_PREFIXES%", repr(json.dumps(BASE_ACCELERATOR_PREFIXES))) \
   .replace("%RESULT_MARKER%", repr(RUNTIME_PROBE_MARKER))
    try:
        output = subprocess.check_output(
            [str(python_path), "-c", script],
            text=True,
            encoding="utf-8",
            errors="replace",
            stderr=subprocess.PIPE,
            env=_probe_environment(overlay_path, python_path=python_path, environment=environment),
            timeout=RUNTIME_PROBE_TIMEOUT_SECONDS,
        )
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
        # Keep the exception type and exit status without logging the entire inline script.
        error.cmd = "Python runtime probe"
        raise
    # SDK initialization can print warnings even when Torch imports correctly.
    # Only our framed response is authoritative; retain clean JSON compatibility.
    responses = [line[len(RUNTIME_PROBE_MARKER):] for line in output.splitlines()
                 if line.startswith(RUNTIME_PROBE_MARKER)]
    if len(responses) > 1:
        raise ValueError("Python runtime probe returned multiple responses")
    result = json.loads(responses[0] if responses else output)
    if (
        not isinstance(result, dict)
        or not isinstance(result.get("pythonVersion"), str)
        or not isinstance(result.get("packages"), dict)
        or not isinstance(result.get("packageVersions"), dict)
        or not isinstance(result.get("torchBackend"), str)
        or not isinstance(result.get("acceleratorAvailable"), bool)
        or not isinstance(result.get("pymssGraphAvailable"), bool)
        or any(not isinstance(result["packages"].get(name), bool) for name in package_names)
        or any(
            name not in result["packageVersions"]
            or not isinstance(result["packageVersions"][name], (str, type(None)))
            for name in package_names
        )
        or ("acceleratorPackages" in result and (
            not isinstance(result["acceleratorPackages"], dict)
            or any(not isinstance(name, str) or not isinstance(version, str)
                   for name, version in result["acceleratorPackages"].items())
        ))
    ):
        raise ValueError("Python runtime probe returned an incomplete response")
    return result


def _probe_python_package_versions(
    python_path: Path,
    package_names: list[str],
    overlay_path: Path | None = None,
) -> dict[str, str | None]:
    if not python_path.is_file() or not package_names:
        return {}
    script = """
import json
from importlib import metadata
names = json.loads(%NAMES%)
result = {}
for name in names:
    try:
        result[name] = metadata.version(name)
    except metadata.PackageNotFoundError:
        result[name] = None
print(json.dumps(result, ensure_ascii=False))
""".replace("%NAMES%", repr(json.dumps(package_names)))
    try:
        output = subprocess.check_output(
            [str(python_path), "-c", script],
            text=True,
            encoding="utf-8",
            errors="replace",
            env=_probe_environment(overlay_path, python_path=python_path),
            timeout=30,
        )
        data = json.loads(output.strip() or "{}")
        return {name: (str(data.get(name)) if data.get(name) else None) for name in package_names}
    except Exception:
        return {}


def _installed_envs(
    manifest: dict[str, Any], *, repair: bool = True,
    active_python: Path | None = None, active_probe: dict[str, Any] | None = None,
    active_state: dict[str, Any] | None = None, timed_out_python: Path | None = None,
) -> list[dict[str, Any]]:
    # A timeout is authoritative for this refresh only. Keep cached entries for display.
    def timed_out(python_path: Path) -> bool:
        return timed_out_python is not None and _same_path(python_path, timed_out_python)

    def live_probe_for(python_path: Path, names: list[str]) -> dict[str, Any] | None:
        # A request may ask about a different backend than the active one. Reuse only
        # facts from this interpreter that cover every package required by the caller.
        if active_python and active_probe and _same_path(python_path, active_python):
            packages = active_probe.get("packages") or {}
            versions = active_probe.get("packageVersions") or {}
            if all(name in packages and name in versions for name in names):
                # Match the caller's own probe shape, so unrelated extras are not
                # added to a discovered or repaired environment's persisted cache.
                return {
                    **active_probe,
                    "packages": {name: packages[name] for name in names},
                    "packageVersions": {name: versions[name] for name in names},
                }
        return None

    def core_versions(python_path: Path, state: dict[str, Any] | None = None) -> dict[str, str | None]:
        if timed_out(python_path) or (state and state.get("probeTimedOut")):
            return {}
        names = ["pymss", "pymss-core"]
        probed = live_probe_for(python_path, names)
        if probed is not None:
            versions = probed["packageVersions"]
            return {name: str(versions[name]) if versions[name] else None for name in names}
        overlay = _overlay_path_from_state(state)
        return (
            _probe_python_package_versions(python_path, names, overlay)
            if overlay
            else _probe_python_package_versions(python_path, names)
        )

    items: list[dict[str, Any]] = []
    seen_backends: set[str] = set()
    # User-managed environments (highest priority)
    for backend in manifest.get("backends", {}):
        env_dir = _env_dir(backend)
        if repair and env_dir.is_dir() and not _is_bundled_runtime_env(env_dir):
            try:
                configuration_changed = _repair_runtime_venv_config(env_dir)
                configuration_changed = _make_posix_venv_relocatable(env_dir) or configuration_changed
            except OSError:
                configuration_changed = True
            if configuration_changed and active_python and _same_path(_env_python_path(backend), active_python):
                # Repair may replace the base interpreter or its configuration. A
                # probe from before that change is not valid for subsequent reads.
                active_probe = None
        python_path = _env_python_path(backend)
        probed = live_probe_for(python_path, _manifest_requirement_names(manifest, backend))
        state = _read_installed_env_state(backend, repair=repair, probed=probed, allow_probe=not timed_out(python_path))
        if state and str(state.get("backend") or "").strip().lower() not in {"", backend}:
            state = None
        if python_path.is_file() and state is None and not timed_out(python_path):
            state = _discover_runtime_state(backend, python_path, manifest, persist=repair, probed=probed, report_timeout=True)
        if state and python_path.is_file():
            package_versions = core_versions(python_path, state)
            items.append({
                **state,
                "backend": backend,
                "pythonPath": str(python_path),
                "logPath": str(_env_log_path(backend)),
                "health": _runtime_health(backend, state, manifest),
                "coreUpdateSupported": repair,
                "packageVersions": {**(state.get("packageVersions") or {}), **package_versions},
                "pymssVersion": (package_versions.get("pymss") or state.get("pymssVersion")),
                "pymssCoreVersion": (package_versions.get("pymss-core") or state.get("pymssCoreVersion")),
            })
            seen_backends.add(backend)
    bundled_state = _resolve_runtime_state_from(BUNDLED_RUNTIME_ENVS_DIR / "active-runtime.json") if BUNDLED_RUNTIME_ENVS_DIR else None
    if bundled_state:
        bundled_state["source"] = "bundled"
    bundled_python = _bundled_bootstrap_python()
    bundled_backend = str(bundled_state.get("backend") or "") if bundled_state else ""
    if (
        bundled_state
        and bundled_state.get("source") == "bundled"
        and bundled_python
        and not timed_out(bundled_python)
        and bundled_backend in manifest.get("backends", {})
        and bundled_backend not in seen_backends
    ):
        try:
            probed = live_probe_for(bundled_python, _manifest_requirement_names(manifest, bundled_backend))
            if probed is None:
                overlay = _overlay_path_from_state(active_state) if active_state and _same_path(active_state.get("pythonPath"), bundled_python) else None
                probed = (
                    _probe_python_runtime(bundled_python, _backend_extra_names(manifest, bundled_backend), overlay)
                    if overlay
                    else _probe_python_runtime(bundled_python, _backend_extra_names(manifest, bundled_backend))
                )
            if _runtime_probe_is_ready(bundled_backend, probed, manifest):
                bundled_live_state = {
                    **bundled_state,
                    **(active_state if active_state and _same_path(active_state.get("pythonPath"), bundled_python) else {}),
                    "packages": probed.get("packages"),
                    "packageVersions": probed.get("packageVersions"),
                    "torchBackend": probed.get("torchBackend"),
                }
                effective_state = {
                    **bundled_state,
                    **(active_state if active_state and _same_path(active_state.get("pythonPath"), bundled_python) else {}),
                }
                items.append({
                    **effective_state,
                    "backend": bundled_backend,
                    "pythonPath": str(bundled_python),
                    "source": "bundled",
                    "health": _runtime_health(bundled_backend, bundled_live_state, manifest),
                    "coreUpdateSupported": repair,
                    "packages": probed.get("packages"),
                    "packageVersions": probed.get("packageVersions"),
                    "pymssVersion": probed.get("pymssVersion"),
                    "pymssCoreVersion": probed.get("pymssCoreVersion"),
                    "pymssGraphAvailable": bool(probed.get("pymssGraphAvailable")),
                })
        except Exception:
            pass
    if BUNDLED_RUNTIME_ENVS_DIR and BUNDLED_RUNTIME_ENVS_DIR.is_dir():
        for backend in manifest.get("backends", {}):
            if backend in seen_backends:
                continue
            bundled_env = BUNDLED_RUNTIME_ENVS_DIR / backend
            bundled_state_path = bundled_env / "pymss-runtime-state.json"
            bundled_python = bundled_env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
            if not bundled_python.is_file():
                continue
            try:
                state = json.loads(bundled_state_path.read_text(encoding="utf-8")) if bundled_state_path.is_file() else None
            except Exception:
                state = None
            if isinstance(state, dict) and str(state.get("backend") or "").strip().lower() not in {"", backend}:
                state = None
            if not isinstance(state, dict):
                if timed_out(bundled_python):
                    continue
                probed = live_probe_for(bundled_python, _manifest_requirement_names(manifest, backend))
                state = _discover_runtime_state(backend, bundled_python, manifest, persist=False, probed=probed, report_timeout=True)
            if not state:
                continue
            effective_state = {
                **state,
                **(active_state if active_state and _same_path(active_state.get("pythonPath"), bundled_python) else {}),
            }
            package_versions = core_versions(bundled_python, effective_state)
            items.append({
                **effective_state,
                "backend": backend,
                "pythonPath": str(bundled_python),
                "source": "bundled",
                "health": _runtime_health(backend, effective_state, manifest),
                "coreUpdateSupported": repair,
                "packageVersions": {**(effective_state.get("packageVersions") or {}), **package_versions},
                "pymssVersion": package_versions.get("pymss") or effective_state.get("pymssVersion"),
                "pymssCoreVersion": package_versions.get("pymss-core") or effective_state.get("pymssCoreVersion"),
                "pymssGraphAvailable": effective_state.get("pymssGraphAvailable"),
            })
            seen_backends.add(backend)
    external = _external_runtime_entry(manifest, active_state)
    if external:
        items.append(external)
    return items


def _external_runtime_entry(manifest: dict[str, Any], active_state: dict[str, Any] | None) -> dict[str, Any] | None:
    """The registered external environment, described from its last verified installation."""
    registration = read_registration(RUNTIME_ENVS_DIR) if external_runtime_allowed() else None
    if not registration:
        return None
    from worker_runtime_external import _public_registration, registration_path

    python_path = Path(registration["pythonPath"])
    log_path = registration_path(RUNTIME_ENVS_DIR).with_name("pymss-runtime-install.log")
    entry = {
        **_public_registration(registration),
        **({"logPath": str(log_path)} if log_path.is_file() else {}),
        **(active_state if active_state and _same_path(active_state.get("pythonPath"), python_path) else {}),
        "backend": EXTERNAL_BACKEND,
        "source": EXTERNAL_BACKEND,
        "pythonPath": str(python_path),
        "coreUpdateSupported": False,
    }
    available = python_path.is_file() and _overlay_path_from_state(registration) is not None
    entry["health"] = _runtime_health(EXTERNAL_BACKEND, entry, manifest) if available else "broken"
    return entry


def _same_path(left: Any, right: Any) -> bool:
    try:
        left_path = _normal_runtime_path(Path(str(left))) if os.name == "nt" else str(left)
        right_path = _normal_runtime_path(Path(str(right))) if os.name == "nt" else str(right)
        return os.path.normcase(os.path.normpath(left_path)) == os.path.normcase(os.path.normpath(right_path))
    except Exception:
        return False


def _envs_with_live_active(
    manifest: dict[str, Any],
    active_python: Path | None,
    active_probe: dict[str, Any] | None,
    active_state: dict[str, Any] | None = None,
    *,
    repair: bool = True,
    timed_out_python: Path | None = None,
) -> list[dict[str, Any]]:
    """Installed environments, with the active one's torch facts taken from the live probe.

    A packaged environment records its state on the build machine, which has no GPU, so a
    CUDA environment may claim acceleratorAvailable=false forever. The active
    environment was just probed for real, so prefer that answer over the recording. Idle
    environments keep their recorded state — probing each one would spawn an interpreter per
    environment on every refresh."""
    environments = _installed_envs(
        manifest,
        repair=repair,
        active_python=active_python,
        active_probe=active_probe,
        active_state=active_state,
        timed_out_python=timed_out_python,
    )
    if not active_probe or not active_python:
        return environments
    for entry in environments:
        if not _same_path(entry.get("pythonPath"), active_python):
            continue
        active_state = {
            **entry,
            "packages": {**(entry.get("packages") or {}), **(active_probe.get("packages") or {})},
            "packageVersions": {**(entry.get("packageVersions") or {}), **(active_probe.get("packageVersions") or {})},
            "torchBackend": active_probe.get("torchBackend"),
        }
        entry.update({
            "torchVersion": active_probe.get("torchVersion"),
            "torchBackend": active_probe.get("torchBackend"),
            "acceleratorAvailable": bool(active_probe.get("acceleratorAvailable")),
            "health": _runtime_health(str(entry.get("backend") or ""), active_state, manifest),
            # Merged, not replaced: the probe's extras follow the requested backend, so a
            # replace could drop a key (mlx) the recording legitimately carries.
            "packages": {**(entry.get("packages") or {}), **(active_probe.get("packages") or {})},
            "packageVersions": {**(entry.get("packageVersions") or {}), **(active_probe.get("packageVersions") or {})},
            "pymssVersion": active_probe.get("pymssVersion") or entry.get("pymssVersion"),
            "pymssCoreVersion": active_probe.get("pymssCoreVersion") or entry.get("pymssCoreVersion"),
        })
        if "pymssGraphAvailable" in active_probe:
            entry["pymssGraphAvailable"] = bool(active_probe["pymssGraphAvailable"])
        if "activationValidation" in active_probe:
            entry["activationValidation"] = active_probe["activationValidation"]
        break
    return environments


def _latest_pypi_version(distribution: str, channel: str = "stable") -> str | None:
    url = f"https://pypi.org/pypi/{distribution}/json"
    with urllib.request.urlopen(url, timeout=12) as response:
        payload = json.loads(response.read().decode("utf-8"))
    versions = []
    for version, files in payload.get("releases", {}).items():
        try:
            parsed = Version(version)
        except ValueError:
            continue
        if not files or all(file.get("yanked", False) for file in files):
            continue
        if channel != "prerelease" and parsed.is_prerelease:
            continue
        versions.append(parsed)
    return str(max(versions)) if versions else None


def _runtime_env_dir_for_python(python_path: Path) -> Path:
    return python_path.parent.parent if python_path.parent.name.lower() in {"scripts", "bin"} else python_path.parent


def _path_is_within(path: Path, root: Path) -> bool:
    """Check containment while accepting mixed regular/extended Windows path spellings."""
    candidates = [(path, root)]
    normalized_path = Path(_normal_runtime_path(path))
    normalized_root = Path(_normal_runtime_path(root))
    if normalized_path != path or normalized_root != root:
        candidates.append((normalized_path, normalized_root))
    for child, parent in candidates:
        try:
            if child.resolve().is_relative_to(parent.resolve()):
                return True
        except (OSError, ValueError):
            continue
    return False


def _is_user_runtime_env(env_dir: Path) -> bool:
    # ``canonicalize`` on Windows can add ``\\?\\`` to one side only.  Compare both
    # spellings so a short-path command path still belongs to the configured runtime root
    # and is not rejected as an outside interpreter.  The original spelling is retained as
    # the first candidate so genuinely long paths keep their extended-path support.
    return _path_is_within(env_dir, RUNTIME_ENVS_DIR) and not _reserved_runtime_path(env_dir)


def _is_bundled_runtime_env(env_dir: Path) -> bool:
    if not BUNDLED_RUNTIME_ENVS_DIR:
        return False
    return _path_is_within(env_dir, BUNDLED_RUNTIME_ENVS_DIR) and not _reserved_runtime_path(env_dir)


def _reserved_runtime_path(path: Path) -> bool:
    parts = Path(_normal_runtime_path(path)).resolve().parts
    return any(part.lower().startswith((".rocm-", ".rocm.")) for part in parts)


def _bundled_bootstrap_python() -> Path | None:
    if not BUNDLED_RUNTIME_ENVS_DIR:
        return None
    runtime_root = BUNDLED_RUNTIME_ENVS_DIR.parent
    candidates = [
        runtime_root / "python.exe",
        runtime_root / "bin" / "python3",
        runtime_root / "bin" / "python",
    ]
    return next((path for path in candidates if path.is_file()), None)


def _is_bundled_bootstrap_python(path: Path) -> bool:
    bundled = _bundled_bootstrap_python()
    try:
        return bool(
            bundled
            and _same_path(path.parent.resolve(), bundled.parent.resolve())
            and _same_path(path.resolve(), bundled.resolve())
        )
    except OSError:
        return False


def _runtime_overlay_root() -> Path:
    return RUNTIME_ENVS_DIR / ".overlays"


def _runtime_overlay_selection_path(backend: str, python_path: Path | None = None) -> Path:
    suffix = ""
    if python_path is not None:
        identity = os.path.normcase(_normal_runtime_path(_runtime_command_path(python_path)))
        suffix = "-" + hashlib.sha256(identity.encode()).hexdigest()[:24]
    return _runtime_overlay_root() / backend / f"active-overlay{suffix}.json"


def _read_json_object(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _recover_overlay_activation() -> None:
    journal = RUNTIME_ENVS_DIR / ".overlay-activation.json"
    transaction = _read_json_object(journal)
    if not transaction:
        return
    backend = str(transaction.get("backend") or "")
    if not _supported_backend(backend):
        raise ValueError("Invalid runtime activation transaction")
    active = _read_json_object(ACTIVE_RUNTIME_FILE) or {}
    committed = active.get("activationId") == transaction["nextState"]["activationId"]
    selection = transaction["nextState"] if committed else transaction.get("previousSelection")
    path = _runtime_overlay_selection_path(backend)
    if selection is None:
        path.unlink(missing_ok=True)
    else:
        _atomic_write_json(path, selection)
    journal.unlink()


def _commit_runtime_overlay(state: dict[str, Any]) -> None:
    journal = RUNTIME_ENVS_DIR / ".overlay-activation.json"
    state["activationId"] = uuid.uuid4().hex
    selection = _runtime_overlay_selection_path(str(state["backend"]))
    previous_selection = _read_json_object(selection)
    if previous_selection and previous_selection.get("pythonPath") and state.get("pythonPath") and not _same_path(previous_selection["pythonPath"], state["pythonPath"]):
        # Keep the latest verified selection for the other installation source
        # before the backend-wide index starts referring to the active source.
        _atomic_write_json(_runtime_overlay_selection_path(state["backend"], Path(previous_selection["pythonPath"])), previous_selection)
    _atomic_write_json(journal, {
        "backend": state["backend"], "nextState": state,
        "previousSelection": previous_selection,
    })
    try:
        _atomic_write_json(selection, state)
        # This single atomic replacement is the commit point. Recovery completes
        # or undoes the secondary index according to this authoritative record.
        _write_runtime_state(state)
    except Exception:
        _recover_overlay_activation()
        if (_read_json_object(ACTIVE_RUNTIME_FILE) or {}).get("activationId") != state["activationId"]:
            raise
    else:
        try:
            _recover_overlay_activation()
        except OSError:
            # The authoritative state is committed. The durable journal repairs
            # the secondary index on the next management operation.
            pass


def _cache_core_runtime_state(env_dir: Path, state_path: Path, python_path: Path, state: dict[str, Any], append_log: Callable[[str, str], None]) -> None:
    if _is_bundled_runtime_env(env_dir) or _is_bundled_bootstrap_python(python_path):
        return
    cached = {key: value for key, value in state.items() if key not in {"pythonPath", "logPath", "activatedAt", "source"}}
    try:
        _atomic_write_json(state_path, cached)
    except OSError as error:
        append_log("warning", f"Runtime activated; environment cache could not be updated: {error}")


def _core_update_identity(state: dict[str, Any], versions: dict[str, Any], manifest: dict[str, Any]) -> str:
    identity = {
        "backend": state.get("backend"),
        "python": os.path.normcase(_normal_runtime_path(Path(str(state.get("pythonPath") or "")))),
        "overlay": os.path.normcase(_normal_runtime_path(Path(str(state.get("overlayPath") or "")))),
        "versions": versions, "manifest": manifest,
        "baseFingerprint": state.get("baseFingerprint"),
    }
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def _core_rollback_available(state: dict[str, Any] | None, manifest: dict[str, Any]) -> bool:
    previous = (state or {}).get("previousRuntime")
    return bool(
        isinstance(previous, dict)
        and _same_path(previous.get("pythonPath"), state.get("pythonPath"))
        and (not previous.get("overlayPath") or _overlay_path_from_state(previous) is not None)
        and previous.get("pymssGraphAvailable") is not False
        and _runtime_health(str(state.get("backend") or ""), previous, manifest) == "ready"
    )


def _load_core_update_plan(plan_id: str) -> dict[str, Any]:
    if not re.fullmatch(r"[0-9a-f]{32}", plan_id):
        raise ValueError("A confirmed runtime update plan is required")
    plan = _read_json_object(_runtime_overlay_root() / ".plans" / f"{plan_id}.json")
    if not plan or time.time() - plan.get("createdAt", 0) > 15 * 60:
        raise ValueError("The runtime update plan expired. Check for updates again.")
    return plan


def _save_core_update_plan(plan: dict[str, Any], task_id: str) -> None:
    plan.update({"id": uuid.uuid4().hex, "createdAt": time.time()})
    root = _runtime_overlay_root() / ".plans"
    root.mkdir(parents=True, exist_ok=True)
    for path in root.glob("*.json"):
        if time.time() - path.stat().st_mtime > 15 * 60:
            path.unlink(missing_ok=True)
    _atomic_write_json(root / f"{plan['id']}.json", plan)
    _emit("runtime_core_update_plan", {
        key: plan[key] for key in (
            "id", "backend", "pythonPath", "mode", "channel", "mirror",
            "currentVersions", "targetVersions", "dependencyCount",
        )
    }, task_id)


def _overlay_path_from_state(state: dict[str, Any] | None) -> Path | None:
    value = str((state or {}).get("overlayPath") or "").strip()
    if not value:
        return None
    path = Path(value)
    try:
        resolved = path.resolve()
    except OSError:
        return None
    # Match Rust's allowed roots when reading an installation created before
    # overlays moved to user storage. New generations still use the user root.
    roots = [_runtime_overlay_root()]
    if BUNDLED_RUNTIME_ENVS_DIR:
        roots.append(BUNDLED_RUNTIME_ENVS_DIR / ".overlays")
    return resolved if resolved.is_dir() and any(_path_is_within(resolved, root) for root in roots) else None


def _registered_runtime_overlay(backend: str, python_path: Path) -> dict[str, Any] | None:
    base_state = _read_json_object(_runtime_env_dir_for_python(python_path) / "pymss-runtime-state.json") or {}
    for path in (_runtime_overlay_selection_path(backend), _runtime_overlay_selection_path(backend, python_path)):
        state = _read_json_object(path)
        if not state or not _same_path(state.get("pythonPath"), python_path):
            continue
        if state.get("baseFingerprint") != base_state.get("baseFingerprint"):
            continue
        overlay = _overlay_path_from_state(state)
        # A matching record without an overlay is an explicit restoration of
        # the base; do not revive an older per-source cache behind it.
        return {**state, "overlayPath": str(overlay)} if overlay else None
    return None


def _overlay_requirement_is_satisfied(requirement: str, installed_version: str | None) -> bool:
    if not installed_version:
        return False
    try:
        parsed = Requirement(requirement)
        return not parsed.specifier or Version(installed_version) in parsed.specifier
    except Exception:
        return False


def _overlay_requirements(
    manifest: dict[str, Any],
    backend: str,
    base_versions: dict[str, str | None],
    target_pymss_version: str,
    target_pymss_core_version: str | None,
) -> list[str]:
    requirements = [
        _pin_manifest_requirement(manifest.get("common", {}).get("pymss"), target_pymss_version),
    ]
    if target_pymss_core_version:
        # A confirmed plan records dependency versions for reproducible apply.
        requirements.append(f"pymss-core=={target_pymss_core_version}")
    for name, value in manifest.get("common", {}).items():
        if name in {"pymss", "pymss-core"}:
            continue
        requirement = str(value)
        if not _overlay_requirement_is_satisfied(requirement, base_versions.get(name)):
            requirements.append(requirement)
    for value in manifest.get("backends", {}).get(backend, {}).get("extras", []) or []:
        requirement = str(value)
        try:
            name = Requirement(requirement).name
        except Exception:
            name = requirement
        if not _overlay_requirement_is_satisfied(requirement, base_versions.get(name)):
            requirements.append(requirement)
    return requirements


def _is_base_accelerator_package(name: str) -> bool:
    return is_base_accelerator_package(name)


def _resolved_overlay_requirements(
    requirements: list[str], report: dict[str, Any], frozen: dict[str, str] | None = None,
) -> list[str]:
    if report.get("version") != "1" or not isinstance(report.get("install"), list):
        raise RuntimeError("The package resolver returned an unsupported installation report")
    resolved = {canonicalize_name(Requirement(value).name): value for value in requirements}
    for item in report["install"]:
        metadata = item["metadata"]
        name = canonicalize_name(metadata["name"])
        if is_base_accelerator_package(name, frozen or ()):
            raise RuntimeError(f"The core update requires changing the base accelerator package {name}; the current runtime was preserved")
        version = str(Version(metadata["version"]))
        resolved[name] = _pin_manifest_requirement(resolved.get(name, name), version)
    return list(resolved.values())


def _probed_accelerator_versions(probed: dict[str, Any], additional: list[str] | tuple[str, ...] = ()) -> dict[str, str]:
    versions = {**(probed.get("packageVersions") or {}), **(probed.get("acceleratorPackages") or {})}
    if probed.get("torchVersion"):
        versions["torch"] = probed["torchVersion"]
    return accelerator_versions(versions, additional)


def _runtime_selected_device_ids(payload: dict[str, Any], state: dict[str, Any] | None = None,
                                 python_path: Path | None = None) -> list[str]:
    if "selectedDeviceIds" in payload:
        selection = payload["selectedDeviceIds"]
    else:
        # A read-only bundled cache cannot record a later device choice. Its
        # matching active pointer owns that choice, just as in runtime_info.
        active = _read_runtime_state() if python_path else None
        if active and _same_path(active.get("pythonPath"), python_path) and "selectedDeviceIds" in active:
            state = active
        selection = (state or {}).get("selectedDeviceIds") or []
    if (not isinstance(selection, list) or len(selection) > 8
            or any(not isinstance(value, str) or len(value) > 160
                   or not re.fullmatch(r"(hip-pci:[0-9a-f:.]+|pnp:[0-9a-f]{24})", value) for value in selection)):
        raise ValueError("Runtime hardware selection must contain confirmed persistent device identities")
    return sorted(set(selection))


def _legacy_rocm_upgrade_state(manifest: dict[str, Any], cached: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Bind a pre-profile legacy installation to live facts without rewriting it.

    This is a version-based legacy identity, not a verified binary-lock snapshot.
    The transaction retains the original cache bytes for rollback.
    """
    python = _env_python_path("rocm")
    if not python.is_file() or cached.get("profileSnapshot"):
        raise ValueError("The existing runtime identity is incomplete; repair its original profile before upgrading")
    live = _probe_python_runtime(python, _backend_extra_names(manifest, "rocm"))
    profile = resolve_profile_for_runtime(manifest, "rocm", str(live.get("torchVersion") or ""),
                                          profile_id=cached.get("profileId"))
    if not profile or profile.get("installMode") != "legacy" or live.get("torchBackend") != "rocm":
        raise ValueError("The existing runtime is not a recognized legacy ROCm installation")
    if (cached.get("torchVersion") and Version(str(cached["torchVersion"])) != Version(str(live["torchVersion"]))
            or cached.get("profileRevision") not in (None, profile["revision"])):
        raise ValueError("The installed ROCm build changed. Refresh its state before upgrading")
    if ".".join(str(live.get("pythonVersion") or "").split(".")[:2]) != profile["python"]:
        raise ValueError("The existing ROCm Python ABI does not match its legacy profile")
    frozen = _probed_accelerator_versions(live)
    expected = accelerator_versions(profile["packages"], profile["packages"])
    verify_accelerator_versions(expected, {name: frozen.get(name) for name in expected})
    state = {**cached, "profileId": profile["id"], "profileRevision": profile["revision"],
             "torchVersion": live["torchVersion"], "resolvedAcceleratorPackages": frozen,
             "acceleratorPackages": frozen, "installedTargets": [],
             "fingerprintSchemaVersion": FINGERPRINT_SCHEMA_VERSION,
             **runtime_fingerprints(profile, str(live["pythonVersion"]), frozen)}
    return state, live


def _runtime_operation_plan(payload: dict[str, Any], manifest: dict[str, Any]) -> dict[str, Any]:
    backend = str(payload.get("backend") or "cpu").strip().lower()
    action = payload.get("action", "install")
    if action not in {"install", "addTargets", "upgrade", "prepareSeed"} or (action != "install" and backend != "rocm"):
        raise ValueError("Unsupported runtime installation action")
    selection = _runtime_selected_device_ids(payload)
    cached = _read_json_object(_env_state_path(backend)) or {}
    legacy_source = None
    if backend == "rocm" and sys.platform == "win32" and action == "upgrade" and (
            cached.get("fingerprintSchemaVersion") != FINGERPRINT_SCHEMA_VERSION
            or not all(cached.get(key) for key in ("profileId", "profileRevision", "baseFingerprint", "targetFingerprint"))):
        cached, legacy_probe = _legacy_rocm_upgrade_state(manifest, cached)
        legacy_source = (cached, legacy_probe)
    profile_id = payload.get("profileId")
    seed = None
    if action == "prepareSeed":
        from worker_runtime_seed import seed_plan
        seed = seed_plan(RUNTIME_ENVS_DIR, BUNDLED_RUNTIME_ENVS_DIR, _bootstrap_python_path(), manifest)
        if not seed.get("available"):
            raise ValueError("No bundled ROCm environment is available for preparation")
        if profile_id is not None and profile_id != seed["profileId"]:
            raise ValueError("The bundled ROCm seed belongs to another profile")
        profile_id = seed["profileId"]
    if action == "addTargets" and profile_id is None:
        profile_id = cached.get("profileId")
    plan = runtime_install_plan(
        manifest, backend, profile_id, seed["targets"] if seed else payload.get("targets"),
        machine_name=machine(), python_version=platform.python_version(),
    )
    requested = plan["requestedTargets"]
    if action == "addTargets":
        if plan["installMode"] != "multiarch":
            raise ValueError("This runtime profile does not support incremental device kernels")
        if not cached.get("profileId") or cached["profileId"] != plan["profileId"] or cached.get("profileRevision") != plan["profileRevision"]:
            raise ValueError("Adding device targets requires the same installed runtime profile and revision")
        if cached.get("fingerprintSchemaVersion") != FINGERPRINT_SCHEMA_VERSION:
            raise ValueError("The installed runtime must be upgraded before adding device targets")
        old_targets = cached.get("installedTargets")
        if not isinstance(old_targets, list) or any(not isinstance(item, str) for item in old_targets):
            raise ValueError("The installed runtime has no trustworthy device coverage")
        resolved = sorted(set(old_targets) | set(plan["resolvedTargets"]))
        plan = runtime_install_plan(manifest, backend, profile_id, resolved,
                                    machine_name=machine(), python_version=platform.python_version())
        plan["requestedTargets"] = requested
    installed = cached.get("installedTargets") if isinstance(cached.get("installedTargets"), list) else []
    plan.update({"action": action, "installedTargets": installed,
                 "selectedDeviceIds": selection,
                 "missingTargets": sorted(set(plan["resolvedTargets"]) - set(installed)),
                 "expectedProfileId": cached.get("profileId"),
                 "expectedProfileRevision": cached.get("profileRevision"),
                 "expectedBaseFingerprint": cached.get("baseFingerprint"),
                  "expectedTargetFingerprint": cached.get("targetFingerprint")})
    if legacy_source:
        plan["_legacySourceState"], plan["_legacySourceProbe"] = legacy_source
    if seed:
        plan.update({"seed": seed, "seedPreparationRequired": seed.get("preparationRequired", False),
                     "downloadBytes": 0, "spaceRequiredBytes": seed["spaceRequiredBytes"],
                     "resolutionStatus": "bundledSeed"})
        return plan
    if backend == "rocm" and plan["profileId"]:
        from worker_runtime_artifacts import artifact_lock_path, load_artifact_lock, resolve_artifact_plan
        lock_path = artifact_lock_path(plan["profileId"])
        if lock_path:
            lock = load_artifact_lock(lock_path)
            if plan["releaseState"] not in {"disabled", "revoked"} and lock["channel"] != plan["releaseState"]:
                raise ValueError("The runtime binary lock belongs to a different release channel")
            locked = resolve_artifact_plan(lock, plan["profileId"], plan["resolvedTargets"],
                                          profile_revision=plan["profileRevision"],
                                          python_abi="cp" + str(plan["python"]).replace(".", ""), platform_tag="win_amd64")
            plan.update({**locked, "resolutionStatus": "locked"})
            expected = accelerator_versions(plan["packages"], plan["packages"])
            verify_accelerator_versions(expected, {name: locked["resolvedAcceleratorPackages"].get(name) for name in expected})
        elif plan["installationEnabled"] and plan["installMode"] == "multiarch":
            plan["resolutionStatus"] = "lockMissing"
    return plan


def _verify_runtime_operation_identity(payload: dict[str, Any], plan: dict[str, Any]) -> None:
    if plan["action"] in {"install", "prepareSeed"}:
        return
    for key in ("expectedProfileId", "expectedProfileRevision", "expectedBaseFingerprint", "expectedTargetFingerprint"):
        if not plan.get(key) or payload.get(key) != plan[key]:
            raise RuntimeProfileError("RUNTIME_PROFILE_STATE_CHANGED",
                                      "The installed runtime changed. Prepare and confirm a new installation plan")


def _recorded_runtime_profile(state: dict[str, Any]) -> dict[str, Any] | None:
    snapshot = state.get("profileSnapshot")
    if isinstance(snapshot, dict) and snapshot.get("id") == state.get("profileId") and snapshot.get("revision") == state.get("profileRevision"):
        return snapshot
    if state.get("profileId"):
        # Old state did not save a recipe. Preserve known facts rather than
        # describing its rollback slot using a newer manifest revision.
        return {"id": state["profileId"], "revision": state.get("profileRevision"),
                "packages": state.get("resolvedAcceleratorPackages") or state.get("acceleratorPackages") or {},
                "snapshotStatus": "recordedPackagesOnly"}
    return None


def _probe_python_distribution_sources(python_path: Path, names: list[str]) -> dict[str, Any]:
    """Read installed wheel provenance without importing Torch or applying overlays."""
    script = r"""
import json, sys
from importlib import metadata
from urllib.parse import urlsplit, urlunsplit
result = {}
for name in json.loads(sys.argv[1]):
 try:
  dist = metadata.distribution(name)
  direct = json.loads(dist.read_text('direct_url.json') or '{}')
  archive = direct.get('archive_info') or {}
  digest = (archive.get('hashes') or {}).get('sha256')
  if not digest and str(archive.get('hash', '')).startswith('sha256='):
   digest = archive['hash'].split('=', 1)[1]
  parsed = urlsplit(str(direct.get('url') or ''))
  result[name] = {'version': dist.version, 'sha256': digest,
                  'url': urlunsplit((parsed.scheme, parsed.hostname or '', parsed.path, '', ''))}
 except (metadata.PackageNotFoundError, ValueError, TypeError):
  result[name] = {}
print(json.dumps(result))
"""
    try:
        completed = subprocess.run([str(python_path), "-c", script, json.dumps(names)], capture_output=True,
                                   text=True, encoding="utf-8", errors="replace", timeout=30,
                                   env=_probe_environment(python_path=python_path))
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError("The installed runtime source identities could not be read") from error
    if completed.returncode or len(completed.stdout) > 1024 * 1024:
        raise ValueError("The installed runtime source identities could not be verified")
    result = json.loads(completed.stdout)
    if (not isinstance(result, dict) or set(result) != set(names)
            or any(not isinstance(value, dict) for value in result.values())):
        raise ValueError("The installed runtime returned invalid distribution source identities")
    return result


def _verify_recorded_runtime_snapshot(state: dict[str, Any], live: dict[str, Any], python_path: Path,
                                      *, verify_all_artifacts: bool = False) -> dict[str, Any]:
    """Authorize an old recipe using its live packages and installed wheel provenance."""
    snapshot = state.get("profileSnapshot")
    if (not isinstance(snapshot, dict) or snapshot.get("id") != state.get("profileId")
            or snapshot.get("revision") != state.get("profileRevision")
            or sys.platform not in snapshot.get("platforms", []) or not snapshot.get("packages")
            or state.get("fingerprintSchemaVersion") != FINGERPRINT_SCHEMA_VERSION):
        raise ValueError("The previous runtime has no complete, verifiable profile snapshot")
    if snapshot.get("python") and ".".join(str(live.get("pythonVersion") or "").split(".")[:2]) != snapshot["python"]:
        raise ValueError("The previous runtime Python ABI does not match its recorded recipe")
    recorded = state.get("resolvedAcceleratorPackages") or state.get("acceleratorPackages")
    if not isinstance(recorded, dict) or not recorded:
        raise ValueError("The previous runtime has no frozen accelerator package identity")
    devices = state.get("devicePackageNames") or []
    artifacts = state.get("acceleratorPackageArtifacts") or {}
    source_names = sorted(set(recorded) | (set(artifacts) if verify_all_artifacts else set()))
    sources = _probe_python_distribution_sources(python_path, source_names)
    live = {**live, "packageVersions": {**(live.get("packageVersions") or {}),
                                      **{name: source.get("version") for name, source in sources.items() if isinstance(source, dict)}}}
    actual = _probed_accelerator_versions(live, devices)
    verify_accelerator_versions(recorded, actual)
    expected = accelerator_versions(snapshot["packages"], snapshot["packages"])
    verify_accelerator_versions(expected, {name: actual.get(name) for name in expected})
    fingerprints = runtime_fingerprints(snapshot, str(live["pythonVersion"]), actual,
        state.get("installedTargets") or [], device_packages=devices,
        package_artifacts=state.get("acceleratorPackageArtifacts"), host_lock_id=state.get("hostLockId"))
    if any(state.get(key) != value for key, value in fingerprints.items()):
        raise ValueError("The previous runtime recipe and package fingerprints do not match")
    old_sources = state.get("acceleratorPackageSources") or {}
    for name in source_names:
        identity = artifacts.get(name) or {}
        version = recorded.get(name) or identity.get("version")
        source = old_sources.get(name) or {}
        expected_hash = identity.get("sha256") or (source.get("hashes") or {}).get("sha256")
        actual_source = sources.get(name) or {}
        if (not isinstance(expected_hash, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", expected_hash)
                or actual_source.get("sha256") != expected_hash
                or Version(str(actual_source.get("version"))) != Version(str(version))
                or (not identity and source.get("url") and actual_source.get("url") != source["url"])):
            raise ValueError("The installed runtime source identity changed: " + name)
    return snapshot


def cmd_runtime_install_plan(payload: dict[str, Any]) -> int:
    """Return a read-only plan; no downloads, repair, or environment writes."""
    from worker_protocol import emit_error
    try:
        plan = _runtime_operation_plan(payload, _manifest())
        plan.pop("_legacySourceState", None)
        plan.pop("_legacySourceProbe", None)
        if plan["backend"] == "rocm":
            previous = RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).previous_manifest()
            plan.update({"environmentRollbackAvailable": previous is not None, "requiresPreviousReplacement": previous is not None,
                         "previousProfile": previous.get("profile") if previous else None})
    except (ValueError, TypeError, KeyError, RuntimeError) as error:
        return emit_error("RUNTIME_PROFILE_INVALID", str(error), task_id=payload.get("taskId"))
    _emit("runtime_install_plan", plan, payload.get("taskId"))
    return 0


def _verify_runtime_pip_check(python_path: Path, overlay_path: Path | None = None) -> None:
    completed = subprocess.run([str(python_path), "-m", "pip", "check"], capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=60,
                               env=_probe_environment(overlay_path, python_path=python_path))
    if completed.returncode:
        raise RuntimeError("Runtime dependency verification failed: " + completed.stdout.strip()[:1000])


def _verify_rocm_activation(python_path: Path, targets: list[str], device_ids: Any = None,
                            *, selected_device_ids: Any = None) -> dict[str, Any]:
    from worker_runtime_activation import verify_activation
    return verify_activation(python_path, targets, device_ids, selected_device_ids=selected_device_ids,
                             environment=_probe_environment(python_path=python_path))


def _rocm_failure_context(python_path: Path | None, state: dict[str, Any], stage: str) -> dict[str, Any]:
    try:
        from worker_runtime_activation import failure_context
        return failure_context(python_path, state, stage)
    except Exception:
        # Diagnostic providers must not mask the original error or interrupt recovery.
        return {"stage": stage, "collectionStatus": "unavailable"}


def _cleanup_runtime_overlays(backend: str, keep: set[Path]) -> None:
    root = _runtime_overlay_root() / backend
    if not root.is_dir():
        return
    try:
        kept = {path.resolve() for path in keep}
        if backend == "rocm":
            previous = RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).previous_manifest()
            if previous:
                import base64
                records = [previous.get("state") or {}]
                for raw in [previous["snapshot"].get("active"), *previous["snapshot"].get("selections", {}).values()]:
                    if raw:
                        records.append(json.loads(base64.b64decode(raw)))
                for record in records:
                    for selection in (record, record.get("previousRuntime") or {}):
                        overlay = _overlay_path_from_state(selection)
                        if overlay:
                            kept.add(overlay.parent)
        current = _read_json_object(_runtime_overlay_selection_path(backend)) or {}
        for path in root.glob("active-overlay*.json"):
            selected = _read_json_object(path) or {}
            if path.name != "active-overlay.json" and _same_path(selected.get("pythonPath"), current.get("pythonPath")):
                continue
            for record in (selected, selected.get("previousRuntime") or {}):
                if not isinstance(record, dict):
                    continue
                overlay = _overlay_path_from_state(record)
                if overlay:
                    kept.add(overlay.parent)
        candidates = sorted(
            (path for path in root.iterdir() if path.is_dir() and not path.name.startswith(".")),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
    except (OSError, ValueError, KeyError, RuntimeRecoveryError):
        return
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved in kept:
            continue
        shutil.rmtree(candidate, ignore_errors=True)


def _runtime_activation_requested(payload: dict[str, Any], backend: str) -> bool:
    active = _read_runtime_state()
    if "activate" in payload:
        if not isinstance(payload["activate"], bool):
            raise ValueError("Runtime activation must be a boolean")
        if not payload["activate"] and active and _same_path(active.get("pythonPath"), _env_python_path(backend)):
            raise ValueError("Switch to another runtime before preparing a replacement without activation")
        return payload["activate"]
    return not active or active.get("backend") == backend


@_serialized_runtime_command
def cmd_recover_runtime(payload: dict[str, Any]) -> int:
    _recover_runtime_transactions()
    previous = RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).previous_manifest()
    _emit("runtime_recovered", {"recovered": True, "rollbackAvailable": previous is not None}, payload.get("taskId"))
    return 0


@_serialized_runtime_command
def cmd_rollback_runtime(payload: dict[str, Any]) -> int:
    from worker_protocol import emit_error
    task_id = str(payload.get("taskId") or f"runtime_rollback_{int(time.time() * 1000)}")
    if str(payload.get("backend") or "rocm").strip().lower() != "rocm":
        return emit_error("RUNTIME_BACKEND_UNSUPPORTED", "Environment rollback is only available for ROCm", task_id=task_id)
    transaction = RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE)
    try:
        _recover_runtime_transactions()
        activate = _runtime_activation_requested(payload, "rocm")
        previous = transaction.previous_manifest()
        if not previous:
            raise ValueError("No previous ROCm environment is available")
        _emit("runtime_rollback_started", {"backend": "rocm", "activate": activate}, task_id)
        current_state = _read_json_object(_env_state_path("rocm")) or {}
        current_profile = _recorded_runtime_profile(current_state)
        record = transaction.begin("rollback", activate=activate, profile=current_profile)
        # Only the canonical interpreter can run. Windows venv executables are
        # never launched from the previous/temporary slots.
        python = _env_python_path("rocm")
        if not python.is_file():
            raise RuntimeError("The previous ROCm interpreter is missing")
        # A previous slot may still name the managed root from before a move.
        # Repair its saved generation binding only after it is canonical again.
        _repair_runtime_venv_config(_env_dir("rocm"))
        state = _read_json_object(_env_state_path("rocm")) or {}
        registered = _registered_runtime_overlay("rocm", python) or {}
        import base64
        try:
            saved_active = json.loads(base64.b64decode(previous["snapshot"].get("active") or "", validate=True))
        except (ValueError, UnicodeError):
            saved_active = {}
        if isinstance(saved_active, dict) and isinstance(saved_active.get("pythonPath"), str):
            saved_python = Path(saved_active["pythonPath"])
            if not saved_python.is_absolute():
                saved_active["pythonPath"] = str(ACTIVE_RUNTIME_FILE.parent / saved_python)
        if not isinstance(saved_active, dict) or not _same_path(saved_active.get("pythonPath"), python):
            saved_active = {}
        if state.get("baseFingerprint") and saved_active.get("baseFingerprint") and state["baseFingerprint"] != saved_active["baseFingerprint"]:
            raise RuntimeError("The previous runtime pointer and base identity do not match")
        # A core overlay can be committed even when the per-environment cache
        # could not be refreshed. The saved pointer/selection owns that choice.
        state = {**state, **registered, **saved_active}
        overlay = _overlay_path_from_state(state)
        if state.get("overlayPath") and overlay is None:
            raise RuntimeError("The previous runtime's core overlay is missing or invalid")
        probed = _probe_python_runtime(python, _backend_extra_names(_manifest(), "rocm"), overlay)
        old_profile = _verify_recorded_runtime_snapshot(state, probed, python) if state.get("profileSnapshot") else None
        valid, failures = _manifest_versions_are_satisfied({**state, **probed}, _manifest(), "rocm", profile_snapshot=old_profile)
        if not _runtime_probe_is_ready("rocm", probed, _manifest()) or not valid:
            raise RuntimeError("The previous ROCm runtime failed validation: " + "; ".join(failures))
        if state.get("resolvedAcceleratorPackages"):
            verify_accelerator_versions(state["resolvedAcceleratorPackages"], _probed_accelerator_versions(probed))
        _verify_runtime_audio(python, overlay, core_api=True)
        selected_devices = _runtime_selected_device_ids(payload, state)
        activation_validation = _verify_rocm_activation(python, state.get("installedTargets", []), payload.get("deviceIds"),
            **({"selected_device_ids": selected_devices} if selected_devices else {})) if activate else {"status": "notRun"}
        if activate and activation_validation.get("status") != "passed":
            raise RuntimeError("The previous ROCm runtime did not pass basic GPU execution validation")
        state.update({key: probed[key] for key in (
            "pythonVersion", "torchVersion", "torchBackend", "packages", "packageVersions", "pymssVersion",
            "pymssCoreVersion", "pymssGraphAvailable", "acceleratorPackages",
        ) if key in probed})
        state.update({"environmentTransactionId": record["id"], "acceleratorAvailable": bool(probed.get("acceleratorAvailable")),
                      "selectedDeviceIds": selected_devices,
                      "activationValidation": activation_validation})
        _atomic_write_json(_env_state_path("rocm"), state)
        active = {**state, "backend": "rocm", "pythonPath": str(python), "activatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        transaction.commit(active if activate else None)
        _emit("runtime_rollback_finished", {"backend": "rocm", "state": active, "activated": activate,
                                           "rollbackAvailable": transaction.previous_manifest() is not None}, task_id)
        return 0
    except Exception as error:
        try:
            transaction.abort()
        except Exception as recovery_error:
            return emit_error("RUNTIME_RECOVERY_FAILED", f"{error}; recovery failed: {recovery_error}", task_id=task_id, recoverable=True)
        return emit_error("RUNTIME_ROLLBACK_FAILED", str(error), task_id=task_id, recoverable=True)


def _target_runtime_from_payload(payload: dict[str, Any], backend: str, *, repair: bool = True) -> tuple[dict[str, Any] | None, Path, Path, Path] | None:
    if not _supported_backend(backend):
        return None
    target_python = _runtime_command_path(Path(str(payload.get("pythonPath")))) if payload.get("pythonPath") else None

    if target_python:
        if not target_python.is_file():
            return None
        if _is_bundled_bootstrap_python(target_python):
            state = _resolve_runtime_state_from(BUNDLED_RUNTIME_ENVS_DIR / "active-runtime.json") if BUNDLED_RUNTIME_ENVS_DIR else None
            if state and str(state.get("backend") or "").strip().lower() == backend:
                state["source"] = "bundled"
                return state, target_python.parent, Path(), target_python
            return None
        env_dir = _runtime_env_dir_for_python(target_python)
        if (not _is_user_runtime_env(env_dir) and not _is_bundled_runtime_env(env_dir)) or env_dir.name != backend:
            return None
        env_state_path = env_dir / "pymss-runtime-state.json"
        state = None
        if env_state_path.is_file():
            try:
                state = json.loads(env_state_path.read_text(encoding="utf-8"))
            except Exception:
                state = None
            if state and str(state.get("backend") or "").strip().lower() not in {"", backend}:
                return None
        if state is None:
            state = _discover_runtime_state(
                backend,
                target_python,
                _manifest(),
                persist=repair and not _is_bundled_runtime_env(env_dir),
            )
        if state is not None and _is_bundled_runtime_env(env_dir):
            state["source"] = "bundled"
        return state, env_dir, env_state_path, target_python

    active = _read_runtime_state()
    active_python = _runtime_command_path(Path(str(active.get("pythonPath")))) if active and active.get("pythonPath") else None
    if active and str(active.get("backend") or "").strip().lower() == backend and active_python and active_python.is_file():
        env_dir = _runtime_env_dir_for_python(active_python)
        env_state_path = env_dir / "pymss-runtime-state.json"
        state = dict(active)
        if env_state_path.is_file():
            try:
                state = json.loads(env_state_path.read_text(encoding="utf-8"))
            except Exception:
                state = dict(active)
        if _is_bundled_runtime_env(env_dir):
            state["source"] = "bundled"
        return state, env_dir, env_state_path, active_python

    state = _read_installed_env_state(backend, repair=repair)
    env_dir = _env_dir(backend)
    env_state_path = _env_state_path(backend)
    python_path = _env_python_path(backend)
    if state and python_path.is_file():
        return state, env_dir, env_state_path, python_path

    if python_path.is_file():
        return (
            _discover_runtime_state(backend, python_path, _manifest(), persist=repair),
            env_dir,
            env_state_path,
            python_path,
        )

    if BUNDLED_RUNTIME_ENVS_DIR:
        bundled_env = BUNDLED_RUNTIME_ENVS_DIR / backend
        bundled_python = bundled_env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
        bundled_state_path = bundled_env / "pymss-runtime-state.json"
        if bundled_python.is_file():
            bundled_state = None
            if bundled_state_path.is_file():
                try:
                    bundled_state = json.loads(bundled_state_path.read_text(encoding="utf-8"))
                except Exception:
                    bundled_state = None
            if bundled_state is not None:
                bundled_state["source"] = "bundled"
            return bundled_state, bundled_env, bundled_state_path, bundled_python

    bundled_state = _resolve_runtime_state_from(BUNDLED_RUNTIME_ENVS_DIR / "active-runtime.json") if BUNDLED_RUNTIME_ENVS_DIR else None
    bundled_python = _bundled_bootstrap_python()
    if (
        bundled_state
        and str(bundled_state.get("backend") or "") == backend
        and bundled_python
    ):
        bundled_state["source"] = "bundled"
        return bundled_state, bundled_python.parent, Path(), bundled_python

    return None


def _runtime_probe_is_ready(backend: str, probed: dict[str, Any], manifest: dict[str, Any]) -> bool:
    packages = probed.get("packages") or {}
    required = _manifest_requirement_names(manifest, backend)
    if not all(packages.get(name) is True for name in required):
        return False
    expected_torch_backend = "cpu" if backend == "mlx" else backend
    if probed.get("torchBackend") != expected_torch_backend:
        return False
    return True


def _runtime_health(backend: str, state: dict[str, Any] | None, manifest: dict[str, Any]) -> str:
    """Classify a cached environment without spawning another interpreter."""
    if not isinstance(state, dict):
        return "unknown"
    if state.get("probeTimedOut"):
        return "broken"
    packages = state.get("packages")
    if not isinstance(packages, dict):
        return "unknown"
    required = _manifest_requirement_names(manifest, backend)
    if any(packages.get(name) is False for name in required):
        return "broken"
    expected_torch_backend = "cpu" if backend == "mlx" else backend
    recorded_torch_backend = str(state.get("torchBackend") or "")
    # A registered environment brings its own torch build, which may target any device.
    if backend != EXTERNAL_BACKEND and recorded_torch_backend and recorded_torch_backend != expected_torch_backend:
        return "broken"
    if all(name in packages for name in required) and all(packages.get(name) is True for name in required):
        versions = state.get("packageVersions")
        if isinstance(versions, dict) and versions:
            manifest_ok, _failures = _manifest_versions_are_satisfied(state, manifest, backend)
            if not manifest_ok:
                return "degraded"
        return "ready"
    return "unknown"


def _manifest_requirement_names(manifest: dict[str, Any], backend: str) -> list[str]:
    """Return distribution names that the selected backend must provide."""
    return [*manifest.get("common", {}), *_backend_extra_names(manifest, backend)]


def _runtime_manifest_status(actual: Any, expected: Any) -> str:
    """Compare numeric manifest markers without treating malformed prefixes as versions."""
    actual_text = str(actual or "").strip()
    expected_text = str(expected or "").strip()
    if not all(re.fullmatch(r"[0-9]+(?:\.[0-9]+)*", value) for value in (actual_text, expected_text)):
        return "unknown"
    actual_parts = [int(part) for part in actual_text.split(".")]
    expected_parts = [int(part) for part in expected_text.split(".")]
    length = max(len(actual_parts), len(expected_parts))
    actual_parts.extend([0] * (length - len(actual_parts)))
    expected_parts.extend([0] * (length - len(expected_parts)))
    if actual_parts == expected_parts:
        return "current"
    return "older" if actual_parts < expected_parts else "newer"


def _manifest_versions_are_satisfied(
    probed: dict[str, Any],
    manifest: dict[str, Any],
    backend: str,
    *, profile_snapshot: dict[str, Any] | None = None,
) -> tuple[bool, list[str]]:
    """Validate installed distribution versions against the shipped manifest.

    Pip resolves the requirements during installation, but a successful command alone is not
    enough to justify recording the new manifest version: an old, partially-installed runtime
    can still make pip exit successfully when only one package was updated.  Use the same
    requirement parser as pip when it is available in the runtime, and report missing or
    incompatible distributions to the caller before state is committed.
    """
    versions = probed.get("packageVersions") or {}
    requirements: dict[str, Any] = dict(manifest.get("common", {}))
    for extra in manifest.get("backends", {}).get(backend, {}).get("extras", []) or []:
        name = Requirement(str(extra)).name
        if name:
            requirements[name] = extra
    torch_requirement = manifest.get("backends", {}).get(backend, {}).get("torch", {}).get("requirement")
    profile = None
    try:
        if profile_snapshot is not None:
            # Only a caller that verified the saved recipe against live packages
            # and installed wheel identities may supply this rollback override.
            profile = profile_snapshot
            if Version(str(probed.get("torchVersion"))) != Version(profile["packages"]["torch"]):
                return False, ["The restored Torch build does not match its recorded recipe"]
        else:
            profile = resolve_profile_for_runtime(
                manifest, backend, str(probed.get("torchVersion") or ""), profile_id=probed.get("profileId"),
            )
    except ValueError as error:
        return False, [str(error)]
    if profile:
        if probed.get("profileRevision", profile["revision"]) != profile["revision"]:
            return False, ["The installed runtime profile revision is not recognized by this Studio version"]
        torch_requirement = f"torch=={profile['packages']['torch']}"
        # Old cached state lacks the SDK inventory; a live probe validates the full set.
        if "acceleratorPackages" in probed:
            versions = {**versions, **accelerator_versions(probed["acceleratorPackages"])}
            requirements.update({name: f"{name}=={version}" for name, version in profile["packages"].items()})
    if torch_requirement:
        requirements["torch"] = torch_requirement
        versions = {**versions, "torch": probed.get("torchVersion")}
    failures: list[str] = []
    for name, requirement in requirements.items():
        actual = versions.get(name)
        if not actual:
            failures.append(f"{name} is not installed")
            continue
        try:
            parsed = _runtime_requirement(name, requirement)
            if parsed.specifier and not parsed.specifier.contains(Version(str(actual)), prereleases=True):
                failures.append(f"{name}=={actual} does not satisfy {parsed.specifier}")
        except Exception as exc:
            failures.append(f"{name}: invalid requirement {requirement!r}: {exc}")
    return not failures, failures


def _runtime_probe_failure(error: Exception) -> dict[str, str]:
    # Exception strings can contain the entire probe command, subprocess output
    # or credential-bearing paths. Report only the failure category and codes.
    if isinstance(error, subprocess.TimeoutExpired):
        code, reason = "PYTHON_PROBE_TIMEOUT", "Python runtime probe exceeded its time limit"
    elif isinstance(error, ValueError):
        code, reason = "PYTHON_PROBE_INVALID_RESPONSE", "Python runtime probe returned an invalid response"
    elif isinstance(error, OSError):
        code, reason = "PYTHON_START_FAILED", "Python interpreter could not be started"
    else:
        code, reason = "PYTHON_PROBE_FAILED", "Python runtime probe did not complete"
    details = type(error).__name__
    if isinstance(error, subprocess.CalledProcessError):
        details += f", exit code {error.returncode}"
    elif isinstance(error, OSError):
        winerror = getattr(error, "winerror", None)
        if isinstance(winerror, int):
            details += f", WinError {winerror}"
        elif isinstance(error.errno, int):
            details += f", errno {error.errno}"
    return {"code": code, "message": f"{reason} ({details})."[:240]}


def _torch_probe_failure(torch_backend: str) -> dict[str, str]:
    details = re.search(r"\b(?:ImportError|ModuleNotFoundError|OSError|RuntimeError)\b", torch_backend)
    winerror = re.search(r"\bwinerror\s+(\d{1,8})\b", torch_backend, re.IGNORECASE)
    parts = [details.group(0)] if details else []
    if winerror:
        parts.append(f"WinError {winerror.group(1)}")
    suffix = f" ({', '.join(parts)})" if parts else ""
    return {"code": "TORCH_IMPORT_FAILED", "message": f"Torch import failed{suffix}."}


def _runtime_info_payload(payload: dict[str, Any], *, repair: bool = True) -> dict[str, Any]:
    manifest = _manifest()
    backend = str(payload.get("backend") or "").strip() or None
    install_state = _read_runtime_state()
    packages = {name: _module_available(PACKAGE_IMPORT_NAMES.get(name, name)) for name in manifest["common"]}
    package_versions = None
    pymss_version = None
    pymss_core_version = None
    pymss_graph_available = None
    extra_names = _backend_extra_names(manifest, backend)
    # With no explicit backend the caller is asking "what am I running on"; on macOS that answer
    # depends on whether MLX is present, so probe for it even though no backend was requested.
    if not backend and sys.platform == "darwin" and "mlx" not in extra_names:
        extra_names = [*extra_names, "mlx"]
    for name in extra_names:
        packages[name] = _module_available(PACKAGE_IMPORT_NAMES.get(name, name))
    torch_version = None
    torch_backend = "missing"
    accelerator_available = False
    live_probe_error: dict[str, str] | None = None
    timed_out_python: Path | None = None
    active_probe: dict[str, Any] | None = None
    activation_validation: dict[str, Any] = {"status": "notRun"}
    active_python = _runtime_command_path(Path(str(install_state.get("pythonPath")))) if install_state and install_state.get("pythonPath") else None
    active_overlay = _overlay_path_from_state(install_state)
    # A registered environment's ROCm build is maintained by its owner, not by Studio's profiles.
    external_active = str((install_state or {}).get("backend") or "") == EXTERNAL_BACKEND
    if active_python and active_python.is_file():
        try:
            probed = (
                _probe_python_runtime(active_python, extra_names, active_overlay)
                if active_overlay
                else _probe_python_runtime(active_python, extra_names)
            )
            active_probe = probed
            packages = dict(probed.get("packages") or packages)
            package_versions = probed.get("packageVersions")
            pymss_version = probed.get("pymssVersion")
            pymss_core_version = probed.get("pymssCoreVersion")
            pymss_graph_available = probed.get("pymssGraphAvailable")
            torch_version = probed.get("torchVersion")
            torch_backend = str(probed.get("torchBackend") or torch_backend)
            accelerator_available = bool(probed.get("acceleratorAvailable"))
        except Exception as exc:
            live_probe_error = _runtime_probe_failure(exc)
            if isinstance(exc, subprocess.TimeoutExpired):
                timed_out_python = active_python
            package_versions = install_state.get("packageVersions")
            pymss_version = install_state.get("pymssVersion")
            pymss_core_version = install_state.get("pymssCoreVersion")
            torch_version = install_state.get("torchVersion")
    elif _module_available("torch"):
        try:
            probed = _probe_python_runtime(Path(sys.executable), extra_names)
            active_probe = probed
            packages = dict(probed.get("packages") or packages)
            package_versions = probed.get("packageVersions")
            pymss_version = probed.get("pymssVersion")
            pymss_core_version = probed.get("pymssCoreVersion")
            pymss_graph_available = probed.get("pymssGraphAvailable")
            torch_version = probed.get("torchVersion")
            torch_backend = str(probed.get("torchBackend") or torch_backend)
            accelerator_available = bool(probed.get("acceleratorAvailable"))
        except Exception as exc:
            live_probe_error = _runtime_probe_failure(exc)
            if isinstance(exc, subprocess.TimeoutExpired):
                timed_out_python = Path(sys.executable)
    if live_probe_error is None and torch_backend.startswith("error:"):
        live_probe_error = _torch_probe_failure(torch_backend)
    if live_probe_error:
        # Cached versions remain useful for display, but not as evidence that
        # dependencies, devices or graph execution are currently available.
        packages = {name: False for name in packages}
        torch_backend = f"error:{live_probe_error['code']}"
        accelerator_available = False
        pymss_graph_available = None
        active_probe = None
    gpu_check_python = active_python if active_python and active_python.is_file() else (
        Path(sys.executable) if not install_state and active_probe is not None else None
    )
    if live_probe_error is None and torch_backend == "rocm" and gpu_check_python and not external_active:
        try:
            selected = (install_state or {}).get("selectedDeviceIds")
            activation_validation = _verify_rocm_activation(gpu_check_python, (install_state or {}).get("installedTargets") or [], None,
                **({"selected_device_ids": selected} if selected else {}))
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            from worker_protocol import _redact_sensitive_text
            activation_validation = {"status": "failed", "reason": "processFailed", "stage": "prepare-gpu-check", "devices": [],
                                     "message": _redact_sensitive_text(f"{type(error).__name__}: {error}")[:500]}
        if activation_validation.get("status") != "passed":
            accelerator_available = False
        if active_probe is not None:
            active_probe = {**active_probe, "acceleratorAvailable": accelerator_available,
                            "activationValidation": activation_validation}
    if not pymss_version and package_versions:
        pymss_version = package_versions.get("pymss")
    if not pymss_core_version and package_versions:
        pymss_core_version = package_versions.get("pymss-core")
    environments = _envs_with_live_active(
        manifest,
        active_python,
        active_probe,
        active_state=install_state,
        repair=repair,
        timed_out_python=timed_out_python,
    )
    if live_probe_error and active_python:
        # The active pointer can survive an overwrite that removed the per-environment cache.
        if timed_out_python and not any(_same_path(item.get("pythonPath"), active_python) for item in environments):
            environments.append(dict(install_state))
        for entry in environments:
            if _same_path(entry.get("pythonPath"), active_python):
                if timed_out_python:
                    entry.update({"probeTimedOut": True, "coreUpdateSupported": False})
                entry.update({
                    "health": "broken", "torchBackend": torch_backend,
                    "acceleratorAvailable": False, "pymssGraphAvailable": None,
                    "packages": {name: False for name in (entry.get("packages") or {})},
                })
    rollback = RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).previous_manifest()
    previous = (rollback or {}).get("state") or {}
    maintenance_pending = (RUNTIME_ENVS_DIR / ".rocm-transaction.json").exists()
    seed = {"available": False}
    if BUNDLED_RUNTIME_ENVS_DIR and not _same_path(BUNDLED_RUNTIME_ENVS_DIR, RUNTIME_ENVS_DIR):
        try:
            from worker_runtime_seed import seed_plan
            seed = seed_plan(RUNTIME_ENVS_DIR, BUNDLED_RUNTIME_ENVS_DIR, _bootstrap_python_path(), manifest, include_sizes=False)
        except (OSError, ValueError, RuntimeError) as error:
            seed = {"available": False, "reason": str(error)}
    return {
        "manifestVersion": manifest["manifestVersion"],
        "pythonVersion": platform.python_version(),
        "platform": sys.platform,
        "machine": machine(),
        "bootstrapPython": str(_bootstrap_python_path()),
        "runtimeEnvsDir": str(RUNTIME_ENVS_DIR),
        "bundledRuntimeEnvsDir": str(BUNDLED_RUNTIME_ENVS_DIR) if BUNDLED_RUNTIME_ENVS_DIR else None,
        "seedPreparationRequired": bool(seed.get("available") and seed.get("preparationRequired")),
        "seedProfileId": seed.get("profileId"), "seedInstalledTargets": seed.get("targets", []),
        "seedPreparationReason": seed.get("reason"),
        "activeRuntimeFile": str(ACTIVE_RUNTIME_FILE),
        "backend": backend,
        "installedBackend": install_state.get("backend") if install_state else None,
        "installState": install_state,
        "rollbackAvailable": _core_rollback_available(install_state, manifest),
        "environmentRollbackAvailable": rollback is not None,
        "previousRuntime": {"profileId": previous.get("profileId") or ((rollback or {}).get("profile") or {}).get("id"),
                            "torchVersion": previous.get("torchVersion"), "installedAt": previous.get("installedAt")} if rollback else None,
        "runtimeMaintenancePending": maintenance_pending, "recoveryRequired": maintenance_pending, "recoveryError": None,
        "statePath": str(ACTIVE_RUNTIME_FILE),
        "logPath": str(install_state.get("logPath")) if install_state and install_state.get("logPath") else None,
        "installedEnvironments": environments,
        "gpuVendors": _detect_gpu_vendors(),
        "xpuGpu": _detect_xpu_gpu(),
        "torchVersion": torch_version,
        "torchBackend": torch_backend,
        "acceleratorAvailable": accelerator_available,
        "activationValidation": activation_validation,
        "packages": packages,
        "packageVersions": package_versions,
        "pymssVersion": pymss_version,
        "pymssCoreVersion": pymss_core_version,
        "pymssGraphAvailable": pymss_graph_available,
        "liveProbeError": live_probe_error,
        # mlx is an optional extra: it must not drag readiness down when it was probed
        # speculatively (no backend requested). An explicit mlx backend still requires it below.
        "ready": live_probe_error is None and all(v for k, v in packages.items() if k != "mlx" or backend == "mlx") and torch_backend != "missing" and not torch_backend.startswith("error:") and (torch_backend != "rocm" or external_active or activation_validation.get("status") == "passed") and (
            not backend or backend == "cpu" and torch_backend == "cpu"
            or backend == "cuda" and torch_backend == "cuda" and accelerator_available
            or backend == "rocm" and torch_backend == "rocm" and accelerator_available
            or backend == "xpu" and torch_backend == "xpu" and accelerator_available
            or backend == "mlx" and packages.get("mlx", False)
            or backend == EXTERNAL_BACKEND and external_active
        ),
    }


@partial(_serialized_runtime_command, query=True)
def cmd_runtime_info(payload: dict[str, Any], *, repair: bool = True) -> int:
    if repair:
        _recover_runtime_transactions()
    _emit("runtime_info", _runtime_info_payload(payload, repair=repair))
    return 0


def cmd_runtime_core_versions(payload: dict[str, Any]) -> int:
    channel = "prerelease" if payload.get("channel") == "prerelease" else "stable"
    current = payload.get("versions") or {}
    packages: dict[str, dict[str, Any]] = {}
    # pymss owns its core dependency. A standalone core release is not an
    # application update and may intentionally be ahead of pymss's pinned core.
    name = "pymss"
    try:
        latest = _latest_pypi_version(name, channel)
        installed = current.get(name)
        packages[name] = {
            "latestVersion": latest, "currentVersion": installed,
            "updateAvailable": bool(latest and installed and Version(latest) > Version(installed)),
        }
    except Exception as exc:
        packages[name] = {"latestVersion": None, "error": str(exc)}
    _emit("runtime_core_versions", {"channel": channel, "packages": packages})
    return 0


@partial(_serialized_runtime_command, query=True)
def cmd_runtime_env_sizes(payload: dict[str, Any], *, repair: bool = True) -> int:
    """Disk usage per installed environment. Split out of runtime_info on purpose: walking a
    multi-GB venv takes long enough that it would slow down every startup and every refresh."""
    del payload
    sizes: dict[str, int] = {}
    incomplete: list[str] = []
    if repair:
        _recover_runtime_transactions()
        # Startup always measures sizes, which makes it the point to finish interrupted deletes.
        start_purge(trash_root(RUNTIME_ENVS_DIR))
    manifest = _manifest()
    try:
        targets = _env_size_targets(manifest)
        incomplete = _incomplete_env_backends(manifest, repair=repair)
    except Exception:
        # Probing the directories can fail outright (permissions, a vanished data root).
        # Sizes are supplementary, so degrade to "unknown" instead of failing the command.
        targets = {}
    for backend, env_dir in targets.items():
        try:
            sizes[backend] = _dir_size_bytes(env_dir)
        except Exception:
            continue
    result = {
        "sizes": sizes,
        "totalBytes": sum(sizes.values()),
        "incompleteBackends": incomplete,
    }
    if RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).previous_manifest():
        result["environmentRollbackBytes"] = _dir_size_bytes(RUNTIME_ENVS_DIR / ".rocm-previous")
    _emit("runtime_env_sizes", result)
    return 0


@_serialized_runtime_command
def cmd_activate_runtime(payload: dict[str, Any]) -> int:
    backend = str(payload.get("backend") or "").strip().lower()
    if backend == EXTERNAL_BACKEND:
        from worker_runtime_external import activate_external_runtime
        return activate_external_runtime(payload)
    supported = _supported_backend(backend)
    if not supported:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_BACKEND_UNSUPPORTED", f"Unsupported runtime backend: {backend or 'missing'}")
    backend, _spec = supported
    target = _target_runtime_from_payload(payload, backend)
    if not target:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_NOT_INSTALLED", f"Backend {backend} is not installed")
    state, env_dir, env_state_path, python_path = target
    manifest = _manifest()

    def preserve_existing_pointer() -> bool:
        if not payload.get("onlyIfNoActive"):
            return False
        try:
            # The startup caller uses this guard to avoid replacing a pointer that a user
            # created while the probe was in flight.  A file that cannot be parsed or whose
            # interpreter disappeared is not an active environment, though, and must not block
            # recovery of the only usable runtime.
            state = _resolve_runtime_state_from(ACTIVE_RUNTIME_FILE)
            if not state or not state.get("pythonPath"):
                return False
            pointer_backend = str(state.get("backend") or "").strip().lower()
            pointer_python = _runtime_command_path(Path(str(state["pythonPath"])))
            if pointer_backend == EXTERNAL_BACKEND:
                return _external_registration(pointer_python) is not None
            if not _supported_backend(pointer_backend):
                return False
            if not pointer_python.is_file():
                return False
            if _is_bundled_bootstrap_python(pointer_python):
                return True
            pointer_env = _runtime_env_dir_for_python(pointer_python)
            return (
                pointer_env.name == pointer_backend
                and (_is_user_runtime_env(pointer_env) or _is_bundled_runtime_env(pointer_env))
            )
        except OSError:
            # Startup recovery must not replace a pointer it cannot safely inspect.
            return True

    # The startup probe and this command are separate operations. A user action can create an
    # active pointer between them, so honour the guard for both bundled and managed runtimes.
    if preserve_existing_pointer():
        return 0
    try:
        selected_devices = _runtime_selected_device_ids(payload, state, python_path) if backend == "rocm" else []
    except ValueError as error:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_PROFILE_INVALID", str(error), task_id=payload.get("taskId"), recoverable=True)
    registered_overlay = _registered_runtime_overlay(backend, python_path)
    overlay_path = _overlay_path_from_state(state) or _overlay_path_from_state(registered_overlay)
    bundled = _is_bundled_runtime_env(env_dir) or _is_bundled_bootstrap_python(python_path)

    def activation_error(code: str, message: str, stage: str, validation: dict[str, Any] | None = None) -> int:
        from worker_protocol import emit_error
        extra: dict[str, Any] = {"backend": backend, "source": "bundled" if bundled else "managed"}
        if backend == "rocm":
            extra["runtimeDiagnostics"] = _rocm_failure_context(python_path, state or {}, stage)
        if validation is not None:
            extra["activationValidation"] = validation
        return emit_error(code, message, task_id=payload.get("taskId"), recoverable=True, extra=extra)

    def check_activation() -> dict[str, Any]:
        try:
            return _verify_rocm_activation(python_path, (state or {}).get("installedTargets", []), payload.get("deviceIds"),
                **({"selected_device_ids": selected_devices} if selected_devices else {}))
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            from worker_protocol import _redact_sensitive_text
            return {"status": "failed", "reason": "processFailed", "stage": "prepare-gpu-check", "devices": [],
                    "message": _redact_sensitive_text(f"{type(error).__name__}: {error}")[:500]}

    if bundled:
        try:
            probed = (
                _probe_python_runtime(python_path, _backend_extra_names(manifest, backend), overlay_path)
                if overlay_path
                else _probe_python_runtime(python_path, _backend_extra_names(manifest, backend))
            )
        except Exception as exc:
            return activation_error("RUNTIME_ACTIVATION_FAILED", f"Bundled runtime {backend} failed validation: {exc}", "probe-runtime")
        if not _runtime_probe_is_ready(backend, probed, manifest):
            return activation_error(
                "RUNTIME_ACTIVATION_FAILED",
                f"Bundled runtime {backend} failed validation: torchBackend={probed.get('torchBackend')}, "
                f"acceleratorAvailable={probed.get('acceleratorAvailable')}",
                "verify-runtime",
            )
        activation_validation = None
        if backend == "rocm":
            activation_validation = check_activation()
            if activation_validation.get("status") != "passed":
                return activation_error("RUNTIME_GPU_VALIDATION_FAILED", "The ROCm runtime did not pass basic GPU execution validation.",
                                        "gpu-check", activation_validation)
        active = {
            **(state or {}),
            **(registered_overlay or {}),
            "backend": backend,
            "pythonPath": str(python_path),
            "source": "bundled",
            "activatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        if activation_validation:
            active["selectedDeviceIds"] = selected_devices
            active["activationValidation"] = activation_validation
        _write_runtime_state(active)
        _emit("runtime_activated", active)
        return 0
    try:
        probed = (
            _probe_python_runtime(python_path, _backend_extra_names(manifest, backend), overlay_path)
            if overlay_path
            else _probe_python_runtime(python_path, _backend_extra_names(manifest, backend))
        )
    except Exception as exc:
        return activation_error("RUNTIME_ACTIVATION_FAILED", f"Runtime {backend} failed validation: {exc}", "probe-runtime")
    activation_validation = None
    if backend == "rocm":
        activation_validation = check_activation()
        if activation_validation.get("status") != "passed":
            return activation_error("RUNTIME_GPU_VALIDATION_FAILED", "The ROCm runtime did not pass basic GPU execution validation.",
                                    "gpu-check", activation_validation)
    if not _runtime_probe_is_ready(backend, probed, manifest):
        return activation_error(
            "RUNTIME_ACTIVATION_FAILED",
            f"Runtime {backend} failed validation: torchBackend={probed.get('torchBackend')}, "
            f"acceleratorAvailable={probed.get('acceleratorAvailable')}",
            "verify-runtime",
        )
    if not state:
        state = _fresh_runtime_state_from_probe(backend, manifest, probed)
    else:
        state = {
            **state,
            **(registered_overlay or {}),
            "stateVersion": max(int(state.get("stateVersion") or 1), ENV_STATE_VERSION),
            "pythonVersion": probed.get("pythonVersion") or state.get("pythonVersion"),
            "torchVersion": probed.get("torchVersion"),
            "torchBackend": probed.get("torchBackend"),
            "acceleratorAvailable": bool(probed.get("acceleratorAvailable")),
            "packages": probed.get("packages") or state.get("packages"),
            "packageVersions": probed.get("packageVersions") or state.get("packageVersions"),
            "pymssVersion": probed.get("pymssVersion") or state.get("pymssVersion"),
            "pymssCoreVersion": probed.get("pymssCoreVersion") or state.get("pymssCoreVersion"),
            "pymssGraphAvailable": bool(probed.get("pymssGraphAvailable")),
        }
    if activation_validation:
        state["selectedDeviceIds"] = selected_devices
        state["activationValidation"] = activation_validation
    if env_state_path:
        try:
            _atomic_write_json(env_state_path, state)
        except OSError:
            # Activation remains valid when state persistence is unavailable; the next probe can
            # rebuild the cache again from the interpreter.
            pass
    active = {
        **state,
        "backend": backend,
        "pythonPath": str(python_path),
        "logPath": str(env_dir / "pymss-runtime-install.log"),
        "activatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if activation_validation:
        active["activationValidation"] = activation_validation
    # Close the remaining race window while the live probe was running. Per-environment cache
    # refreshes above are harmless, but an active pointer created meanwhile belongs to the user.
    if preserve_existing_pointer():
        return 0
    _write_runtime_state(active)
    _emit("runtime_activated", active)
    return 0


@_serialized_runtime_command
def cmd_delete_runtime(payload: dict[str, Any]) -> int:
    backend = str(payload.get("backend") or "").strip().lower()
    supported = _supported_backend(backend)
    if not supported:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_BACKEND_UNSUPPORTED", f"Unsupported runtime backend: {backend or 'missing'}")
    backend, _spec = supported
    target = _target_runtime_from_payload(payload, backend)
    if not target:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_NOT_INSTALLED", f"Backend {backend} is not installed")
    _state, env_dir, _env_state_path_value, python_path = target
    if _is_bundled_runtime_env(env_dir) or _is_bundled_bootstrap_python(python_path):
        from worker_protocol import emit_error
        return emit_error("RUNTIME_BUNDLED_READ_ONLY", f"Bundled runtime {backend} cannot be deleted.")
    active = _read_runtime_state()
    active_python = _runtime_command_path(Path(str(active.get("pythonPath")))) if active and active.get("pythonPath") else None
    if active and active_python and _same_path(active_python, python_path):
        from worker_protocol import emit_error
        return emit_error("RUNTIME_DELETE_ACTIVE", f"Cannot delete the currently active runtime ({backend}). Switch to another environment first.")
    try:
        if env_dir.is_dir():
            # Moving the directory is immediate and fails cleanly while files are in use;
            # its contents are removed afterwards by a detached purge.
            move_to_trash(env_dir)
        for selection in (_runtime_overlay_selection_path(backend), _runtime_overlay_selection_path(backend, python_path)):
            selected = _read_json_object(selection)
            if selected and _same_path(selected.get("pythonPath"), python_path):
                selection.unlink(missing_ok=True)
        retained = set()
        for record in (active, (active or {}).get("previousRuntime")):
            overlay = _overlay_path_from_state(record)
            if overlay:
                retained.add(overlay.parent)
        _cleanup_runtime_overlays(backend, retained)
        _emit("runtime_deleted", {"backend": backend})
        start_purge(trash_root(env_dir.parent))
        return 0
    except Exception as exc:
        from worker_protocol import emit_error
        return emit_error(
            "RUNTIME_PERMISSION_DENIED" if isinstance(exc, PermissionError) else "RUNTIME_DELETE_FAILED",
            str(exc),
        )


def _normal_runtime_path(path: Path) -> str:
    """Return a normal Win32 path before handing a runtime directory to ``venv``.

    Rust's ``canonicalize`` returns a ``\\\\?\\`` long-path prefix on Windows.  The prefix is
    valid for ordinary file I/O, but Python 3.12's venv/ensurepip bootstrap intermittently fails
    when its destination (and the child interpreter it launches) keeps that prefix, especially
    for repository paths containing non-ASCII characters.
    """
    value = os.fspath(path)
    if value.startswith("\\\\?\\UNC\\"):
        return "\\\\" + value[len("\\\\?\\UNC\\"):]
    if value.startswith("\\\\?\\"):
        return value[len("\\\\?\\"):]
    return value


def _runtime_command_path(path: Path) -> Path:
    """Use a regular Win32 path for short runtime commands, retaining long-path support."""
    normal = _normal_runtime_path(path)
    if os.name == "nt" and len(normal) < 240:
        return Path(normal)
    return path


def _create_runtime_venv(env_dir: Path) -> None:
    import venv

    venv.EnvBuilder(with_pip=True, clear=True, symlinks=(os.name != "nt")).create(_normal_runtime_path(env_dir))


def _runtime_python_works(python_path: Path) -> bool:
    try:
        return subprocess.run(
            [str(python_path), "-c", "import sys; print(sys.prefix)"],
            capture_output=True,
            text=True,
            timeout=20,
            env=_probe_environment(python_path=python_path),
        ).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _runtime_pip_works(python_path: Path) -> bool:
    try:
        return subprocess.run(
            [str(python_path), "-m", "pip", "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            env=_probe_environment(python_path=python_path),
        ).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _ensure_runtime_pip(
    python_path: Path,
    task_id: str,
    append_log: Any,
) -> None:
    """Repair an interrupted venv before the first pip operation.

    A killed install can leave Scripts/python.exe in place while ensurepip never ran. Treat that
    directory as recoverable instead of reusing it until every later pip command fails.
    """
    if _runtime_pip_works(python_path):
        return

    message = "pip is unavailable; bootstrapping it with ensurepip"
    append_log("bootstrap", message)
    _emit("runtime_install_log", {"stage": "bootstrap", "message": message}, task_id)
    result = subprocess.run(
        [str(python_path), "-m", "ensurepip", "--upgrade", "--default-pip"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        env=_probe_environment(python_path=python_path),
    )
    for line in result.stdout.splitlines():
        message = line.rstrip()
        append_log("bootstrap", message)
        _emit("runtime_install_log", {"stage": "bootstrap", "message": message}, task_id)
    if result.returncode != 0:
        raise RuntimeError(f"pip bootstrap failed with exit code {result.returncode}")

    if not _runtime_pip_works(python_path):
        raise RuntimeError("pip bootstrap completed but pip is still unavailable")


def _repair_runtime_venv_config(env_dir: Path) -> bool:
    cfg = env_dir / "pyvenv.cfg"
    from worker_runtime_seed import bound_bootstrap_python
    bootstrap = bound_bootstrap_python(env_dir, env_dir.parent, _bootstrap_python_path())
    if not cfg.is_file() or not bootstrap.is_file():
        return False
    content = "\n".join([
        f"home = {_normal_runtime_path(bootstrap.parent)}",
        "include-system-site-packages = false",
        f"executable = {_normal_runtime_path(bootstrap)}",
        f"command = {_normal_runtime_path(bootstrap)} -m venv {_normal_runtime_path(env_dir)}",
        "",
    ])
    if cfg.read_text(encoding="utf-8", errors="replace") != content:
        _atomic_write_text(cfg, content)
        return True
    return False


def _make_posix_venv_relocatable(env_dir: Path) -> bool:
    if os.name == "nt":
        return False
    bin_dir = env_dir / "bin"
    bootstrap = _bootstrap_python_path().resolve()
    if not bin_dir.is_dir() or not bootstrap.is_file():
        return False
    # Resolve both ends: on macOS /var aliases /private/var, and lexical
    # traversal from the alias can otherwise leave a dangling interpreter link.
    relative = os.path.relpath(bootstrap, bin_dir.resolve())
    names = {"python", "python3", f"python{sys.version_info.major}.{sys.version_info.minor}"}
    changed = False
    for name in names:
        path = bin_dir / name
        try:
            if path.is_symlink() and path.resolve() == bootstrap:
                continue
        except OSError:
            pass
        temporary = bin_dir / f".{name}.{os.getpid()}.pymss-tmp"
        try:
            temporary.unlink(missing_ok=True)
            temporary.symlink_to(relative)
            os.replace(temporary, path)
            changed = True
        finally:
            temporary.unlink(missing_ok=True)
    return changed


@_serialized_runtime_command
def cmd_install_runtime(payload: dict[str, Any]) -> int:
    """Install a runtime; ROCm swaps are journaled for cancellation/crash recovery."""
    task_id = str(payload.get("taskId") or f"runtime_install_{int(time.time() * 1000)}")
    backend = str(payload.get("backend") or "cpu").strip().lower()
    mirror = str(payload.get("mirror") or "auto").strip().lower()
    locale = str(payload.get("locale") or "").strip().lower()
    manifest = _manifest()
    supported = _supported_backend(backend, manifest)
    if not supported:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_BACKEND_UNSUPPORTED", f"Unsupported runtime backend: {backend}", task_id=task_id)
    backend, spec = supported
    if sys.platform not in spec.get("platforms", []):
        from worker_protocol import emit_error
        return emit_error("RUNTIME_PLATFORM_UNSUPPORTED", f"Backend {backend} is not supported on {sys.platform}", task_id=task_id)
    install_plan: dict[str, Any] = {}
    try:
        install_plan = _runtime_operation_plan(payload, manifest)
        assert_profile_installable(install_plan, accept_preview=payload.get("acceptPreview") is True)
        if install_plan["installMode"] == "multiarch" and install_plan.get("resolutionStatus") not in {"locked", "bundledSeed"}:
            raise RuntimeProfileError("RUNTIME_LOCK_UNAVAILABLE",
                                      "The runtime binary artifact lock is unavailable; this profile cannot be installed")
        _recover_runtime_transactions()
        install_plan = _runtime_operation_plan(payload, manifest)
        _verify_runtime_operation_identity(payload, install_plan)
        action = install_plan["action"]
        activate = _runtime_activation_requested(payload, backend) if backend == "rocm" or "activate" in payload else True
        if backend == "rocm":
            RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE).checked(_env_dir(backend))
        cached = install_plan.pop("_legacySourceState", None) or _read_json_object(_env_state_path(backend)) or {}
        same_profile = (not cached.get("profileId") or (cached["profileId"] == install_plan["profileId"]
                        and cached.get("profileRevision", install_plan["profileRevision"]) == install_plan["profileRevision"]))
        if not same_profile and action != "upgrade":
            raise ValueError("Changing runtime profiles requires a confirmed recoverable runtime upgrade")
        upgrade_live_probe = install_plan.pop("_legacySourceProbe", None)
        if backend == "rocm" and spec.get("profiles"):
            installed_torch = cached.get("torchVersion")
            if _env_python_path(backend).is_file():
                # State is a cache, not proof of the installed build. Missing state
                # must not authorize replacing an unknown/newer ROCm interpreter.
                installed_torch = _probe_python_package_versions(_env_python_path(backend), ["torch"]).get("torch")
                if not installed_torch:
                    raise ValueError("Unable to identify the existing ROCm build; its environment was preserved")
            if installed_torch:
                if action == "upgrade" and cached.get("profileSnapshot"):
                    upgrade_live_probe = _probe_python_runtime(_env_python_path(backend), _backend_extra_names(manifest, backend))
                    existing = _verify_recorded_runtime_snapshot(cached, upgrade_live_probe, _env_python_path(backend))
                else:
                    existing = resolve_profile_for_runtime(manifest, backend, installed_torch, profile_id=cached.get("profileId"))
                if not existing or (existing["id"] != install_plan["profileId"] and action != "upgrade"):
                    raise ValueError("The existing ROCm build cannot be replaced by this installation profile")
                if cached.get("torchVersion") and installed_torch != cached["torchVersion"]:
                    raise ValueError("The installed ROCm build changed. Refresh its state before replacing it")
        if action == "upgrade":
            recorded = cached.get("resolvedAcceleratorPackages") or cached.get("acceleratorPackages")
            if not recorded:
                raise ValueError("The existing runtime has no frozen accelerator identity; repair it before upgrading")
            current_probe = upgrade_live_probe or _probe_python_runtime(_env_python_path(backend), _backend_extra_names(manifest, backend))
            if cached.get("acceleratorPackageArtifacts"):
                current_versions = _probe_python_package_versions(_env_python_path(backend), list(cached["acceleratorPackageArtifacts"]))
                if current_versions != {name: item["version"] for name, item in cached["acceleratorPackageArtifacts"].items()}:
                    raise ValueError("The existing runtime distributions changed. Prepare a new upgrade plan")
                current_probe["packageVersions"] = {**(current_probe.get("packageVersions") or {}), **current_versions}
            verify_accelerator_versions(recorded, _probed_accelerator_versions(current_probe, cached.get("devicePackageNames", [])))
        if action == "addTargets":
            if not install_plan.get("hostLockId") or cached.get("hostLockId") != install_plan["hostLockId"]:
                raise ValueError("The runtime host artifacts changed; use a recoverable upgrade instead")
            if cached.get("basePackageArtifacts") != install_plan.get("basePackageArtifacts"):
                raise ValueError("The runtime host artifact identities do not match the target addition")
            old_artifacts = cached.get("acceleratorPackageArtifacts") or {}
            if not old_artifacts or any(install_plan["acceleratorPackageArtifacts"].get(name) != value
                                        for name, value in old_artifacts.items()):
                raise ValueError("The installed device artifact identities changed; use a recoverable upgrade")
            current_probe = _probe_python_runtime(_env_python_path(backend), _backend_extra_names(manifest, backend))
            _verify_recorded_runtime_snapshot(cached, current_probe, _env_python_path(backend), verify_all_artifacts=True)
            if not install_plan["missingTargets"]:
                _emit("runtime_install_finished", {"backend": backend, "state": cached, "activated": False,
                                                   "action": action, "unchanged": True}, task_id)
                return 0
    except (ValueError, TypeError, KeyError, RuntimeError) as error:
        from worker_protocol import emit_error
        extra: dict[str, Any] = {"backend": backend, "stage": "plan"}
        if backend == "rocm":
            extra["runtimeDiagnostics"] = _rocm_failure_context(None, install_plan, "plan")
        return emit_error(error.code if isinstance(error, RuntimeProfileError) else "RUNTIME_PROFILE_INVALID",
                          str(error), task_id=task_id, recoverable=True, extra=extra)
    index_url = None
    mirror, index_url = _resolve_pypi_mirror(mirror, locale)
    env_dir = _env_dir(backend)
    transaction: RocmTransaction | None = None
    space_report = None
    if backend == "rocm":
        transaction = RocmTransaction(RUNTIME_ENVS_DIR, ACTIVE_RUNTIME_FILE)
        try:
            RUNTIME_ENVS_DIR.mkdir(parents=True, exist_ok=True)
            previous = transaction.previous_manifest()
            if previous and payload.get("replacePrevious") is not True:
                raise RuntimeProfileError("RUNTIME_PREVIOUS_EXISTS",
                                          "The existing rollback version must be explicitly selected for replacement")
            downloads = install_plan.get("artifacts", []) if install_plan.get("resolutionStatus") == "locked" else []
            if action == "addTargets":
                installed_names = set(cached.get("acceleratorPackageArtifacts") or {})
                downloads = [item for item in downloads if item["role"] == "device" and item["name"] not in installed_names]
            download_bytes = sum(item["bytes"] for item in downloads)
            space_report = transaction.preflight(
                _dir_size_bytes(env_dir) if env_dir.is_dir() else 0,
                _dir_size_bytes(transaction.previous) if previous else 0,
                estimated_bytes=download_bytes, download_bytes=download_bytes,
            )
        except (OSError, ValueError, RuntimeSpaceError) as error:
            from worker_protocol import emit_error
            return emit_error("RUNTIME_INSUFFICIENT_SPACE" if isinstance(error, RuntimeSpaceError)
                              else error.code if isinstance(error, RuntimeProfileError) else "RUNTIME_INSTALL_FAILED",
                              str(error), task_id=task_id, recoverable=True,
                              extra={"backend": backend, "action": action,
                                     "runtimeDiagnostics": _rocm_failure_context(None, install_plan, "preflight")})
    try:
        had_existing_environment = env_dir.is_dir() and any(env_dir.iterdir())
    except OSError:
        had_existing_environment = env_dir.exists()
    if transaction is None:
        env_dir.mkdir(parents=True, exist_ok=True)
    env_python = _env_python_path(backend)
    install_log_path = _env_log_path(backend)
    reinstall_backup: Path | None = None
    frozen_accelerators: dict[str, str] = {}
    install_stage = "begin-transaction"
    candidate_started = False
    candidate_state: dict[str, Any] = {}
    candidate_diagnostics: dict[str, Any] | None = None
    pip_messages: deque[str] = deque(maxlen=6)
    pip_exit_code: int | None = None
    accelerator_sources: dict[str, Any] = dict(cached.get("acceleratorPackageSources") or {}) if action == "addTargets" else {}
    locked_requirements_path = RUNTIME_ENVS_DIR / f".{backend}.locked-{uuid.uuid4().hex}.txt"
    seed_state: dict[str, Any] | None = None
    bootstrap_binding: dict[str, Any] | None = None
    constraints_path = RUNTIME_ENVS_DIR / f".{backend}.accelerator-{uuid.uuid4().hex}.txt"
    if had_existing_environment and transaction is None:
        reinstall_backup = RUNTIME_ENVS_DIR / f".{backend}.reinstalling"
        if reinstall_backup.exists():
            shutil.rmtree(reinstall_backup)
        env_dir.rename(reinstall_backup)
        # The install log is written before venv creation, so recreate the destination root after
        # moving the previous environment aside. Without this, every real reinstall fails before
        # the first pip command because the log's parent directory no longer exists.
        env_dir.mkdir(parents=True, exist_ok=True)
    def append_log(stage: str, message: str) -> None:
        with install_log_path.open("a", encoding="utf-8", errors="replace") as file:
            file.write(f"[{stage}] {message}\n")

    def run_pip(args: list[str], stage: str, package_index: str | None = None) -> None:
        nonlocal install_stage, pip_exit_code
        install_stage = f"pip-{stage}"
        pip_messages.clear()
        pip_exit_code = None
        command = [str(env_python), "-m", "pip", "install", "--no-cache-dir"]
        report_path = env_dir / f"pymss-install-{stage}.json"
        command.extend(["--report", str(report_path)])
        if stage == "pymss":
            command.append("--upgrade")
        if stage in {"common", "pymss"}:
            command.extend(["--only-binary=:all:", "--prefer-binary"])
        if frozen_accelerators and stage in {"common", "pymss", "extras"}:
            command.extend(["--constraint", str(constraints_path)])
        if package_index or (index_url and stage != "torch"):
            command.extend(["--index-url", package_index or index_url])
        command.extend(args)
        append_log(stage, "pip install " + " ".join(args))
        _emit("runtime_install_stage", {"stage": stage, "command": "pip install " + " ".join(args)}, task_id)
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", env=_probe_environment(python_path=env_python))
        assert process.stdout is not None
        try:
            for line in process.stdout:
                message = line.rstrip()
                append_log(stage, message)
                _emit("runtime_install_log", {"stage": stage, "message": message}, task_id)
                if backend == "rocm" and line.lstrip().startswith(("ERROR:", "WARNING:")):
                    from worker_protocol import _redact_sensitive_text
                    pip_messages.append(_redact_sensitive_text(message)[:300])
        except Exception:
            # If the protocol pipe is gone, do not leave pip orphaned while the worker reports
            # a failure.  An orphaned install can keep files locked and make the next click look
            # like a successful retry only because the first attempt continued in the background.
            if process.poll() is None:
                process.kill()
            process.wait()
            raise
        finally:
            close_stdout = getattr(process.stdout, "close", None)
            if close_stdout:
                close_stdout()
        if process.wait() != 0:
            pip_exit_code = process.returncode
            raise RuntimeError(f"pip failed during {stage} with exit code {process.returncode}")
        if report_path.is_file():
            report = _read_json_object(report_path)
            sources = accelerator_source_records(report or {})
            if stage == "locked":
                allowed = {item["name"]: item for item in artifacts}
                for item in report["install"]:
                    package = item.get("metadata") or {}
                    name = canonicalize_name(str(package.get("name") or ""))
                    expected = allowed.get(name)
                    source = item.get("download_info") or {}
                    hashes = (source.get("archive_info") or {}).get("hashes") or {}
                    if (not expected or str(package.get("version")) != expected["version"]
                            or hashes.get("sha256") != expected["sha256"]):
                        raise RuntimeError("The installed distribution does not match its locked artifact: " + name)
            from urllib.parse import urlsplit, urlunsplit
            for item in report["install"]:
                download = item.get("download_info") or {}
                if download.get("url"):
                    source = urlsplit(download["url"])
                    download["url"] = urlunsplit((source.scheme, source.hostname or "", source.path, "", ""))
            _atomic_write_json(report_path, report)
            if sources and stage in {"common", "pymss"}:
                raise RuntimeError(f"The {stage} dependencies attempted to replace a base accelerator package: {', '.join(sources)}")
            accelerator_sources.update(sources)
        elif backend == "rocm" and install_plan["profileId"]:
            raise RuntimeError("The ROCm package installer did not produce a source verification report")

    def run_pip_with_pypi_fallback(args: list[str], stage: str) -> None:
        try:
            run_pip(args, stage)
        except RuntimeError:
            if mirror == "pypi":
                raise
            append_log(stage, "selected mirror failed, retrying with PyPI")
            _emit("runtime_install_stage", {"stage": stage, "message": "Selected mirror failed, retrying with PyPI"}, task_id)
            run_pip(args, stage, "https://pypi.org/simple")

    try:
        if transaction:
            previous_state = _read_json_object(_env_state_path(backend)) or {}
            source_profile = _recorded_runtime_profile(previous_state)
            transaction.begin("install", activate=activate, profile=source_profile, replace_previous=payload.get("replacePrevious") is True)
            candidate_started = True
            install_stage = "prepare-candidate"
            if action == "addTargets":
                transaction.copy_current_candidate()
            else:
                env_dir.mkdir(parents=True, exist_ok=True)
            if action == "prepareSeed":
                from worker_runtime_seed import copy_seed
                seed_state = copy_seed(BUNDLED_RUNTIME_ENVS_DIR / "rocm", env_dir, _bootstrap_python_path(),
                                       RUNTIME_ENVS_DIR, install_plan["seed"]["baseGeneration"],
                                       progress=lambda copied, total: _emit("runtime_install_stage", {
                                           "stage": "copy-seed", "copiedBytes": copied, "totalBytes": total}, task_id))
                bootstrap_binding = seed_state.get("bootstrapBinding")
        install_stage = "prepare-interpreter"
        install_log_path.write_text(
            f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] install backend={backend} mirror={mirror} manifest={manifest['manifestVersion']}\n",
            encoding="utf-8",
        )
        rebuild_message = ""
        _repair_runtime_venv_config(env_dir)
        if not env_python.is_file():
            _create_runtime_venv(env_dir)
            # A newly created venv writes pyvenv.cfg from the bootstrap interpreter.  When
            # that interpreter was launched through a Windows extended path, venv copies the
            # ``\\\\?\\`` prefix into the config.  Normalize it before the first pip process
            # starts so fresh installs and repaired installs follow the same path rules.
            _repair_runtime_venv_config(env_dir)
        elif not _runtime_python_works(env_python):
            if action == "addTargets":
                raise RuntimeError("The existing runtime interpreter is unusable; its original environment was preserved")
            rebuild_message = "existing environment interpreter is unusable; rebuilding"
            _emit("runtime_install_log", {"stage": "venv", "message": rebuild_message}, task_id)
            import shutil
            shutil.rmtree(env_dir, ignore_errors=True)
            env_dir.mkdir(parents=True, exist_ok=True)
            _create_runtime_venv(env_dir)
            _repair_runtime_venv_config(env_dir)
        elif not _runtime_pip_works(env_python):
            if action == "addTargets":
                raise RuntimeError("The existing runtime package installer is unusable; repair it before adding targets")
            # A cancelled or older portable install can leave a runnable venv without pip. The
            # venv's ensurepip module may have been pruned already, so recreate it from the
            # bootstrap runtime instead of failing the first package install.
            rebuild_message = "existing environment has no pip; rebuilding the virtual environment"
            _emit("runtime_install_log", {
                "stage": "bootstrap",
                "message": rebuild_message,
            }, task_id)
            import shutil
            shutil.rmtree(env_dir, ignore_errors=True)
            env_dir.mkdir(parents=True, exist_ok=True)
            _create_runtime_venv(env_dir)
            _repair_runtime_venv_config(env_dir)
        if rebuild_message:
            append_log("bootstrap", rebuild_message)
        if backend == "rocm" and action == "addTargets":
            bootstrap_binding = cached.get("bootstrapBinding")
        if backend == "rocm" and action not in {"prepareSeed", "addTargets"} and BUNDLED_RUNTIME_ENVS_DIR and not _same_path(BUNDLED_RUNTIME_ENVS_DIR, RUNTIME_ENVS_DIR):
            from worker_runtime_seed import bind_environment, ensure_managed_bootstrap
            bootstrap_binding = ensure_managed_bootstrap(_bootstrap_python_path(), RUNTIME_ENVS_DIR, manifest.get("baseGeneration", 1))
            bind_environment(env_dir, RUNTIME_ENVS_DIR, bootstrap_binding)
        _make_posix_venv_relocatable(env_dir)
        _emit("runtime_install_started", {"backend": backend, "manifestVersion": manifest["manifestVersion"], "logPath": str(install_log_path),
                                          "activate": activate, "space": space_report}, task_id)
        if action != "prepareSeed":
            install_stage = "bootstrap-pip"
            _ensure_runtime_pip(env_python, task_id, append_log)
        if action == "prepareSeed":
            install_stage = "verify-seed"
            base_probe = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend))
            frozen_accelerators = _probed_accelerator_versions(base_probe, seed_state.get("devicePackageNames", []))
            verify_accelerator_versions(seed_state.get("resolvedAcceleratorPackages") or seed_state.get("acceleratorPackages") or {}, frozen_accelerators)
            accelerator_sources = seed_state.get("acceleratorPackageSources") or {}
            _verify_runtime_pip_check(env_python)
        elif install_plan.get("resolutionStatus") == "locked":
            from worker_runtime_artifacts import build_locked_requirements, download_locked_artifacts
            artifacts = install_plan["artifacts"]
            install_stage = "verify-base"
            if action == "addTargets":
                before = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend))
                previous_versions = _probe_python_package_versions(env_python, list(cached["acceleratorPackageArtifacts"]))
                previous_expected = {name: item["version"] for name, item in cached["acceleratorPackageArtifacts"].items()}
                if previous_versions != previous_expected:
                    raise RuntimeError("The installed runtime distributions changed before adding device targets")
                before["packageVersions"] = {**(before.get("packageVersions") or {}), **previous_versions}
                verify_accelerator_versions(cached.get("resolvedAcceleratorPackages") or {},
                                            _probed_accelerator_versions(before, cached.get("devicePackageNames", [])))
                installed_names = set((cached.get("acceleratorPackageArtifacts") or {}))
                artifacts = [item for item in artifacts if item["role"] == "device" and item["name"] not in installed_names]
            if artifacts:
                install_stage = "download-locked-packages"
                def download_notice(filename: str, provider: str) -> None:
                    message = f"Downloading locked runtime package: {filename} ({provider})"
                    append_log("locked", message)
                    _emit("runtime_install_log", {"stage": "locked", "message": message}, task_id)

                # Keep interrupted downloads inside the transaction's candidate
                # so crash recovery removes them together with that environment.
                with tempfile.TemporaryDirectory(prefix=".wheels-", dir=env_dir) as wheelhouse:
                    download_locked_artifacts(install_plan, wheelhouse, artifacts=artifacts, notify=download_notice,
                                              source=str(payload.get("source") or "").strip().lower(), locale=locale)
                    locked_requirements_path.write_text(
                        build_locked_requirements(install_plan, artifacts=artifacts, wheelhouse=wheelhouse), encoding="utf-8",
                    )
                    run_pip(["--no-index", "--require-hashes", "--no-deps", "--only-binary=:all:", "-r", str(locked_requirements_path)], "locked")
            install_stage = "verify-locked-packages"
            base_probe = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend))
            versions = _probe_python_package_versions(env_python, [item["name"] for item in install_plan["artifacts"]])
            frozen_accelerators = _probed_accelerator_versions(
                {**base_probe, "packageVersions": {**(base_probe.get("packageVersions") or {}), **versions}},
                install_plan["devicePackageNames"])
            expected_accelerators = accelerator_versions(install_plan["resolvedAcceleratorPackages"], install_plan["devicePackageNames"])
            verify_accelerator_versions(expected_accelerators, frozen_accelerators)
            from worker_runtime_artifacts import verify_installed_coverage
            verify_installed_coverage(install_plan, versions)
            if action == "addTargets":
                devices = set(install_plan["devicePackageNames"])
                verify_accelerator_versions(
                    {name: version for name, version in (cached.get("resolvedAcceleratorPackages") or {}).items() if name not in devices},
                    {name: version for name, version in frozen_accelerators.items() if name not in devices})
            _verify_runtime_pip_check(env_python)
        else:
            torch = install_plan["torch"]
            if torch.get("rocmRequirements"):
                run_pip(list(torch["rocmRequirements"]), "rocm-sdk", None)
            torch_args = list(torch.get("requirements", [])) if torch.get("requirements") else [torch["requirement"]]
            run_pip((["--no-deps"] if torch.get("noDeps") else []) + torch_args, "torch", torch.get("indexUrl"))
            install_stage = "verify-torch"
            base_probe = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend))
            frozen_accelerators = _probed_accelerator_versions(base_probe)
            if not frozen_accelerators.get("torch"):
                raise RuntimeError("Unable to freeze the installed accelerator packages")
            constraints_path.write_text(accelerator_constraints(frozen_accelerators), encoding="utf-8")
            if spec.get("extras"):
                # Backend packages such as MLX belong to the base. Install them before
                # common/core dependencies, retaining the already captured Torch build.
                run_pip_with_pypi_fallback(list(spec["extras"]), "extras")
                extras_probe = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend))
                with_extras = _probed_accelerator_versions(extras_probe)
                verify_accelerator_versions(frozen_accelerators, {
                    name: with_extras.get(name) for name in frozen_accelerators
                })
                frozen_accelerators = with_extras
                constraints_path.write_text(accelerator_constraints(frozen_accelerators), encoding="utf-8")
            common = [value for name, value in manifest["common"].items() if name not in {"pymss", "pymss-core"}]
            pymss_requirement = manifest["common"]["pymss"]
            pymss_core_requirement = manifest["common"]["pymss-core"]
            run_pip_with_pypi_fallback(common, "common")
            # Install the declared pymss extras with dependency resolution enabled.  The previous
            # --no-deps path silently skipped PySocks required by pymss[proxy], so a fresh runtime
            # passed the basic import probe but failed when a SOCKS proxy was used.
            run_pip_with_pypi_fallback([pymss_requirement, pymss_core_requirement], "pymss")
        # Probe the interpreter that was just built, not _runtime_info_payload(): that one reads
        # the *active* runtime, which at this point is still the previously activated environment
        # — recording its torch build here is what made a CPU env report cu128.
        install_stage = "probe-runtime"
        probed = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend))
        candidate_state = {key: probed.get(key) for key in ("pythonVersion", "torchVersion")}
        if install_plan.get("resolutionStatus") == "locked":
            probed["packageVersions"] = {**(probed.get("packageVersions") or {}), **versions}
        verify_accelerator_versions(frozen_accelerators, _probed_accelerator_versions(probed, install_plan.get("devicePackageNames", [])))
        if not _runtime_probe_is_ready(backend, probed, manifest):
            missing = [
                name for name in [*manifest.get("common", {}), *_backend_extra_names(manifest, backend)]
                if (probed.get("packages") or {}).get(name) is not True
            ]
            raise RuntimeError(
                f"Runtime probe failed for {backend}: missing packages={missing}, "
                f"torchBackend={probed.get('torchBackend')}, "
                f"acceleratorAvailable={probed.get('acceleratorAvailable')}"
            )
        manifest_ok, manifest_failures = _manifest_versions_are_satisfied(probed, manifest, backend)
        if not manifest_ok:
            raise RuntimeError(
                "Runtime manifest verification failed: " + "; ".join(manifest_failures)
            )
        install_stage = "verify-audio"
        _verify_runtime_audio(env_python)
        install_stage = "verify-profile"
        if backend == "rocm" and install_plan["profileId"] and install_plan.get("resolutionStatus") not in {"locked", "bundledSeed"}:
            verify_profile_accelerator_sources(install_plan, accelerator_sources)
        state = {
            **(seed_state or {}),
            "backend": backend,
            "manifestVersion": manifest["manifestVersion"],
            "stateVersion": ENV_STATE_VERSION,
            "installedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "pythonVersion": probed.get("pythonVersion") or platform.python_version(),
            "torchVersion": probed.get("torchVersion"),
            "torchBackend": probed.get("torchBackend"),
            "acceleratorAvailable": bool(probed.get("acceleratorAvailable")),
            "packages": probed.get("packages"),
            "packageVersions": probed.get("packageVersions"),
            "pymssVersion": probed.get("pymssVersion"),
            "pymssCoreVersion": probed.get("pymssCoreVersion"),
            "pymssGraphAvailable": bool(probed.get("pymssGraphAvailable")),
            "resolvedAcceleratorPackages": frozen_accelerators,
            "acceleratorPackages": frozen_accelerators,
            "acceleratorPackageSources": accelerator_sources,
        }
        profile = resolve_profile_for_runtime(manifest, backend, str(probed.get("torchVersion") or ""), profile_id=install_plan["profileId"])
        if profile and action != "prepareSeed":
            state.update(runtime_state_from_artifact_plan(install_plan, str(state["pythonVersion"]), frozen_accelerators))
            if action == "addTargets" and state["baseFingerprint"] != cached["baseFingerprint"]:
                raise RuntimeError("Adding device kernels changed the base runtime identity")
        state["dependencyReady"] = True
        state["selectedDeviceIds"] = install_plan["selectedDeviceIds"]
        if bootstrap_binding:
            state["bootstrapBinding"] = bootstrap_binding
        state["activationValidation"] = {"status": "notRun"}
        candidate_state = state
        if backend == "rocm" and activate:
            install_stage = "gpu-check"
            _emit("runtime_install_stage", {"stage": "gpu-check", "message": "Checking basic ROCm device execution"}, task_id)
            state["activationValidation"] = _verify_rocm_activation(env_python, state.get("installedTargets", []), payload.get("deviceIds"),
                **({"selected_device_ids": payload["selectedDeviceIds"]} if payload.get("selectedDeviceIds") else {}))
        if backend == "rocm":
            install_stage = "discover-native-paths"
            from worker_runtime_paths import discover_rocm_native_paths
            state.update(discover_rocm_native_paths(env_dir, env_python))
        install_stage = "write-candidate-state"
        if transaction:
            state["environmentTransactionId"] = transaction.record["id"]
            # A target addition retains the host ABI and its registered core overlay.
            if action != "addTargets":
                transaction.restore_selections({"selections": {}})
        _atomic_write_json(_env_state_path(backend), state)
        active = {
            **state,
            "pythonPath": str(env_python),
            "logPath": str(install_log_path),
            "activatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        if transaction:
            if activate and state["activationValidation"]["status"] != "passed":
                candidate_diagnostics = _rocm_failure_context(env_python, {**install_plan, **state}, "gpu-check")
                install_stage = "recover-gpu-check"
                prepared = {key: value for key, value in active.items() if key != "activatedAt"}
                retained = False
                if not transaction.record["hadCurrent"]:
                    retained = transaction.commit_prepared()
                if not retained:
                    transaction.abort()
                candidate_diagnostics["recovery"] = "candidate-retained" if retained else "previous-runtime-preserved"
                _emit("runtime_install_finished", {"backend": backend, "state": prepared if retained else cached or None,
                      "preparedState": {**prepared, "retained": retained}, "activated": False,
                      "activationValidation": state["activationValidation"], "runtimeDiagnostics": candidate_diagnostics, "action": action,
                      "logPath": str(install_log_path), "environmentRollbackAvailable": bool(transaction.previous_manifest())}, task_id)
                return 0
            if action == "addTargets" and activate:
                install_stage = "verify-active-overlay"
                old_active = _read_runtime_state() or {}
                if old_active.get("baseFingerprint") == state.get("baseFingerprint"):
                    active = {**old_active, **active}
                    if old_active.get("overlayPath"):
                        overlay = _overlay_path_from_state(old_active)
                        if overlay is None:
                            raise RuntimeError("The current core overlay is no longer available")
                        overlay_probe = _probe_python_runtime(env_python, _backend_extra_names(manifest, backend), overlay)
                        verify_accelerator_versions(frozen_accelerators, _probed_accelerator_versions(overlay_probe, install_plan.get("devicePackageNames", [])))
                        _verify_runtime_audio(env_python, overlay, core_api=True)
                        active.update({key: overlay_probe[key] for key in ("packages", "packageVersions", "pymssVersion", "pymssCoreVersion", "pymssGraphAvailable") if key in overlay_probe})
            install_stage = "commit-runtime"
            transaction.commit(active if activate else None)
        elif activate:
            _write_runtime_state(active)
        if reinstall_backup and reinstall_backup.exists():
            import shutil
            try:
                shutil.rmtree(reinstall_backup)
            except OSError as backup_error:
                append_log("warning", f"failed to remove reinstall backup: {backup_error}")
        _emit("runtime_install_finished", {"backend": backend, "state": active, "logPath": str(install_log_path),
                                           "activated": activate, "action": action, "activationValidation": state["activationValidation"],
                                           "environmentRollbackAvailable": bool(transaction and transaction.previous_manifest())}, task_id)
        return 0
    except Exception as exc:
        from worker_protocol import emit_error
        extra = {"backend": backend, "logPath": str(install_log_path), "action": action, "stage": install_stage}
        if transaction:
            diagnostics = candidate_diagnostics or _rocm_failure_context(
                env_python if candidate_started else None, {**install_plan, **candidate_state}, install_stage,
            )
            extra["runtimeDiagnostics"] = diagnostics
            if pip_exit_code is not None and install_stage.startswith("pip-"):
                diagnostics["pipExitCode"] = pip_exit_code
                diagnostics["pipMessages"] = list(pip_messages)
            validation = candidate_state.get("activationValidation")
            if validation and validation.get("status") == "failed":
                extra["activationValidation"] = validation
            recovery_started = bool(transaction.record)
            try:
                transaction.abort()
                diagnostics["recovery"] = "completed" if recovery_started else "not-started"
            except Exception as recovery_error:
                diagnostics["recovery"] = "failed"
                return emit_error("RUNTIME_RECOVERY_FAILED", f"{exc}; recovery failed: {recovery_error}", task_id=task_id,
                                  recoverable=True, extra=extra)
        if reinstall_backup and reinstall_backup.exists():
            import shutil
            if env_dir.exists():
                shutil.rmtree(env_dir, ignore_errors=True)
            reinstall_backup.rename(env_dir)
        if install_log_path.parent.is_dir():
            try:
                append_log("error", str(exc))
            except OSError:
                pass  # The original install error remains the protocol result.
        return emit_error(
            "RUNTIME_PERMISSION_DENIED" if isinstance(exc, PermissionError) else "RUNTIME_INSTALL_FAILED",
            str(exc),
            detail=f"详细安装日志：{install_log_path}",
            task_id=task_id,
            recoverable=True,
            extra=extra,
        )
    finally:
        try:
            constraints_path.unlink(missing_ok=True)
            locked_requirements_path.unlink(missing_ok=True)
        except OSError:
            _emit("runtime_install_log", {"stage": "warning", "message": "The temporary accelerator constraint file could not be removed"}, task_id)


@_serialized_runtime_command
def cmd_update_runtime_core(payload: dict[str, Any]) -> int:
    task_id = str(payload.get("taskId") or f"runtime_core_update_{int(time.time() * 1000)}")
    backend = str(payload.get("backend") or "").strip().lower()
    mirror = str(payload.get("mirror") or "auto").strip().lower()
    locale = str(payload.get("locale") or "").strip().lower()
    prepare_only = payload.get("prepareOnly") is True
    mode = str(payload.get("mode") or ("repair" if payload.get("repairDependencies") else "update"))
    channel = "prerelease" if payload.get("channel") == "prerelease" else "stable"
    manifest = _manifest()
    if prepare_only:
        if _runtime_recovery_pending(manifest):
            from worker_protocol import emit_error
            return emit_error("RUNTIME_RECOVERY_REQUIRED", "Recover the runtime before preparing an update plan.",
                              task_id=task_id, recoverable=True)
    else:
        _recover_runtime_transactions()
    supported = _supported_backend(backend)
    if not supported:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_BACKEND_UNSUPPORTED", f"Unsupported runtime backend: {backend or 'missing'}", task_id=task_id)
    backend, _spec = supported

    target = _target_runtime_from_payload(payload, backend, repair=not prepare_only)
    if not target:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_NOT_INSTALLED", f"Backend {backend} is not installed", task_id=task_id)
    state, env_dir, env_state_path, python_path = target
    if not state:
        from worker_protocol import emit_error
        return emit_error(
            "RUNTIME_NOT_INSTALLED",
            f"Backend {backend} has no completed installation state",
            task_id=task_id,
            recoverable=True,
        )
    if not python_path.is_file():
        from worker_protocol import emit_error
        return emit_error("RUNTIME_NOT_INSTALLED", f"Active runtime Python not found: {python_path}", task_id=task_id)
    # Overlay activation changes the process import path, so only the active runtime may be
    # migrated. The base environment itself remains immutable, including bundled runtimes.
    active = _read_runtime_state()
    active_python = _runtime_command_path(Path(str(active.get("pythonPath")))) if active and active.get("pythonPath") else None
    if not active_python or not _same_path(active_python, python_path):
        from worker_protocol import emit_error
        return emit_error("RUNTIME_CORE_UPDATE_INACTIVE", "Core update is only available for the currently active runtime. Please switch to this environment first.", task_id=task_id, recoverable=True)
    if active.get("overlayPath"):
        state = {**state, **active}
    try:
        plan = None if prepare_only else _load_core_update_plan(str(payload.get("planId") or ""))
        if plan:
            if plan.get("backend") != backend or not _same_path(plan.get("pythonPath"), python_path):
                raise ValueError("The runtime update plan belongs to another environment")
            mode, channel, mirror = plan["mode"], plan["channel"], plan["mirror"]
        if mode not in {"update", "sync", "repair", "rollback"}:
            raise ValueError("Unsupported runtime core operation")
    except (OSError, ValueError, KeyError) as exc:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_UPDATE_PLAN_INVALID", str(exc), task_id=task_id, recoverable=True)
    repair_dependencies = mode in {"sync", "repair"}
    manifest_status = _runtime_manifest_status(state.get("manifestVersion"), manifest.get("manifestVersion"))
    if manifest_status not in {"current", "older"} and not (
        repair_dependencies and manifest_status == "unknown"
    ):
        from worker_protocol import emit_error
        return emit_error(
            "RUNTIME_MANIFEST_INCOMPATIBLE",
            "This Studio version cannot recognize the current runtime's dependency information. "
            "Update Pymss Studio first, then retry the core update. "
            "If Studio is already up to date, recheck the environment and include the technical details in a bug report.",
            task_id=task_id,
            recoverable=True,
            extra={
                "manifestStatus": manifest_status,
                "runtimeManifestVersion": state.get("manifestVersion"),
                "appManifestVersion": manifest.get("manifestVersion"),
            },
        )
    mirror, index_url = ("pypi", PYPI_MIRROR_URLS["pypi"]) if mirror == "auto" else _resolve_pypi_mirror(mirror, locale)
    package_versions = state.get("packageVersions") if isinstance(state.get("packageVersions"), dict) else {}
    package_versions = {
        **package_versions,
        **_probe_python_package_versions(python_path, ["pymss", "pymss-core"], _overlay_path_from_state(active)),
    }
    identity = _core_update_identity(active, package_versions, manifest)
    if plan and plan.get("identity") != identity:
        from worker_protocol import emit_error
        return emit_error("RUNTIME_UPDATE_PLAN_STALE", "The active runtime changed. Prepare and confirm a new update plan.", task_id=task_id, recoverable=True)

    def target_core_version(name: str, direct_key: str) -> str:
        actual = str(package_versions.get(name) or state.get(direct_key) or "").strip()
        requirement = _runtime_requirement(name, manifest["common"][name])
        try:
            installed = actual if requirement.specifier.contains(Version(actual), prereleases=True) else ""
        except ValueError:
            installed = ""
        if repair_dependencies:
            baseline = installed or _manifest_pinned_version(manifest, name)
            if not baseline:
                lower = [Version(spec.version) for spec in requirement.specifier if spec.operator == ">="]
                baseline = str(max(lower)) if lower else ""
            if baseline:
                return baseline
        latest = payload.get("targetPymssVersion") if mode == "update" else None
        if not latest:
            latest = _latest_pypi_version(name, channel)
        if not latest:
            raise RuntimeError(f"PyPI did not return a version for {name}")
        requested = Version(latest)
        if mode == "update" and not requirement.specifier.contains(requested, prereleases=True):
            raise RuntimeProfileError(
                "RUNTIME_CORE_VERSION_INCOMPATIBLE", f"{name}=={requested} does not satisfy {requirement.specifier}"
            )
        # A synchronization or a stale package index must not downgrade an updated core.
        return installed if installed and Version(installed) > requested else str(requested)

    try:
        previous_runtime = (plan.get("rollbackState") if plan else active.get("previousRuntime")) if mode == "rollback" else None
        if mode == "rollback":
            if not isinstance(previous_runtime, dict) or not _same_path(previous_runtime.get("pythonPath"), python_path):
                raise ValueError("No verified previous runtime is available")
            previous_versions = previous_runtime.get("packageVersions") or {}
            targets = {
                "pymss": previous_runtime.get("pymssVersion") or previous_versions.get("pymss"),
                "pymss-core": previous_runtime.get("pymssCoreVersion") or previous_versions.get("pymss-core"),
            }
        elif plan:
            targets = plan["targetVersions"]
        else:
            targets = {
                "pymss": target_core_version("pymss", "pymssVersion"),
                # pymss owns its dependency; never discover or choose a core independently.
                "pymss-core": None,
            }
        target_pymss_version, target_pymss_core_version = targets["pymss"], targets["pymss-core"]
    except Exception as exc:
        from worker_protocol import emit_error
        code = exc.code if isinstance(exc, RuntimeProfileError) else "RUNTIME_CORE_UPDATE_FAILED"
        return emit_error(code, f"Failed to resolve runtime core versions: {exc}", task_id=task_id, recoverable=True)
    overlay_backend_root = _runtime_overlay_root() / backend
    overlay_backend_root.mkdir(parents=True, exist_ok=True)
    log_path = overlay_backend_root / ("pymss-core-plan.log" if prepare_only else "pymss-core-update.log")
    log_path.parent.mkdir(parents=True, exist_ok=True)
    operation = "repair runtime dependencies" if repair_dependencies else "update pymss core"
    log_path.write_text(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {operation} mirror={mirror}\n", encoding="utf-8")
    _emit(
        "runtime_core_update_started",
        {
            "backend": backend,
            **({"logPath": str(log_path)} if not prepare_only else {}),
            "mode": mode,
        },
        task_id,
    )

    log_writable = True

    def append_log(stage: str, message: str) -> None:
        nonlocal log_writable
        if not log_writable:
            return
        try:
            with log_path.open("a", encoding="utf-8", errors="replace") as file:
                file.write(f"[{stage}] {message}\n")
        except OSError:
            log_writable = False
            _emit("runtime_core_update_log", {"stage": "warning", "message": "The runtime log is unavailable. The operation will continue."}, task_id)

    try:
        base_probe = _probe_python_runtime(python_path, _backend_extra_names(manifest, backend))
    except Exception:
        base_probe = {}
    staging_generation: Path | None = None
    promoted_generation: Path | None = None
    overlay_committed = False
    try:
        torch_version = str(base_probe.get("torchVersion") or (state or {}).get("torchVersion") or "").strip()
        if not torch_version:
            raise RuntimeError("Unable to determine the installed Torch version; refusing to update the runtime core.")
        # Older bundled state omitted Torch's version. Preserve the live base facts
        # in both generations so a healthy previous core remains eligible for rollback.
        runtime_facts = {
            key: base_probe[key]
            for key in ("pythonVersion", "torchBackend", "acceleratorAvailable")
            if key in base_probe
        }
        runtime_facts["torchVersion"] = torch_version
        frozen_accelerators = _probed_accelerator_versions({**base_probe, "torchVersion": torch_version})
        recorded_accelerators = recorded_accelerator_identity(state)
        if recorded_accelerators:
            verify_accelerator_versions(recorded_accelerators, frozen_accelerators)
        runtime_facts["resolvedAcceleratorPackages"] = frozen_accelerators
        runtime_facts["acceleratorPackages"] = frozen_accelerators
        if plan and (plan.get("torchVersion") != torch_version or plan.get("baseVersions") != base_probe.get("packageVersions")):
            raise ValueError("The base runtime changed. Prepare and confirm a new update plan.")
        if plan and plan.get("baseAcceleratorPackages", frozen_accelerators) != frozen_accelerators:
            raise ValueError("The base accelerator packages changed. Prepare and confirm a new update plan.")
        if mode == "rollback":
            rollback_overlay = _overlay_path_from_state(previous_runtime)
            if previous_runtime.get("overlayPath") and rollback_overlay is None:
                raise ValueError("The previous runtime files are no longer available")
            if prepare_only:
                _save_core_update_plan({
                    "backend": backend, "pythonPath": str(python_path), "mode": mode,
                    "channel": channel, "mirror": mirror, "identity": identity,
                    "torchVersion": torch_version, "baseVersions": base_probe.get("packageVersions"),
                    "currentVersions": {name: package_versions.get(name) for name in targets},
                    "targetVersions": targets, "dependencyCount": 0, "rollbackState": previous_runtime,
                }, task_id)
                return 0
            probed = _probe_python_runtime(python_path, _backend_extra_names(manifest, backend), rollback_overlay)
            if rollback_overlay:
                assert_no_accelerator_overlay(rollback_overlay, frozen_accelerators)
            verify_accelerator_versions(frozen_accelerators, _probed_accelerator_versions(probed))
            manifest_ok, failures = _manifest_versions_are_satisfied(probed, manifest, backend)
            if not manifest_ok or any(probed.get("packageVersions", {}).get(name) != version for name, version in targets.items()):
                raise RuntimeError("The previous runtime failed compatibility verification: " + "; ".join(failures))
            if probed.get("torchVersion") != torch_version or probed.get("torchBackend") != base_probe.get("torchBackend") or probed.get("pymssGraphAvailable") is not True:
                raise RuntimeError("The previous runtime is incompatible with the current application")
            _verify_runtime_audio(python_path, rollback_overlay, core_api=True)
            _verify_runtime_pip_check(python_path, rollback_overlay)
            restored = {key: value for key, value in previous_runtime.items() if key not in {"previousRuntime", "activationId"}}
            restored["previousRuntime"] = {key: value for key, value in active.items() if key not in {"previousRuntime", "activationId"}}
            restored["previousRuntime"].update({
                "packageVersions": package_versions, "pymssVersion": package_versions.get("pymss"),
                "pymssCoreVersion": package_versions.get("pymss-core"),
            })
            _emit("runtime_core_update_stage", {"stage": "activate", "message": "Restoring the previous runtime"}, task_id)
            _commit_runtime_overlay(restored)
            _cache_core_runtime_state(env_dir, env_state_path, python_path, restored, append_log)
            _emit("runtime_core_update_finished", {"backend": backend, "state": restored, "mode": mode, "rollbackAvailable": _core_rollback_available(restored, manifest)}, task_id)
            return 0
        _emit(
            "runtime_core_update_stage",
            {
                "stage": "prepare",
                "message": "Preparing versioned runtime overlay",
            },
            task_id,
        )
        if not _runtime_pip_works(python_path):
            raise RuntimeError("The runtime package installer is unavailable. Repair the runtime before updating core packages.")
        base_versions = dict(base_probe.get("packageVersions") or {})
        requirements = _overlay_requirements(
            manifest,
            backend,
            base_versions,
            target_pymss_version,
            target_pymss_core_version,
        )
        if prepare_only:
            # Studio owns the parent scratch directory, including cleanup after a forced
            # worker exit. Plans never reclaim another operation's candidate generation.
            staging_generation = Path(tempfile.mkdtemp(prefix="pymss-core-plan-", dir=os.environ.get("PYMSS_SCRATCH_DIR") or None))
        else:
            # Applying updates is exclusive, so abandoned candidate generations can be
            # reclaimed here without disturbing a live preparation.
            for stale_staging in overlay_backend_root.glob(".*.staging"):
                if stale_staging.is_dir():
                    shutil.rmtree(stale_staging, ignore_errors=True)
            generation = f"{manifest.get('manifestVersion')}-{time.time_ns()}"
            staging_generation = overlay_backend_root / f".{generation}.staging"
            final_generation = overlay_backend_root / generation
        staging_site_packages = staging_generation / "site-packages"
        if not prepare_only:
            staging_site_packages.mkdir(parents=True)
        wheel_cache = _runtime_overlay_root() / ".wheel-cache"
        wheel_cache.mkdir(parents=True, exist_ok=True)

        pip_command = [
            str(python_path), "-m", "pip", "install", "--upgrade",
            "--only-binary=:all:", "--prefer-binary", "--cache-dir", str(wheel_cache),
        ]
        if index_url:
            pip_command.extend(["--index-url", index_url])
        if channel == "prerelease":
            pip_command.append("--pre")

        def run_pip(command: list[str], stage: str) -> None:
            environment = _probe_environment(python_path=python_path)
            if mode == "update" and index_url:
                # An online core update must use the explicitly selected index.
                environment["PIP_NO_INDEX"] = "0"
            process = subprocess.Popen(
                command,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=environment,
            )
            assert process.stdout is not None
            try:
                for line in process.stdout:
                    message = line.rstrip()
                    append_log(stage, message)
                    _emit("runtime_core_update_log", {"stage": stage, "message": message}, task_id)
            except Exception:
                if process.poll() is None:
                    process.kill()
                process.wait()
                raise
            finally:
                close_stdout = getattr(process.stdout, "close", None)
                if close_stdout:
                    close_stdout()
            if process.wait() != 0:
                if stage == "resolve" and mode == "update":
                    raise RuntimeProfileError(
                        "RUNTIME_CORE_RESOLVE_FAILED",
                        f"pip exited with code {process.returncode} while preparing pymss=={target_pymss_version}",
                    )
                raise RuntimeError(f"pip failed during {stage} with exit code {process.returncode}")

        stage = "resolve" if prepare_only else mode
        _emit(
            "runtime_core_update_stage",
            {
                "stage": stage,
                "message": "Building isolated runtime overlay",
            },
            task_id,
        )
        # Resolve against the immutable base, without --target (which ignores installed
        # packages). Install only the resulting delta into the new overlay afterwards.
        if prepare_only:
            append_log("resolve", f"Requested pymss version: {target_pymss_version}")
            constraints = staging_generation / "base-constraints.txt"
            constraints.write_text(accelerator_constraints(frozen_accelerators), encoding="utf-8")
            report_path = staging_generation / "resolve-report.json"
            run_pip([
                *pip_command, "--dry-run", "--report", str(report_path),
                "--constraint", str(constraints), *requirements,
            ], "resolve")
            report = json.loads(report_path.read_text(encoding="utf-8"))
            requirements = _resolved_overlay_requirements(requirements, report, frozen_accelerators)
            selected = {canonicalize_name(item["metadata"]["name"]): item["metadata"]["version"] for item in report["install"]}
            targets = {name: selected.get(name) or base_versions.get(name) for name in targets}
            append_log("resolve", "Resolved core versions: " + ", ".join(f"{name}={version}" for name, version in targets.items()))
            for name in ("pymss", "pymss-core"):
                if not targets[name]:
                    raise RuntimeError(f"Unable to resolve a compatible version of {name}")
                if name == "pymss" and channel == "stable" and Version(targets[name]).is_prerelease and targets[name] != package_versions.get(name):
                    raise RuntimeError("No stable pymss version is compatible with the current runtime")
            dependency_pins = [_pin_manifest_requirement(manifest["common"][name], targets[name])
                               for name in ("pymss", "pymss-core")]
            requirements = [*dependency_pins, *[
                value for value in requirements
                if canonicalize_name(Requirement(value).name) not in {"pymss", "pymss-core"}
            ]]
            if mode == "update" and package_versions.get("pymss") and Version(targets["pymss"]) <= Version(package_versions["pymss"]):
                raise RuntimeError("No newer pymss version could be resolved from the selected package source. Check source availability and pip constraints before retrying.")
            if mode == "update" and Version(targets["pymss"]) != Version(target_pymss_version):
                raise RuntimeProfileError(
                    "RUNTIME_CORE_RESOLVE_FAILED", f"Requested pymss=={target_pymss_version}, but resolved {targets['pymss']}"
                )
            _save_core_update_plan({
                "backend": backend, "pythonPath": str(python_path), "mode": mode,
                "channel": channel, "mirror": mirror, "identity": identity,
                "torchVersion": torch_version, "baseVersions": base_probe.get("packageVersions"),
                "baseAcceleratorPackages": frozen_accelerators,
                "currentVersions": {name: package_versions.get(name) for name in targets},
                "targetVersions": targets, "dependencyCount": max(0, len(requirements) - 2),
                "requirements": requirements,
            }, task_id)
            return 0
        requirements = plan["requirements"]
        run_pip([*pip_command, "--target", str(staging_site_packages), "--no-deps", *requirements], stage)
        assert_no_accelerator_overlay(staging_site_packages, frozen_accelerators)
        _emit("runtime_core_update_stage", {"stage": "verify", "message": "Verifying runtime packages"}, task_id)
        probed = _probe_python_runtime(
            python_path,
            _backend_extra_names(manifest, backend),
            staging_site_packages,
        )
        manifest_ok, manifest_failures = _manifest_versions_are_satisfied(probed, manifest, backend)
        if not manifest_ok:
            raise RuntimeError(
                "Runtime manifest verification failed: " + "; ".join(manifest_failures)
            )
        if probed.get("pymssVersion") != target_pymss_version:
            raise RuntimeError(f"pymss stayed at {probed.get('pymssVersion') or 'unknown'} after update; expected {target_pymss_version}")
        if probed.get("pymssCoreVersion") != target_pymss_core_version:
            raise RuntimeError(f"pymss-core stayed at {probed.get('pymssCoreVersion') or 'unknown'} after update; expected {target_pymss_core_version}")
        if probed.get("pymssGraphAvailable") is False:
            raise RuntimeError("pymss.graph is unavailable after the core update; retry the update or reinstall the runtime")
        expected_torch_backend = "cpu" if backend == "mlx" else backend
        if probed.get("torchBackend") != expected_torch_backend:
            raise RuntimeError(
                f"Torch backend changed to {probed.get('torchBackend') or 'unknown'} during update; expected {expected_torch_backend}"
            )
        if probed.get("torchVersion") != torch_version:
            raise RuntimeError(
                f"Torch version changed to {probed.get('torchVersion') or 'unknown'} during update; expected {torch_version}"
            )
        verify_accelerator_versions(frozen_accelerators, _probed_accelerator_versions(probed))
        _verify_runtime_audio(python_path, staging_site_packages, core_api=True)
        _verify_runtime_pip_check(python_path, staging_site_packages)
        staging_generation.rename(final_generation)
        promoted_generation = final_generation
        overlay_path = final_generation / "site-packages"
        updated = {
            **(state or {}),
            **runtime_facts,
            "backend": backend,
            "manifestVersion": manifest.get("manifestVersion"),
            "pythonPath": str(python_path),
            "overlayPath": str(overlay_path),
            "logPath": str(log_path),
            "packages": probed.get("packages") or (state.get("packages") if state else None),
            "packageVersions": probed.get("packageVersions") or (state.get("packageVersions") if state else None),
            "pymssVersion": probed.get("pymssVersion") or (state.get("pymssVersion") if state else None),
            "pymssCoreVersion": probed.get("pymssCoreVersion") or (state.get("pymssCoreVersion") if state else None),
            "pymssGraphAvailable": bool(probed.get("pymssGraphAvailable")),
            "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "previousRuntime": {key: value for key, value in active.items() if key not in {"previousRuntime", "activationId"}},
        }
        updated["previousRuntime"].update({
            **runtime_facts,
            "packageVersions": package_versions,
            "pymssVersion": package_versions.get("pymss"),
            "pymssCoreVersion": package_versions.get("pymss-core"),
        })
        _emit("runtime_core_update_stage", {"stage": "activate", "message": "Activating runtime overlay"}, task_id)
        _atomic_write_json(final_generation / "runtime-state.json", updated)
        _commit_runtime_overlay(updated)
        overlay_committed = True
        _cache_core_runtime_state(env_dir, env_state_path, python_path, updated, append_log)
        retained = {final_generation}
        previous_overlay = _overlay_path_from_state(active)
        if previous_overlay:
            retained.add(previous_overlay.parent)
        try:
            _cleanup_runtime_overlays(backend, retained)
            (_runtime_overlay_root() / ".plans" / f"{plan['id']}.json").unlink(missing_ok=True)
        except OSError as cleanup_error:
            append_log("warning", f"Runtime activated; deferred cleanup: {cleanup_error}")
        append_log(
            "complete",
            "Runtime dependency reinstall completed" if repair_dependencies else "Core package update completed",
        )
        _emit(
            "runtime_core_update_finished",
            {
                "backend": backend,
                "state": updated,
                "rollbackAvailable": _core_rollback_available(updated, manifest),
                "logPath": str(log_path),
                "mode": mode,
            },
            task_id,
        )
        return 0
    except Exception as exc:
        if not overlay_committed and promoted_generation and promoted_generation.is_dir() and not (RUNTIME_ENVS_DIR / ".overlay-activation.json").exists():
            shutil.rmtree(promoted_generation, ignore_errors=True)
        from worker_protocol import emit_error
        append_log("error", str(exc))
        return emit_error(
            exc.code if isinstance(exc, RuntimeProfileError) else "RUNTIME_CORE_UPDATE_FAILED",
            str(exc),
            detail=f"详细更新日志：{log_path}",
            task_id=task_id,
            recoverable=True,
            extra={"backend": backend, "planLogPath" if prepare_only else "logPath": str(log_path)},
        )
    finally:
        if staging_generation and staging_generation.is_dir():
            shutil.rmtree(staging_generation, ignore_errors=True)
