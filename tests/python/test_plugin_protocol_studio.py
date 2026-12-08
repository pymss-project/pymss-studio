"""Studio-side plugin protocol tests: contributions surfaced to the UI host."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap
else:
    import _bootstrap as _worker_test_bootstrap

import worker_plugins as plugins


class ContributionTests(unittest.TestCase):
    def setUp(self):
        work = Path(__file__).resolve().parents[2] / ".tmp" / "plugin-protocol-tests"
        work.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=work)
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)
        self.environment = mock.patch.dict(os.environ, {
            "PYMSS_STUDIO_RUNTIME_ENVS_DIR": str(self.work / "runtimes"),
            "PYMSS_STUDIO_ACTIVE_RUNTIME_FILE": str(self.work / "active.json"),
            "PYMSS_PLUGINS_DIR": str(self.work / "manual"),
        })
        self.environment.start()
        self.addCleanup(self.environment.stop)
        (self.work / "active.json").write_text('{"backend":"cpu"}')
        self.root = plugins._root()

    def managed(self, name: str, *, views: str = "", graphs: str = "") -> Path:
        source = self.work / "sources" / name
        source.mkdir(parents=True)
        (source / "ui").mkdir()
        (source / "ui/index.html").write_text("<html>plugin view</html>")
        (source / "graphs").mkdir()
        (source / "graphs/chain.json").write_text("{}")
        toml = f"""[project]
name = "pymss-plugin-{name}"
version = "1.0.0"

[tool.pymss.plugin]
id = "author.{name}"
api_version = 2

[[tool.pymss.plugin.operations]]
id = "author.{name}.process"

[[tool.pymss.plugin.contributions.graphs]]
id = "chain"
file = "graphs/chain.json"
operation = "author.{name}.process"

[tool.pymss.studio]
sdk_version = 1
[[tool.pymss.studio.views]]
id = "editor"
title = "Editor"
entry = "ui/index.html"
placements = ["tool", "workspace"]
operation = "author.{name}.process"
permissions = ["operations", "files.pickAudio"]
"""
        (source / "pyproject.toml").write_text(toml)
        (source / "__init__.py").write_text(
            f"def setup(plugin):\n"
            f"    plugin.register_operation(id='author.{name}.process', title='P', inputs={{}},\n"
            f"        params={{'type':'object','properties':{{}}}}, outputs={{}}, run=lambda c,i,p: {{}})\n"
        )
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = plugins.cmd_manage_plugin({"action": "install", "target": str(source), "taskId": "plugin_protocol_test", "mirror": "pypi"})
        events = [json.loads(line) for line in output.getvalue().splitlines() if line]
        assert code == 0, events
        return source

    def test_studio_views_are_surfaced_from_the_studio_table(self):
        self.managed("chain")
        row = next(item for item in plugins._inventory(self.root)["installed"] if item["name"] == "author.chain")
        contributions = row["contributions"]
        self.assertEqual(list(contributions), ["views"])
        self.assertEqual(contributions["views"][0]["pluginId"], "author.chain")
        entry_path = contributions["views"][0]["entryPath"].replace("\\", "/")
        self.assertTrue(entry_path.endswith("ui/index.html"))
        self.assertEqual(contributions["views"][0]["placements"], ["tool", "workspace"])
        self.assertEqual(contributions["views"][0]["permissions"], ["operations", "files.pickAudio"])

    def test_view_entry_path_resolves_inside_the_plugin_directory(self):
        self.managed("chain")
        row = next(item for item in plugins._inventory(self.root)["installed"] if item["name"] == "author.chain")
        entry = Path(row["contributions"]["views"][0]["entryPath"])
        plugin_dir = self.root / "installed" / "author.chain"
        self.assertTrue(entry.is_file())
        self.assertTrue(plugin_dir in entry.parents)

    @staticmethod
    def tones_manifest(studio: str) -> str:
        return f"""[project]
name = "pymss-plugin-tones"
version = "1.0.0"

[tool.pymss.plugin]
id = "author.tones"
api_version = 2

[[tool.pymss.plugin.operations]]
id = "author.tones.gain"

[[tool.pymss.plugin.operations]]
id = "author.tones.fade"

[tool.pymss.studio]
category = "edit"
icon = "volume"
{studio}
"""

    def tones_row(self) -> dict:
        return next(item for item in plugins._inventory(self.root)["installed"] if item["name"] == "author.tones")

    def form_plugin(self, studio: str) -> dict:
        source = self.work / "sources" / "tones"
        source.mkdir(parents=True)
        (source / "pyproject.toml").write_text(self.tones_manifest(studio), encoding="utf-8")
        (source / "__init__.py").write_text(
            "def setup(plugin):\n"
            "    for name in ('gain', 'fade'):\n"
            "        plugin.register_operation(id=f'author.tones.{name}', title=name, inputs={},\n"
            "            params={'type': 'object', 'properties': {}}, outputs={}, run=lambda c, i, p: {})\n"
        )
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = plugins.cmd_manage_plugin({"action": "install", "target": str(source), "taskId": "plugin_form_test", "mirror": "pypi"})
        events = [json.loads(line) for line in output.getvalue().splitlines() if line]
        self.assertEqual(code, 0, events)
        return self.tones_row()

    def test_form_operations_add_a_native_tool_entry(self):
        row = self.form_plugin('form_operations = ["author.tones.fade", "author.tones.gain"]\n'
                               '[tool.pymss.studio.locales.en]\ntitle = "Tones"\n')
        self.assertIsNone(row["viewError"])
        revision = row["contributions"]["views"][0].pop("revision")
        self.assertTrue(revision)
        self.assertEqual(row["contributions"]["views"], [{
            "id": "form", "kind": "form", "title": "Tones", "placements": ["tool"],
            "operations": ["author.tones.fade", "author.tones.gain"],
            "pluginId": "author.tones", "category": "edit", "icon": "volume",
        }])
        self.assertEqual(plugins._primary_operation(self.root / "installed" / "author.tones"), "author.tones.fade")
        # Editing the manifest remounts an open form with the new declaration.
        project = self.root / "installed" / "author.tones" / "pyproject.toml"
        project.write_text(self.tones_manifest('form_operations = ["author.tones.gain"]\n'
                                               '[tool.pymss.studio.locales.en]\ntitle = "Tone tools"\n'), encoding="utf-8")
        os.utime(project, ns=(1, 1))
        view = self.tones_row()["contributions"]["views"][0]
        self.assertEqual(view["operations"], ["author.tones.gain"])
        self.assertNotEqual(view["revision"], revision)

    def test_page_views_are_marked_as_pages(self):
        self.managed("chain")
        row = next(item for item in plugins._inventory(self.root)["installed"] if item["name"] == "author.chain")
        self.assertEqual(row["contributions"]["views"][0]["kind"], "page")

    def test_invalid_form_operations_disable_views_without_failing_the_plugin(self):
        cases = [
            ('form_operations = []', "1 to 8"),
            ('form_operations = "author.tones.gain"', "1 to 8"),
            ('form_operations = [' + ", ".join(['"author.tones.gain"'] * 9) + ']', "1 to 8"),
            ('form_operations = ["author.tones.gain", "author.tones.gain"]', "Duplicate"),
            ('form_operations = ["author.tones.missing"]', "not declared"),
            ('sdk_version = 1\nform_operations = ["author.tones.gain"]\n'
             '[[tool.pymss.studio.views]]\nid = "form"\nentry = "pyproject.toml"', "reserved"),
        ]
        self.form_plugin('form_operations = ["author.tones.gain"]')
        project = self.root / "installed" / "author.tones" / "pyproject.toml"
        for studio, message in cases:
            with self.subTest(studio=studio):
                project.write_text(self.tones_manifest(studio), encoding="utf-8")
                row = self.tones_row()
                self.assertTrue(row["loaded"])
                self.assertEqual(row["contributions"], {})
                self.assertEqual(row["viewErrorKind"], "load")
                self.assertIn(message, row["viewError"])
                self.assertIsNone(plugins._primary_operation(project.parent))

    def test_field_locales_are_validated_and_bounded(self):
        long_text = "x" * 600
        row = self.form_plugin(f'''form_operations = ["author.tones.gain"]
[tool.pymss.studio.locales.zh-CN]
title = "音调"
operations = {{ "author.tones.gain" = "增益" }}
[tool.pymss.studio.locales.zh-CN.fields."author.tones.gain".params]
level = {{ title = "电平", description = "{long_text}", options = {{ low = "低", high = 3 }} }}
empty = {{ title = " " }}
broken = "电平"
[tool.pymss.studio.locales.zh-CN.fields."author.tones.gain".inputs]
audio = {{ title = "输入音频", options = {{ a = "b" }} }}
[tool.pymss.studio.locales.zh-CN.fields."author.tones.gain".notes]
level = {{ title = "Ignored" }}
''')
        locale = row["locales"]["zh-CN"]
        self.assertEqual(locale["operations"], {"author.tones.gain": "增益"})
        self.assertEqual(locale["fields"], {"author.tones.gain": {
            "params": {"level": {"title": "电平", "description": "x" * 500, "options": {"low": "低"}}},
            "inputs": {"audio": {"title": "输入音频"}},
        }})
        self.assertEqual(row["contributions"]["views"][0]["title"], "author.tones")

    def test_recorded_installations_offer_the_form_entry_before_preparation(self):
        entry = {
            "state": "enabled", "revision": 1, "version": "1.0.0", "content": None, "binding": None,
            "definition": {
                "description": "",
                "operations": [{"id": "author.tones.gain", "title": "Gain"}],
                "studio": {"category": "edit", "form_operations": ["author.tones.gain"]},
            },
        }
        row = plugins._unprepared_row(self.root, "author.tones", entry, [], plugins.runtime_profile())
        self.assertIsNone(row["viewError"])
        self.assertEqual(row["contributions"]["views"], [{
            "id": "form", "kind": "form", "title": "author.tones", "placements": ["tool"],
            "operations": ["author.tones.gain"], "category": "edit", "pluginId": "author.tones",
        }])
        # A page declared next to an invalid form is withheld as well, as after preparation.
        entry["definition"]["studio"].update({
            "sdk_version": 1, "form_operations": ["author.tones.fade"],
            "views": [{"id": "tool", "title": "Tones", "entry": "ui/index.html"}],
        })
        row = plugins._unprepared_row(self.root, "author.tones", entry, [], plugins.runtime_profile())
        self.assertEqual(row["contributions"]["views"], [])
        self.assertIn("not declared", row["viewError"])

    def test_manifestless_directory_plugin_has_no_contributions(self):
        manual = self.work / "manual/plain"
        manual.mkdir(parents=True)
        manual.joinpath("__init__.py").write_text("")
        rows = plugins._inventory(self.root)["installed"]
        manual_row = next(item for item in rows if item["name"] == "plain")
        self.assertFalse(manual_row["managed"])
        self.assertNotIn("contributions", manual_row)


if __name__ == "__main__":
    unittest.main()
