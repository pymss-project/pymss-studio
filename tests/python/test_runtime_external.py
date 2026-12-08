from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

try:
    from . import _bootstrap as _worker_test_bootstrap
except ImportError:
    import _bootstrap as _worker_test_bootstrap  # noqa: F401

import worker_bootstrap
import worker_runtime_external as external

SEP = os.pathsep


def events(output: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in output.getvalue().splitlines() if line.startswith("{")]


class EnvironmentDeltaTests(unittest.TestCase):
    def test_search_paths_keep_the_entries_added_around_the_original_value(self):
        before = {"PATH": f"/usr/bin{SEP}/bin", "LD_LIBRARY_PATH": "/opt/lib"}
        after = {
            "PATH": f"/cann/bin{SEP}/usr/bin{SEP}/bin{SEP}/cann/tools",
            "LD_LIBRARY_PATH": f"/cann/lib64{SEP}/opt/lib",
            "PYTHONPATH": f"/cann/python{SEP}",
            "ASCEND_HOME_PATH": "/cann",
            "_": "/usr/bin/env",
            "SHLVL": "2",
        }
        self.assertEqual(external.environment_delta(before, after), {
            "set": {"ASCEND_HOME_PATH": "/cann"},
            "prepend": {"PATH": "/cann/bin", "LD_LIBRARY_PATH": "/cann/lib64", "PYTHONPATH": "/cann/python"},
            "append": {"PATH": "/cann/tools"},
        })

    def test_a_rewritten_search_path_contributes_only_the_entries_it_added(self):
        delta = external.environment_delta({"PATH": f"/a{SEP}/b"}, {"PATH": f"/b{SEP}/x{SEP}/a{SEP}/x"})
        self.assertEqual(delta, {"prepend": {"PATH": "/x"}})
        self.assertEqual(external.environment_delta({"PATH": f"/a{SEP}/b"}, {"PATH": "/b"}), {})

    def test_the_clean_capture_keeps_only_the_session_basics(self):
        inherited = {"HOME": "/home/user", "VENDOR_HOME": "/opt/vendor", "PATH": f"/tmp/.mount_studio/usr/bin{SEP}/usr/bin"}
        with mock.patch.dict(os.environ, inherited):
            base = external.capture_base()
        self.assertEqual(base["HOME"], "/home/user")
        self.assertNotIn("VENDOR_HOME", base)
        self.assertNotIn(".mount_studio", base["PATH"])

    def test_applying_extends_the_current_paths_and_sets_values(self):
        env = {"PATH": f"/studio/tools{SEP}/usr/bin", "PYTHONPATH": "/overlay"}
        delta = {"set": {"ASCEND_HOME_PATH": "/cann"}, "prepend": {"PATH": "/cann/bin", "PYTHONPATH": "/cann/python"},
                 "append": {"PATH": "/cann/tools"}}
        self.assertEqual(external.apply_environment(env, delta), {
            "PATH": f"/cann/bin{SEP}/studio/tools{SEP}/usr/bin{SEP}/cann/tools",
            "PYTHONPATH": f"/cann/python{SEP}/overlay",
            "ASCEND_HOME_PATH": "/cann",
        })

    def test_appimage_libraries_are_not_inherited_by_a_host_interpreter(self):
        mount = os.path.join(os.sep, "tmp", ".mount_studio")
        env = {"APPDIR": mount, "LD_LIBRARY_PATH": SEP.join([os.path.join(mount, "usr", "lib"), "/opt/lib"])}
        self.assertEqual(external.without_appimage_libraries(env)["LD_LIBRARY_PATH"], "/opt/lib")
        env["LD_LIBRARY_PATH"] = os.path.join(mount, "usr", "lib")
        self.assertNotIn("LD_LIBRARY_PATH", external.without_appimage_libraries(env))

    @unittest.skipUnless(os.name == "posix", "initialization scripts run in bash")
    def test_capture_records_what_a_sourced_script_exports(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "set_env.sh"
            script.write_text('export VENDOR_HOME=/opt/vendor\nexport PATH="/opt/vendor/bin:$PATH"\necho configured\nfalse\n')
            base = {"PATH": "/usr/bin:/bin", "HOME": directory}
            delta, output = external.capture_environment(script, base)
        self.assertEqual(delta, {"set": {"VENDOR_HOME": "/opt/vendor"}, "prepend": {"PATH": "/opt/vendor/bin"}})
        self.assertEqual(output, "configured")

    @unittest.skipUnless(os.name == "posix", "initialization scripts run in bash")
    def test_variables_studio_already_inherited_are_recorded(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "set_env.sh"
            script.write_text(
                'export VENDOR_HOME=/opt/vendor\n'
                'case ":$PATH:" in *:/opt/vendor/bin:*) ;; *) export PATH="/opt/vendor/bin:$PATH" ;; esac\n'
            )
            base = {"PATH": "/opt/vendor/bin:/usr/bin:/bin", "HOME": directory, "VENDOR_HOME": "/opt/vendor"}
            delta, _output = external.capture_environment(script, base)
        self.assertEqual(delta, {"set": {"VENDOR_HOME": "/opt/vendor"}, "prepend": {"PATH": "/opt/vendor/bin"}})

    @unittest.skipUnless(os.name == "posix", "initialization scripts run in bash")
    def test_a_script_runs_with_the_session_and_keeps_user_overrides(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "set_env.sh"
            script.write_text('export TOOL_LIB="$TOOL_HOME/lib"\nexport VISIBLE_DEVICES="${VISIBLE_DEVICES:-0}"\n')
            base = {"PATH": "/usr/bin:/bin", "HOME": directory, "TOOL_HOME": "/opt/tool", "VISIBLE_DEVICES": "2,3"}
            delta, _output = external.capture_environment(script, base)
        self.assertEqual(delta, {"set": {"TOOL_LIB": "/opt/tool/lib"}})

    @unittest.skipUnless(os.name == "posix", "initialization scripts run in bash")
    def test_a_sourced_script_receives_no_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "activate"
            script.write_text('export SCRIPT_ARGUMENTS="$#"\n')
            delta, _output = external.capture_environment(script, {"PATH": "/usr/bin:/bin"})
        self.assertEqual(delta, {"set": {"SCRIPT_ARGUMENTS": "0"}})

    @unittest.skipUnless(os.name == "posix", "initialization scripts run in bash")
    def test_a_script_that_exits_the_shell_is_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "set_env.sh"
            script.write_text("echo missing toolkit >&2\nexit 1\n")
            with self.assertRaises(external.ExternalRuntimeError) as raised:
                external.capture_environment(script, {"PATH": "/usr/bin:/bin"})
        self.assertEqual(raised.exception.code, "EXTERNAL_RUNTIME_INIT_FAILED")
        self.assertIn("missing toolkit", raised.exception.detail)


class RequirementTests(unittest.TestCase):
    def probe(self, **values):
        return {"pythonVersion": "3.11.9", "torchVersion": "2.4.0", "torchBackend": "cpu", "pipAvailable": True, **values}

    def test_supported_environment_has_no_issues(self):
        self.assertEqual(external._issues(self.probe()), [])
        self.assertEqual(external._issues(self.probe(torchVersion="2.5.1+cpu.cxx11.abi")), [])

    def test_issues_are_reported_as_codes(self):
        self.assertEqual(external._issues(self.probe(pythonVersion="3.10.12")), ["pythonVersion"])
        self.assertEqual(external._issues(self.probe(torchBackend="missing", torchVersion=None)), ["torchMissing"])
        self.assertEqual(external._issues(self.probe(torchBackend="error")), ["torchError"])
        self.assertEqual(external._issues(self.probe(torchVersion="2.1.0a0+git4c55dc5", pipAvailable=False)),
                         ["torchVersion", "pipMissing"])

    def test_numpy_stays_in_the_installed_major_series(self):
        self.assertEqual(external._series_constraints({"numpy": "1.24.4"}), ["numpy<2"])
        self.assertEqual(external._series_constraints({"numpy": None}), [])

    def test_auto_mirror_respects_an_index_configured_for_the_environment(self):
        python = Path(sys.executable)
        self.assertEqual(external._index_arguments(python, {"PIP_INDEX_URL": "https://pypi.internal/simple"}, "auto", "zh-cn"), [])
        configured = mock.Mock(stdout="global.index-url='https://pypi.internal/simple'\n")
        with mock.patch.object(external.subprocess, "run", return_value=configured):
            self.assertEqual(external._index_arguments(python, {}, "auto", "zh-cn"), [])
        with mock.patch.object(external.subprocess, "run", return_value=mock.Mock(stdout="")):
            self.assertEqual(external._index_arguments(python, {}, "auto", "zh-cn"), [
                "--index-url", worker_bootstrap.PYPI_MIRROR_URLS["ustc"],
                "--extra-index-url", worker_bootstrap.PYPI_MIRROR_URLS["pypi"],
            ])
        self.assertEqual(external._index_arguments(python, {}, "tsinghua", "zh-cn"),
                         ["--index-url", worker_bootstrap.PYPI_MIRROR_URLS["tsinghua"]])


class RegisteredRuntimeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.envs = self.root / "runtime-envs"
        self.active_file = self.envs / "active-runtime.json"
        self.python = self.root / "vendor-env" / "bin" / "python"
        self.python.parent.mkdir(parents=True)
        self.python.write_text("")
        self.python.chmod(0o755)
        self.overlay = external.overlay_root(self.envs) / "generation" / "site-packages"
        self.overlay.mkdir(parents=True)
        for patcher in (
            mock.patch.object(worker_bootstrap, "RUNTIME_ENVS_DIR", self.envs),
            mock.patch.object(worker_bootstrap, "ACTIVE_RUNTIME_FILE", self.active_file),
            mock.patch.object(worker_bootstrap, "BUNDLED_RUNTIME_ENVS_DIR", None),
            mock.patch.dict(os.environ, {"PYMSS_STUDIO_ALLOW_DEBUG_RUNTIME_OVERRIDE": "1"}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def register(self, **values):
        record = {
            "schemaVersion": 1, "pythonPath": str(self.python), "initScript": "/opt/vendor/set_env.sh",
            "environment": {"set": {"VENDOR_HOME": "/opt/vendor"}, "prepend": {"PYTHONPATH": "/opt/vendor/python"}},
            "overlayPath": str(self.overlay), "pymssVersion": "2.5.0", "torchBackend": "cpu",
            "packages": {name: True for name in worker_bootstrap._manifest()["common"]},
            "accelerators": [{"backend": "npu", "vendor": "ascend", "available": True, "devices": [{"id": 0}]}],
            **values,
        }
        path = external.registration_path(self.envs)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record), encoding="utf-8")
        return record

    def activate(self, python=None):
        self.active_file.write_text(json.dumps({
            "backend": "external", "pythonPath": str(python or self.python), "overlayPath": str(self.overlay),
        }), encoding="utf-8")

    def test_registered_interpreter_is_the_active_runtime(self):
        self.register()
        self.activate()
        state = worker_bootstrap._read_runtime_state()
        self.assertEqual((state["backend"], state["source"], state["overlayPath"]), ("external", "external", str(self.overlay.resolve())))

    def test_pointer_to_another_interpreter_or_without_permission_is_ignored(self):
        self.register()
        other = self.root / "other" / "bin" / "python"
        other.parent.mkdir(parents=True)
        other.write_text("")
        self.activate(other)
        self.assertIsNone(worker_bootstrap._read_runtime_state())
        self.activate()
        with mock.patch.dict(os.environ, {"PYMSS_STUDIO_ALLOW_DEBUG_RUNTIME_OVERRIDE": "0"}), \
             mock.patch.object(external.sys, "platform", "win32"):
            self.assertIsNone(worker_bootstrap._read_runtime_state())

    def test_subprocesses_of_the_registered_interpreter_receive_its_environment(self):
        self.register()
        env = worker_bootstrap._probe_environment(self.overlay, python_path=self.python)
        self.assertEqual(env["VENDOR_HOME"], "/opt/vendor")
        self.assertEqual(env["PYTHONPATH"], f"/opt/vendor/python{SEP}{self.overlay}")
        other = worker_bootstrap._probe_environment(self.overlay, python_path=Path(sys.executable))
        self.assertNotIn("VENDOR_HOME", other)
        self.assertEqual(other["PYTHONPATH"], str(self.overlay))

    def test_registered_environment_is_listed_without_variable_values(self):
        self.register()
        manifest = worker_bootstrap._manifest()
        with mock.patch.object(worker_bootstrap, "_env_python_path", return_value=self.root / "missing" / "python"):
            entries = worker_bootstrap._installed_envs(manifest, repair=False)
        entry = next(entry for entry in entries if entry["backend"] == "external")
        self.assertEqual((entry["source"], entry["health"], entry["coreUpdateSupported"]), ("external", "ready", False))
        self.assertEqual(entry["environmentVariables"], ["PYTHONPATH", "VENDOR_HOME"])
        self.assertNotIn("environment", entry)
        self.assertEqual(entry["accelerators"][0]["backend"], "npu")

    def test_activation_probes_the_overlay_with_the_recorded_environment(self):
        record = self.register()
        probed = {"pythonVersion": "3.11.9", "torchVersion": "2.4.0", "torchBackend": "cpu",
                  "packages": record["packages"], "packageVersions": {}, "pymssVersion": "2.5.0", "pymssGraphAvailable": True}
        output = io.StringIO()
        with mock.patch.object(worker_bootstrap, "_probe_python_runtime", return_value=probed) as probe, redirect_stdout(output):
            self.assertEqual(worker_bootstrap.cmd_activate_runtime({"backend": "external"}), 0)
        self.assertEqual(probe.call_args.kwargs["environment"], record["environment"])
        active = json.loads(self.active_file.read_text(encoding="utf-8"))
        self.assertEqual((active["backend"], active["pythonPath"]), ("external", str(self.python)))
        self.assertEqual(events(output)[-1]["type"], "runtime_activated")

    def test_an_environment_that_lost_pymss_is_not_activated(self):
        record = self.register()
        probed = {"pythonVersion": "3.11.9", "torchVersion": "2.4.0", "torchBackend": "cpu",
                  "packages": {**record["packages"], "pymss": False}, "pymssGraphAvailable": False}
        output = io.StringIO()
        with mock.patch.object(worker_bootstrap, "_probe_python_runtime", return_value=probed), redirect_stdout(output):
            self.assertEqual(worker_bootstrap.cmd_activate_runtime({"backend": "external"}), 1)
        self.assertFalse(self.active_file.exists())
        self.assertEqual(events(output)[-1]["payload"]["code"], "EXTERNAL_RUNTIME_UNAVAILABLE")

    def test_removal_forgets_the_registration_and_the_active_pointer_only(self):
        self.register()
        self.activate()
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(external.cmd_remove_external_runtime({}), 0)
        self.assertFalse(self.active_file.exists())
        self.assertFalse(external.registration_path(self.envs).exists())
        self.assertFalse(external.overlay_root(self.envs).exists())
        self.assertTrue(self.python.is_file())
        self.assertEqual(events(output)[-1]["payload"], {"wasActive": True})

    def test_removal_clears_the_pointer_of_an_interpreter_that_is_gone(self):
        self.register()
        self.activate()
        self.python.unlink()
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(external.cmd_remove_external_runtime({}), 0)
        self.assertFalse(self.active_file.exists())
        self.assertEqual(events(output)[-1]["payload"], {"wasActive": True})

    def test_managed_interpreters_cannot_be_registered(self):
        managed = self.envs / "cuda" / "bin" / "python"
        managed.parent.mkdir(parents=True)
        managed.write_text("")
        managed.chmod(0o755)
        with self.assertRaises(external.ExternalRuntimeError) as raised:
            external._candidate_python(str(managed))
        self.assertEqual(raised.exception.code, "EXTERNAL_RUNTIME_MANAGED")
        with self.assertRaises(external.ExternalRuntimeError) as raised:
            external._candidate_python("relative/python")
        self.assertEqual(raised.exception.code, "EXTERNAL_RUNTIME_PYTHON_INVALID")


if __name__ == "__main__":
    unittest.main()
