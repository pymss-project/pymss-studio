"""Python environments maintained outside Studio.

Vendor accelerator stacks (Ascend, Moore Threads, Cambricon, Hygon and others) ship their own
torch builds and drivers, which Studio cannot install. Such an environment is registered
instead: Studio records the interpreter and the variables its initialization script exports,
then installs pymss and any missing dependencies into a Studio-owned overlay. The registered
environment itself is never modified.

The registration record and environment helpers are used by ``worker_bootstrap`` to read the
active runtime. The commands at the end of this module build on ``worker_bootstrap`` in turn
and import it when they run.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from itertools import islice
from pathlib import Path
from typing import Any

from worker_runtime_transactions import _atomic as _atomic_write_bytes

EXTERNAL_BACKEND = "external"
MINIMUM_PYTHON = (3, 11)
MINIMUM_TORCH = "2.4"
# Vendor device types are addressable from this pymss release on.
MINIMUM_PYMSS = "2.5.0"
REGISTRATION_SCHEMA_VERSION = 1
PROBE_MARKER = "__PYMSS_EXTERNAL_PROBE__"
# Vendor extensions are built against the environment's numpy ABI, so the overlay may only
# provide a release from the same major series.
_SERIES_PACKAGES = ("numpy",)

# Variables that describe the shell itself rather than the prepared environment.
_SHELL_VARIABLES = frozenset({
    "_", "PWD", "OLDPWD", "SHLVL", "PS1", "PS2", "PS4", "PROMPT_COMMAND", "BASH_ENV", "ENV", "COLUMNS", "LINES",
})
# Search paths are recorded as the entries added around the original value, so applying them
# later extends the worker's own paths instead of replacing them.
_SEARCH_PATH_VARIABLES = frozenset({
    "PATH", "LD_LIBRARY_PATH", "LIBRARY_PATH", "PYTHONPATH", "CPATH", "C_INCLUDE_PATH",
    "CPLUS_INCLUDE_PATH", "PKG_CONFIG_PATH", "MANPATH", "CMAKE_PREFIX_PATH",
})
_CAPTURE_SEPARATOR = "__PYMSS_STUDIO_INITIALIZED__"
# The environment of the second capture pass, which finds what a script set before Studio started.
_CAPTURE_INHERITED_VARIABLES = ("HOME", "USER", "LOGNAME", "LANG", "LANGUAGE", "LC_ALL", "TMPDIR")
_CAPTURE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
_INIT_TIMEOUT_SECONDS = 60
# Together with the first pass and the interpreter probe this stays within the caller's time limit.
_CLEAN_INIT_TIMEOUT_SECONDS = 20
_OUTPUT_LIMIT = 2000


class ExternalRuntimeError(RuntimeError):
    def __init__(self, code: str, message: str, detail: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.detail = detail


def external_runtime_allowed() -> bool:
    """Registration does not grant permission to use an unregistered debug interpreter."""
    return sys.platform == "win32" or sys.platform.startswith("linux") or os.environ.get("PYMSS_STUDIO_ALLOW_DEBUG_RUNTIME_OVERRIDE") == "1"


def init_scripts_supported() -> bool:
    return os.name == "posix"


def registration_path(runtime_envs_dir: Path) -> Path:
    return runtime_envs_dir / "external" / "registration.json"


def overlay_root(runtime_envs_dir: Path) -> Path:
    return runtime_envs_dir / ".overlays" / EXTERNAL_BACKEND


def read_registration(runtime_envs_dir: Path) -> dict[str, Any] | None:
    try:
        content = registration_path(runtime_envs_dir).read_bytes()
    except OSError:
        return None
    return _parse_registration(content)


def _parse_registration(content: bytes) -> dict[str, Any] | None:
    try:
        data = json.loads(content.decode("utf-8"))
    except ValueError:
        return None
    if not isinstance(data, dict) or not isinstance(data.get("pythonPath"), str) or not data["pythonPath"]:
        return None
    if not isinstance(data.get("environment"), dict):
        data["environment"] = {}
    return data


def environment_variable_names(environment: dict[str, Any]) -> list[str]:
    return sorted({name for values in environment.values() if isinstance(values, dict) for name in values})


def _path_entries(value: str | None) -> list[str]:
    # An empty entry means the working directory, which a worker must never search.
    return [entry for entry in (value or "").split(os.pathsep) if entry]


def _search_path_extension(original: str | None, value: str) -> tuple[str, str] | None:
    """Split ``value`` into the entries added before and after ``original``."""
    entries = _path_entries(value)
    existing = _path_entries(original)
    if not existing:
        return os.pathsep.join(entries), ""
    for start in range(len(entries) - len(existing) + 1):
        if entries[start:start + len(existing)] == existing:
            return os.pathsep.join(entries[:start]), os.pathsep.join(entries[start + len(existing):])
    return None


def environment_delta(before: dict[str, str], after: dict[str, str]) -> dict[str, dict[str, str]]:
    """Describe what an initialization script changed. Removed variables are not tracked."""
    delta: dict[str, dict[str, str]] = {"set": {}, "prepend": {}, "append": {}}
    for name, value in after.items():
        if name in _SHELL_VARIABLES or before.get(name) == value:
            continue
        if name in _SEARCH_PATH_VARIABLES:
            extension = _search_path_extension(before.get(name), value)
            if extension is None:
                # A script that rewrites the value, for example to remove duplicates, contributes the
                # entries it added; the worker keeps its own search paths.
                existing = set(_path_entries(before.get(name)))
                added = dict.fromkeys(entry for entry in _path_entries(value) if entry not in existing)
                extension = os.pathsep.join(added), ""
            prefix, suffix = extension
            if prefix:
                delta["prepend"][name] = prefix
            if suffix:
                delta["append"][name] = suffix
            continue
        delta["set"][name] = value
    return {kind: values for kind, values in delta.items() if values}


def apply_environment(env: dict[str, str], delta: dict[str, Any]) -> dict[str, str]:
    """Apply a recorded delta on top of ``env``. Rust applies the same rules to workers."""
    result = dict(env)
    result.update({str(name): str(value) for name, value in (delta.get("set") or {}).items()})
    prepend = delta.get("prepend") or {}
    append = delta.get("append") or {}
    for name in sorted({*prepend, *append}):
        joined = os.pathsep.join(part for part in (str(prepend.get(name) or ""), result.get(name, ""), str(append.get(name) or "")) if part)
        if joined:
            result[name] = joined
    return result


def without_appimage_libraries(env: dict[str, str]) -> dict[str, str]:
    """Drop the libraries AppRun mounted for Studio; a host interpreter loads its own."""
    mount = env.get("APPDIR")
    value = env.get("LD_LIBRARY_PATH")
    if not mount or not value:
        return env
    root = os.path.normpath(mount)
    kept = [entry for entry in _path_entries(value)
            if os.path.normpath(entry) != root and not os.path.normpath(entry).startswith(root + os.sep)]
    result = dict(env)
    if kept:
        result["LD_LIBRARY_PATH"] = os.pathsep.join(kept)
    else:
        result.pop("LD_LIBRARY_PATH", None)
    return result


def _parse_environment(entries: list[str]) -> dict[str, str]:
    result: dict[str, str] = {}
    for entry in entries:
        name, separator, value = entry.partition("=")
        if separator and name:
            result[name] = value
    return result


def _output_tail(data: bytes) -> str:
    text = data.decode("utf-8", "replace").strip()
    return text[-_OUTPUT_LIMIT:]


def capture_base() -> dict[str, str]:
    """A clean environment, as a desktop session starts Studio without any script sourced."""
    base = {name: os.environ[name] for name in _CAPTURE_INHERITED_VARIABLES if name in os.environ}
    base["PATH"] = _CAPTURE_PATH
    return base


def _source(bash: str, script: Path, base: dict[str, str], timeout: int) -> tuple[dict[str, str], dict[str, str], str]:
    """Source ``script`` from ``base``; return the environment before and after it, and its output."""
    # The script is sourced without arguments: scripts such as conda's ``activate`` pass "$@" on.
    command = 'env -0; printf "%s\\0" "$2"; __pymss_studio_init=$1; set --; . "$__pymss_studio_init" 1>&2 </dev/null; env -0'
    try:
        completed = subprocess.run(
            [bash, "--noprofile", "--norc", "-c", command, "pymss-studio-init", str(script), _CAPTURE_SEPARATOR],
            env=base, capture_output=True, timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        raise ExternalRuntimeError(
            "EXTERNAL_RUNTIME_INIT_FAILED", f"The initialization script did not finish within {timeout} seconds.",
            _output_tail(error.stderr or b""),
        ) from error
    entries = completed.stdout.decode("utf-8", "replace").split("\0")
    output = _output_tail(completed.stderr)
    if _CAPTURE_SEPARATOR not in entries[:-1]:
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_INIT_FAILED", "The initialization script terminated the shell.", output)
    index = entries.index(_CAPTURE_SEPARATOR)
    after = entries[index + 1:]
    if not any("=" in entry for entry in after):
        # A script that calls ``exit`` ends the shell before the second listing.
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_INIT_FAILED", "The initialization script terminated the shell.", output)
    return _parse_environment(entries[:index]), _parse_environment(after), output


def _record_preset_variables(delta: dict[str, dict[str, str]], before: dict[str, str], after: dict[str, str],
                             clean_before: dict[str, str], clean_after: dict[str, str]) -> None:
    """Add what the script sets from a clean environment and Studio already had with that very value.

    A value that differs, such as a default the user overrode before starting Studio, is left to
    the user's environment.
    """
    for name, value in clean_after.items():
        if name in _SHELL_VARIABLES or clean_before.get(name) == value or after.get(name) != before.get(name):
            continue
        if name in _SEARCH_PATH_VARIABLES:
            recorded = {*_path_entries(delta.get("prepend", {}).get(name)), *_path_entries(delta.get("append", {}).get(name))}
            present = set(_path_entries(after.get(name)))
            original = set(_path_entries(clean_before.get(name)))
            entries = [entry for entry in dict.fromkeys(_path_entries(value))
                       if entry not in original and entry in present and entry not in recorded]
            if entries:
                prepend = delta.setdefault("prepend", {})
                prepend[name] = os.pathsep.join([*_path_entries(prepend.get(name)), *entries])
        elif after.get(name) == value:
            delta.setdefault("set", {})[name] = value


def capture_environment(script: Path, base: dict[str, str]) -> tuple[dict[str, dict[str, str]], str]:
    """Source ``script`` in bash and return the environment delta with the script's output.

    The script runs from ``base``, Studio's own environment, so it can use the tools and settings
    of the session. If Studio was started from a shell that had already run the script, those
    variables are unchanged by that run; a second run from a clean environment finds them.

    The exit status of the script is not judged: sourced scripts commonly end with a failed
    conditional. Whether the environment works is decided by probing the interpreter.
    """
    if not init_scripts_supported():
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_INIT_UNSUPPORTED", "Initialization scripts are supported on Linux and macOS only.")
    if not script.is_file():
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_INIT_NOT_FOUND", f"Initialization script not found: {script}")
    bash = shutil.which("bash", path=base.get("PATH")) or shutil.which("bash")
    if not bash:
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_SHELL_MISSING", "bash is required to run the initialization script.")
    before, after, output = _source(bash, script, base, _INIT_TIMEOUT_SECONDS)
    delta = environment_delta(before, after)
    try:
        clean_before, clean_after, _clean_output = _source(bash, script, capture_base(), _CLEAN_INIT_TIMEOUT_SECONDS)
    except ExternalRuntimeError:
        # A script that needs the session's environment contributes through the first run only.
        return delta, output
    _record_preset_variables(delta, before, after, clean_before, clean_after)
    return delta, output


# ---------------------------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------------------------

def _bootstrap() -> Any:
    import worker_bootstrap

    return worker_bootstrap


def _timestamp() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _candidate_python(value: Any) -> Path:
    text = str(value or "").strip()
    if not text:
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PYTHON_REQUIRED", "Select a Python interpreter.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PYTHON_INVALID", "The interpreter path must be absolute.")
    if not path.is_file():
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PYTHON_NOT_FOUND", f"Python interpreter not found: {path}")
    if sys.platform == "win32" and not re.fullmatch(r"python(?:3(?:\.[0-9]+)?)?\.exe", path.name, re.IGNORECASE):
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PYTHON_EXE_REQUIRED", "Select python.exe, python3.exe or a versioned Python 3 interpreter.")
    if not os.access(path, os.X_OK):
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PYTHON_NOT_EXECUTABLE", f"The file is not executable: {path}")
    bootstrap = _bootstrap()
    roots = [bootstrap.RUNTIME_ENVS_DIR, *([bootstrap.BUNDLED_RUNTIME_ENVS_DIR] if bootstrap.BUNDLED_RUNTIME_ENVS_DIR else [])]
    if any(bootstrap._path_is_within(path, root) for root in roots):
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_MANAGED", "This interpreter belongs to an environment managed by Pymss Studio.")
    # Resolve directory aliases but keep the executable name: a venv interpreter is usually a
    # symlink to its base interpreter, and resolving it would leave the environment.
    return bootstrap._runtime_command_path(path.parent.resolve() / path.name)


def _registered_windows_pythons() -> Iterator[Path]:
    import winreg

    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            with winreg.OpenKey(hive, r"Software\Python\PythonCore") as versions:
                for index in range(min(winreg.QueryInfoKey(versions)[0], 128)):
                    try:
                        tag = winreg.EnumKey(versions, index)
                        with winreg.OpenKey(versions, tag + r"\InstallPath") as key:
                            try:
                                executable = winreg.QueryValueEx(key, "ExecutablePath")[0]
                                if isinstance(executable, str) and executable.strip():
                                    yield Path(executable.strip())
                                    continue
                            except FileNotFoundError:
                                pass
                            install_dir = winreg.QueryValueEx(key, "")[0]
                            if isinstance(install_dir, str) and install_dir.strip():
                                yield Path(install_dir.strip()) / "python.exe"
                    except OSError:
                        continue
        except OSError:
            continue


def _windows_python_paths(home: Path) -> Iterator[Path]:
    """Only inspect explicit locations and direct children of environment collections."""
    for entry in islice(_path_entries(os.environ.get("PATH")), 256):
        yield Path(entry.strip('"')) / "python.exe"
    yield from _registered_windows_pythons()
    for parent in (home, Path.cwd()):
        for name in (".venv", "venv"):
            yield parent / name / "Scripts" / "python.exe"
    try:
        with (home / ".conda" / "environments.txt").open(encoding="utf-8-sig", errors="replace") as entries:
            for line in islice(entries, 256):
                if line.strip():
                    yield Path(line.strip()) / "python.exe"
    except OSError:
        pass

    local = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local")
    roaming = Path(os.environ.get("APPDATA") or home / "AppData" / "Roaming")
    collections = [
        local / "Programs" / "Python",
        Path(os.environ.get("UV_PYTHON_INSTALL_DIR") or roaming / "uv" / "python"),
        Path(os.environ.get("WORKON_HOME") or home / ".virtualenvs"),
        home / ".conda" / "envs",
    ]
    for parent in (home, Path(os.environ.get("ProgramData") or "C:/ProgramData")):
        for name in ("miniconda3", "anaconda3", "miniforge3"):
            yield parent / name / "python.exe"
            collections.append(parent / name / "envs")
    for directory in collections:
        if not directory.is_absolute() or directory.drive.startswith("\\"):
            continue
        try:
            for child in islice(directory.iterdir(), 128):
                yield child / "python.exe"
                yield child / "Scripts" / "python.exe"
        except OSError:
            continue


def _windows_candidate_info(python: Path) -> dict[str, Any] | None:
    """Read local metadata only. Importing torch is reserved for the explicit probe."""
    root = python.parent
    kind = "Python"
    version = ""
    if root.name.lower() == "scripts" and (root.parent / "pyvenv.cfg").is_file():
        root = root.parent
        kind = "venv"
        with (root / "pyvenv.cfg").open(encoding="utf-8", errors="replace") as stream:
            for line in islice(stream, 32):
                key, _, value = line.partition("=")
                if key.strip() == "uv":
                    kind = "uv"
                if key.strip() in {"version_info", "version"}:
                    version = value.strip()
    else:
        if (root / "conda-meta").is_dir():
            kind = "Conda"
        elif root.name.startswith("cpython-"):
            kind = "uv"
        for dll in root.glob("python3*.dll"):
            match = re.fullmatch(r"python3([0-9]+)t?\.dll", dll.name, re.IGNORECASE)
            if match:
                version = f"3.{match[1]}"
                break
    # A PATH shim can be named python.exe without belonging to a Python installation.
    if kind == "Python" and not version and not (root / "Lib").is_dir():
        return None
    if version and _version_tuple(version) < MINIMUM_PYTHON:
        return None
    return {
        "pythonPath": str(python),
        "name": root.parent.name if root.name in {".venv", "venv"} else root.name,
        "kind": kind,
        "version": version,
        "hasTorch": (root / "Lib" / "site-packages" / "torch" / "__init__.py").is_file(),
    }


def _windows_interpreters(path: Path) -> Iterator[Path]:
    """Prefer python.exe and avoid listing PATH shims as standalone environments."""
    try:
        if path.name.lower() != "python.exe" or path.is_file():
            yield path
            return
        root = path.parent
        if not (root / "Lib").is_dir() and not (root.parent / "pyvenv.cfg").is_file():
            return
        alias = path.with_name("python3.exe")
        if alias.is_file():
            yield alias
            return
        yield from islice(root.glob("python3.*.exe"), 32)
    except OSError:
        return


def _discover_windows_runtimes() -> list[dict[str, Any]]:
    candidates = {}
    for path in dict.fromkeys(_windows_python_paths(Path.home())):
        if not path.is_absolute() or path.drive.startswith("\\") or path.parent.name.lower() == "windowsapps":
            continue
        for executable in _windows_interpreters(path):
            try:
                python = _candidate_python(str(executable))
                if python not in candidates:
                    info = _windows_candidate_info(python)
                    if info:
                        candidates[python] = info
            except (ExternalRuntimeError, OSError):
                continue
    return sorted(candidates.values(), key=lambda item: (not item["hasTorch"], item["pythonPath"].casefold()))


def cmd_discover_external_runtimes() -> int:
    from worker_protocol import emit

    emit("external_runtime_candidates", {"candidates": _discover_windows_runtimes() if sys.platform == "win32" else []})
    return 0


def _init_script(value: Any) -> Path | None:
    text = str(value or "").strip()
    if not text:
        return None
    path = Path(text).expanduser()
    if not path.is_absolute():
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_INIT_INVALID", "The initialization script path must be absolute.")
    return path.resolve()


def _version_tuple(value: Any) -> tuple[int, ...]:
    parts = []
    for part in str(value or "").split(".")[:2]:
        digits = "".join(character for character in part if character.isdigit())
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


def _issues(probe: dict[str, Any]) -> list[str]:
    """Requirements the environment does not meet, as stable codes for the interface."""
    issues = []
    if _version_tuple(probe.get("pythonVersion")) < MINIMUM_PYTHON:
        return ["pythonVersion"]
    backend = str(probe.get("torchBackend") or "missing")
    if backend == "missing":
        issues.append("torchMissing")
    elif backend == "error":
        issues.append("torchError")
    else:
        from pip._vendor.packaging.version import InvalidVersion, Version

        try:
            if Version(str(probe.get("torchVersion"))).release < Version(MINIMUM_TORCH).release:
                issues.append("torchVersion")
        except InvalidVersion:
            issues.append("torchVersion")
    if probe.get("pipAvailable") is not True:
        issues.append("pipMissing")
    return issues


def _run_probe(python_path: Path, environment: dict[str, Any], overlay: Path | None = None,
               *, verifying: bool = False) -> dict[str, Any]:
    bootstrap = _bootstrap()
    from worker_runtime_profiles import BASE_ACCELERATOR_PACKAGES, BASE_ACCELERATOR_PREFIXES

    request = {
        "packages": list(bootstrap._manifest()["common"]),
        "minimumPython": list(MINIMUM_PYTHON),
        "acceleratorNames": list(BASE_ACCELERATOR_PACKAGES),
        "acceleratorPrefixes": list(BASE_ACCELERATOR_PREFIXES),
    }
    if sys.platform == "win32" and overlay is not None:
        request["overlayPath"] = str(overlay)
    try:
        completed = subprocess.run(
            [str(python_path), str(Path(__file__).with_name("runtime_external_probe.py")), json.dumps(request)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=bootstrap.RUNTIME_PROBE_TIMEOUT_SECONDS,
            env=bootstrap._probe_environment(overlay, python_path=python_path, environment=environment),
        )
    except subprocess.TimeoutExpired as error:
        raise ExternalRuntimeError(
            "EXTERNAL_RUNTIME_VERIFY_TIMEOUT" if verifying else "EXTERNAL_RUNTIME_PROBE_TIMEOUT",
            f"Device detection timed out after {error.timeout} seconds.",
        ) from error
    except OSError as error:
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PYTHON_NOT_EXECUTABLE", f"The interpreter could not be started: {error}") from error
    responses = [line[len(PROBE_MARKER):] for line in completed.stdout.splitlines() if line.startswith(PROBE_MARKER)]
    if completed.returncode or len(responses) != 1:
        raise ExternalRuntimeError(
            "EXTERNAL_RUNTIME_PROBE_FAILED", "The interpreter could not describe its environment.",
            (completed.stderr or "").strip()[-_OUTPUT_LIMIT:] or None,
        )
    result = json.loads(responses[0])
    if isinstance(result, dict) and result.get("error") == "EXTERNAL_RUNTIME_ISOLATED":
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_ISOLATED", "The interpreter ignores Studio's dependency search path.")
    if not isinstance(result, dict) or not isinstance(result.get("packageVersions"), dict):
        raise ExternalRuntimeError("EXTERNAL_RUNTIME_PROBE_FAILED", "The interpreter returned an incomplete description.")
    if sys.platform == "win32" and not bootstrap._same_path(python_path, result.get("executable")):
        raise ExternalRuntimeError(
            "EXTERNAL_RUNTIME_REDIRECTED", "The selected program started a different Python interpreter.",
            result.get("executable"),
        )
    return result


def _windows_environment(python_path: Path) -> dict[str, dict[str, str]]:
    """Use the same search path for the initial probe, pip, Studio workers and the CLI."""
    root = python_path.parent
    if (root / "conda-meta").is_dir():
        paths = [root, root / "Library" / "bin", root / "Scripts"]
        return {
            "set": {"CONDA_PREFIX": str(root)},
            "prepend": {"PATH": os.pathsep.join(str(path) for path in paths if path.is_dir())},
        }
    return {"prepend": {"PATH": str(root)}}


def _inspect(python_path: Path, init_script: Path | None) -> tuple[dict[str, Any], dict[str, Any], str]:
    """Capture the script environment and probe the interpreter with it."""
    environment: dict[str, Any] = {}
    output = ""
    if init_script is not None:
        environment, output = capture_environment(init_script, _bootstrap()._probe_environment(environment={}))
    elif sys.platform == "win32":
        environment = _windows_environment(python_path)
        # Check the same PYTHONPATH mechanism as the final overlay without installing anything.
        with tempfile.TemporaryDirectory(prefix="pymss-probe-") as directory:
            return environment, _run_probe(python_path, environment, Path(directory)), output
    return environment, _run_probe(python_path, environment), output


def _probe_summary(python_path: Path, init_script: Path | None, environment: dict[str, Any],
                   probe: dict[str, Any], output: str) -> dict[str, Any]:
    issues = _issues(probe)
    return {
        "pythonPath": str(python_path),
        "initScript": str(init_script) if init_script else None,
        "pythonVersion": probe.get("pythonVersion"),
        "torchVersion": probe.get("torchVersion"),
        "torchBackend": probe.get("torchBackend"),
        "torchError": probe.get("torchError"),
        "pipAvailable": probe.get("pipAvailable") is True,
        "accelerators": probe.get("accelerators") or [],
        "packageVersions": probe.get("packageVersions") or {},
        "environmentVariables": environment_variable_names(environment),
        "initScriptOutput": output or None,
        "issues": issues,
        "compatible": not issues,
    }


def cmd_probe_external_runtime(payload: dict[str, Any]) -> int:
    """Describe a candidate environment. Expected failures are part of the result, with a code."""
    from worker_protocol import emit, emit_error

    if not external_runtime_allowed():
        return emit_error("EXTERNAL_RUNTIME_UNSUPPORTED", "Registering a Python environment is available on Windows and Linux.")
    try:
        python_path = _candidate_python(payload.get("pythonPath"))
        init_script = _init_script(payload.get("initScript"))
        environment, probe, output = _inspect(python_path, init_script)
    except ExternalRuntimeError as error:
        emit("external_runtime_probe", {
            "pythonPath": str(payload.get("pythonPath") or ""),
            "initScript": str(payload.get("initScript") or "") or None,
            "error": {"code": error.code, "message": str(error), "detail": error.detail},
            "issues": [],
            "compatible": False,
        })
        return 0
    emit("external_runtime_probe", _probe_summary(python_path, init_script, environment, probe, output))
    return 0


def _index_arguments(python_path: Path, env: dict[str, str], mirror: str, locale: str) -> list[str]:
    """Package index options. An index configured for the environment wins over the default."""
    if mirror == "auto":
        if env.get("PIP_INDEX_URL"):
            return []
        try:
            configured = subprocess.run(
                [str(python_path), "-m", "pip", "config", "list"], capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=30, env=env,
            ).stdout
        except (OSError, subprocess.SubprocessError):
            configured = ""
        if any(line.split("=", 1)[0].strip().endswith(".index-url") for line in configured.splitlines()):
            return []
    bootstrap = _bootstrap()
    selected, index_url = bootstrap._resolve_pypi_mirror(mirror, locale)
    arguments = ["--index-url", index_url] if index_url else []
    if mirror == "auto" and selected != "pypi":
        # A regional mirror can lag behind the pymss release this Studio version requires.
        arguments += ["--extra-index-url", bootstrap.PYPI_MIRROR_URLS["pypi"]]
    return arguments


def _series_constraints(versions: dict[str, Any]) -> list[str]:
    from pip._vendor.packaging.version import InvalidVersion, Version

    constraints = []
    for name in _SERIES_PACKAGES:
        try:
            constraints.append(f"{name}<{Version(str(versions[name])).major + 1}")
        except (KeyError, InvalidVersion):
            continue
    return constraints


def _public_registration(registration: dict[str, Any]) -> dict[str, Any]:
    """Registration facts for the interface; recorded variable values stay on disk."""
    return {
        **{key: value for key, value in registration.items() if key != "environment"},
        "environmentVariables": environment_variable_names(registration.get("environment") or {}),
    }


def _install_external_runtime(payload: dict[str, Any]) -> int:
    from pip._vendor.packaging.version import Version
    from worker_protocol import emit, emit_error
    from worker_runtime_profiles import accelerator_constraints, assert_no_accelerator_overlay, verify_accelerator_versions

    bootstrap = _bootstrap()
    task_id = str(payload.get("taskId") or f"external_runtime_{int(time.time() * 1000)}")
    root = bootstrap.RUNTIME_ENVS_DIR
    log_path = registration_path(root).with_name("pymss-runtime-install.log")
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] register external runtime\n", encoding="utf-8")
    candidate: Path | None = None

    def append_log(stage: str, message: str) -> None:
        try:
            with log_path.open("a", encoding="utf-8", errors="replace") as file:
                file.write(f"[{time.strftime('%H:%M:%S')}] [{stage}] {message}\n")
        except OSError:
            pass

    def stage(name: str) -> None:
        append_log(name, "started")
        emit("external_runtime_stage", {"stage": name}, task_id=task_id)

    def run_pip(command: list[str], name: str, env: dict[str, str]) -> None:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                   encoding="utf-8", errors="replace", env=env)
        assert process.stdout is not None
        try:
            for line in process.stdout:
                message = line.rstrip()
                append_log(name, message)
                emit("external_runtime_log", {"stage": name, "message": message}, task_id=task_id)
        except BaseException:
            process.kill()
            process.wait()
            raise
        finally:
            process.stdout.close()
        if process.wait() != 0:
            if name == "resolve" and target_version:
                raise ExternalRuntimeError(
                    "RUNTIME_CORE_RESOLVE_FAILED",
                    f"pip exited with code {process.returncode} while preparing pymss=={target_version}",
                )
            raise RuntimeError(f"pip failed during {name} with exit code {process.returncode}")

    try:
        if not external_runtime_allowed():
            raise ExternalRuntimeError("EXTERNAL_RUNTIME_UNSUPPORTED", "Registering a Python environment is available on Windows and Linux.")
        stage("probe")
        python_path = _candidate_python(payload.get("pythonPath"))
        init_script = _init_script(payload.get("initScript"))
        environment, probe, _output = _inspect(python_path, init_script)
        issues = _issues(probe)
        if issues:
            raise ExternalRuntimeError("EXTERNAL_RUNTIME_INCOMPATIBLE", "The environment does not meet the requirements: " + ", ".join(issues))

        stage("resolve")
        manifest = bootstrap._manifest()
        base_versions = probe["packageVersions"]
        frozen = bootstrap._probed_accelerator_versions(probe)
        common = manifest["common"]
        pymss_requirement = f"{common['pymss']},>={MINIMUM_PYMSS}"
        target_version = payload.get("targetPymssVersion")
        if target_version:
            requested = Version(target_version)
            requirement = bootstrap._runtime_requirement("pymss", pymss_requirement)
            if not requirement.specifier.contains(requested, prereleases=True):
                raise ExternalRuntimeError(
                    "RUNTIME_CORE_VERSION_INCOMPATIBLE", f"pymss=={requested} does not satisfy {requirement.specifier}"
                )
            if requested.is_prerelease and payload.get("channel") != "prerelease":
                raise ExternalRuntimeError("RUNTIME_UPDATE_PLAN_STALE", "Check for updates again for the selected channel.")
            target_version = str(requested)
            requirements = bootstrap._overlay_requirements(manifest, EXTERNAL_BACKEND, base_versions, target_version, None)
            append_log("resolve", f"Requested pymss version: {target_version}")
        else:
            requirements = [pymss_requirement, str(common["pymss-core"]), *[
                str(value) for name, value in common.items()
                if name not in {"pymss", "pymss-core"} and not bootstrap._overlay_requirement_is_satisfied(str(value), base_versions.get(name))
            ]]
        overlays = overlay_root(root)
        overlays.mkdir(parents=True, exist_ok=True)
        for stale in overlays.glob(".*.staging"):
            shutil.rmtree(stale, ignore_errors=True)
        generation = f"{manifest.get('manifestVersion')}-{time.time_ns()}"
        candidate = overlays / f".{generation}.staging"
        site_packages = candidate / "site-packages"
        site_packages.mkdir(parents=True)
        constraints = candidate / "constraints.txt"
        constraints.write_text(
            accelerator_constraints(frozen) + "".join(f"{line}\n" for line in _series_constraints(base_versions)),
            encoding="utf-8",
        )
        pip_env = bootstrap._probe_environment(python_path=python_path, environment=environment)
        wheel_cache = bootstrap._runtime_overlay_root() / ".wheel-cache"
        wheel_cache.mkdir(parents=True, exist_ok=True)
        pip_command = [
            str(python_path), "-m", "pip", "install", "--upgrade", "--only-binary=:all:", "--prefer-binary",
            "--cache-dir", str(wheel_cache),
            *_index_arguments(python_path, pip_env, str(payload.get("mirror") or "auto").strip().lower(),
                              str(payload.get("locale") or "").strip().lower()),
            *(["--pre"] if payload.get("channel") == "prerelease" else []),
        ]
        report_path = candidate / "resolve-report.json"
        # Resolve against the environment itself; --target would ignore what it already provides.
        run_pip([*pip_command, "--dry-run", "--report", str(report_path), "--constraint", str(constraints), *requirements],
                "resolve", pip_env)
        requirements = bootstrap._resolved_overlay_requirements(
            requirements, json.loads(report_path.read_text(encoding="utf-8")), frozen,
        )

        stage("install")
        run_pip([*pip_command, "--target", str(site_packages), "--no-deps", *requirements], "install", pip_env)
        assert_no_accelerator_overlay(site_packages, frozen)

        stage("verify")
        probed = bootstrap._probe_python_runtime(python_path, [], site_packages, environment=environment)
        if target_version and probed.get("pymssVersion") != target_version:
            raise ExternalRuntimeError(
                "RUNTIME_CORE_RESOLVE_FAILED", f"Requested pymss=={target_version}, but found {probed.get('pymssVersion')}"
            )
        manifest_ok, failures = bootstrap._manifest_versions_are_satisfied(probed, manifest, EXTERNAL_BACKEND)
        if not manifest_ok:
            raise RuntimeError("Runtime manifest verification failed: " + "; ".join(failures))
        if probed.get("pymssGraphAvailable") is not True:
            raise RuntimeError("pymss.graph is unavailable after installation")
        if probed.get("torchVersion") != probe.get("torchVersion"):
            raise RuntimeError(f"Torch changed to {probed.get('torchVersion') or 'unknown'} during installation")
        verify_accelerator_versions(frozen, bootstrap._probed_accelerator_versions(probed))
        bootstrap._verify_runtime_audio(python_path, site_packages, core_api=True, environment=environment)
        # Device names are reported more precisely once pymss-core is importable.
        verified = _run_probe(python_path, environment, site_packages, verifying=True)

        stage("activate")
        record_path = registration_path(root)
        try:
            # Rollback must preserve the original bytes even if the registration cannot be decoded.
            previous_bytes = record_path.read_bytes()
        except FileNotFoundError:
            previous_bytes = None
        previous = _parse_registration(previous_bytes) if previous_bytes is not None else None
        same_python = previous and bootstrap._same_path(previous["pythonPath"], python_path)
        final_generation = overlays / generation
        candidate = candidate.rename(final_generation)
        overlay_path = final_generation / "site-packages"
        now = _timestamp()
        facts = {
            "manifestVersion": manifest.get("manifestVersion"),
            "pythonVersion": probe.get("pythonVersion"),
            "torchVersion": probed.get("torchVersion"),
            "torchBackend": probed.get("torchBackend"),
            "packages": probed.get("packages"),
            "packageVersions": probed.get("packageVersions"),
            "pymssVersion": probed.get("pymssVersion"),
            "pymssCoreVersion": probed.get("pymssCoreVersion"),
            "pymssGraphAvailable": True,
        }
        registration = {
            "schemaVersion": REGISTRATION_SCHEMA_VERSION,
            "pythonPath": str(python_path),
            "initScript": str(init_script) if init_script else None,
            "environment": environment,
            "overlayPath": str(overlay_path),
            "registeredAt": (previous.get("registeredAt") or now) if same_python else now,
            "updatedAt": now,
            "accelerators": verified.get("accelerators") or [],
            **facts,
        }
        active = {
            **facts,
            "backend": EXTERNAL_BACKEND,
            "pythonPath": str(python_path),
            "overlayPath": str(overlay_path),
            "logPath": str(log_path),
            "activatedAt": now,
        }
        # The runtime lock covers both writes. The active pointer commits the switch.
        bootstrap._atomic_write_json(record_path, registration)
        try:
            bootstrap._write_runtime_state(active)
        except OSError as activation_error:
            try:
                if previous_bytes is None:
                    record_path.unlink(missing_ok=True)
                else:
                    _atomic_write_bytes(record_path, previous_bytes)
            except OSError as restore_error:
                candidate = None  # The registration may still refer to the new overlay.
                raise RuntimeError(
                    f"Activation failed: {activation_error}. Could not restore the previous registration: "
                    f"{restore_error}. Recheck the Python environment."
                ) from restore_error
            raise
        candidate = None
        try:
            previous_generations = list(overlays.iterdir())
        except OSError as error:
            append_log("warning", f"Could not list previous overlays: {error}")
            previous_generations = []
        for entry in previous_generations:
            if entry == final_generation:
                continue
            try:
                if entry.is_dir():
                    shutil.rmtree(entry)
            except OSError as error:
                # A worker can still hold files in a previous overlay on Windows.
                append_log("warning", f"Previous overlay cleanup deferred: {error}")
        append_log("complete", "External runtime registered")
        emit("external_runtime_installed", {
            "state": {**active, "source": EXTERNAL_BACKEND},
            "registration": _public_registration(registration),
            "logPath": str(log_path),
        }, task_id=task_id)
        return 0
    except subprocess.TimeoutExpired as error:
        message = f"Runtime verification timed out after {error.timeout} seconds."
        append_log("error", message)
        return emit_error("EXTERNAL_RUNTIME_VERIFY_TIMEOUT", message, task_id=task_id, recoverable=True,
                          extra={"logPath": str(log_path)})
    except ExternalRuntimeError as error:
        append_log("error", str(error))
        return emit_error(error.code, str(error), error.detail, task_id=task_id, recoverable=True, extra={"logPath": str(log_path)})
    except Exception as error:
        append_log("error", str(error))
        return emit_error("EXTERNAL_RUNTIME_INSTALL_FAILED", str(error), task_id=task_id, recoverable=True,
                          extra={"logPath": str(log_path)})
    finally:
        if candidate is not None and candidate.is_dir():
            shutil.rmtree(candidate, ignore_errors=True)


def cmd_install_external_runtime(payload: dict[str, Any]) -> int:
    return _bootstrap()._serialized_runtime_command(_install_external_runtime)(payload)


def activate_external_runtime(payload: dict[str, Any]) -> int:
    """Make the registered environment active again. Called by ``cmd_activate_runtime``."""
    from worker_protocol import emit, emit_error

    bootstrap = _bootstrap()
    registration = read_registration(bootstrap.RUNTIME_ENVS_DIR) if external_runtime_allowed() else None
    if not registration:
        return emit_error("RUNTIME_NOT_INSTALLED", "No Python environment is registered.")
    python_path = Path(registration["pythonPath"])
    overlay = bootstrap._overlay_path_from_state(registration)
    if overlay is None or not python_path.is_file():
        return emit_error("EXTERNAL_RUNTIME_UNAVAILABLE", "The registered environment is incomplete. Register it again.", recoverable=True)
    try:
        probed = bootstrap._probe_python_runtime(python_path, [], overlay, environment=registration["environment"])
    except Exception as error:
        return emit_error("EXTERNAL_RUNTIME_UNAVAILABLE", f"The registered environment could not be started: {error}", recoverable=True)
    # The environment is maintained outside Studio, so it may have changed since registration.
    packages = probed.get("packages") or {}
    required = bootstrap._manifest_requirement_names(bootstrap._manifest(), EXTERNAL_BACKEND)
    if probed.get("pymssGraphAvailable") is not True or not all(packages.get(name) is True for name in required):
        return emit_error(
            "EXTERNAL_RUNTIME_UNAVAILABLE",
            "The registered environment no longer provides the required packages. Check it again to repair the installation.",
            recoverable=True,
        )
    active = {
        "backend": EXTERNAL_BACKEND,
        "pythonPath": str(python_path),
        "overlayPath": str(overlay),
        "manifestVersion": registration.get("manifestVersion"),
        "pythonVersion": probed.get("pythonVersion"),
        "torchVersion": probed.get("torchVersion"),
        "torchBackend": probed.get("torchBackend"),
        "packages": probed.get("packages"),
        "packageVersions": probed.get("packageVersions"),
        "pymssVersion": probed.get("pymssVersion"),
        "pymssCoreVersion": probed.get("pymssCoreVersion"),
        "pymssGraphAvailable": probed.get("pymssGraphAvailable") is True,
        "logPath": str(registration_path(bootstrap.RUNTIME_ENVS_DIR).with_name("pymss-runtime-install.log")),
        "activatedAt": _timestamp(),
    }
    bootstrap._write_runtime_state(active)
    emit("runtime_activated", active)
    return 0


def _remove_external_runtime(payload: dict[str, Any]) -> int:
    from worker_protocol import emit

    del payload
    bootstrap = _bootstrap()
    root = bootstrap.RUNTIME_ENVS_DIR
    # The pointer is read as recorded: an environment is often removed because its interpreter is gone.
    try:
        active = json.loads(bootstrap.ACTIVE_RUNTIME_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        active = None
    was_active = isinstance(active, dict) and str(active.get("backend") or "").strip().lower() == EXTERNAL_BACKEND
    if was_active:
        bootstrap.ACTIVE_RUNTIME_FILE.unlink(missing_ok=True)
    registration_path(root).unlink(missing_ok=True)
    # Only Studio's own records and overlays are removed; the environment stays untouched.
    for directory in (overlay_root(root), registration_path(root).parent):
        if directory.is_dir():
            shutil.rmtree(directory, ignore_errors=True)
    emit("external_runtime_removed", {"wasActive": was_active})
    return 0


def cmd_remove_external_runtime(payload: dict[str, Any]) -> int:
    return _bootstrap()._serialized_runtime_command(_remove_external_runtime)(payload)
