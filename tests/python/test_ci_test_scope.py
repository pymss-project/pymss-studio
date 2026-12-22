import importlib.util
import unittest
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scope = _load("ci-test-scope")
runner = _load("run-python-tests")


class CiTestScopeTests(unittest.TestCase):
    def test_worker_and_native_scopes_are_independent(self):
        self.assertEqual(scope.scope_for_path("python/worker_audio.py"), {"frontend", "python"})
        self.assertEqual(scope.scope_for_path("python/worker_runtime_external.py"), {"frontend", "python"})
        for path in ("python/worker_bootstrap.py", "python/worker_optional_packages.py", "python/worker_rocm_probe.py"):
            self.assertIn("runtime", scope.scope_for_path(path))
        worker = scope.scope_for_path("src-tauri/src/python/worker.rs")
        self.assertTrue({"rust", "linux", "macos", "cleanup"} <= worker)
        self.assertNotIn("native", worker)
        self.assertIn("native", scope.scope_for_path("src-tauri/src/commands/plugin_host.rs"))
        self.assertNotIn("cleanup", scope.scope_for_path("src-tauri/src/linux_update.rs"))
        self.assertIn("cleanup", scope.scope_for_path("python/worker_cancel.py"))

    def test_shared_rust_files_compile_on_both_unix_platforms(self):
        for file in ("storage.rs", "studio_paths.rs", "cli_access.rs", "terminal.rs",
                     "model_dir_migration.rs", "bin/pymss.rs", "commands/task_notification.rs"):
            checks = scope.scope_for_path("src-tauri/src/" + file)
            self.assertTrue({"rust", "linux", "macos"} <= checks, file)
            self.assertNotIn("native", checks)
        self.assertNotIn("macos", scope.scope_for_path("src-tauri/src/linux_update.rs"))
        self.assertNotIn("linux", scope.scope_for_path("src-tauri/src/macos_update.rs"))

    def test_posix_probe_cases_run_on_test_edits_and_full_checks(self):
        for name in ("external", "probe_reuse"):
            path = f"tests/python/test_runtime_{name}.py"
            checks = scope.selected_checks([path])
            self.assertEqual(checks["posix_tests"], path)
            self.assertEqual(checks["probe_only"], "true")
            self.assertIn(path, scope.selected_checks(None)["posix_tests"].split())
            self.assertIn(path, scope.selected_checks(["python/worker_bootstrap.py"])["posix_tests"].split())
        self.assertEqual(scope.selected_checks(["python/worker_runtime_external.py"])["posix_tests"],
                         "tests/python/test_runtime_external.py")
        self.assertIn("tests/python/test_runtime_probe_reuse.py",
                      scope.selected_checks(["tests/python/test_worker_bootstrap.py"])["posix_tests"].split())

    def test_posix_only_methods_follow_their_source_and_test_files(self):
        full = scope.selected_checks(None)["posix_cases"].split()
        for module in ("studio_cli", "worker_bootstrap", "worker_diagnostics"):
            path = f"tests/python/test_{module}.py"
            selected = scope.selected_checks([path])
            cases = selected["posix_cases"].split()
            self.assertEqual(len(cases), 1, module)
            self.assertTrue(cases[0].startswith(f"python.test_{module}."))
            self.assertIn(cases[0], full)
            self.assertIn(cases[0], scope.selected_checks([f"python/{module}.py"])["posix_cases"].split())
            self.assertNotIn(path, selected["posix_tests"].split())
        self.assertEqual(scope.selected_checks(["tests/python/test_runtime_external.py"])["posix_cases"], "")
        self.assertEqual(scope.selected_checks(["README.md"])["posix_cases"], "")

    def test_roundtrip_dependencies_do_not_select_the_python_suite(self):
        graph = "tests/litegraphRoundtrip.test.mjs"
        checks = scope.selected_checks([graph])
        self.assertEqual(checks["frontend_tests"], graph)
        self.assertEqual(checks["graph"], "true")
        self.assertEqual(checks["python"], "false")
        self.assertEqual(checks["posix_cases"], "")
        self.assertEqual(scope.selected_checks(["tests/updateStore.test.mjs"])["graph"], "false")
        other = "tests/python/test_runtime_external.py"
        mixed = scope.selected_checks([graph, other])
        self.assertEqual(mixed["python_tests"], other)
        self.assertEqual(mixed["probe_only"], "false")
        self.assertEqual(mixed["graph"], "true")
        self.assertEqual(scope.selected_checks([graph, "python/worker_audio.py"])["python"], "true")

    def test_test_only_edits_do_not_expand_to_the_posix_packaging_suite(self):
        for name in ("runtime_accelerator_pip", "runtime_artifacts", "rocm_runtime_packaging"):
            path = f"tests/python/test_{name}.py"
            checks = scope.selected_checks([path])
            self.assertEqual(checks["python_tests"], path)
            self.assertEqual(checks["posix_tests"], "")
        pip = "tests/python/test_runtime_core_pip.py"
        self.assertEqual(scope.selected_checks([pip])["posix_tests"], pip)
        self.assertEqual(scope.selected_checks([pip, "python/worker_audio.py"])["posix_tests"], pip)
        update = "tests/python/test_runtime_core_update.py"
        self.assertEqual(set(scope.selected_checks([update])["posix_tests"].split()),
                         {update, "tests/python/test_runtime_core_plan.py"})
        combined = scope.selected_checks([pip, "python/worker_bootstrap.py"])
        self.assertIn("tests/python/test_worker_optional_packages.py", combined["posix_tests"].split())
        self.assertEqual(scope.selected_checks(["README.md"])["posix_tests"], "")

    def test_test_only_changes_run_selected_files_and_dependent_fixtures(self):
        external = "tests/python/test_runtime_external.py"
        checks = scope.selected_checks([external, "README.md"])
        self.assertEqual(checks["python_tests"], external)
        self.assertEqual({key for key, value in checks.items() if value == "true"}, {"python", "probe_only"})
        self.assertEqual(scope.selected_checks([external, "src/App.vue"])["probe_only"], "false")
        self.assertEqual(scope.selected_checks([external, "python/worker.py"])["probe_only"], "false")
        checks = scope.selected_checks(["tests/python/test_worker_plugins.py"])
        self.assertIn("tests/python/test_plugin_python_profiles.py", checks["python_tests"].split())
        self.assertNotIn(external, checks["python_tests"].split())
        self.assertEqual(scope.selected_checks(["tests/updateStore.test.mjs"])["frontend_tests"],
                         "tests/updateStore.test.mjs")
        self.assertEqual(scope.selected_checks([external, "python/worker.py"])["python_tests"], "")
        self.assertEqual(scope.selected_checks(["tests/python/test_gone.py"])["python_tests"], "")
        self.assertEqual(scope.selected_checks(["tests/python/_bootstrap.py"])["python_tests"], "")

    def test_runtime_packaging_changes_cannot_skip_their_own_cases(self):
        for name in runner.PACKAGING_TESTS:
            module = name.split(".")[0]
            path = f"tests/python/{module}.py"
            checks = scope.selected_checks([path, "python/worker_audio.py"])
            self.assertEqual(checks["runtime"], "true", path)
            self.assertEqual(checks["python_tests"], "")

    def test_full_and_documentation_only_runs(self):
        for path in ("python/runtime-manifest.json", "src-tauri/src/main.rs", "pnpm-lock.yaml", "unknown"):
            self.assertEqual(scope.scope_for_path(path), scope.ALL)
        for event in ("workflow_dispatch", "schedule"):
            self.assertIsNone(scope.changed_files(event, "1" * 40))
        self.assertIsNone(scope.changed_files("push", "0" * 40))
        self.assertEqual({k for k, v in scope.selected_checks(None).items() if v == "true"}, scope.ALL)
        self.assertNotIn("true", scope.selected_checks(["README.md", ".github/release-notes/0.1.6.md"]).values())
        with mock.patch.object(scope.subprocess, "run", side_effect=OSError("unavailable")):
            self.assertIsNone(scope.changed_files("pull_request", "1" * 40))

    def test_windows_rust_job_checks_the_python_audio_helper_before_cargo(self):
        import yaml
        config = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
        steps = config["jobs"]["rust-tests"]["steps"]
        commands = "\n".join(step.get("run", "") for step in steps)
        check = "from pymss.plugins.kit import render_output"
        self.assertIn(check, commands)
        self.assertLess(commands.index("python/requirements-ci.txt"), commands.index(check))
        self.assertLess(commands.index(check), commands.index("cargo test"))

    def test_workflow_exposes_all_scopes_and_requires_selected_checks(self):
        import yaml
        config = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
        triggers = config.get("on", config.get(True))
        self.assertIn("schedule", triggers)
        self.assertTrue(triggers["workflow_call"]["inputs"]["full"]["default"])
        jobs = config["jobs"]
        self.assertEqual(set(jobs["scope"]["outputs"]), set(scope.selected_checks(None)))
        posix = jobs["runtime-safety"]
        self.assertIn("needs.scope.outputs.posix_tests", posix["if"])
        self.assertIn("needs.scope.outputs.posix_cases", posix["if"])
        case_step = next(step for step in posix["steps"] if "TEST_CASES" in step.get("env", {}))
        self.assertEqual(case_step["working-directory"], "tests")
        self.assertEqual(case_step["env"]["TEST_CASES"], "${{ needs.scope.outputs.posix_cases }}")
        self.assertEqual(posix["steps"][-1]["env"]["TEST_FILES"], "${{ needs.scope.outputs.posix_tests }}")
        windows = {step.get("name") or step.get("uses"): step for step in jobs["windows-tests"]["steps"]}
        for key in ("actions/setup-python@v5", "Install Python test dependencies"):
            self.assertIn("needs.scope.outputs.graph", windows[key]["if"])
        self.assertEqual(windows["Run Python tests"]["if"], "needs.scope.outputs.python != 'false'")
        self.assertEqual(set(jobs["validate"]["needs"]), set(jobs) - {"validate"})
        self.assertIn("failure", jobs["validate"]["steps"][0]["if"])


class PythonTestRunnerTests(unittest.TestCase):
    def test_fast_and_packaging_partition_mixed_files_without_losing_tests(self):
        files = sorted({f"tests/python/{key.split('.')[0]}.py" for key in runner.PACKAGING_TESTS})

        def ids(mode):
            return {case.id() for case in runner.cases(runner.build_suite(files, mode=mode))}

        fast, packaging = ids("fast"), ids("packaging")
        self.assertFalse(fast & packaging)
        self.assertEqual(fast | packaging, ids("all"))
        for key in runner.PACKAGING_TESTS:
            self.assertTrue(any(name.startswith("python." + key) for name in packaging), key)
        for name in ("test_worker_optional_packages", "test_runtime_artifacts", "test_rocm_runtime_packaging"):
            self.assertTrue(any(item.startswith(f"python.{name}.") for item in fast), name)

    def test_import_errors_are_not_filtered_out(self):
        for mode in ("fast", "packaging"):
            suite = runner.build_suite(["tests/python/test_missing_module.py"], mode=mode)
            self.assertEqual(suite.countTestCases(), 1)
            self.assertIn("_FailedTest", next(runner.cases(suite)).id())
