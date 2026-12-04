import base64
import hashlib
import contextlib
import importlib.util
from importlib import metadata
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import sysconfig
import tempfile
import types
import unittest
from unittest.mock import patch


class PrepareRuntimeProbeTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("bash"), "Runtime packaging requires Bash")
    def test_standalone_checksum_gates_extraction_and_preserves_old_runtime(self):
        root = Path(__file__).resolve().parents[2]
        content_hash = hashlib.sha256(b"fixture archive").hexdigest()
        for platform, target, tag, digest, expected, reaches_curl, reaches_tar in (
            ("darwin", "aarch64-apple-darwin", "20260602", "", "mismatch", True, False),
            ("linux", "x86_64-unknown-linux-gnu", "20260602", "", "mismatch", True, False),
            ("darwin", "aarch64-apple-darwin", "20260602", content_hash, "pinned", False, False),
            ("linux", "x86_64-unknown-linux-gnu", "fixture", "", "PBS_SHA256", False, False),
            ("darwin", "aarch64-apple-darwin", "fixture", content_hash.upper(), "", True, True),
        ):
            with self.subTest(platform=platform, tag=tag, digest=digest), tempfile.TemporaryDirectory() as d:
                repo = Path(d)
                (repo / "scripts").mkdir()
                for name in ("prepare-python-runtime.sh", "runtime-build-guard.sh"):
                    source = (root / "scripts" / name).read_text(encoding="utf-8")
                    (repo / "scripts" / name).write_text(source, encoding="utf-8", newline="\n")
                (repo / "python").mkdir()
                shutil.copyfile(root / "python/runtime-manifest.json", repo / "python/runtime-manifest.json")
                old = repo / "owned runtime"
                old.mkdir()
                (old / ".pymss-studio-runtime").write_bytes(b"pymss-studio-runtime-v1\n")
                (old / "sentinel").write_bytes(b"old runtime")
                hooks = repo / "fixture.sh"
                hooks.write_bytes(b'''curl() {
  printf '%s' "${!#}" > curl-url
  while [[ "$1" != -o ]]; do shift; done
  printf 'fixture archive' > "$2"
}
uname() { if [[ "$1" == -m ]]; then echo x86_64; else command uname "$@"; fi; }
tar() { echo called > tar-called; return 44; }
''')
                env = {**os.environ, "OSTYPE": platform, "BASH_ENV": hooks.as_posix(),
                       "RUNTIME_DIR": old.name, "PYTHON_BIN": Path(sys.executable).as_posix(),
                       "PBS_TAG": tag, "PBS_PYTHON_VERSION": "3.12.13"}
                env.pop("PBS_SHA256", None)
                if digest:
                    env["PBS_SHA256"] = digest
                result = subprocess.run([shutil.which("bash"), "scripts/prepare-python-runtime.sh", "minimal"],
                                        cwd=repo, env=env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(result.returncode, 0)  # Even a match stops at the tar fixture.
                self.assertIn(expected, result.stderr, result.stderr)
                self.assertEqual((repo / "curl-url").exists(), reaches_curl, result.stderr)
                if reaches_curl:
                    url = (repo / "curl-url").read_text()
                    self.assertTrue(url.endswith(f"/cpython-3.12.13%2B{tag}-{target}-install_only_stripped.tar.gz"), url)
                self.assertEqual((repo / "tar-called").exists(), reaches_tar, result.stderr)
                if reaches_tar:
                    self.assertEqual(result.returncode, 44)
                self.assertEqual((old / "sentinel").read_bytes(), b"old runtime")

    @unittest.skipUnless(shutil.which("robocopy"), "Windows robocopy is required")
    def test_windows_bootstrap_copy_does_not_inherit_host_runtime_state(self):
        script = (Path(__file__).resolve().parents[2] / "scripts/prepare-python-runtime.ps1").read_text(encoding="utf-8")
        commands = re.findall(r"^\s*robocopy \$pythonHome \$runtime (.*?) \| Out-Host", script, re.M)
        self.assertTrue(commands)
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            (source / "keep.py").write_text("value = 1\n", encoding="utf-8")
            states = ("pymss-runtime-state.json", "pymss-runtime-artifact-lock.json", "pymss-accelerator-state.json")
            for name in states:
                (source / name).write_text('{"backend":"cuda"}', encoding="utf-8")
            for index, arguments in enumerate(commands):
                destination = Path(directory) / str(index)
                result = subprocess.run([shutil.which("robocopy"), str(source), str(destination),
                    *arguments.split(), "/NFL", "/NDL", "/NJH", "/NJS"], capture_output=True)
                self.assertLess(result.returncode, 8, result.stderr)
                self.assertTrue((destination / "keep.py").is_file())
                for name in states:
                    self.assertFalse((destination / name).exists(), name)
                    self.assertEqual((source / name).read_text(encoding="utf-8"), '{"backend":"cuda"}')

    def test_macos_bundled_state_records_torch_and_rejects_an_absent_installation(self):
        script = (Path(__file__).resolve().parents[2] / "scripts/prepare-python-runtime.sh").read_text(encoding="utf-8")
        recorder = re.search(r'runtime_python - "\$RUNTIME_ENVS_DIR" .*? <<\'PY\'\n(.*?)\nPY', script, re.S)
        self.assertIsNotNone(recorder)
        for torch_installed in (True, False):
            with self.subTest(torch_installed=torch_installed), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                manifest = root / "manifest.json"
                manifest.write_text(json.dumps({"manifestVersion": "2026.10.2", "common": {"pymss": "pymss==2.1.8"}}), encoding="utf-8")

                def version(name):
                    if name == "torch" and not torch_installed:
                        raise metadata.PackageNotFoundError(name)
                    return {"pymss": "2.1.8", "torch": "2.7.1", "mlx": "0.32.4"}[name]

                with patch.object(sys, "argv", ["-", str(root), str(manifest)]), \
                        patch.object(metadata, "version", side_effect=version), \
                        patch.object(importlib.util, "find_spec", return_value=object()):
                    if not torch_installed:
                        with self.assertRaisesRegex(SystemExit, "torch"):
                            exec(compile(recorder.group(1), "bundled-state-recorder", "exec"), {})
                        self.assertFalse((root / "active-runtime.json").exists())
                        continue
                    exec(compile(recorder.group(1), "bundled-state-recorder", "exec"), {})
                state = json.loads((root / "active-runtime.json").read_text(encoding="utf-8"))
                self.assertEqual(state["torchVersion"], "2.7.1")
                self.assertEqual(state["packageVersions"]["torch"], "2.7.1")
                self.assertTrue(state["packages"]["torch"])

    def test_windows_backend_extras_omit_missing_and_blank_requirements(self):
        powershell = shutil.which("powershell.exe") or shutil.which("pwsh")
        if powershell is None:
            self.skipTest("PowerShell is required for Windows runtime preparation tests")
        script = (Path(__file__).resolve().parents[2] / "scripts/prepare-python-runtime.ps1").read_text(encoding="utf-8")
        helper = re.search(r"^function Get-ManifestBackendExtras \{\r?\n.*?^\}", script, re.M | re.S)
        self.assertIsNotNone(helper)
        invocation = helper.group(0) + '''
$ErrorActionPreference = "Stop"
$runtimeManifest = '{"backends":{"rocm":{},"cpu":{"extras":[]},"cuda":{"extras":[null,"","  ","onnxruntime>=1"]}}}' | ConvertFrom-Json
$result = @{}
foreach ($backend in @("rocm", "cpu", "cuda", "unknown")) {
    $result[$backend] = @(Get-ManifestBackendExtras $backend)
}
$result | ConvertTo-Json -Compress
'''
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "probe.ps1"
            path.write_text(invocation, encoding="utf-8-sig")
            result = subprocess.run([powershell, "-NoProfile", "-File", str(path)], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), {"rocm": [], "cpu": [], "cuda": ["onnxruntime>=1"], "unknown": []})

    def test_probe_template_executes_after_production_replacement(self):
        script = (Path(__file__).resolve().parents[2] / "scripts/prepare-python-runtime.ps1").read_text(
            encoding="utf-8",
        )
        match = re.search(
            r"\$probeScript = @'\r?\n(.*?)\r?\n'@"
            r"\.Replace\('%NAMES%', \$manifestPackageData\)"
            r"\.Replace\('%MAPPING%', \$manifestMappingData\)",
            script,
            re.S,
        )
        self.assertIsNotNone(match, "exercise the production PowerShell heredoc and replacement chain")
        template = match.group(1)
        self.assertIn("names = json.loads(base64.b64decode('%NAMES%'))", template)
        self.assertIn("mapping = json.loads(base64.b64decode('%MAPPING%'))", template)
        self.assertNotIn("json.loads(%NAMES%)", template)
        self.assertNotIn("json.loads(%MAPPING%)", template)
        rendered = template.replace("%NAMES%", base64.b64encode(b'["av", "pymss-core"]').decode()).replace(
            "%MAPPING%", base64.b64encode(b'{"pymss-core":"pymss_core"}').decode(),
        )
        fake_torch = types.SimpleNamespace(
            __version__="test",
            version=types.SimpleNamespace(hip=None, cuda=None),
            cuda=types.SimpleNamespace(is_available=lambda: False),
        )
        output = io.StringIO()
        with contextlib.redirect_stdout(output), patch.dict("sys.modules", {"torch": fake_torch}):
            exec(compile(rendered, "rendered-runtime-probe.py", "exec"), {})
        result = json.loads(output.getvalue())
        self.assertEqual(result["torchBackend"], "cpu")
        self.assertIn("pymss-core", result["packages"])

    def test_shell_runtime_python_sets_home_only_for_standalone_macos_python(self):
        bash = shutil.which("bash")
        if bash is None:
            self.skipTest("Bash is required for runtime preparation tests")
        script = (Path(__file__).resolve().parents[2] / "scripts/prepare-python-runtime.sh").read_text(encoding="utf-8")
        helper = re.search(r"^runtime_python\(\) \{\n.*?^\}", script, re.M | re.S)
        self.assertIsNotNone(helper)
        with tempfile.TemporaryDirectory(prefix="pymss-runtime-home-") as directory:
            interpreter = Path(directory) / "python stub.sh"
            interpreter.write_text('#!/usr/bin/env bash\nprintf "%s\\n" "${PYTHONHOME-unset}" "${PYTHONDONTWRITEBYTECODE-unset}" "$@"\n', encoding="utf-8")
            interpreter.chmod(0o755)
            for platform, expected_home in [("linux-gnu", "unset"), ("darwin23", "/standalone runtime")]:
                with self.subTest(platform=platform):
                    invocation = helper.group(0) + '\nPYTHONDONTWRITEBYTECODE=1 runtime_python "argument with spaces"\n'
                    result = subprocess.run(
                        [bash, "-c", invocation], capture_output=True, text=True, check=True,
                        env={**os.environ, "OSTYPE": platform, "RUNTIME_HOME": "/standalone runtime", "PY": interpreter.as_posix(), "PYTHONHOME": "/inherited home"},
                    )
                    self.assertEqual(result.stdout.splitlines(), [expected_home, "1", "argument with spaces"])

    def _run_shell_bootstrap_probe(self, *, missing_xmlrpc=False, broken_installer=False, final_prune=False):
        bash = shutil.which("bash")
        if bash is None:
            self.skipTest("Bash is required for runtime preparation tests")
        script = (Path(__file__).resolve().parents[2] / "scripts/prepare-python-runtime.sh").read_text(encoding="utf-8")
        helper = re.search(r"^verify_bootstrap_runtime\(\) \{\n.*?^\}", script, re.M | re.S)
        self.assertIsNotNone(helper, "execute only the verification helper, never the runtime rebuild script")
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pymss-bootstrap-probe-"))).resolve()
        library = root / "lib"
        library.mkdir()
        for name in ("requests", "socks"):
            (library / f"{name}.py").touch()
        pip = library / "pip"
        (pip / "_vendor").mkdir(parents=True)
        (pip / "__init__.py").touch()
        (pip / "_vendor/__init__.py").touch()
        packaging = importlib.util.find_spec("pip._vendor.packaging")
        self.assertIsNotNone(packaging)
        shutil.copytree(
            Path(packaging.origin).parent, pip / "_vendor/packaging",
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
        )
        if not missing_xmlrpc:
            shutil.copytree(
                Path(sysconfig.get_path("stdlib")) / "xmlrpc", library / "xmlrpc",
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
            )
        (pip / "__main__.py").write_text('''
import os, sys
if sys.argv[1:] == ['--version']:
    print('pip 26.2.1')
elif sys.argv[1:] == ['install', '--help']:
    if os.environ.get('PREPARE_TEST_BROKEN_INSTALLER') == '1':
        raise RuntimeError('installer command is unavailable')
    import xmlrpc.client
    print('Usage: pip install [options]')
else:
    raise SystemExit('Unexpected package installer arguments')
''', encoding="utf-8")
        runner = root / "isolated-runtime.py"
        runner.write_text('''
import json, os, runpy, sys
from importlib.machinery import PathFinder
from pathlib import Path
library = Path(sys.argv[1]).resolve()
arguments = sys.argv[2:]
sys.path.insert(0, str(library))
class FixturePackages:
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split('.')[0] not in {'requests', 'socks', 'pip', 'xmlrpc'}:
            return None
        spec = PathFinder.find_spec(fullname, path if path is not None else [str(library)])
        if spec is None or not Path(spec.origin).resolve().is_relative_to(library):
            raise ModuleNotFoundError('No module named ' + fullname)
        return spec
sys.meta_path.insert(0, FixturePackages())
try:
    if arguments == ['-']:
        exec(compile(sys.stdin.read(), '<bootstrap-probe>', 'exec'), {'__name__': '__main__'})
    elif arguments[:2] == ['-m', 'pip']:
        sys.argv = ['pip', *arguments[2:]]
        runpy.run_module('pip', run_name='__main__', alter_sys=True)
    else:
        raise SystemExit('Unexpected runtime invocation')
finally:
    module = sys.modules.get('xmlrpc.client')
    with open(os.environ['PREPARE_TEST_CALLS'], 'a', encoding='utf-8') as output:
        output.write(json.dumps({'arguments': arguments,
            'dontWriteBytecode': os.environ.get('PYTHONDONTWRITEBYTECODE'),
            'xmlrpcOrigin': getattr(module, '__file__', None)}) + '\\n')
''', encoding="utf-8")
        calls = root / "calls.jsonl"
        environment = {
            **os.environ, "PREPARE_TEST_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "0",
            "PREPARE_TEST_RUNNER": runner.as_posix(), "PREPARE_TEST_LIBRARY": library.as_posix(),
            "PREPARE_TEST_CALLS": str(calls),
            "PREPARE_TEST_BROKEN_INSTALLER": "1" if broken_installer else "0",
        }
        version = subprocess.run(
            [sys.executable, "-I", "-B", "-S", str(runner), str(library), "-m", "pip", "--version"],
            capture_output=True, text=True, env=environment,
        )
        wrapper = '''
runtime_python() {
  "$PREPARE_TEST_PYTHON" -I -B -S "$PREPARE_TEST_RUNNER" "$PREPARE_TEST_LIBRARY" "$@"
}
'''
        invocation = "\nverify_bootstrap_runtime\n"
        if final_prune:
            pruning = list(re.finditer(r"^bash [^\n]*prune-python-runtime\.sh[^\n]*\n", script, re.M))
            self.assertTrue(pruning)
            # Run only the final post-build tail. A faulty final pruning pass must
            # be detected even if bootstrap verification succeeded earlier.
            invocation = '''
RUNTIME_DIR="$PREPARE_TEST_LIBRARY"
bash() {
  rm -rf -- "$PREPARE_TEST_LIBRARY/xmlrpc"
}
''' + script[pruning[-1].start():]
        result = subprocess.run(
            [bash, "-c", "set -euo pipefail\n" + wrapper + helper.group(0) + invocation],
            capture_output=True, text=True, env=environment,
        )
        observations = [json.loads(line) for line in calls.read_text(encoding="utf-8").splitlines()]
        return version, result, observations, library

    def test_shell_bootstrap_probe_rejects_missing_xmlrpc_even_when_pip_version_works(self):
        version, result, _calls, _library = self._run_shell_bootstrap_probe(missing_xmlrpc=True)
        self.assertEqual(version.returncode, 0, version.stderr)
        self.assertNotEqual(result.returncode, 0, "a usable pip version cannot compensate for missing standard-library modules")
        self.assertIn("xmlrpc", result.stderr)

    def test_shell_bootstrap_probe_rejects_a_broken_install_command(self):
        version, result, _calls, _library = self._run_shell_bootstrap_probe(broken_installer=True)
        self.assertEqual(version.returncode, 0, version.stderr)
        self.assertNotEqual(result.returncode, 0, "probe the installer entry point rather than only pip --version")
        self.assertIn("installer command is unavailable", result.stderr)

    def test_shell_bootstrap_probe_accepts_complete_fixture_and_checks_the_installer(self):
        version, result, calls, library = self._run_shell_bootstrap_probe()
        self.assertEqual(version.returncode, 0, version.stderr)
        self.assertEqual(result.returncode, 0, result.stderr)
        installer = [call for call in calls if call["arguments"] == ["-m", "pip", "install", "--help"]]
        self.assertEqual(len(installer), 1, "successful validation must exercise pip install")
        self.assertEqual(installer[0]["dontWriteBytecode"], "1")
        imports = next(call for call in calls if call["arguments"] == ["-"])
        self.assertEqual(Path(imports["xmlrpcOrigin"]).resolve(), library / "xmlrpc/client.py")

    def test_shell_final_pruning_is_followed_by_bootstrap_validation(self):
        version, result, calls, _library = self._run_shell_bootstrap_probe(final_prune=True)
        self.assertEqual(version.returncode, 0, version.stderr)
        self.assertNotEqual(result.returncode, 0, "the final pruning pass must not invalidate an earlier bootstrap check")
        self.assertIn("xmlrpc", result.stderr)
        self.assertTrue(any(call["arguments"] == ["-"] for call in calls))


if __name__ == "__main__":
    unittest.main()
