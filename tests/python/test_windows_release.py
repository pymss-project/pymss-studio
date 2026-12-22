from __future__ import annotations

from pathlib import Path
import zipfile
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[2]
VARIANTS = ("cuda", "cpu", "online", "rocm", "xpu")
SEVEN_ZIP = Path(r"C:\Program Files\7-Zip\7z.exe")


def _find_usable_powershell() -> str | None:
    candidates = [shutil.which("pwsh"), shutil.which("powershell")]
    for candidate in candidates:
        if not candidate:
            continue
        try:
            result = subprocess.run(
                [candidate, "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
                capture_output=True,
                text=True,
                timeout=5,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if result.returncode == 0:
            return candidate
    return None


class WindowsReleaseTests(unittest.TestCase):
    def setUp(self):
        self.windows = yaml.safe_load(
            (ROOT / ".github/workflows/release-windows.yml").read_text(encoding="utf-8")
        )["jobs"]

    def test_release_preflight_keeps_all_platforms_and_distributes_one_core_snapshot(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8"))
        triggers = workflow.get("on", workflow.get(True))
        self.assertEqual(set(triggers["workflow_dispatch"]["inputs"]),
                         {"version", "target", "release_type", "allow_auto_update"})
        self.assertNotIn("default", triggers["workflow_dispatch"]["inputs"]["version"])
        jobs = workflow["jobs"]
        preflight = jobs["preflight"]
        upload = next(step for step in preflight["steps"]
                      if step.get("uses", "").startswith("actions/upload-artifact@"))
        self.assertEqual(upload["with"]["path"], "python/runtime-manifest.json")
        self.assertEqual(upload["with"]["if-no-files-found"], "error")
        plan = next(step for step in preflight["steps"] if step.get("id") == "plan")
        self.assertEqual(plan["env"]["RELEASE_COMMIT_INPUT"], "${{ github.sha }}")
        for platform in ("windows", "macos", "linux"):
            with self.subTest(platform=platform):
                job = jobs[platform]
                self.assertEqual(job["needs"], "preflight")
                self.assertIn("needs.preflight.outputs.target == 'all'", job["if"])
                self.assertIn(f"needs.preflight.outputs.target == '{platform}'", job["if"])
                self.assertEqual(job["with"]["core_manifest_artifact"], upload["with"]["name"])
                child = yaml.safe_load((ROOT / ".github/workflows" / f"release-{platform}.yml").read_text(encoding="utf-8"))
                child_job = (child["jobs"]["windows-rocm-runtime-assets"] if platform == "windows"
                             else next(iter(child["jobs"].values())))
                download = next(i for i, step in enumerate(child_job["steps"])
                                if step.get("with", {}).get("name") == "${{ inputs.core_manifest_artifact }}")
                build = next(i for i, step in enumerate(child_job["steps"])
                             if any(marker in step.get("run", "") for marker in
                                    ("prepare-python-runtime", "runtime-artifacts.py', 'snapshot'")))
                self.assertLess(download, build)
        for variant in ("cpu", "cuda", "rocm", "xpu"):
            verify = next(step for step in self.windows[f"windows-{variant}-prepare"]["steps"]
                          if step.get("name", "").startswith("Verify prepared"))
            self.assertIn(f"runtime-envs/{variant}/Scripts/python.exe", verify["run"])
            self.assertIn("scripts/resolve-release-core.py python/runtime-manifest.json --verify", verify["run"])
        publisher = jobs["github-release"]
        self.assertEqual(jobs["full-ci"]["uses"], "./.github/workflows/ci.yml")
        self.assertTrue(jobs["full-ci"]["with"]["full"])
        self.assertIn("full-ci", publisher["needs"])
        self.assertIn("needs.full-ci.result == 'success'", publisher["if"])
        self.assertIn("preflight", publisher["needs"])
        self.assertIn("needs.preflight.outputs.publish == 'true'", publisher["if"])
        self.assertIn("needs.preflight.result == 'success'", publisher["if"])
        publish = next(step for step in publisher["steps"] if step.get("id") == "publish_release")
        self.assertEqual(publish["with"]["target_commitish"], "${{ github.sha }}")
        verify = next(step for step in publisher["steps"] if step.get("name") == "Verify release tag commit")
        self.assertIn('--verify-tag "$RELEASE_TAG" "$GITHUB_SHA"', verify["run"])
        self.assertLess(publisher["steps"].index(verify), publisher["steps"].index(publish))

    def test_rocm_candidate_uses_a_separate_prerelease_entry(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/release-rocm-preview.yml").read_text(encoding="utf-8"))
        job = workflow["jobs"]["release"]
        self.assertEqual(job["uses"], "./.github/workflows/release.yml")
        self.assertEqual(job["with"]["release_type"], "prerelease")
        self.assertEqual(job["with"]["target"], "windows")
        self.assertTrue(job["with"]["rocm_preview_candidate"])
        self.assertNotIn("allow_auto_update", job["with"])

    @unittest.skipUnless(shutil.which("bash"), "Bash is required for the release metadata check")
    def test_release_policy_reaches_application_update_metadata_for_every_platform(self):
        modules = {}
        for name, filename in (("plan", "resolve-release-plan.py"), ("metadata", "generate-update-metadata.py")):
            spec = importlib.util.spec_from_file_location(f"release_update_{name}", ROOT / "scripts" / filename)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            modules[name] = module
        manifest = json.loads((ROOT / "python/runtime-manifest.json").read_text(encoding="utf-8"))
        publisher = yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8"))["jobs"]["github-release"]
        prepare = next(step for step in publisher["steps"] if step.get("id") == "release_meta")["run"]
        for version, mode, automatic in (("0.1.0", "stable", True), ("0.1.0", "stable", False),
                                          ("0.1.0-rc.1", "prerelease", True)):
            with self.subTest(mode=mode, automatic=automatic), tempfile.TemporaryDirectory() as temporary:
                folder = Path(temporary)
                plan = modules["plan"].release_plan(manifest, version, release_type=mode,
                                                    allow_auto_update=automatic)
                environment = {}
                for name, template in publisher["env"].items():
                    if not name.startswith("RELEASE_"):
                        continue
                    output = re.fullmatch(r"\$\{\{ needs\.preflight\.outputs\.(\w+) \}\}", template)
                    self.assertIsNotNone(output, name)
                    value = plan[output[1]]
                    environment[name] = value if isinstance(value, str) else json.dumps(value)
                env_file, output_file = folder / "environment.txt", folder / "outputs.txt"
                result = subprocess.run([shutil.which("bash"), "-e", "-c", prepare],
                                        env={**os.environ, **environment, "GITHUB_ENV": env_file.as_posix(),
                                             "GITHUB_OUTPUT": output_file.as_posix()},
                                        capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                environment.update(line.split("=", 1) for line in env_file.read_text(encoding="utf-8").splitlines())
                for slug, suffix in (("windows-x64-update", "zip"), ("macos-arm64-update", "app.tar.gz"),
                                     ("linux-x64", "AppImage")):
                    asset = folder / f"Pymss-Studio-{version}-{slug}.{suffix}"
                    asset.write_bytes(b"archive")
                    asset.with_name(asset.name + ".sig").write_text("signature", encoding="utf-8")
                    if slug.startswith("windows"):
                        with zipfile.ZipFile(asset, "w") as archive:
                            archive.writestr("Pymss Studio.exe", b"app")
                            archive.writestr("pymss.exe", b"cli")
                    if slug.startswith("macos"):
                        asset.with_name(asset.name + ".json").write_text(json.dumps({
                            "version": version, "pymss_unpacked_size": 1,
                            "pymss_runtime_contract": {"schemaVersion": 1},
                        }), encoding="utf-8")
                files = modules["metadata"].generate(folder, environment)
                self.assertEqual(len(files), 3 if mode == "prerelease" else 6)
                for name in files:
                    metadata = json.loads((folder / name).read_text(encoding="utf-8"))
                    self.assertEqual(metadata["version"], version)
                    self.assertEqual(metadata["pymss_update_supported"], automatic)
                    self.assertEqual(metadata["pymss_requires_manual_install"], not automatic)
                    if "windows-x64" in name:
                        self.assertIn("-v2-", name)
                        self.assertIs(metadata["pymss_windows_cli_update"], True)
                    if mode == "prerelease":
                        self.assertEqual(metadata["channel"], "prerelease")

    def test_windows_updates_continue_on_v2_with_both_executables(self):
        spec = importlib.util.spec_from_file_location("update_metadata", ROOT / "scripts/generate-update-metadata.py")
        metadata = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(metadata)
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            archive_path = folder / "Pymss-Studio-1.2.3-windows-x64-update.zip"
            with zipfile.ZipFile(archive_path, "w") as archive:
                archive.writestr("Pymss Studio.exe", b"app")
                archive.writestr("pymss.exe", b"cli")
            archive_path.with_suffix(".zip.sig").write_text("signature", encoding="utf-8")
            files = metadata.generate(folder, {"RELEASE_TAG": "v1.2.3", "RELEASE_AUTO_UPDATE_SUPPORTED": "true"})
            self.assertEqual(files, ["stable-v2-windows-x64-update.json", "prerelease-v2-windows-x64-update.json"])
            for name in files:
                data = json.loads((folder / name).read_text(encoding="utf-8"))
                self.assertIs(data["pymss_windows_cli_update"], True)
                self.assertIs(data["pymss_update_supported"], True)

            # The two executables are bundled; an archive with only one of them is rejected.
            with zipfile.ZipFile(archive_path, "w") as archive:
                archive.writestr("Pymss Studio.exe", b"app")
            with self.assertRaisesRegex(ValueError, "pymss.exe"):
                metadata.generate(folder, {"RELEASE_TAG": "v1.2.3", "RELEASE_AUTO_UPDATE_SUPPORTED": "true"})

    @unittest.skipUnless(sys.platform == "win32" and shutil.which("pwsh") and SEVEN_ZIP.is_file(),
                         "Windows, PowerShell and 7-Zip are required to build the update archive")
    def test_online_update_archive_contains_cli_with_default_icon(self):
        spec = importlib.util.spec_from_file_location("stage_windows_cli", ROOT / "scripts/stage-windows-cli.py")
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)
        job = self.windows["windows-online-7z"]
        step = next(step for step in job["steps"] if step.get("name") == "Build Windows update archive")
        stage_name = "Pymss-Studio-1.2.3-windows-x64-online"
        source = step["run"].replace("${{ needs.windows-online-prepare.outputs.stage_name }}", stage_name)
        source = source.replace("${{ needs.windows-online-prepare.outputs.version }}", "1.2.3")
        with tempfile.TemporaryDirectory(prefix="pymss release ") as temporary:
            work = Path(temporary)
            stage = work / "release" / stage_name
            (stage / "python").mkdir(parents=True)
            (stage / "python/worker.py").write_bytes(b"worker")
            launcher = Path(sys.executable)
            gui = stage / "Pymss Studio.exe"
            shutil.copyfile(launcher, gui)
            self.assertTrue(cli.icon_resources(gui))
            cli.stage_cli(gui, stage)
            staged_cli = stage / "pymss.exe"
            self.assertFalse(cli.icon_resources(staged_cli))
            self.assertEqual(gui.read_bytes(), launcher.read_bytes())

            script = work / "build-update.ps1"
            script.write_text(source, encoding="utf-8")
            command = [shutil.which("pwsh"), "-NoProfile", "-NonInteractive", "-File", str(script)]
            result = subprocess.run(command, cwd=work, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            update = stage.parent / "Pymss-Studio-1.2.3-windows-x64-update.zip"
            with zipfile.ZipFile(update) as archive:
                self.assertEqual(archive.read("pymss.exe"), staged_cli.read_bytes())
                self.assertEqual(archive.read("Pymss Studio.exe"), gui.read_bytes())
                self.assertEqual(archive.read("python/worker.py"), b"worker")

            staged_cli.unlink()
            result = subprocess.run(command, cwd=work, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("The staged Windows CLI is missing", result.stderr)

    def test_every_package_downloads_the_same_tools_before_staging(self):
        producer = self.windows["windows-bundled-tools"]
        self.assertNotIn("needs", producer)
        upload = next(step for step in producer["steps"] if step.get("uses", "").startswith("actions/upload-artifact@"))
        self.assertEqual(upload["with"]["path"], "release/bin")
        self.assertEqual(upload["with"]["if-no-files-found"], "error")
        for variant in VARIANTS:
            with self.subTest(variant=variant):
                job = self.windows[f"windows-{variant}-prepare"]
                self.assertEqual(set(job["needs"]), {"windows-rocm-runtime-assets", "windows-bundled-tools"})
                downloads = [i for i, step in enumerate(job["steps"])
                             if step.get("uses", "").startswith("actions/download-artifact@")
                             and step.get("with", {}).get("name") == upload["with"]["name"]]
                self.assertEqual(len(downloads), 1)
                self.assertEqual(job["steps"][downloads[0]]["with"]["path"], "release/bin")
                stage = next(i for i, step in enumerate(job["steps"]) if 'Copy-Item "release/bin" "$stage/bin"' in step.get("run", ""))
                self.assertLess(downloads[0], stage)
                runs = "\n".join(step.get("run", "") for step in job["steps"])
                self.assertNotIn("ffmpeg-release-essentials.zip", runs)
                self.assertNotIn("releases/download/release-1.37.0", runs)
                self.assertNotIn("aka.ms/vs/17", runs)
                self.assertIn("scripts/verify-native-plugins.py", runs)
                self.assertIn('scripts/stage-windows-cli.py "src-tauri/target/release/pymss.exe" "$stage"', runs)
                for suffix in ("7z", "exe"):
                    self.assertEqual(self.windows[f"windows-{variant}-{suffix}"]["needs"], f"windows-{variant}-prepare")

    def test_windows_and_macos_release_jobs_have_bounded_timeouts(self):
        macos = yaml.safe_load(
            (ROOT / ".github/workflows/release-macos.yml").read_text(encoding="utf-8")
        )["jobs"]
        for name, job in {**self.windows, **macos}.items():
            with self.subTest(job=name):
                self.assertIsInstance(job.get("timeout-minutes"), int)
                self.assertGreater(job["timeout-minutes"], 0)
                self.assertLess(job["timeout-minutes"], 360)

    def test_tool_download_retries_fit_within_the_job_deadline(self):
        job = self.windows["windows-bundled-tools"]
        source = job["steps"][0]["run"]
        retries = int(re.search(r"--retry (\d+)", source)[1])
        seconds = int(re.search(r"--max-time (\d+)", source)[1])
        delay = int(re.search(r"--retry-delay (\d+)", source)[1])
        downloads = len(re.findall(r"^Get-BundledFile ", source, re.M))
        self.assertEqual(downloads, 3)
        budget = downloads * ((retries + 1) * seconds + retries * delay)
        self.assertLess(budget + 5 * 60, job["timeout-minutes"] * 60)

    def test_bundled_tools_use_pinned_urls_and_checksums(self):
        source = self.windows["windows-bundled-tools"]["steps"][0]["run"]
        expected = {
            "https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip":
                "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
            "https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip":
                "67D015301EEF0B612191212D564C5BB0A14B5B9C4796B76454276A4D28D9B288",
            "https://download.visualstudio.microsoft.com/download/pr/78d061c5-9ef3-42ab-98ed-3309d1095dc4/9C02C9ED120F671B900E6B9471D890E3B2414117A7E53F4AE2E855466FA2B7C9/VC_redist.x64.exe":
                "9C02C9ED120F671B900E6B9471D890E3B2414117A7E53F4AE2E855466FA2B7C9",
        }
        for uri, digest in expected.items():
            with self.subTest(uri=uri):
                self.assertRegex(source, rf'Get-BundledFile "{re.escape(uri)}".*"{digest}"')
        self.assertNotIn("ffmpeg-release-essentials.zip", source)
        self.assertNotIn("aka.ms/vs/17/release", source)

    def test_download_guard_rejects_failed_empty_or_mismatched_downloads(self):
        powershell = _find_usable_powershell()
        if not powershell:
            self.skipTest("No usable PowerShell executable for the bundled download guard")
        source = self.windows["windows-bundled-tools"]["steps"][0]["run"]
        harness = r'''
param([string]$Source, [string]$Mode)
$ErrorActionPreference = "Stop"
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
$download = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-BundledFile'
}, $true)
if (-not $download) { throw 'Download guard not found' }
Invoke-Expression $download.Extent.Text
function curl.exe {
    $destination = $args[[Array]::IndexOf($args, '--output') + 1]
    if ($Mode -eq 'failed') {
        [IO.File]::WriteAllText($destination, 'partial download')
        $global:LASTEXITCODE = 22
    } else {
        [IO.File]::WriteAllText($destination, $(if ($Mode -eq 'empty') { '' } elseif ($Mode -eq 'mismatch') { 'different bytes' } else { 'downloaded bytes' }))
        $global:LASTEXITCODE = 0
    }
}
# SHA-256 of UTF-8 'downloaded bytes'; only the network is mocked.
Get-BundledFile 'https://example.invalid/archive' (Join-Path $PSScriptRoot 'tool archive.zip') '7b13421e5997dd03f43e4cfbbb79dd42eddbe73112928f65cac1f64eca1f96f4'
'''
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            production = folder / "tools.ps1"
            production.write_text(source, encoding="utf-8")
            runner = folder / "guard.ps1"
            runner.write_text(harness, encoding="utf-8")
            for mode, expected in [("match", None), ("failed", "Bundled tool download failed"), ("empty", "Bundled tool download is empty"), ("mismatch", "Bundled tool checksum mismatch")]:
                with self.subTest(mode=mode):
                    result = subprocess.run(
                        [powershell, "-NoProfile", "-NonInteractive", "-File", str(runner), str(production), mode],
                        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20,
                    )
                    if expected is None:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual((folder / "tool archive.zip").read_text(), "downloaded bytes")
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(expected, result.stderr)
