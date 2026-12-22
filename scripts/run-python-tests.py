"""Run all Python tests, selected test files, or just the fast/offline-install cases."""

from __future__ import annotations

import argparse
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TESTS_DIR = ROOT / "tests"

# Match complete modules, classes or methods. Keep cheap checks in mixed files in the fast suite.
PACKAGING_TESTS = (
    "test_runtime_core_pip",
    "test_runtime_accelerator_pip",
    "test_worker_optional_packages.OfflineOptionalPackageTests",
    "test_runtime_artifacts.RuntimeArtifactTests.test_real_offline_pip_installs_only_selected_hashed_wheels",
    "test_rocm_runtime_packaging.OfflineRocmPackagingTests",
)


def is_packaging(test_id: str) -> bool:
    name = test_id.removeprefix("python.")
    return any(name == key or name.startswith(key + ".") for key in PACKAGING_TESTS)


def cases(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from cases(test)
        else:
            yield test


def build_suite(files: list[str], *, mode: str = "all") -> unittest.TestSuite:
    loader = unittest.TestLoader()
    if files or mode == "packaging":
        if str(TESTS_DIR) not in sys.path:
            sys.path.insert(0, str(TESTS_DIR))
        modules = [Path(file).stem for file in files] or sorted({key.split(".")[0] for key in PACKAGING_TESTS})
        suite = loader.loadTestsFromNames(["python." + module for module in modules])
    else:
        suite = loader.discover(str(TESTS_DIR / "python"), pattern="test_*.py", top_level_dir=str(TESTS_DIR))
    if mode == "all":
        return suite
    return unittest.TestSuite(
        test for test in cases(suite)
        if test.id().startswith("unittest.loader._FailedTest.") or is_packaging(test.id()) == (mode == "packaging")
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--skip-runtime-packaging", dest="mode", action="store_const", const="fast")
    group.add_argument("--only-runtime-packaging", dest="mode", action="store_const", const="packaging")
    parser.add_argument("files", nargs="*", help="test files such as tests/python/test_runtime_external.py")
    args = parser.parse_args()
    for file in args.files:
        path = Path(file).resolve()
        if path.parent != TESTS_DIR / "python" or not path.match("test_*.py") or not path.is_file():
            parser.error(f"Not a Python test file: {file}")
    suite = build_suite(args.files, mode=args.mode or "all")
    if not suite.countTestCases():
        parser.error("No tests selected")
    result = unittest.TextTestRunner(verbosity=1).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
