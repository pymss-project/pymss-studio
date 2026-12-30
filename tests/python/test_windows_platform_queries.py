import json
import os
import platform
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from . import test_worker_bootstrap as bootstrap_cases

import worker
import worker_bootstrap
import worker_models
import worker_plugin_contract
import worker_operation_metadata
import worker_optional_packages
import runtime_external_probe
from worker_runtime_lock import runtime_lock


class WindowsPlatformQueryTests(unittest.TestCase):
    def test_external_probe_applies_platform_fallback_before_torch(self):
        original_import = __import__
        torch = SimpleNamespace(__version__="2.7.1", version=SimpleNamespace(hip=None, cuda=None, xpu=None))

        def probe_import(name, *args, **kwargs):
            if name == "torch":
                with self.assertRaises(OSError):
                    platform._wmi_query("OS", "Version")
                return torch
            return original_import(name, *args, **kwargs)

        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.object(platform, "_wmi_query", side_effect=AssertionError("WMI queried"), create=True), \
                mock.patch("worker_accelerators.accelerator_inventory", return_value=[]), \
                mock.patch("builtins.__import__", probe_import):
            result = {}
            runtime_external_probe.probe_torch(result)
            self.assertEqual(result["torchBackend"], "cpu")

    def test_plugin_inventory_evaluates_dependency_markers_without_wmi(self):
        from worker_plugins import _validate_requirements

        def validate(*_):
            _validate_requirements(plugin)
            return 0

        with tempfile.TemporaryDirectory() as directory:
            plugin = Path(directory)
            (plugin / "pyproject.toml").write_text(
                """[project]\ndependencies = ["missing-studio-test; python_version < '2'"]\n""",
                encoding="utf-8",
            )
            with mock.patch.object(sys, "platform", "win32"), \
                    mock.patch.object(platform, "_wmi_query", side_effect=AssertionError("WMI queried"), create=True), \
                    mock.patch.object(platform, "_uname_cache", None, create=True), \
                    mock.patch.object(worker, "run_protocol_command", side_effect=validate):
                self.assertEqual(worker.main(["worker.py", "plugin_marketplace"]), 0)

    def test_runtime_probe_uses_platform_fallback_before_importing_torch(self):
        with mock.patch.object(worker_bootstrap, "_manifest", return_value=bootstrap_cases.MANIFEST), \
                mock.patch.object(worker_bootstrap.subprocess, "check_output",
                                  return_value=json.dumps(bootstrap_cases.probe_result())) as probe:
            worker_bootstrap._probe_python_runtime(Path(sys.executable))
        script = probe.call_args.args[0][2]
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.object(platform, "_wmi_query", side_effect=AssertionError("WMI queried"), create=True):
            exec(script.split("packages = json.loads", 1)[0], {})
            with self.assertRaises(OSError):
                platform._wmi_query("OS", "Version")

    def test_plugin_compatibility_does_not_query_wmi(self):
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.dict(os.environ, {"PROCESSOR_ARCHITECTURE": "AMD64", "PROCESSOR_ARCHITEW6432": ""}), \
                mock.patch.object(platform, "machine", side_effect=AssertionError("WMI queried")):
            self.assertEqual(worker_plugin_contract.runtime_profile()["architecture"], "x86_64")

    def test_runtime_info_does_not_query_wmi_for_architecture(self):
        with mock.patch.object(platform, "machine", side_effect=AssertionError("WMI queried")):
            payload, _ = bootstrap_cases.RuntimeReadinessTests()._payload("win32", {
                "packages": {}, "packageVersions": {}, "torchBackend": "cpu",
                "torchVersion": "2.7.1", "acceleratorAvailable": False,
            })
        self.assertEqual(payload["platform"], "win32")

    def test_environment_info_does_not_query_wmi_for_os_description(self):
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.object(sys, "getwindowsversion", return_value=SimpleNamespace(major=10, minor=0, build=26100), create=True), \
                mock.patch.object(platform, "platform", side_effect=AssertionError("WMI queried")), \
                mock.patch.dict(sys.modules, {"pymss": None, "torch": None}), \
                mock.patch.object(worker_models, "import_available", return_value=False), \
                mock.patch.object(worker_models, "package_version", return_value=None), \
                mock.patch.object(worker_models, "emit") as emit:
            self.assertEqual(worker_models.cmd_env_info(), 0)
        self.assertTrue(emit.call_args.args[1]["platform"].startswith("Windows-"))

    def test_runtime_probe_allows_cold_imports_and_omits_inline_script_from_errors(self):
        expired = subprocess.TimeoutExpired(["python", "-c", "private probe script"], 180)
        with mock.patch.object(worker_bootstrap.subprocess, "check_output", side_effect=expired) as probe:
            with self.assertRaises(subprocess.TimeoutExpired) as caught:
                worker_bootstrap._probe_python_runtime(Path(sys.executable))
        self.assertEqual(probe.call_args.kwargs["timeout"], 180)
        self.assertNotIn("private probe script", str(caught.exception))
        self.assertEqual(worker_bootstrap._runtime_probe_failure(caught.exception)["code"], "PYTHON_PROBE_TIMEOUT")

    def test_operation_metadata_fingerprint_does_not_query_wmi(self):
        runtime = SimpleNamespace(packages_dir=Path("missing-packages"), backend="cpu", identity="unchanged")
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.object(sys, "path", []), \
                mock.patch.object(worker_optional_packages, "_runtime_context", return_value=runtime), \
                mock.patch.object(platform, "machine", side_effect=AssertionError("WMI queried")):
            self.assertTrue(worker_operation_metadata._profile_fingerprint(()))

    def test_probe_timeout_releases_environment_lock_and_allows_retry(self):
        expired = subprocess.TimeoutExpired("runtime probe", 60)
        with tempfile.TemporaryDirectory() as temporary, \
                mock.patch.object(worker_bootstrap, "RUNTIME_ENVS_DIR", Path(temporary)), \
                mock.patch.object(worker_bootstrap, "_manifest", return_value=bootstrap_cases.MANIFEST), \
                mock.patch.object(worker_bootstrap, "_read_runtime_state", return_value={"pythonPath": sys.executable}), \
                mock.patch.object(worker_bootstrap, "_installed_envs", return_value=[]), \
                mock.patch.object(worker_bootstrap, "_recover_runtime_transactions"), \
                mock.patch.object(worker_bootstrap, "_module_available", return_value=True), \
                mock.patch.object(worker_bootstrap, "_probe_python_runtime", side_effect=[expired, bootstrap_cases.probe_result()]), \
                mock.patch.object(worker_bootstrap, "_emit") as emit:
            self.assertEqual(worker_bootstrap.cmd_runtime_info({}), 0)
            failed = emit.call_args.args[1]
            self.assertFalse(failed["ready"])
            self.assertEqual(failed["liveProbeError"]["code"], "PYTHON_PROBE_TIMEOUT")
            with runtime_lock(Path(temporary) / ".runtime-management.lock", timeout=0):
                pass
            self.assertEqual(worker_bootstrap.cmd_runtime_info({}), 0)
            self.assertTrue(emit.call_args.args[1]["ready"])


if __name__ == "__main__":
    unittest.main()
