"""Choose CI jobs from the checkout diff. Unknown paths and unavailable diffs run everything."""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path


ALL = frozenset({"frontend", "graph", "python", "rust", "native", "runtime", "linux", "macos", "cleanup"})
DOCUMENTS = {"README.md", "README.zh-CN.md", "CONTRIBUTING.md", "AGENTS.md"}
PY_TEST = re.compile(r"tests/python/test_[a-zA-Z0-9_]+\.py")
JS_TEST = re.compile(r"tests/[a-zA-Z0-9_-]+\.test\.(?:ts|mjs|js)")
POSIX_PROBES = {"tests/python/test_runtime_external.py", "tests/python/test_runtime_probe_reuse.py"}
# The rest of these modules already runs on Windows. Select just the Unix-only methods.
POSIX_CASES = {
    "studio_cli": "CliStartupTests.test_run_preserves_sigint_caught_by_the_upstream_entry_point",
    "worker_bootstrap": "BundledRuntimeFallbackTests.test_real_posix_venv_link_keeps_its_environment_identity",
    "worker_diagnostics": "PluginDiagnosticsTests.test_venvs_sharing_a_base_executable_still_have_different_identities",
}
# These probe fixtures run with the standard library and setup-python's bundled pip.
PROBE_TESTS = POSIX_PROBES | {
    "tests/python/test_runtime_live_probe.py", "tests/python/test_runtime_probe_projection.py",
}
# Only run suites that work with setup-python alone on Linux and macOS.
POSIX_RUNTIME_TESTS = {
    "tests/python/test_runtime_pruning.py", "tests/python/test_prepare_runtime_probe.py",
    "tests/python/test_pymss_plugin_api.py", "tests/python/test_release_core_resolution.py",
    "tests/python/test_release_plan.py", "tests/python/test_worker_optional_packages.py",
    *(p.as_posix() for p in Path("tests/python").glob("test_runtime_core_*.py") if PY_TEST.fullmatch(p.as_posix())),
}
RUNTIME_MODULES = {
    "worker_bootstrap", "worker_optional_packages", "worker_platform", "worker_protocol", "worker_proxy",
    "runtime_audio_probe", "worker_rocm", "worker_rocm_probe",
}
NATIVE_SMOKES = {
    "aax_module_smoke.py", "test_vst_real_plugin_smoke.py", "vst_host_smoke.py",
    "vst_processing_restrictions_smoke.py", "vst_real_plugin_smoke.py",
}


def scope_for_path(path: str) -> set[str] | frozenset[str]:
    if path in DOCUMENTS or (path.startswith(("docs/", ".github/release-notes/")) and path.endswith(".md")):
        return set()
    if path.startswith("tests/manual/"):
        if Path(path).name in NATIVE_SMOKES:
            return {"native"}
        if path.endswith("worker_native_cancellation_smoke.py"):
            return {"cleanup"}
        if path.endswith("linux_appimage_update_smoke.py"):
            return {"linux"}
        return {"frontend"}
    if path.startswith("tests/python/"):
        if not PY_TEST.fullmatch(path):
            # Shared test setup is imported by the platform-specific suites too.
            return {"python", "runtime", "linux", "macos"}
        checks = {"python"}
        if path.startswith("tests/python/test_linux_"):
            checks.add("linux")
        if path.endswith(("test_macos_update_release.py", "test_plugin_sdk_bundle.py", "test_worker_operations.py")):
            checks.add("macos")
        if path in POSIX_RUNTIME_TESTS or path.endswith((
            "test_rocm_runtime_packaging.py", "test_runtime_artifacts.py", "test_runtime_accelerator_pip.py",
        )):
            checks.add("runtime")
        return checks
    if path.startswith("tests/fixtures/comfy-mss/") or path in {"tests/litegraphRoundtrip.test.mjs", "tests/_litegraphEnv.mjs"}:
        return {"frontend", "graph"}
    if path.startswith(("src/litegraph/", "src/workflows/")):
        return {"frontend", "graph", "python"}
    if path == "vite.config.ts":
        return {"frontend", "python"}
    if path.startswith(("src/", "tests/fixtures/")) or path in {"index.html", "tsconfig.json"} or JS_TEST.fullmatch(path):
        return {"frontend"}
    if path.startswith(("native/", "vst/")):
        return {"native", "rust", "python"}
    if path.startswith(("scripts/prepare-python-runtime", "scripts/prune-python-runtime", "scripts/runtime-")):
        return {"python", "runtime", "linux", "macos"}
    if path.startswith(("scripts/release-", "scripts/resolve-release-", "scripts/generate-release-notes")):
        return {"python", "frontend", "runtime"}
    if path.startswith("src-tauri/src/") and path.endswith(".rs"):
        if path.endswith(("/main.rs", "/mod.rs", "/state.rs", "/app_cmd.rs")):
            return ALL
        checks = {"rust", "python", "frontend"}
        if path.startswith(("src-tauri/src/commands/plugin_host", "src-tauri/src/app_quit")):
            checks.add("native")
        if path.startswith(("src-tauri/src/python/", "src-tauri/src/update_", "src-tauri/src/studio_cli",
                            "src-tauri/src/commands/cli_path", "src-tauri/src/single_instance")) or path in {
            "src-tauri/src/storage.rs", "src-tauri/src/studio_paths.rs", "src-tauri/src/cli_access.rs",
            "src-tauri/src/terminal.rs", "src-tauri/src/model_dir_migration.rs", "src-tauri/src/bin/pymss.rs",
            "src-tauri/src/commands/task_notification.rs",
        }:
            checks.update(("linux", "macos"))
        if path.startswith(("src-tauri/src/python/process_tree", "src-tauri/src/python/warm_infer",
                            "src-tauri/src/python/worker.rs")):
            checks.add("cleanup")
        if path.startswith(("src-tauri/src/linux_", "src-tauri/src/appimage_")):
            checks.add("linux")
        if "macos" in path or path.endswith("/plugin_views.rs"):
            checks.add("macos")
        return checks
    worker = re.fullmatch(r"python/(worker(?:_[^/]+)?|runtime_(?:audio|external)_probe|studio_cli)\.py", path)
    if worker:
        name = worker.group(1)
        checks = {"frontend", "python"}
        if name in RUNTIME_MODULES or (name.startswith("worker_runtime_") and name != "worker_runtime_external"):
            checks.add("runtime")
        if name in {"worker_cancel", "worker_operations", "worker_protocol", "worker"}:
            checks.add("cleanup")
        if name.startswith("worker_plugin") or name in {"worker_operations", "worker_protocol"}:
            checks.add("macos")
        return checks
    return ALL


def changed_files(event: str, base: str) -> list[str] | None:
    if event not in {"push", "pull_request"} or not re.fullmatch(r"[0-9a-f]{40}", base) or base == "0" * 40:
        return None
    try:
        check = subprocess.run(["git", "cat-file", "-e", f"{base}^{{commit}}"], capture_output=True, timeout=10)
        if check.returncode:
            subprocess.run(["git", "fetch", "--no-tags", "--depth=1", "origin", base],
                           capture_output=True, check=True, timeout=30)
        changed = subprocess.check_output(["git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"], timeout=15)
    except (OSError, subprocess.SubprocessError):
        print("Unable to compare against the base commit; running all checks.")
        return None
    return [os.fsdecode(path) for path in changed.split(b"\0") if path]


def related_python_tests(paths: list[str]) -> list[str]:
    # Several test modules import fixtures from other test files, including transitive imports.
    selected = {Path(path).stem for path in paths}
    imports = {}
    for file in Path("tests/python").glob("test_*.py"):
        if PY_TEST.fullmatch(file.as_posix()):
            imports[file.stem] = set(re.findall(
                r"(?m)^\s*(?:from\s+\.?|(?:from\s+\.\s+)?import\s+)(test_\w+)\b",
                file.read_text(encoding="utf-8-sig"),
            ))
    while additions := {name for name, deps in imports.items() if deps & selected} - selected:
        selected.update(additions)
    return [f"tests/python/{name}.py" for name in sorted(selected)]


def selected_checks(paths: list[str] | None) -> dict[str, str]:
    changed = set(paths or [])
    python_edits = {p for p in changed if PY_TEST.fullmatch(p) and Path(p).is_file()}
    sources = changed - python_edits
    scopes = set(ALL) if paths is None else set().union(*(scope_for_path(path) for path in sources))
    full_runtime = "runtime" in scopes
    python_tests = related_python_tests(sorted(python_edits)) if python_edits else []
    focused_python = "python" not in scopes
    for test in python_tests:
        scopes.update(scope_for_path(test))
    outputs = {key: str(key in scopes).lower() for key in sorted(ALL)}
    outputs["python_tests"] = " ".join(python_tests) if focused_python else ""
    frontend = sorted(p for p in changed if "frontend" in scope_for_path(p))
    outputs["frontend_tests"] = " ".join(frontend) if all(JS_TEST.fullmatch(p) and Path(p).is_file() for p in frontend) else ""
    # Windows packaging tests alone must not trigger unrelated Linux/macOS installations.
    if full_runtime:
        posix_tests = POSIX_PROBES | POSIX_RUNTIME_TESTS
    else:
        posix_tests = set(python_tests) & (POSIX_PROBES | POSIX_RUNTIME_TESTS)
        if changed & {"python/worker_runtime_external.py", "python/runtime_external_probe.py"}:
            posix_tests.add("tests/python/test_runtime_external.py")
    outputs["posix_tests"] = " ".join(sorted(posix_tests))
    outputs["posix_cases"] = " ".join(
        f"python.test_{module}.{method}" for module, method in POSIX_CASES.items()
        if full_runtime or f"python/{module}.py" in changed or f"tests/python/test_{module}.py" in python_tests
    )
    minimal = scopes == {"python"} and bool(outputs["python_tests"]) and set(python_tests) <= PROBE_TESTS
    outputs["probe_only"] = str(minimal).lower()
    return outputs


if __name__ == "__main__":
    files = changed_files(os.environ.get("GITHUB_EVENT_NAME", ""), os.environ.get("BASE_SHA", ""))
    outputs = selected_checks(files)
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        for key, value in outputs.items():
            print(f"{key}={value}")
            print(f"{key}={value}", file=output)
