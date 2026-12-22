"""Run a group of Playwright checks against a running Vite server (pnpm dev)."""

import argparse
from pathlib import Path
import subprocess
import sys

GROUPS = {
    "select": ("app_select_ui", "app_select_motion"),
    "accessibility": ("activity_accessibility", "control_accessibility", "workflow_accessibility"),
    "rocm": ("rocm_runtime_ui", "rocm_distribution_ui"),
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("group", choices=GROUPS)
    parser.add_argument("--base-url", default="http://127.0.0.1:1420")
    args = parser.parse_args()

    url_flag = "--url" if args.group == "rocm" else "--base-url"
    for name in GROUPS[args.group]:
        script = Path(__file__).with_name(f"{name}_smoke.py")
        print(f"Running {script.name}", flush=True)
        result = subprocess.run([sys.executable, script, url_flag, args.base_url.rstrip("/")])
        if result.returncode:
            return result.returncode
    return 0


if __name__ == "__main__":
    sys.exit(main())
