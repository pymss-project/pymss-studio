from __future__ import annotations

import io
import json
import os
import subprocess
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

    def test_only_the_registered_interpreter_is_selected_on_supported_platforms(self):
        self.register()
        other = self.root / "other" / "bin" / "python"
        other.parent.mkdir(parents=True)
        other.write_text("")
        self.activate(other)
        self.assertIsNone(worker_bootstrap._read_runtime_state())
        self.activate()
        with mock.patch.dict(os.environ, {"PYMSS_STUDIO_ALLOW_DEBUG_RUNTIME_OVERRIDE": "0"}):
            for platform in ("win32", "linux", "darwin"):
                with self.subTest(platform=platform), mock.patch.object(external.sys, "platform", platform):
                    self.assertEqual(worker_bootstrap._read_runtime_state() is not None, platform != "darwin")

    def test_discovery_is_read_only_deduplicated_and_prefers_local_torch(self):
        system = self.root / "Python312" / "python.exe"
        conda = self.root / "环境 A" / "python.exe"
        uv = self.root / "project" / ".venv" / "Scripts" / "python.exe"
        managed = self.envs / "cpu" / "Scripts" / "python.exe"
        alias = self.root / "WindowsApps" / "python.exe"
        old = self.root / "Python310" / "python.exe"
        for path in (system, conda, uv, managed, alias, old):
            path.parent.mkdir(parents=True)
            path.touch()
            path.chmod(0o755)
        (old.parent / "python310.dll").touch()
        (system.parent / "python312.dll").touch()
        (conda.parent / "conda-meta").mkdir()
        torch = conda.parent / "Lib/site-packages/torch"
        torch.mkdir(parents=True)
        (torch / "__init__.py").touch()
        (uv.parent.parent / "pyvenv.cfg").write_text("uv = 0.10.0\nversion_info = 3.12.9\n")
        paths = [system, uv, conda, system, managed, alias, old, self.root / "missing.exe"]
        with (
            mock.patch.object(external, "_windows_python_paths", return_value=paths),
            mock.patch.object(external.subprocess, "Popen", side_effect=AssertionError("unexpected process")),
        ):
            found = external._discover_windows_runtimes()
        self.assertEqual(len(found), 3)
        self.assertEqual(found[0]["kind"], "Conda")
        self.assertTrue(found[0]["hasTorch"])
        versions = {item["kind"]: item["version"] for item in found}
        self.assertEqual(versions, {"uv": "3.12.9", "Conda": "", "Python": "3.12"})
        self.assertFalse(self.active_file.exists())

    def test_discovery_reads_conda_records_and_only_direct_children_of_known_folders(self):
        home = self.root / "home"
        (home / ".conda").mkdir(parents=True)
        conda = self.root / "custom conda"
        (home / ".conda/environments.txt").write_text(str(conda), encoding="utf-8")
        workon = home / ".virtualenvs"
        (workon / "audio" / "nested").mkdir(parents=True)
        environment = {
            "PATH": str(self.root / "system"), "WORKON_HOME": str(workon),
            "APPDATA": str(home), "LOCALAPPDATA": str(home),
            "UV_PYTHON_INSTALL_DIR": str(home / "uv"), "ProgramData": str(home),
        }
        with mock.patch.object(external, "_registered_windows_pythons", return_value=[]), mock.patch.dict(os.environ, environment):
            paths = set(external._windows_python_paths(home))
        self.assertIn(conda / "python.exe", paths)
        self.assertIn(self.root / "system" / "python.exe", paths)
        self.assertIn(workon / "audio/Scripts/python.exe", paths)
        self.assertNotIn(workon / "audio/nested/Scripts/python.exe", paths)

    def test_windows_conda_probe_and_registered_workers_share_dll_paths(self):
        prefix = self.root / "已有环境" / "conda env"
        for name in ("conda-meta", "Library/bin", "Scripts"):
            (prefix / name).mkdir(parents=True)
        python = prefix / "python.exe"
        python.touch()
        with mock.patch.object(external.sys, "platform", "win32"), mock.patch.object(external, "_run_probe", return_value={}) as probe:
            delta, _, _ = external._inspect(python, None)
        self.assertEqual(probe.call_args.args[1], delta)
        self.assertEqual(delta["set"]["CONDA_PREFIX"], str(prefix))
        env = external.apply_environment({"PATH": "studio-tools"}, delta)
        self.assertEqual(env["PATH"].split(SEP), [str(prefix), str(prefix / "Library/bin"), str(prefix / "Scripts"), "studio-tools"])

    def test_windows_rejects_non_python_programs_before_launch(self):
        for filename in ("setup.exe", "py.exe", "pythonw.exe", "python3.12-installer.exe", "python3.bat"):
            program = self.root / filename
            program.touch()
            program.chmod(0o755)
            with self.subTest(filename=filename), mock.patch.object(external.sys, "platform", "win32"):
                with self.assertRaises(external.ExternalRuntimeError) as raised:
                    external._candidate_python(str(program))
                self.assertEqual(raised.exception.code, "EXTERNAL_RUNTIME_PYTHON_EXE_REQUIRED")

    def test_windows_versioned_interpreters_and_unrelated_pth_files_are_accepted(self):
        for filename in ("python.exe", "python3.exe", "python3.12.exe"):
            directory = self.root / filename.replace(".", "-")
            (directory / "Lib").mkdir(parents=True)
            python = directory / filename
            python.touch()
            python.chmod(0o755)
            (directory / "python310._pth").write_text("python310.zip")
            with self.subTest(filename=filename), mock.patch.object(external.sys, "platform", "win32"):
                # Windows runners may expose TEMP through an 8.3 directory alias.
                expected = directory.resolve() / filename
                self.assertEqual(external._candidate_python(str(python)), expected)
                with mock.patch.object(external, "_windows_python_paths", return_value=[directory / "python.exe"]):
                    found = external._discover_windows_runtimes()
                self.assertEqual([Path(item["pythonPath"]) for item in found], [expected])

    def test_windows_discovery_skips_inaccessible_directories(self):
        denied = self.root / "restricted" / "python.exe"
        available = self.root / "python.exe"
        (self.root / "Lib").mkdir()
        available.touch()
        available.chmod(0o755)
        is_file = Path.is_file

        def check_file(path):
            if path == denied:
                raise PermissionError(str(path))
            return is_file(path)

        with (
            mock.patch.object(external, "_windows_python_paths", return_value=[denied, available]),
            mock.patch.object(Path, "is_file", check_file),
        ):
            found = external._discover_windows_runtimes()
        self.assertEqual([Path(item["pythonPath"]) for item in found], [available.resolve()])

    def test_windows_discovery_omits_default_shims_but_allows_manual_selection(self):
        shim = self.root / "shims" / "python.exe"
        shim.parent.mkdir()
        shim.touch()
        shim.chmod(0o755)
        with mock.patch.object(external, "_windows_python_paths", return_value=[shim]):
            self.assertEqual(external._discover_windows_runtimes(), [])
        self.assertEqual(external._candidate_python(str(shim)), shim.resolve())

    def test_windows_probe_rejects_forwarded_interpreter_before_registration(self):
        selected = self.root / "shims" / "python.exe"
        actual = self.root / "Python312" / "python.exe"
        response = {"packageVersions": {}, "executable": str(actual)}
        completed = mock.Mock(returncode=0, stdout=external.PROBE_MARKER + json.dumps(response))
        with mock.patch.object(external.sys, "platform", "win32"), mock.patch.object(subprocess, "run", return_value=completed):
            with self.assertRaises(external.ExternalRuntimeError) as caught:
                external._run_probe(selected, {})
            self.assertEqual(caught.exception.code, "EXTERNAL_RUNTIME_REDIRECTED")
            self.assertEqual(external._run_probe(actual, {})["executable"], str(actual))

    def test_windows_discovery_prefers_the_default_executable_and_skips_path_shims(self):
        prefix = self.root / "env"
        scripts = prefix / "Scripts"
        scripts.mkdir(parents=True)
        (prefix / "pyvenv.cfg").write_text("version = 3.12.9")
        default = scripts / "python.exe"
        alias = scripts / "python3.exe"
        alias.touch()
        self.assertEqual(list(external._windows_interpreters(default)), [alias])
        default.touch()
        self.assertEqual(list(external._windows_interpreters(default)), [default])
        (self.root / "python3.12.exe").touch()
        self.assertEqual(list(external._windows_interpreters(self.root / "python.exe")), [])

    def test_isolated_probe_rejects_an_ignored_overlay_before_importing_torch(self):
        request = {"overlayPath": str(self.overlay)}
        result = subprocess.run(
            [sys.executable, "-I", str(Path(external.__file__).with_name("runtime_external_probe.py")), json.dumps(request)],
            env={**os.environ, "PYTHONPATH": str(self.overlay)}, timeout=20, capture_output=True, text=True, check=True,
        )
        response = json.loads(result.stdout.strip().removeprefix(external.PROBE_MARKER))
        self.assertEqual(response["error"], "EXTERNAL_RUNTIME_ISOLATED")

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

    def test_device_probe_timeout_distinguishes_initial_check_from_install_verification(self):
        for verifying, code in [(False, "EXTERNAL_RUNTIME_PROBE_TIMEOUT"), (True, "EXTERNAL_RUNTIME_VERIFY_TIMEOUT")]:
            with self.subTest(verifying=verifying), mock.patch.object(
                subprocess, "run", side_effect=subprocess.TimeoutExpired("device probe", 180)
            ) as run, self.assertRaises(external.ExternalRuntimeError) as caught:
                external._run_probe(self.python, {}, self.overlay, verifying=verifying)
            self.assertEqual(run.call_args.kwargs["timeout"], 180)
            self.assertEqual(caught.exception.code, code)

    def test_core_update_requests_the_displayed_release_and_preserves_registration_on_resolution_failure(self):
        self.python = Path(sys.executable)
        previous = self.register()
        self.activate()
        active = self.active_file.read_bytes()
        output = io.StringIO()
        probe = {"pythonVersion": "3.12", "torchBackend": "cpu", "torchVersion": "2.7.1",
                 "pipAvailable": True, "packageVersions": {}}
        reason = "OSError: [Errno 28] No space left on device"
        with (
            mock.patch.object(external, "_inspect", return_value=({}, probe, "")),
            mock.patch.object(external, "_index_arguments", return_value=[]),
            mock.patch.object(subprocess, "Popen", return_value=mock.Mock(stdout=io.StringIO(reason), wait=lambda: 1, returncode=1)) as pip,
            redirect_stdout(output),
        ):
            status = external._install_external_runtime({"pythonPath": str(self.python), "targetPymssVersion": "2.6.0"})
        self.assertNotEqual(status, 0)
        pip.assert_called_once()
        self.assertIn("pymss[proxy]==2.6.0", pip.call_args.args[0])
        failure = events(output)[-1]["payload"]
        self.assertEqual(failure["code"], "RUNTIME_CORE_RESOLVE_FAILED")
        self.assertIn(reason, Path(failure["logPath"]).read_text(encoding="utf-8"))
        self.assertEqual(self.active_file.read_bytes(), active)
        self.assertEqual(json.loads(external.registration_path(self.envs).read_text(encoding="utf-8")), previous)

    def test_external_update_respects_the_runtime_minimum_and_stable_channel(self):
        probe = {"pythonVersion": "3.12", "torchBackend": "cpu", "torchVersion": "2.7.1",
                 "pipAvailable": True, "packageVersions": {}}
        manifest = worker_bootstrap._manifest()
        for minimum, version, expected_code in (
            ("2.4.0", "2.4.0", "RUNTIME_CORE_VERSION_INCOMPATIBLE"),
            ("2.6.0", "2.5.1", "RUNTIME_CORE_VERSION_INCOMPATIBLE"),
            ("2.4.0", "2.7.0rc1", "RUNTIME_UPDATE_PLAN_STALE"),
        ):
            manifest["common"]["pymss"] = f"pymss[proxy]>={minimum}"
            output = io.StringIO()
            with (
                self.subTest(version=version),
                mock.patch.object(worker_bootstrap, "_manifest", return_value=manifest),
                mock.patch.object(external, "_inspect", return_value=({}, probe, "")),
                mock.patch.object(subprocess, "Popen") as pip,
                redirect_stdout(output),
            ):
                status = external._install_external_runtime({
                    "pythonPath": sys.executable, "targetPymssVersion": version, "channel": "stable",
                })
                self.assertNotEqual(status, 0)
                pip.assert_not_called()
                self.assertEqual(events(output)[-1]["payload"]["code"], expected_code)

    def test_install_verification_timeout_keeps_previous_registration_and_omits_script(self):
        previous = self.register()
        self.activate()
        active = self.active_file.read_bytes()
        output = io.StringIO()
        probe = {"pythonVersion": "3.12", "torchBackend": "cpu", "torchVersion": "2.7.1",
                 "pipAvailable": True, "packageVersions": {}}

        def pip(command, **kwargs):
            if "--report" in command:
                Path(command[command.index("--report") + 1]).write_text("{}", encoding="utf-8")
            return mock.Mock(stdout=io.StringIO(), wait=lambda: 0)

        with (
            mock.patch.object(external, "_inspect", return_value=({}, probe, "")),
            mock.patch.object(external, "_index_arguments", return_value=[]),
            mock.patch.object(worker_bootstrap, "_resolved_overlay_requirements", return_value=["pymss"]),
            mock.patch.object(subprocess, "Popen", side_effect=pip),
            mock.patch.object(subprocess, "check_output", side_effect=subprocess.TimeoutExpired(
                ["python", "-c", "private probe script"], 180)),
            redirect_stdout(output),
        ):
            self.assertEqual(external._install_external_runtime({"pythonPath": sys.executable}), 1)
        failure = events(output)[-1]["payload"]
        self.assertEqual(failure["code"], "EXTERNAL_RUNTIME_VERIFY_TIMEOUT")
        log = Path(failure["logPath"]).read_text(encoding="utf-8")
        self.assertIn("180", log)
        self.assertNotIn("private probe script", log + output.getvalue())
        self.assertEqual(self.active_file.read_bytes(), active)
        self.assertEqual(json.loads(external.registration_path(self.envs).read_text(encoding="utf-8")), previous)
        self.assertTrue(self.overlay.is_dir())
        self.assertFalse(list(external.overlay_root(self.envs).glob(".*.staging")))

    def install_verified_candidate(self):
        probe = {"pythonVersion": "3.12", "torchBackend": "cpu", "torchVersion": "2.7.1",
                 "pipAvailable": True, "packageVersions": {}, "pymssGraphAvailable": True, "pymssVersion": "2.6.0"}
        output = io.StringIO()

        def pip(command, **kwargs):
            if "--report" in command:
                Path(command[command.index("--report") + 1]).write_text("{}", encoding="utf-8")
            return mock.Mock(stdout=io.StringIO(), wait=lambda: 0)

        with (
            mock.patch.object(external, "_inspect", return_value=({}, probe, "")),
            mock.patch.object(external, "_index_arguments", return_value=[]),
            mock.patch.object(external, "_run_probe", return_value={}),
            mock.patch.object(worker_bootstrap, "_resolved_overlay_requirements", return_value=["pymss"]),
            mock.patch.object(worker_bootstrap, "_probe_python_runtime", return_value=probe),
            mock.patch.object(worker_bootstrap, "_manifest_versions_are_satisfied", return_value=(True, [])),
            mock.patch.object(worker_bootstrap, "_verify_runtime_audio"),
            mock.patch.object(subprocess, "Popen", side_effect=pip),
            redirect_stdout(output),
        ):
            status = external.cmd_install_external_runtime({"pythonPath": sys.executable})
        return status, events(output)[-1]

    def test_failed_switch_restores_external_registration_and_active_overlay(self):
        registration = external.registration_path(self.envs)
        for interpreter in (self.python, Path(sys.executable)):
            with self.subTest(interpreter=interpreter):
                self.register(pythonPath=str(interpreter))
                self.activate(interpreter)
                previous = registration.read_bytes()
                pointer = self.active_file.read_bytes()
                with mock.patch.object(worker_bootstrap, "_write_runtime_state", side_effect=PermissionError("pointer busy")):
                    status, event = self.install_verified_candidate()
                self.assertEqual(status, 1)
                self.assertIn("pointer busy", event["payload"]["message"])
                self.assertEqual(registration.read_bytes(), previous)
                self.assertEqual(self.active_file.read_bytes(), pointer)
                self.assertEqual(worker_bootstrap._read_runtime_state()["overlayPath"], str(self.overlay.resolve()))
                self.assertEqual(list(self.overlay.parent.parent.iterdir()), [self.overlay.parent])

    @unittest.skipUnless(os.name == "nt", "Windows read-only file replacement")
    def test_read_only_active_file_keeps_previous_external_interpreter(self):
        self.register()
        self.activate()
        self.active_file.chmod(0o444)
        self.addCleanup(self.active_file.chmod, 0o666)
        status, event = self.install_verified_candidate()
        self.assertEqual(status, 1)
        self.assertEqual(event["payload"]["code"], "EXTERNAL_RUNTIME_INSTALL_FAILED")
        self.assertEqual(worker_bootstrap._read_runtime_state()["pythonPath"], str(self.python))
        self.assertEqual(list(self.overlay.parent.parent.iterdir()), [self.overlay.parent])

    def test_first_registration_failure_leaves_no_registration_or_new_overlay(self):
        with mock.patch.object(worker_bootstrap, "_write_runtime_state", side_effect=PermissionError("pointer busy")):
            status, _ = self.install_verified_candidate()
        self.assertEqual(status, 1)
        self.assertFalse(external.registration_path(self.envs).exists())
        self.assertFalse(self.active_file.exists())
        self.assertEqual(list(self.overlay.parent.parent.iterdir()), [self.overlay.parent])

    def test_registration_write_failure_keeps_the_old_environment_and_cleans_the_candidate(self):
        previous = self.register()
        self.activate()
        with mock.patch.object(worker_bootstrap, "_atomic_write_json", side_effect=PermissionError("registration busy")):
            status, event = self.install_verified_candidate()
        self.assertEqual(status, 1)
        self.assertIn("registration busy", event["payload"]["message"])
        self.assertEqual(external.read_registration(self.envs), previous)
        self.assertEqual(worker_bootstrap._read_runtime_state()["overlayPath"], str(self.overlay.resolve()))
        self.assertEqual(list(self.overlay.parent.parent.iterdir()), [self.overlay.parent])

    def test_failed_registration_restore_keeps_both_overlays_and_reports_both_errors(self):
        self.register()
        self.activate()
        with (
            mock.patch.object(worker_bootstrap, "_write_runtime_state", side_effect=PermissionError("pointer busy")),
            mock.patch.object(external, "_atomic_write_bytes", side_effect=PermissionError("restore denied")),
        ):
            status, event = self.install_verified_candidate()
        self.assertEqual(status, 1)
        self.assertIn("pointer busy", event["payload"]["message"])
        self.assertIn("restore denied", event["payload"]["message"])
        candidate = Path(external.read_registration(self.envs)["overlayPath"])
        self.assertNotEqual(candidate, self.overlay)
        self.assertTrue(candidate.is_dir())
        self.assertTrue(self.overlay.is_dir())

    def test_invalid_registration_can_be_replaced_or_restored_without_losing_its_contents(self):
        self.register()
        registration = external.registration_path(self.envs)
        registration.write_text('{"incomplete":', encoding="utf-8")
        with mock.patch.object(worker_bootstrap, "_write_runtime_state", side_effect=PermissionError("pointer busy")):
            status, _ = self.install_verified_candidate()
        self.assertEqual(status, 1)
        self.assertEqual(registration.read_text(encoding="utf-8"), '{"incomplete":')
        status, event = self.install_verified_candidate()
        self.assertEqual((status, event["type"]), (0, "external_runtime_installed"))
        registered = Path(external.read_registration(self.envs)["overlayPath"])
        self.assertTrue(registered.samefile(worker_bootstrap._read_runtime_state()["overlayPath"]))
        self.assertFalse(self.overlay.exists())

    def test_non_utf8_registration_is_restored_byte_for_byte_on_failure_and_can_be_replaced(self):
        self.register()
        registration = external.registration_path(self.envs)
        original = b'{"broken":"\xff"}\r\n'
        registration.write_bytes(original)
        self.assertIsNone(external.read_registration(self.envs))
        with mock.patch.object(worker_bootstrap, "_write_runtime_state", side_effect=PermissionError("pointer busy")):
            status, event = self.install_verified_candidate()
        self.assertEqual(status, 1)
        self.assertIn("pointer busy", event["payload"]["message"])
        self.assertEqual(registration.read_bytes(), original)
        self.assertEqual(self.install_verified_candidate()[0], 0)
        self.assertEqual(external.read_registration(self.envs)["pythonPath"], sys.executable)

    def test_reregistering_the_same_python_keeps_only_a_known_registration_date(self):
        for timestamp in (None, "2026-01-01T00:00:00Z"):
            with self.subTest(timestamp=timestamp):
                self.register(pythonPath=sys.executable, registeredAt=timestamp)
                self.assertEqual(self.install_verified_candidate()[0], 0)
                current = external.read_registration(self.envs)
                self.assertEqual(current["registeredAt"], timestamp or current["updatedAt"])

    def test_unreadable_previous_overlay_metadata_does_not_fail_a_committed_activation(self):
        self.register()
        self.activate()
        stat = Path.stat

        def deny_old_overlay(path, *args, **kwargs):
            if path == self.overlay.parent and worker_bootstrap._read_runtime_state()["pythonPath"] == sys.executable:
                raise PermissionError("previous overlay unavailable")
            return stat(path, *args, **kwargs)

        with mock.patch.object(Path, "stat", deny_old_overlay):
            status, event = self.install_verified_candidate()
        self.assertEqual((status, event["type"]), (0, "external_runtime_installed"))
        current = worker_bootstrap._read_runtime_state()
        self.assertEqual(current["pythonPath"], str(sys.executable))
        self.assertTrue(Path(current["overlayPath"]).samefile(external.read_registration(self.envs)["overlayPath"]))
        self.assertIn("previous overlay unavailable", Path(event["payload"]["logPath"]).read_text(encoding="utf-8"))

    def test_busy_previous_overlay_does_not_revert_the_new_registration(self):
        self.register()
        self.activate()
        with mock.patch.object(external.shutil, "rmtree", side_effect=PermissionError("previous overlay busy")):
            status, event = self.install_verified_candidate()
        self.assertEqual((status, event["type"]), (0, "external_runtime_installed"))
        current = worker_bootstrap._read_runtime_state()
        self.assertEqual(current["pythonPath"], str(sys.executable))
        self.assertTrue(Path(current["overlayPath"]).samefile(external.read_registration(self.envs)["overlayPath"]))
        self.assertIn("previous overlay busy", Path(event["payload"]["logPath"]).read_text(encoding="utf-8"))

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
        managed = self.envs / "cuda" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        managed.parent.mkdir(parents=True)
        managed.write_text("")
        managed.chmod(0o755)
        with self.assertRaises(external.ExternalRuntimeError) as raised:
            external._candidate_python(str(managed))
        self.assertEqual(raised.exception.code, "EXTERNAL_RUNTIME_MANAGED")
        with self.assertRaises(external.ExternalRuntimeError) as raised:
            external._candidate_python("relative/python")
        self.assertEqual(raised.exception.code, "EXTERNAL_RUNTIME_PYTHON_INVALID")

    def test_registered_windows_pythons_ignores_non_string_and_blank_registry_values(self):
        class FakeKey:
            def __init__(self, path):
                self.path = path
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        values = {
            r"bad-int\InstallPath": {"ExecutablePath": 123, "": ""},
            r"blank-exe\InstallPath": {"ExecutablePath": "   ", "": r"C:\Python312"},
            r"good-exe\InstallPath": {"ExecutablePath": r"C:\Python311\python.exe"},
        }
        tags = ["bad-int", "blank-exe", "good-exe"]

        class FakeWinreg:
            HKEY_CURRENT_USER = 1
            HKEY_LOCAL_MACHINE = 2
            @staticmethod
            def OpenKey(hive_or_key, subkey):
                if hive_or_key == 2:
                    raise OSError("missing")
                return FakeKey(subkey)
            @staticmethod
            def QueryInfoKey(key):
                return (len(tags), 0, 0)
            @staticmethod
            def EnumKey(key, index):
                return tags[index]
            @staticmethod
            def QueryValueEx(key, name):
                entry = values.get(key.path, {})
                if name not in entry:
                    raise FileNotFoundError(name)
                return (entry[name], 1)

        with mock.patch.dict(sys.modules, {"winreg": FakeWinreg}):
            found = list(external._registered_windows_pythons())
        self.assertEqual(found, [Path(r"C:\Python312") / "python.exe", Path(r"C:\Python311\python.exe")])


if __name__ == "__main__":
    unittest.main()
