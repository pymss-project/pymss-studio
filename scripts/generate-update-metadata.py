"""Generate platform-specific managed update channels from signed release assets."""

from __future__ import annotations

import json
import os
import re
import zipfile
from datetime import datetime, timezone
from pathlib import Path

# The CLI launcher resolves Studio's active runtime, so both executables are always updated together.
WINDOWS_BUNDLED_EXECUTABLES = frozenset({"Pymss Studio.exe", "pymss.exe"})


NOTES_DIRECTORY = Path(__file__).resolve().parents[1] / ".github/release-notes"


def release_section(summary: str, heading: str = "## 主要变化 / Highlights") -> dict[str, list[str]]:
    """Read a section shown before updating: each Chinese item is followed by its indented English text."""
    section = re.sub(r"<!--.*?-->", "", summary, flags=re.DOTALL)
    section = section.partition(heading)[2].split("\n## ", 1)[0]
    items: dict[str, list[str]] = {"zh-CN": [], "en": []}
    for item in re.split(r"^- ", section, flags=re.MULTILINE)[1:]:
        chinese, _, english = item.replace("`", "").strip().partition("\n")
        items["zh-CN"].append(chinese.strip())
        items["en"].append(" ".join(english.split()) or chinese.strip())
    return items if items["zh-CN"] else {}


def generate(artifacts: Path, environment: dict[str, str], notes_directory: Path = NOTES_DIRECTORY) -> list[str]:
    tag = environment["RELEASE_TAG"]
    version = tag.removeprefix("v")
    summary = notes_directory / f"{version}.md"
    text = summary.read_text(encoding="utf-8-sig") if summary.is_file() else ""
    highlights = release_section(text)
    upgrade_notes = release_section(text, "## 升级注意事项 / Upgrade notes")
    # Releases up to 0.1.5 show this plain text instead of the highlights for the interface language.
    notes = "\n\n".join("\n".join(f"- {item}" for item in items) for items in highlights.values())
    prerelease = environment.get("RELEASE_PRERELEASE", "false").lower() == "true"
    channels = ("prerelease",) if prerelease else ("stable", "prerelease")
    generated = []
    for slug, target, suffix, capability in (
        ("windows-x64", "windows-x86_64", "zip", "RELEASE_AUTO_UPDATE_SUPPORTED"),
        ("macos-arm64", "darwin-aarch64", "app.tar.gz", "RELEASE_MACOS_AUTO_UPDATE_SUPPORTED"),
        ("linux-x64", "linux-x86_64", "AppImage", "RELEASE_LINUX_AUTO_UPDATE_SUPPORTED"),
    ):
        asset = f"Pymss-Studio-{version}-{slug}{'' if slug == 'linux-x64' else '-update'}.{suffix}"
        if not (artifacts / asset).is_file():
            continue
        signature = (artifacts / f"{asset}.sig").read_text(encoding="utf-8").strip()
        if not signature:
            raise ValueError(f"Missing update signature: {asset}")
        supported = environment.get(capability, "false").lower() == "true"
        message = "" if supported else (
            environment.get("RELEASE_UPDATE_MESSAGE", "") if slug == "windows-x64" else ""
        ) or ("" if supported else "This release requires manual installation from its release page.")
        extra = {}
        if slug == "macos-arm64":
            sidecar = json.loads((artifacts / f"{asset}.json").read_text(encoding="utf-8"))
            if sidecar.get("version") != version:
                raise ValueError("The macOS update bundle version does not match the release")
            size = sidecar.get("pymss_unpacked_size")
            if type(size) is not int or not 0 < size <= 16 * 1024**3 or not sidecar.get("pymss_runtime_contract"):
                raise ValueError("Invalid macOS update runtime metadata")
            extra = {key: sidecar[key] for key in ("pymss_unpacked_size", "pymss_runtime_contract")}
        generation = "v1"
        if slug == "windows-x64":
            # Windows clients from 0.1.2 on read v2. The v1 Windows channel stays on 0.1.2,
            # the last update older clients can apply, and is never written again.
            generation = "v2"
            with zipfile.ZipFile(artifacts / asset) as archive:
                missing = WINDOWS_BUNDLED_EXECUTABLES - set(archive.namelist())
            if missing:
                raise ValueError(f"The Windows update archive must contain {', '.join(sorted(missing))}")
            # Read only by 0.1.2 and 0.1.3, which ask installs without CLI uninstall support
            # to use the installer before downloading an update that contains pymss.exe.
            extra["pymss_windows_cli_update"] = True
        for channel in channels:
            data = {
                "version": version,
                "notes": notes or "See the GitHub release notes for details.",
                "pymss_release_notes": highlights,
                "pymss_upgrade_notes": upgrade_notes,
                "pub_date": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
                "prerelease": prerelease,
                "channel": channel,
                "pymss_update_supported": supported,
                "pymss_requires_manual_install": not supported,
                "pymss_update_message": message,
                "pymss_manual_install_url": f"https://github.com/pymss-project/pymss-studio/releases/tag/{tag}",
                "platforms": {
                    target: {
                        "signature": signature,
                        "url": f"https://github.com/pymss-project/pymss-studio/releases/download/{tag}/{asset}",
                    }
                },
                **extra,
            }
            name = f"{channel}-{generation}-{slug}-update.json"
            (artifacts / name).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            generated.append(name)
    if not generated:
        raise ValueError("No signed managed update archives were found")
    (artifacts / "managed-update-metadata.txt").write_text("\n".join(generated) + "\n", encoding="utf-8")
    return generated


if __name__ == "__main__":
    print("\n".join(generate(Path("artifacts"), dict(os.environ))))
