from __future__ import annotations

import zipfile
import copy
import hashlib
import importlib.util
import json
import os
import plistlib
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASH_EXECUTABLE = shutil.which("bash")


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BUILD = load_script("build-macos-update")
METADATA = load_script("generate-update-metadata")
MANIFEST = json.loads((ROOT / "python/runtime-manifest.json").read_text(encoding="utf-8"))


class MacosUpdateReleaseTests(unittest.TestCase):
    def test_latest_runner_preserves_the_arm64_macos14_release_contract(self):
        workflow = (ROOT / ".github/workflows/release-macos.yml").read_text(encoding="utf-8")
        job_config = workflow.split("    steps:", 1)[0]
        self.assertIn("- os: macos-latest\n            arch: arm64", job_config)
        self.assertIn('MACOSX_DEPLOYMENT_TARGET: "14.0.0"', job_config)
        self.assertIn('if [ "$(uname -m)" != "arm64" ]', workflow)
        config = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
        self.assertEqual(config["bundle"]["macOS"]["minimumSystemVersion"], "14.0.0")

    @unittest.skipUnless(BASH_EXECUTABLE, "Bash is required for application verification checks")
    def test_installer_verifies_replacement_resources_and_installed_identity_separately(self):
        installer = (ROOT / "scripts/install-macos-update.sh").read_text(encoding="utf-8")
        functions = "validate_bundle_identity() {" + installer.split("validate_bundle_identity() {", 1)[1].split("replace_application() {", 1)[0]
        checks = installer.split('validate_bundle "$source"', 1)[1].split('/bin/kill -0 "$parent_pid"', 1)[0]
        checks = 'validate_bundle "$source"' + checks
        command = '''set -eu
source=$1
target=$2
checks=$3
identifier=studio.pymss.desktop
version=1.1.0
plist() {
    directory=$(dirname "$3")
    case "$2" in
        'Print :CFBundleIdentifier') cat "$directory/identifier" ;;
        'Print :CFBundleShortVersionString') cat "$directory/version" ;;
        *) return 1 ;;
    esac
}
verify_signature() {
    for bundle; do :; done
    printf '%s\\n' "$bundle" >> "$checks"
    [ "$(cat "$bundle/valid-signature")" = valid ]
}
'''
        command += (functions + checks).replace("/usr/libexec/PlistBuddy", "plist").replace("/usr/bin/codesign", "verify_signature")
        cases = [("invalid", "valid", "studio.pymss.desktop", True),
                 ("valid", "invalid", "studio.pymss.desktop", False),
                 ("invalid", "valid", "another.application", False)]
        for old_seal, new_seal, old_id, success in cases:
            with self.subTest(old_seal=old_seal, new_seal=new_seal, old_id=old_id), tempfile.TemporaryDirectory() as value:
                root = Path(value)
                source, target = root / "New app", root / "Installed app"
                for bundle, seal, identity in [(source, new_seal, "studio.pymss.desktop"), (target, old_seal, old_id)]:
                    (bundle / "Contents").mkdir(parents=True)
                    (bundle / "Contents/identifier").write_text(identity)
                    (bundle / "Contents/version").write_text("1.1.0")
                    (bundle / "valid-signature").write_text(seal)
                verification_log = root / "checks"
                result = subprocess.run(
                    [BASH_EXECUTABLE, "-c", command, "verification-test", source.as_posix(), target.as_posix(), verification_log.as_posix()],
                    capture_output=True, text=True, check=False,
                )
                self.assertEqual(result.returncode == 0, success, result.stderr)
                self.assertEqual(verification_log.read_text().splitlines(), [source.as_posix()])
                if new_seal == "invalid":
                    self.assertIn("Application code signature verification failed:", result.stderr)

    @unittest.skipUnless(BASH_EXECUTABLE, "Bash is required for application replacement checks")
    def test_authorized_exchange_preserves_install_and_recovery_state(self):
        installer = (ROOT / "scripts/install-macos-update.sh").read_text(encoding="utf-8")
        functions = installer[installer.index("replace_application() {"):installer.index("trap finish 0")]
        # Use fixture identities and inject faults only at the boundary of the atomic syscall.
        harness = r"""set -eu
target="$1/Installed app"
stage="$1/Stage"
staged="$stage/Pymss Studio.app"
control="$1/Control"
mode=$2
previous_identity=
replacement_identity=
phase=preparing
calls=0
application_identity() { cat "$1/identity"; }
exchange_applications() {
    calls=$((calls + 1))
    if [ "$calls:$mode" = 1:exchange-failed ] || [ "$calls:$mode" = 2:rollback-failed ]; then return 1; fi
    mv "$1" "$stage/fixture-swap"
    mv "$2" "$1"
    mv "$stage/fixture-swap" "$2"
    if [ "$calls:$mode" = 2:rollback-interrupted-after-swap ]; then return 1; fi
    if [ "$calls:$mode" = 1:interrupted ] || [ "$calls:$mode" = 2:signal-during-cleanup ]; then kill -TERM "$$"; fi
}
trap finish 0
trap 'exit 1' HUP INT TERM
replace_application || exit 1
phase=installed
case "$mode" in
    commit) phase=committed ;;
    abort) rollback || { phase=rollback-failed; exit 1; } ;;
    unexpected-target) printf other > "$target/identity"; exit 1 ;;
    *) exit 1 ;;
esac
"""
        for mode, installed, retained in [
            ("commit", "new", False), ("abort", "old", False),
            ("exchange-failed", "old", False), ("interrupted", "old", False),
            ("startup-failed", "old", False), ("signal-during-cleanup", "old", False),
            ("rollback-failed", "new", True), ("unexpected-target", "other", True),
            ("rollback-interrupted-after-swap", "old", False),
        ]:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as value:
                root = Path(value)
                stage = root / "Stage"
                target, staged = root / "Installed app", stage / "Pymss Studio.app"
                for bundle, identity in [(target, "old"), (staged, "new")]:
                    bundle.mkdir(parents=True)
                    (bundle / "identity").write_text(identity)
                control = root / "Control"
                (control / "private").mkdir(parents=True)
                (control / "outcome").write_text("observed")
                result = subprocess.run(
                    [BASH_EXECUTABLE, "-c", functions + harness, "transaction-test", root.as_posix(), mode],
                    capture_output=True, text=True, timeout=20,
                )
                self.assertEqual(result.returncode == 0, mode in ("commit", "abort"), result.stderr)
                self.assertEqual((target / "identity").read_text(), installed)
                self.assertEqual(stage.exists(), retained)
                if retained:
                    self.assertEqual((staged / "identity").read_text(), "old")
                    self.assertIn("Update recovery files retained", result.stderr)

    @unittest.skipUnless(BASH_EXECUTABLE, "Bash is required for application cleanup checks")
    def test_legacy_stage_cleanup_preserves_active_unknown_and_invalid_directories(self):
        installer = (ROOT / 'scripts/install-macos-update.sh').read_text(encoding='utf-8')
        function = 'cleanup_legacy_stages() {' + installer.split('cleanup_legacy_stages() {', 1)[1].split('\nfinish() {', 1)[0]
        with tempfile.TemporaryDirectory() as value:
            parent = Path(value)
            valid, active, unknown, invalid, ended, expired = [parent / ('.pymss-studio-update-' + name) for name in ['old123', 'active123', 'unknown123', 'invalid123', 'ended123', 'expired123']]
            for directory in [valid, active, unknown, invalid, ended, expired]:
                (directory / 'Pymss Studio.app').mkdir(parents=True)
                (directory / 'Pymss Studio.app/valid-signature').write_text('signed')
            (active / '.pymss-update-active').write_text(str(os.getpid()))
            (ended / '.pymss-update-active').write_text('2147483647')
            (unknown / 'user-file').write_text('keep')
            (invalid / 'Pymss Studio.app/valid-signature').unlink()
            setup = '''set -eu
parent=$1
stage=
parent_pid=0
/bin/sleep 30 &
active_pid=$!
trap 'kill "$active_pid" 2>/dev/null || :' EXIT
printf '%s' "$active_pid" > "$2/.pymss-update-active"
printf '%s' "$active_pid" > "$3/.pymss-update-active"
/usr/bin/touch -t 200001010000 "$3/.pymss-update-active"
validate_bundle() { [ -f "$1/valid-signature" ]; }
'''
            command = setup + function + '\ncleanup_legacy_stages\n'
            result = subprocess.run([BASH_EXECUTABLE, '-c', command, 'cleanup-test', parent.as_posix(), active.as_posix(), expired.as_posix()], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(valid.exists())
            self.assertFalse(ended.exists())
            self.assertFalse(expired.exists())
            self.assertTrue(active.exists())
            self.assertTrue((unknown / 'user-file').exists())
            self.assertTrue(invalid.exists())

    def test_macos_startup_failure_uses_the_existing_confirmation_and_rolls_back(self):
        installer = (ROOT / "scripts/install-macos-update.sh").read_text(encoding="utf-8")
        authorized = (ROOT / "src-tauri/src/macos_update/authorized.rs").read_text(encoding="utf-8")
        updater = (ROOT / "src-tauri/src/macos_update.rs").read_text(encoding="utf-8")
        confirmation = updater.split("pub fn confirm_startup(app: &AppHandle)", 1)[1].split("    fn start_replacement(", 1)[0]
        self.assertIn("authorized::report_ready(&token)?", confirmation)
        self.assertIn("startup::acknowledge(&directory, &request, std::process::id())?", confirmation)
        self.assertIn("installation.rollback()?", updater)
        self.assertIn('"abort"', authorized)
        self.assertIn("rollback || { phase=rollback-failed; exit 1; }", installer)
        self.assertIn('[ "$phase" != rollback-failed ]', installer)

    @unittest.skipUnless(BASH_EXECUTABLE, "Bash is required for the installer snapshot check")
    def test_authorized_snapshot_rejects_changed_bytes_and_ignores_later_source_changes(self):
        installer = (ROOT / "scripts/install-macos-update.sh").read_text(encoding="utf-8")
        snapshot = installer.split("# Hash and unpack a root-owned snapshot,", 1)[1]
        snapshot = snapshot[snapshot.index("/bin/cp"):snapshot.index('/bin/mkdir "$control/private/extracted"')]
        # Non-login Git Bash does not always include core_perl in PATH.
        if os.name == "nt":
            snapshot = snapshot.replace("/usr/bin/shasum -a 256", "/usr/bin/sha256sum")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "private").mkdir()
            archive = root / "update.app.tar.gz"
            archive.write_bytes(b"authenticated archive")
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            command = 'set -eu\ncontrol=$1\narchive=$2\nexpected_digest=$3\n' + snapshot

            def run_snapshot():
                return subprocess.run(
                    [BASH_EXECUTABLE, "-c", command, "snapshot-test", root.as_posix(), archive.as_posix(), digest],
                    capture_output=True, text=True, check=False,
                )

            result = run_snapshot()
            self.assertEqual(result.returncode, 0, f"bash: {BASH_EXECUTABLE}\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}")
            archive.write_bytes(b"changed after snapshot")
            self.assertEqual((root / "private/update.app.tar.gz").read_bytes(), b"authenticated archive")
            result = run_snapshot()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("archive changed before authorization", result.stderr)

    def make_bundle(self, root):
        app = root / "Pymss Studio.app"
        contents = app / "Contents"
        (contents / "MacOS").mkdir(parents=True)
        (contents / "MacOS/pymss-studio").write_bytes(b"executable")
        resources = contents / "Resources/python"
        resources.mkdir(parents=True)
        (resources / "runtime-manifest.json").write_text(json.dumps(MANIFEST), encoding="utf-8")
        with (contents / "Info.plist").open("wb") as target:
            plistlib.dump({
                "CFBundleIdentifier": "studio.pymss.desktop",
                "CFBundleShortVersionString": "1.2.3",
                "CFBundleExecutable": "pymss-studio",
            }, target)
        return app

    def test_archive_contains_final_bundle_and_runtime_contract(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            app = self.make_bundle(root)
            output = root / "release/update.app.tar.gz"
            result = BUILD.build_archive(app, output)
            with tarfile.open(output) as archive:
                executable = archive.extractfile("Pymss Studio.app/Contents/MacOS/pymss-studio")
                self.assertIsNotNone(executable)
                self.assertEqual(executable.read(), b"executable")
                self.assertFalse(any(entry.islnk() for entry in archive))
            self.assertEqual(result["version"], "1.2.3")
            self.assertEqual(result["pymss_runtime_contract"], BUILD.runtime_contract(MANIFEST))
            self.assertGreater(result["pymss_unpacked_size"], 0)

    @unittest.skipUnless(os.name == "posix", "POSIX symbolic links")
    def test_archive_preserves_internal_links_and_rejects_external_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            app = self.make_bundle(root)
            link = app / "Contents/MacOS/python"
            link.symlink_to("pymss-studio")
            output = root / "update.app.tar.gz"
            BUILD.build_archive(app, output)
            with tarfile.open(output) as archive:
                self.assertTrue(archive.getmember("Pymss Studio.app/Contents/MacOS/python").issym())
            link.unlink()
            link.symlink_to("/usr/bin/python3")
            with self.assertRaisesRegex(ValueError, "escapes"):
                BUILD.build_archive(app, output)

    def test_channels_are_independent_and_keep_windows_artifact_contract(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            windows = "Pymss-Studio-1.2.3-windows-x64-update.zip"
            macos = "Pymss-Studio-1.2.3-macos-arm64-update.app.tar.gz"
            for name in (windows, macos):
                (root / name).write_bytes(b"archive")
                (root / f"{name}.sig").write_text("signature", encoding="utf-8")
            with zipfile.ZipFile(root / windows, "w") as archive:
                archive.writestr("Pymss Studio.exe", b"app")
                archive.writestr("pymss.exe", b"cli")
            sidecar = {
                "version": "1.2.3", "pymss_unpacked_size": 100,
                "pymss_runtime_contract": BUILD.runtime_contract(MANIFEST),
            }
            (root / f"{macos}.json").write_text(json.dumps(sidecar), encoding="utf-8")
            names = METADATA.generate(root, {
                "RELEASE_TAG": "v1.2.3", "RELEASE_AUTO_UPDATE_SUPPORTED": "false",
                "RELEASE_MACOS_AUTO_UPDATE_SUPPORTED": "true",
            })
            self.assertEqual(len(names), 4)
            win = json.loads((root / "stable-v2-windows-x64-update.json").read_text())
            mac = json.loads((root / "stable-v1-macos-arm64-update.json").read_text())
            self.assertFalse(win["pymss_update_supported"])
            self.assertTrue(win["pymss_requires_manual_install"])
            self.assertEqual(set(win["platforms"]), {"windows-x86_64"})
            self.assertTrue(mac["pymss_update_supported"])
            self.assertEqual(set(mac["platforms"]), {"darwin-aarch64"})
            self.assertTrue(mac["platforms"]["darwin-aarch64"]["url"].endswith(macos))

    def test_macos_only_prerelease_does_not_publish_stable_channels(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            asset = "Pymss-Studio-1.2.3-macos-arm64-update.app.tar.gz"
            (root / asset).write_bytes(b"archive")
            (root / f"{asset}.sig").write_text("signature", encoding="utf-8")
            (root / f"{asset}.json").write_text(json.dumps({
                "version": "1.2.3", "pymss_unpacked_size": 100,
                "pymss_runtime_contract": BUILD.runtime_contract(MANIFEST),
            }), encoding="utf-8")
            names = METADATA.generate(root, {"RELEASE_TAG": "v1.2.3", "RELEASE_PRERELEASE": "true"})
            self.assertEqual(names, ["prerelease-v1-macos-arm64-update.json"])
            (root / f"{asset}.sig").unlink()
            with self.assertRaises(FileNotFoundError):
                METADATA.generate(root, {"RELEASE_TAG": "v1.2.3"})

    def test_runtime_contract_changes_only_when_base_dependencies_change(self):
        changed = copy.deepcopy(MANIFEST)
        changed["common"]["pymss"] = "pymss==99.0.0"
        changed["manifestVersion"] = "2099.1"
        self.assertEqual(BUILD.runtime_contract(changed), BUILD.runtime_contract(MANIFEST))
        changed["python"] = "3.13"
        self.assertNotEqual(BUILD.runtime_contract(changed), BUILD.runtime_contract(MANIFEST))


if __name__ == "__main__":
    unittest.main()
