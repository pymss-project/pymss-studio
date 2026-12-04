import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
GUARD = ROOT / "scripts/runtime-build-guard.sh"
MARKER = ".pymss-studio-runtime"
MARKER_BYTES = b"pymss-studio-runtime-v1\n"


@unittest.skipUnless(shutil.which("bash"), "Runtime packaging requires Bash")
class RuntimeBuildGuardTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory(prefix="pymss-runtime-guard-"))
        self.root = Path(temporary)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.home = self.root / "home"
        self.home.mkdir()

    def run_guard(self, target, *, remove=False):
        function = "runtime_build_remove_output" if remove else "runtime_build_prepare_output"
        return subprocess.run(
            [shutil.which("bash"), "-c", f'source "$1" && {function} "$2" "$3"', "guard",
             GUARD.as_posix(), target.as_posix() if isinstance(target, Path) else target, self.workspace.as_posix()],
            cwd=self.workspace, env={**os.environ, "HOME": self.home.as_posix()},
            capture_output=True, text=True, timeout=10,
        )

    def test_new_empty_and_owned_outputs(self):
        new = self.workspace / "custom output" / "runtime"
        result = self.run_guard("custom output/runtime")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(new.parent.is_dir())
        new.mkdir()
        self.assertEqual(self.run_guard(new).returncode, 0)
        self.assertTrue(new.is_dir(), "preflight must preserve even an empty directory")
        (new / MARKER).write_bytes(MARKER_BYTES)
        (new / "bootstrap-id").write_bytes(b"old runtime")
        result = self.run_guard(new, remove=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(new.exists())

    def test_prepare_does_not_remove_an_existing_lock(self):
        target = self.workspace / "runtime"
        lock = self.workspace / "runtime.pymss-build-lock"
        lock.mkdir()
        (lock / "pid").write_bytes(b"not this build")
        result = subprocess.run([shutil.which("bash"), (ROOT / "scripts/prepare-python-runtime.sh").as_posix()],
                                cwd=self.workspace, env={**os.environ, "RUNTIME_DIR": target.as_posix(),
                                "PYTHON_BIN": "false"}, capture_output=True, encoding="utf-8", errors="replace", timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("build lock", result.stderr)
        self.assertEqual((lock / "pid").read_bytes(), b"not this build")
        self.assertFalse(target.exists())

    def test_prepare_serializes_only_builds_of_the_same_output_until_install_exits(self):
        hooks = self.root / "hooks.sh"
        hooks.write_text('''build_python() {
  if [[ "$1" == -m && "$2" == venv ]]; then
    mkdir -p "$3/bin"
    cp "$FIXTURE_RUNTIME" "$3/bin/python" && chmod +x "$3/bin/python"
  else
    "$REAL_PYTHON" "$@"
  fi
}
''', encoding="utf-8", newline="\n")
        runtime = self.root / "runtime.sh"
        runtime.write_text('''#!/usr/bin/env bash
[[ "$*" == '-m ensurepip --upgrade' ]] || exit 99
printf 'installing' > "$BUILD_READY"
IFS= read -r -t 15 _
exit 43
''', encoding="utf-8", newline="\n")
        cmd = [shutil.which("bash"), (ROOT / "scripts/prepare-python-runtime.sh").as_posix(), "minimal"]
        target = self.workspace / "shared runtime"
        ready = self.root / "first-ready"
        env = {**os.environ, "OSTYPE": "fixture-venv", "PYTHON_BIN": "build_python",
               "BASH_ENV": hooks.as_posix(), "REAL_PYTHON": Path(sys.executable).as_posix(),
               "FIXTURE_RUNTIME": runtime.as_posix(), "BUILD_READY": ready.as_posix(),
               "RUNTIME_DIR": target.as_posix()}

        def attempt(output):
            return subprocess.run(cmd, cwd=self.workspace, env={**env, "RUNTIME_DIR": output,
                                  "BUILD_READY": (self.root / "other-ready").as_posix()},
                                  input="done\n", capture_output=True, encoding="utf-8", errors="replace", timeout=15)

        with subprocess.Popen(cmd, cwd=self.workspace, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, encoding="utf-8", errors="replace") as first:
            deadline = time.monotonic() + 10
            while not ready.exists() and first.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            if not ready.exists():
                self.fail(f"First build did not reach installation: {first.communicate(input='done', timeout=5)[1]}")
            busy = attempt("./shared runtime")
            self.assertNotEqual(busy.returncode, 0)
            self.assertIn("build lock", busy.stderr)
            self.assertFalse((self.root / "other-ready").exists())
            other = attempt("separate runtime")
            self.assertEqual(other.returncode, 43, other.stderr)
            self.assertIsNone(first.poll())
            first.communicate(input="done\n", timeout=5)
            self.assertEqual(first.returncode, 43)
        retry = attempt(target.as_posix())
        self.assertEqual(retry.returncode, 43, retry.stderr)

    def test_nonempty_output_requires_the_exact_marker(self):
        directory = self.root / "unowned"
        directory.mkdir()
        sentinel = directory / "keep.txt"
        sentinel.write_bytes(b"keep")
        for marker in (None, b"", MARKER_BYTES + b"\n"):
            with self.subTest(marker=marker):
                if marker is not None:
                    (directory / MARKER).write_bytes(marker)
                result = self.run_guard(directory, remove=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("RUNTIME_DIR", result.stderr)
                self.assertIn("empty directory", result.stderr)
                self.assertEqual(sentinel.read_bytes(), b"keep")

    def test_protected_directories_rejected_even_with_a_marker(self):
        # Preflight only: a failure must never delete our fixture or its ancestors.
        for path in (self.workspace, self.home, self.root):
            (path / MARKER).write_bytes(MARKER_BYTES)
        for target in ("", ".", "..", self.workspace, self.home, self.root):
            with self.subTest(target=target):
                self.assertNotEqual(self.run_guard(target).returncode, 0)
        self.assertTrue((self.workspace / MARKER).is_file())

    def test_rejects_output_and_marker_symlinks(self):
        directory = self.root / "real"
        directory.mkdir()
        (directory / MARKER).write_bytes(MARKER_BYTES)
        link = self.root / "runtime-link"
        try:
            link.symlink_to(directory, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"Symlink unavailable: {error}")
        self.assertNotEqual(self.run_guard(link, remove=True).returncode, 0)
        self.assertTrue(link.is_symlink())
        unowned = self.root / "unowned"
        unowned.mkdir()
        (unowned / MARKER).symlink_to(directory / MARKER)
        self.assertNotEqual(self.run_guard(unowned, remove=True).returncode, 0)
        self.assertTrue((unowned / MARKER).is_symlink())
        self.assertEqual((directory / MARKER).read_bytes(), MARKER_BYTES)


class ReleaseOwnershipMarkerTests(unittest.TestCase):
    def test_platform_packages_do_not_ship_build_directory_authority(self):
        for platform, copy in (("linux", "cp -a"), ("macos", "cp -R")):
            with self.subTest(platform=platform):
                source = (ROOT / f".github/workflows/release-{platform}.yml").read_text(encoding="utf-8")
                stage = source.index(f"{copy} python-runtime src-tauri/resources/python-runtime")
                self.assertIn(f"rm -f src-tauri/resources/python-runtime/{MARKER}", source[stage:])


if __name__ == "__main__":
    unittest.main()
