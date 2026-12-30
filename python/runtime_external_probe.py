"""Describe a Python environment that is being registered with Studio.

Runs inside the candidate interpreter, which may be older than Studio supports, so the file
keeps to syntax and modules available since Python 3.6. The result is printed as one framed
JSON line; other output, such as vendor SDK banners, is ignored by the caller.
"""
import importlib.util
import json
import os
import platform
import re
import sys

MARKER = "__PYMSS_EXTERNAL_PROBE__"


def distribution_versions(names):
    try:
        from importlib import metadata
    except ImportError:
        return {}
    versions = {}
    for name in names:
        try:
            versions[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            versions[name] = None
    return versions


def accelerator_packages(names, prefixes):
    from importlib import metadata
    found = {}
    for distribution in metadata.distributions():
        name = distribution.metadata.get("Name") or ""
        normalized = re.sub(r"[-_.]+", "-", name).lower()
        if name and (normalized in names or normalized.startswith(prefixes)):
            found[name] = distribution.version
    return found


def device_list(module, count):
    devices = []
    for index in range(count):
        item = {"id": index}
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
    return devices


def probe_torch(result):
    # This script runs in a fresh interpreter outside the Studio worker.
    if sys.platform == "win32":
        from worker_platform import use_windows_platform_fallback
        use_windows_platform_fallback()
    import torch

    result["torchVersion"] = str(torch.__version__)
    version = getattr(torch, "version", None)
    if getattr(version, "hip", None):
        backend = "rocm"
    elif getattr(version, "cuda", None):
        backend = "cuda"
    elif getattr(version, "xpu", None) or "+xpu" in result["torchVersion"]:
        backend = "xpu"
    else:
        backend = "cpu"
    result["torchBackend"] = backend
    if backend != "cpu":
        key = "xpu" if backend == "xpu" else "cuda"
        module = getattr(torch, key)
        available = False
        count = 0
        try:
            available = module.is_available() is True
            count = max(0, int(module.device_count())) if available else 0
        except Exception as error:
            result["torchDeviceError"] = "%s: %s" % (type(error).__name__, error)
        result[key + "Available"] = available
        result[key + "DeviceCount"] = count
        result[key + "Devices"] = device_list(module, count)
    # The worker directory is this script's directory, so it is first on sys.path.
    import worker_accelerators

    result["accelerators"] = worker_accelerators.accelerator_inventory(torch, result)


def main():
    request = json.loads(sys.argv[1])
    overlay = request.get("overlayPath")
    if overlay:
        expected = os.path.normcase(os.path.realpath(overlay))
        if sys.flags.ignore_environment or not any(os.path.normcase(os.path.realpath(p)) == expected for p in sys.path):
            sys.stdout.write("\n" + MARKER + json.dumps({"error": "EXTERNAL_RUNTIME_ISOLATED"}) + "\n")
            return
    result = {
        "pythonVersion": platform.python_version(),
        "executable": sys.executable,
        "prefix": sys.prefix,
        "pipAvailable": importlib.util.find_spec("pip") is not None,
        "packageVersions": distribution_versions(request["packages"]),
        "torchVersion": None,
        "torchBackend": "missing",
        "accelerators": [],
    }
    if sys.version_info[:2] >= tuple(request["minimumPython"]):
        result["acceleratorPackages"] = accelerator_packages(
            set(request["acceleratorNames"]), tuple(request["acceleratorPrefixes"]),
        )
        if importlib.util.find_spec("torch") is not None:
            try:
                probe_torch(result)
            except Exception as error:
                result["torchBackend"] = "error"
                result["torchError"] = "%s: %s" % (type(error).__name__, error)
    sys.stdout.write("\n" + MARKER + json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
