#!/usr/bin/env bash
set -euo pipefail

VARIANT="${1:-cuda}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
RUNTIME_DIR="${RUNTIME_DIR-python-runtime}"
TORCH_VERSION_WAS_SET="${TORCH_VERSION+x}"
TORCH_INDEX_URL_WAS_SET="${TORCH_INDEX_URL+x}"
TORCH_VERSION="${TORCH_VERSION-}"
TORCH_INDEX_URL="${TORCH_INDEX_URL-}"
PBS_TAG="${PBS_TAG:-20260602}"
PBS_PYTHON_VERSION="${PBS_PYTHON_VERSION:-3.12.13}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
WORKSPACE_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
source "$SCRIPT_DIR/runtime-build-guard.sh"
runtime_build_prepare_output "$RUNTIME_DIR" "$WORKSPACE_DIR"
RUNTIME_DIR="$RUNTIME_BUILD_OUTPUT_DIR"
# Keep the lock beside the canonical output: the output itself is replaced below.
# mkdir is atomic on both macOS and Linux. Never take over a stale lock automatically.
RUNTIME_LOCK_DIR="${RUNTIME_DIR}.pymss-build-lock"
if ! (umask 077; mkdir -- "$RUNTIME_LOCK_DIR"); then
  echo "Cannot acquire runtime build lock: $RUNTIME_LOCK_DIR. Verify no build is active before removing a stale lock." >&2
  exit 1
fi
TMP_DIR=""
cleanup_build() {
  # Release only the lock acquired above; never recursively delete a lock directory.
  rm -f -- "$RUNTIME_LOCK_DIR/pid"
  rmdir -- "$RUNTIME_LOCK_DIR"
  if [[ -n "$TMP_DIR" ]]; then rm -rf -- "$TMP_DIR"; fi
}
trap cleanup_build EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
printf '%s\n' "$$" > "$RUNTIME_LOCK_DIR/pid"
RUNTIME_HOME="$RUNTIME_DIR"
RUNTIME_ENVS_DIR="${RUNTIME_ENVS_DIR:-$RUNTIME_DIR/runtime-envs}"
INITIAL_BACKEND="${INITIAL_BACKEND:-}"

MANIFEST_PATH="$WORKSPACE_DIR/python/runtime-manifest.json"
if [[ "$INITIAL_BACKEND" == "mlx" || "$INITIAL_BACKEND" == "mps" ]]; then
  MANIFEST_BACKEND="mlx"
elif [[ -n "$INITIAL_BACKEND" ]]; then
  MANIFEST_BACKEND="$INITIAL_BACKEND"
elif [[ "$VARIANT" == "mlx" || "$VARIANT" == "mps" ]]; then
  MANIFEST_BACKEND="mlx"
elif [[ "$VARIANT" == "rocm" ]]; then
  MANIFEST_BACKEND="rocm"
elif [[ "$VARIANT" == "cuda" ]]; then
  MANIFEST_BACKEND="cuda"
else
  MANIFEST_BACKEND="cpu"
fi

manifest_values() {
  local kind="$1"
  "$PYTHON_BIN" - "$MANIFEST_PATH" "$MANIFEST_BACKEND" "$kind" <<'PY'
import json
import sys

manifest = json.loads(open(sys.argv[1], encoding="utf-8").read())
backend = manifest.get("backends", {}).get(sys.argv[2], {})
backend.update(backend.get("platformOverrides", {}).get(sys.platform, {}))
kind = sys.argv[3]
if kind == "bootstrap":
    for requirement in manifest.get("bootstrap", {}).values():
        print(requirement)
elif kind == "common":
    for name, requirement in manifest.get("common", {}).items():
        if name not in {"pymss", "pymss-core"}:
            print(requirement)
elif kind == "pymss":
    print(manifest.get("releaseCore", {}).get("requirements", {}).get("pymss", manifest["common"]["pymss"]))
elif kind == "pymss-core":
    print(manifest.get("releaseCore", {}).get("requirements", {}).get("pymss-core", manifest["common"]["pymss-core"]))
elif kind == "extras":
    for requirement in backend.get("extras", []) or []:
        print(requirement)
elif kind == "torch-requirement":
    print((backend.get("torch") or {}).get("requirement", ""))
elif kind == "torch-index-url":
    print((backend.get("torch") or {}).get("indexUrl", ""))
PY
}

runtime_python() {
  if [[ "$OSTYPE" == darwin* ]]; then
    PYTHONHOME="$RUNTIME_HOME" "$PY" "$@"
  else
    env -u PYTHONHOME "$PY" "$@"
  fi
}

verify_bootstrap_runtime() {
  PYTHONDONTWRITEBYTECODE=1 runtime_python - <<'PY'
import xmlrpc.client
import requests
import socks
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.version import Version

assert Requirement("pymss>=2.1").name == "pymss"
assert Version("2.1.5") > Version("2.1.4")
PY
  # Version queries do not load pip's installation dependencies.
  PYTHONDONTWRITEBYTECODE=1 runtime_python -m pip install --help > /dev/null
}

MANIFEST_BOOTSTRAP_REQUIREMENTS=()
while IFS= read -r requirement; do
  [[ -n "$requirement" ]] && MANIFEST_BOOTSTRAP_REQUIREMENTS+=("$requirement")
done < <(manifest_values bootstrap)
MANIFEST_COMMON_REQUIREMENTS=()
while IFS= read -r requirement; do
  [[ -n "$requirement" ]] && MANIFEST_COMMON_REQUIREMENTS+=("$requirement")
done < <(manifest_values common)
MANIFEST_PYMSS_REQUIREMENT="$(manifest_values pymss)"
MANIFEST_PYMSS_CORE_REQUIREMENT="$(manifest_values 'pymss-core')"
MANIFEST_TORCH_REQUIREMENT="$(manifest_values torch-requirement)"
MANIFEST_TORCH_INDEX_URL="$(manifest_values torch-index-url)"
MANIFEST_BACKEND_EXTRAS=()
while IFS= read -r requirement; do
  [[ -n "$requirement" ]] && MANIFEST_BACKEND_EXTRAS+=("$requirement")
done < <(manifest_values extras)

if [[ "$TORCH_VERSION_WAS_SET" == "x" ]]; then
  if [[ -n "$TORCH_VERSION" ]]; then
    TORCH_REQUIREMENT="torch==${TORCH_VERSION}"
  else
    TORCH_REQUIREMENT="torch"
  fi
else
  TORCH_REQUIREMENT="$MANIFEST_TORCH_REQUIREMENT"
fi
if [[ "$MANIFEST_BACKEND" != "rocm" && -z "$TORCH_REQUIREMENT" ]]; then
  echo "Runtime manifest is missing a torch requirement for backend $MANIFEST_BACKEND" >&2
  exit 1
fi
if [[ "$TORCH_INDEX_URL_WAS_SET" != "x" ]]; then
  TORCH_INDEX_URL="$MANIFEST_TORCH_INDEX_URL"
fi

if [[ "$OSTYPE" == darwin* || "$OSTYPE" == linux* ]]; then
  if [[ "$OSTYPE" == darwin* ]]; then
    PBS_TARGET="aarch64-apple-darwin"
  else
    if [[ "$(uname -m)" != "x86_64" ]]; then
      echo "Linux runtime packaging currently requires x86_64" >&2
      exit 1
    fi
    PBS_TARGET="x86_64-unknown-linux-gnu"
  fi
  ARCHIVE="cpython-${PBS_PYTHON_VERSION}+${PBS_TAG}-${PBS_TARGET}-install_only_stripped.tar.gz"
  URL="https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_TAG}/${ARCHIVE//+/%2B}"
  # GitHub release asset digests for Astral's install_only_stripped archives.
  case "$PBS_TAG:$PBS_PYTHON_VERSION:$PBS_TARGET" in
    20260602:3.12.13:aarch64-apple-darwin)
      EXPECTED_PBS_SHA256="7426b06a7ba06e2db637ace3a6658db55d357c6c2083d5b13e0d46a293a3d5ad"
      ;;
    20260602:3.12.13:x86_64-unknown-linux-gnu)
      EXPECTED_PBS_SHA256="191b5188b42886fb8a14968d714571e8f3d1cef92ac7ad4c7e24cc4d0929b194"
      ;;
    *)
      EXPECTED_PBS_SHA256=""
      ;;
  esac
  PBS_SHA256="$(printf '%s' "${PBS_SHA256:-}" | tr '[:upper:]' '[:lower:]')"
  if [[ -n "$EXPECTED_PBS_SHA256" ]]; then
    [[ -z "$PBS_SHA256" || "$PBS_SHA256" == "$EXPECTED_PBS_SHA256" ]] || { echo "PBS_SHA256 must match the pinned default archive digest" >&2; exit 1; }
    PBS_SHA256="$EXPECTED_PBS_SHA256"
  else
    [[ -n "$PBS_SHA256" ]] || { echo "PBS_SHA256 is required for non-default standalone Python builds" >&2; exit 1; }
  fi
  [[ "$PBS_SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo "PBS_SHA256 must be a SHA-256 digest" >&2; exit 1; }
  TMP_DIR="$(mktemp -d "$(dirname "$RUNTIME_DIR")/.pymss-runtime-download.XXXXXX")"
  curl -L --fail --retry 3 --retry-delay 2 -o "$TMP_DIR/pbs.tar.gz" "$URL"
  actual_sha256="$("$PYTHON_BIN" - "$TMP_DIR/pbs.tar.gz" <<'PYTHON'
import hashlib
import sys

with open(sys.argv[1], "rb") as archive:
    digest = hashlib.sha256()
    for block in iter(lambda: archive.read(1024 * 1024), b""):
        digest.update(block)
print(digest.hexdigest())
PYTHON
)"
  [[ "$actual_sha256" == "$PBS_SHA256" ]] || { echo "Standalone Python archive SHA-256 mismatch" >&2; exit 1; }
  tar -xzf "$TMP_DIR/pbs.tar.gz" -C "$TMP_DIR"
  if [[ -L "$TMP_DIR/python" || ! -f "$TMP_DIR/python/bin/python3" || ! -x "$TMP_DIR/python/bin/python3" ]]; then
    echo "Standalone Python archive does not contain bin/python3" >&2
    exit 1
  fi
  runtime_build_remove_output "$RUNTIME_DIR" "$WORKSPACE_DIR"
  mv "$TMP_DIR/python" "$RUNTIME_DIR"
  printf '%s\n' "$RUNTIME_BUILD_MARKER_VALUE" > "$RUNTIME_DIR/$RUNTIME_BUILD_MARKER_NAME"
  PY="$RUNTIME_DIR/bin/python3"
  if [[ "$OSTYPE" == linux* ]]; then
    printf 'pbs-%s-%s-%s-%s\n' "$PBS_TAG" "$PBS_PYTHON_VERSION" "$PBS_TARGET" "${PBS_SHA256:0:12}" > "$RUNTIME_DIR/bootstrap-id"
  fi
else
  runtime_build_remove_output "$RUNTIME_DIR" "$WORKSPACE_DIR"
  "$PYTHON_BIN" -m venv "$RUNTIME_DIR"
  printf '%s\n' "$RUNTIME_BUILD_MARKER_VALUE" > "$RUNTIME_DIR/$RUNTIME_BUILD_MARKER_NAME"
  PY="$RUNTIME_DIR/bin/python"
fi

if [[ "$VARIANT" == "minimal" || ( "$OSTYPE" == darwin* && -z "$INITIAL_BACKEND" && "$VARIANT" != "mlx" && "$VARIANT" != "mps" ) ]]; then
  runtime_python -m ensurepip --upgrade
  runtime_python -m pip install --upgrade pip setuptools wheel
  runtime_python -m pip install --no-cache-dir "${MANIFEST_BOOTSTRAP_REQUIREMENTS[@]}"
  bash "$(dirname "$0")/prune-python-runtime.sh" "$RUNTIME_DIR" --keep-venv
  runtime_python -m pip --version
  verify_bootstrap_runtime
  exit 0
fi

runtime_python -m pip install --upgrade pip setuptools wheel
runtime_python -m pip install --no-cache-dir "${MANIFEST_BOOTSTRAP_REQUIREMENTS[@]}"

if [[ -z "$TORCH_INDEX_URL" ]]; then
  runtime_python -m pip install --no-cache-dir "$TORCH_REQUIREMENT"
else
  runtime_python -m pip install --no-cache-dir "$TORCH_REQUIREMENT" --index-url "$TORCH_INDEX_URL"
fi
runtime_python -m pip install --no-cache-dir --only-binary=:all: --prefer-binary "${MANIFEST_COMMON_REQUIREMENTS[@]}"
if [[ "${#MANIFEST_BACKEND_EXTRAS[@]}" -gt 0 ]]; then
  runtime_python -m pip install --no-cache-dir "${MANIFEST_BACKEND_EXTRAS[@]}"
fi
runtime_python -m pip install --no-cache-dir --upgrade "$MANIFEST_PYMSS_REQUIREMENT" "$MANIFEST_PYMSS_CORE_REQUIREMENT"

MACOS_BINARY_COMPAT="$(dirname "$0")/macos-binary-compat.py"
if [[ "$OSTYPE" == darwin* ]]; then
  # pip selects wheels for the build host. Reinstall any distribution whose binaries
  # require a newer macOS than the release supports from the deployment-target wheel.
  MACOS_INCOMPATIBLE=()
  while IFS= read -r requirement; do
    [[ -n "$requirement" ]] && MACOS_INCOMPATIBLE+=("$requirement")
  done < <(runtime_python -s -B "$MACOS_BINARY_COMPAT" --distributions)
  if [[ "${#MACOS_INCOMPATIBLE[@]}" -gt 0 ]]; then
    MACOS_WHEELS="$(mktemp -d)"
    runtime_python -m pip download --no-cache-dir --no-deps --only-binary=:all: \
      --platform "$(runtime_python -s -B "$MACOS_BINARY_COMPAT" --platform-tag)" \
      --dest "$MACOS_WHEELS" "${MACOS_INCOMPATIBLE[@]}"
    runtime_python -m pip install --no-cache-dir --no-deps --force-reinstall "$MACOS_WHEELS"/*.whl
    rm -rf "$MACOS_WHEELS"
  fi
fi

bash "$(dirname "$0")/prune-python-runtime.sh" "$RUNTIME_DIR" --keep-venv
if [[ "$OSTYPE" == darwin* ]]; then
  runtime_python -s -B "$MACOS_BINARY_COMPAT" --check "$RUNTIME_DIR"
fi
runtime_python -m pip --version
verify_bootstrap_runtime

if [[ "$OSTYPE" == darwin* && "$VARIANT" == "mlx" ]]; then
  mkdir -p "$RUNTIME_ENVS_DIR"
  runtime_python - "$RUNTIME_ENVS_DIR" "$(dirname "$0")/../python/runtime-manifest.json" <<'PY'
import json
import importlib.util
import platform
import sys
from datetime import datetime, timezone
from importlib import metadata
from pathlib import Path

envs = Path(sys.argv[1])
manifest = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
package_versions = {}
packages = {}
for name in (*manifest["common"], "torch", "mlx"):
    try:
        package_versions[name] = metadata.version(name)
        packages[name] = True
    except metadata.PackageNotFoundError:
        package_versions[name] = None
        packages[name] = False
if not all(packages.values()):
    missing = [name for name, available in packages.items() if not available]
    raise SystemExit(f"Bundled MLX runtime is missing packages: {missing}")
installed_at = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
state = {
    "backend": "mlx",
    "manifestVersion": manifest["manifestVersion"],
    "stateVersion": 2,
    "installedAt": installed_at,
    "pythonVersion": platform.python_version(),
    "torchVersion": package_versions.get("torch"),
    "torchBackend": "cpu",
    "acceleratorAvailable": False,
    "packages": packages,
    "packageVersions": package_versions,
    "pymssVersion": package_versions.get("pymss"),
    "pymssCoreVersion": package_versions.get("pymss-core"),
    "pymssGraphAvailable": importlib.util.find_spec("pymss.graph") is not None,
}
(envs / "active-runtime.json").write_text(
    json.dumps({**state, "pythonPath": "../bin/python3", "source": "bundled"}, indent=2) + "\n",
    encoding="utf-8",
)
PY
fi
PYTHONDONTWRITEBYTECODE=1 runtime_python - <<'PY'
import importlib.util
import pymss, pymss.graph, torch, librosa, av, yaml, tqdm
print('pymss', getattr(pymss, '__version__', 'unknown'), pymss.__file__)
print('torch', torch.__version__, 'cuda', torch.version.cuda, 'cuda_available', torch.cuda.is_available())
print('librosa', librosa.__version__)
print('av', av.__version__)
print('mlx', importlib.util.find_spec('mlx') is not None)
PY
PYTHONDONTWRITEBYTECODE=1 runtime_python "$(dirname "$0")/verify-pymss-plugin-api.py"
PYTHONDONTWRITEBYTECODE=1 runtime_python "$(dirname "$0")/../python/runtime_audio_probe.py" --check-core
bash "$(dirname "$0")/prune-python-runtime.sh" "$RUNTIME_DIR" --keep-venv
runtime_python -m pip --version
verify_bootstrap_runtime
