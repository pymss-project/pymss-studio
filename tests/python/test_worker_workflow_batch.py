from __future__ import annotations

import copy
import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from . import _bootstrap  # noqa: F401
import worker_cancel
import worker_infer
import worker_workflows


class WorkflowBatchLifecycleTests(unittest.TestCase):
    def test_advanced_batches_keep_independent_graph_execution(self):
        payload = {"taskId": "advanced", "workflow": {"nodes": []}, "tasks": [
            {"taskId": "first"}, {"taskId": "second"},
        ]}
        with patch.object(worker_workflows, "_run_pymss", return_value={}) as run, \
             patch.object(worker_workflows, "_workflow_graph") as graph, \
             patch.object(worker_workflows, "emit"):
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)
        graph.assert_not_called()
        self.assertEqual(run.call_count, 2)
        self.assertTrue(all("separator_cache" not in call.kwargs for call in run.call_args_list))

    def test_cancellation_between_files_does_not_start_another_graph(self):
        payload = {"workflow": {"nodes": []}, "tasks": [{"taskId": "first"}, {"taskId": "second"}]}
        with patch.object(worker_workflows, "_run_pymss", return_value={}) as run,              patch.object(worker_workflows, "emit") as events,              patch.object(worker_workflows, "raise_if_cancelled", side_effect=[None, worker_cancel.TaskCancelled()]):
            with self.assertRaises(worker_cancel.TaskCancelled):
                worker_workflows.cmd_infer_workflow(payload)
        run.assert_called_once()
        self.assertEqual({call.kwargs["task_id"] for call in events.call_args_list}, {"first"})

    def test_declared_plugin_failure_is_checked_once_and_reported_for_each_task(self):
        payload = {"workflow": {"nodes": [{"type": "plugin-a"}]}, "tasks": [
            {"taskId": "first"}, {"taskId": "second"},
        ]}
        with patch("worker_nodes.validate_plugin_node_types", side_effect=RuntimeError("plugin unavailable")) as check,              patch.object(worker_workflows, "_run_pymss") as run,              patch.object(worker_workflows, "emit_error", return_value=1) as errors:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 1)
        check.assert_called_once()
        run.assert_not_called()
        self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["first", "second"])

    def test_unavailable_batch_runtime_reports_every_file(self):
        payload = {"taskId": "batch", "workflow": {"steps": []}, "tasks": [
            {"taskId": "first"}, {"taskId": "second"},
        ]}
        with patch.object(worker_workflows, "_workflow_graph", side_effect=RuntimeError("Update the runtime core")), \
             patch.object(worker_workflows, "emit_error", return_value=1) as errors:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 1)
        self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["first", "second"])

    def test_unavailable_advanced_batch_runtime_reports_friendly_error_for_every_file(self):
        payload = {
            "taskId": "advanced-old",
            "workflow": {"nodes": [{"id": 1, "type": "pymss_mss_separate"}]},
            "tasks": [{"taskId": "first"}, {"taskId": "second"}],
        }
        stub_pymss = types.ModuleType("pymss")
        with patch.dict(sys.modules, {
            "pymss": stub_pymss,
            "pymss.graph": None,
            "pymss.plugins": None,
            "pymss.plugins.manifest": None,
        }), patch.object(worker_workflows, "emit_error", return_value=1) as errors:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 1)
        self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["first", "second"])
        for call in errors.call_args_list:
            self.assertIn("Update the runtime core", call.args[1])


class NativeWorkflowBatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import numpy as np
            import pymss.graph as graph
            from pymss.audio_io import load_audio, save_audio
        except (ImportError, ModuleNotFoundError) as exc:
            raise unittest.SkipTest(f"Native pymss graph runtime is unavailable: {exc}") from exc
        cls.np, cls.graph = np, graph
        cls.load_audio, cls.save_audio = staticmethod(load_audio), staticmethod(save_audio)

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.inputs = [self.root / name for name in ("first.wav", "second.wav")]
        for path, amplitude in zip(self.inputs, (0.6, 0.2)):
            self.save_audio(str(path), self.np.full((128, 2), amplitude, dtype=self.np.float32),
                            44100, "wav", {"wav_bit_depth": "FLOAT"})
        self.created, self.processed, self.closed = [], [], []
        self.abort_first = None
        self.live, self.peak_live = 0, 0
        owner = self

        class Separator:
            def __init__(self, **kwargs):
                self.model_name = kwargs["model_name"]
                self.model_type = "mel_band_roformer"
                self.config = SimpleNamespace(audio={"sample_rate": 44100})
                self.logger = kwargs["logger"]
                self.progress_callback = None
                self.closed = False
                owner.created.append(self.model_name)
                owner.live += 1
                owner.peak_live = max(owner.peak_live, owner.live)

            def separate(self, audio, **_kwargs):
                owner.assertFalse(self.closed)
                owner.processed.append((self.model_name, float(audio.mean())))
                self.logger.info("Batch separator processing")
                self.progress_callback(1, 2, "Batch separator progress")
                if owner.abort_first is not None:
                    error, owner.abort_first = owner.abort_first, None
                    raise error
                return {"Vocals": audio * 0.5}

            def close(self):
                owner.assertFalse(self.closed)
                self.closed = True
                owner.closed.append(self.model_name)
                owner.live -= 1

        self.enterContext(patch.object(worker_workflows, "_workflow_separator_factory", side_effect=Separator))
        self.events = self.enterContext(patch.object(worker_workflows, "emit"))
        self.logs = self.enterContext(patch.object(worker_infer, "emit"))
        self.errors = self.enterContext(patch.object(worker_workflows, "emit_error", return_value=1))

    def payload(self, models=("model-a", "model-a")):
        steps = [{"id": f"step{index}", "model": model, "input": "input" if index == 0 else f"step{index - 1}.Vocals",
                  "stems": ["Vocals"], "save": {"Vocals": "Default"} if index == len(models) - 1 else {}}
                 for index, model in enumerate(models)]
        return {
            "taskId": "simple-batch", "workflow": {"version": 1, "steps": steps}, "workbench": True,
            "output": str(self.root / "scratch"), "outputLayout": "flat", "device": "cpu",
            "tasks": [{"taskId": f"simple-batch-{index}", "input": str(path), "inputs": {"input": str(path)},
                       "workbenchOutputs": {f"save:step{len(models) - 1}:Vocals": str(self.root / f"out-{index}")}}
                      for index, path in enumerate(self.inputs)],
        }

    def done(self):
        return {call.kwargs["task_id"]: call.args[1] for call in self.events.call_args_list if call.args[0] == "task_done"}

    def advanced_payload(self):
        payload = self.payload()
        payload.pop("workbench")
        payload["workflow"] = {
            "nodes": [
                {"id": 1, "type": "input_audio", "inputs": [], "outputs": [{"name": "audio", "type": "AUDIO"}]},
                {"id": 2, "type": "pymss_mss_separate", "widgets_values": ["model-a", "cpu", False, "modelscope", "0", False],
                 "inputs": [{"name": "audio", "link": 1}], "outputs": [{"name": "Vocals (Audio)", "type": "AUDIO"}]},
                {"id": 3, "type": "pymss_save_audio", "widgets_values": ["wav", "Default", "0", "FLOAT"],
                 "inputs": [{"name": "audio", "type": "AUDIO", "link": 2}]},
            ],
            "links": [[1, 1, 0, 2, 0, "AUDIO"], [2, 2, 0, 3, 0, "AUDIO"]],
        }
        return payload

    def test_graph_with_a_plugin_preserves_per_input_separator_lifetimes(self):
        payload = self.advanced_payload()
        payload["workflow"]["nodes"].append({"id": 4, "type": "plugin_filter"})
        registry = SimpleNamespace(nodes={
            node["type"]: SimpleNamespace(source="plugin:example" if node["id"] == 4 else "builtin")
            for node in payload["workflow"]["nodes"]
        })
        with patch("worker_nodes.validate_plugin_node_types"), patch("pymss.plugins.get_registry", return_value=registry),              patch.object(worker_workflows, "_run_pymss", return_value={}) as run:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)
        self.assertEqual(run.call_count, 2)
        self.assertTrue(all("separator_cache" not in call.kwargs for call in run.call_args_list))

    def test_flat_template_checks_each_published_name_only_once(self):
        import os

        payload = self.payload(("model-a",))
        payload.pop("workbench")
        payload["workflow"]["steps"][0]["output_names"] = {"Vocals": "%stem%"}
        payload["tasks"] = [{"taskId": f"file-{i}", "input": str(self.inputs[0])} for i in range(8)]
        with patch.object(worker_workflows.os, "link", wraps=os.link) as link:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0, self.errors.call_args_list)
        self.assertEqual(link.call_count, 8)
        self.assertEqual(Path(self.done()["file-7"]["files"][0]).name, "Vocals_8.wav")

    def test_advanced_batch_keeps_existing_files_and_each_tasks_audio(self):
        payload = self.advanced_payload()
        output = Path(payload["output"])
        output.mkdir()
        existing = output / "Vocals.wav"
        existing.write_bytes(b"prior result")
        self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0, self.errors.call_args_list)
        self.assertEqual(existing.read_bytes(), b"prior result")
        done = self.done()
        for index, amplitude in enumerate((0.3, 0.1)):
            result = done[f"simple-batch-{index}"]
            path = output.resolve() / f"Vocals_{index + 2}.wav"
            self.assertEqual(result["files"], [str(path)])
            self.assertEqual(result["outputs"][0]["stem"], "Vocals")
            self.assertEqual(result["outputs"][0]["path"], str(path))
            audio, _rate = self.load_audio(str(path), sr=None, mono=False)
            self.np.testing.assert_allclose(audio, amplitude, atol=1e-6)
        self.assertFalse(list(output.glob(".pymss-workflow-*")))

    def test_advanced_batch_prepares_plugins_and_separator_once_but_runs_each_graph(self):
        payload = self.advanced_payload()
        original = copy.deepcopy(payload["workflow"])
        with patch("worker_plugins.operation_runtime") as activate,              patch.object(self.graph, "load_comfy_graph", wraps=self.graph.load_comfy_graph) as load:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0, self.errors.call_args_list)
        self.assertEqual(activate.call_count, 1)
        self.assertEqual(load.call_count, 2)
        self.assertEqual(self.created, ["model-a"])
        self.assertEqual(self.closed, ["model-a"])
        self.assertEqual(len(self.processed), 2)
        self.assertEqual(payload["workflow"], original)
        self.assertEqual([c.kwargs["task_id"] for c in self.logs.call_args_list
                          if c.args[1]["message"] == "Batch separator processing"], ["simple-batch-0", "simple-batch-1"])

    def test_advanced_failure_preserves_the_next_input_and_releases_the_cache(self):
        self.abort_first = RuntimeError("Invalid waveform")
        self.assertEqual(worker_workflows.cmd_infer_workflow(self.advanced_payload()), 1)
        self.assertEqual(set(self.done()), {"simple-batch-1"})
        self.assertEqual([call.kwargs["task_id"] for call in self.errors.call_args_list], ["simple-batch-0"])
        self.assertEqual(self.closed, ["model-a"])
        self.assertEqual(self.live, 0)

    def test_simple_workflow_prepares_plugins_once_and_keeps_the_original_format(self):
        payload = self.payload(("model-a",))
        payload["workflow"]["defaults"] = {"output_format": "WAV"}
        with patch("worker_plugins.operation_runtime") as activate:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0, self.errors.call_args_list)
        activate.assert_called_once_with()
        self.assertEqual(payload["workflow"]["defaults"], {"output_format": "WAV"})

    def test_same_model_is_loaded_once_across_nodes_and_files(self):
        self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 0)
        self.assertEqual(self.created, ["model-a"])
        self.assertEqual(self.closed, ["model-a"])
        self.assertEqual(len(self.processed), 4)
        done = self.done()
        self.assertEqual(set(done), {"simple-batch-0", "simple-batch-1"})
        for index, amplitude in enumerate((0.15, 0.05)):
            outputs = done[f"simple-batch-{index}"]["outputs"]
            self.assertEqual(len(outputs), 1)
            self.assertEqual(outputs[0]["nodeId"], "save:step1:Vocals")
            self.assertEqual(Path(outputs[0]["path"]).parent, (self.root / f"out-{index}").resolve())
            audio, _rate = self.load_audio(outputs[0]["path"], sr=None, mono=False)
            self.np.testing.assert_allclose(audio, amplitude, atol=1e-6)
        progress = [call for call in self.events.call_args_list
                    if call.args[0] == "task_progress" and "Batch separator progress" in call.args[1]["message"]]
        self.assertEqual([(call.kwargs["task_id"], call.args[1]["nodeId"]) for call in progress], [
            ("simple-batch-0", "step:step0"), ("simple-batch-0", "step:step1"),
            ("simple-batch-1", "step:step0"), ("simple-batch-1", "step:step1"),
        ])
        log_calls = [call for call in self.logs.call_args_list if call.args[1]["message"] == "Batch separator processing"]
        self.assertEqual([(call.kwargs["task_id"], call.args[1]["nodeId"]) for call in log_calls],
                         [(call.kwargs["task_id"], call.args[1]["nodeId"]) for call in progress])
        self.assertFalse(list((self.root / "scratch").glob(".pymss-workflow-*")))

    def test_different_models_keep_the_native_single_model_memory_bound(self):
        self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload(("model-a", "model-b"))), 0)
        self.assertEqual(self.created, ["model-a", "model-b", "model-a", "model-b"])
        self.assertEqual(self.closed, self.created)
        self.assertEqual((self.live, self.peak_live), (0, 1))

    def test_failed_file_does_not_abort_the_rest_of_the_batch(self):
        self.abort_first = RuntimeError("Input could not be processed")
        self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 1)
        self.assertEqual(self.created, ["model-a"])
        self.assertEqual(self.closed, ["model-a"])
        self.assertEqual(set(self.done()), {"simple-batch-1"})
        self.assertEqual([call.kwargs["task_id"] for call in self.errors.call_args_list], ["simple-batch-0"])

    def test_interruption_closes_the_cache_and_does_not_start_the_next_file(self):
        self.abort_first = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            worker_workflows.cmd_infer_workflow(self.payload())
        self.assertEqual(self.closed, ["model-a"])
        self.assertEqual(len(self.processed), 1)
        self.assertEqual(self.done(), {})
        self.assertEqual(self.live, 0)


if __name__ == "__main__":
    unittest.main()
