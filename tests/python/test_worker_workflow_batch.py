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

    def test_rocm_worker_abort_keeps_full_traceback_only_on_failed_task(self):
        import worker_protocol

        rocm_error = worker_workflows.RocmInferenceError("ROCM_CONTEXT_LOST", RuntimeError("HIP illegal memory access"))
        rocm_error.original_traceback = "Original HIP traceback\n  File hip_kernel.py, line 42"
        payload = {
            "taskId": "rocm-batch",
            "workflow": {"nodes": []},
            "tasks": [{"taskId": "t1"}, {"taskId": "t2"}, {"taskId": "t3"}, {"taskId": "t4"}],
        }

        worker_protocol.reset_request_reusable()
        with patch.object(
            worker_workflows,
            "_run_pymss",
            side_effect=[{"files": []}, worker_workflows.RocmWorkerAbort(rocm_error)],
        ) as run, \
             patch.object(worker_workflows, "rocm_worker_poisoned", return_value=True), \
             patch.object(worker_workflows, "emit"), \
             patch.object(worker_workflows, "emit_error", return_value=1) as errors:
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 1)

        self.assertEqual(run.call_count, 2)
        self.assertFalse(worker_protocol.is_request_reusable())
        self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["t2", "t3", "t4"])
        for call in errors.call_args_list:
            self.assertEqual(call.args[0], "ROCM_CONTEXT_LOST")
            self.assertEqual(call.args[1], "HIP illegal memory access")
            self.assertEqual(
                call.kwargs["extra"],
                {"workerRestartRequired": True, "outputPolicy": "preserve_completed"},
            )
        failed_detail = errors.call_args_list[0].args[2]
        self.assertIn("Original HIP traceback", failed_detail)
        self.assertIn("Traceback", failed_detail)
        for skipped_call in errors.call_args_list[1:]:
            skipped_detail = skipped_call.args[2]
            self.assertIn("Batch aborted", skipped_detail)
            self.assertIn("t2", skipped_detail)
            self.assertNotIn("Original HIP traceback", skipped_detail)
            self.assertNotIn("Traceback", skipped_detail)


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

    def test_gpu_vram_headroom_retains_multiple_models_across_workflow_batch(self):
        free_vram = [8 * 1024 ** 3]
        with patch.object(
            worker_workflows,
            "_gpu_vram_probe",
            return_value=(4, lambda: free_vram[0], lambda: None),
        ):
            payload = self.payload(("model-a", "model-b"))
            payload["device"] = "cuda"
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)
        self.assertEqual(self.created, ["model-a", "model-b"])
        self.assertEqual(self.closed, ["model-a", "model-b"])
        self.assertEqual((self.live, self.peak_live), (0, 2))

    def test_low_gpu_vram_evicts_oldest_model_before_loading_next(self):
        # First check (loading model-b while model-a is cached) sees only 1 GiB free -> evicts model-a first.
        free_readings = iter([1 * 1024 ** 3, 6 * 1024 ** 3, 1 * 1024 ** 3, 6 * 1024 ** 3, 1 * 1024 ** 3, 6 * 1024 ** 3])
        empties = []
        with patch.object(
            worker_workflows,
            "_gpu_vram_probe",
            return_value=(4, lambda: next(free_readings, 1 * 1024 ** 3), lambda: empties.append(1)),
        ):
            payload = self.payload(("model-a", "model-b"))
            payload["device"] = "cuda"
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)
        self.assertEqual(self.created, ["model-a", "model-b", "model-a", "model-b"])
        self.assertEqual((self.live, self.peak_live), (0, 1))
        self.assertTrue(empties)

    def test_oom_during_multi_model_workflow_shrinks_cache_and_retries(self):
        free_vram = [8 * 1024 ** 3]
        empties = []
        original_run = self.graph.run_dag
        oom_once = [True]

        def run_with_oom(*args, **kwargs):
            cache = kwargs.get("separator_cache")
            if oom_once[0]:
                # Simulate two cached models already loaded when a chunk forward pass hits OOM.
                cache.get(model_name="model-a", device="cpu", logger=kwargs["logger"])
                cache.get(model_name="model-b", device="cpu", logger=kwargs["logger"])
                oom_once[0] = False
                raise RuntimeError("CUDA out of memory")
            return original_run(*args, **kwargs)

        with patch.object(
            worker_workflows,
            "_gpu_vram_probe",
            return_value=(4, lambda: free_vram[0], lambda: empties.append(1)),
        ), patch.object(self.graph, "run_dag", side_effect=run_with_oom):
            payload = self.payload(("model-a",))
            payload["device"] = "cuda"
            payload["tasks"] = payload["tasks"][:1]
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)
        self.assertEqual(len(self.done()), 1)
        self.assertTrue(empties)
        self.assertEqual(self.live, 0)

    def test_persistent_workflow_cache_reuses_models_across_warm_requests(self):
        import os

        try:
            with patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}):
                first = self.payload(("model-a",))
                first["tasks"] = first["tasks"][:1]
                second = self.payload(("model-a",))
                second["tasks"] = second["tasks"][1:]
                self.assertEqual(worker_workflows.cmd_infer_workflow(first), 0)
                self.assertEqual(self.created, ["model-a"])
                self.assertEqual(self.live, 1)
                self.assertEqual(worker_workflows.cmd_infer_workflow(second), 0)
                self.assertEqual(self.created, ["model-a"])
                self.assertEqual(self.live, 1)
        finally:
            worker_workflows.release_cached_workflow_separators()
        self.assertEqual(self.closed, ["model-a"])
        self.assertEqual(self.live, 0)

    def test_gpu_vram_probe_targets_requested_device_id_and_handles_fallbacks(self):
        cuda_calls = []

        class FakeCuda:
            @staticmethod
            def is_available():
                return True

            @staticmethod
            def device_count():
                return 2

            @staticmethod
            def mem_get_info(*args):
                cuda_calls.append(args)
                return (8 * 1024 ** 3, 16 * 1024 ** 3)

            @staticmethod
            def empty_cache():
                pass

        fake_torch = types.SimpleNamespace(cuda=FakeCuda(), version=types.SimpleNamespace(hip=None))
        with patch.dict(sys.modules, {"torch": fake_torch}):
            max_entries, free_fn, _ = worker_workflows._gpu_vram_probe({"device": "cuda", "deviceIds": [1]})
            self.assertEqual(max_entries, 4)
            self.assertEqual(free_fn(), 8 * 1024 ** 3)
            self.assertEqual(cuda_calls[-1], (1,))

            _, free_oob, _ = worker_workflows._gpu_vram_probe({"device": "cuda", "deviceIds": [5]})
            self.assertEqual(free_oob(), 8 * 1024 ** 3)
            self.assertEqual(cuda_calls[-1], ())

            _, free_indexed, _ = worker_workflows._gpu_vram_probe({"device": "cuda:1"})
            self.assertEqual(free_indexed(), 8 * 1024 ** 3)
            self.assertEqual(cuda_calls[-1], (1,))

        xpu_calls = []

        class FakeXpu:
            @staticmethod
            def is_available():
                return True

            @staticmethod
            def device_count():
                return 2

            @staticmethod
            def mem_get_info():
                xpu_calls.append(())
                return (6 * 1024 ** 3, 8 * 1024 ** 3)

            @staticmethod
            def empty_cache():
                pass

        fake_xpu_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: False),
            xpu=FakeXpu(),
            version=types.SimpleNamespace(hip=None),
        )
        with patch.dict(sys.modules, {"torch": fake_xpu_torch}):
            _, free_xpu, _ = worker_workflows._gpu_vram_probe({"device": "xpu", "deviceIds": [1]})
            self.assertEqual(free_xpu(), 6 * 1024 ** 3)
            self.assertEqual(xpu_calls, [()])

    def test_batch_accelerator_error_disables_reuse_while_benign_error_stays_reusable(self):
        import os
        import worker_protocol

        class FakeAcceleratorError(RuntimeError):
            pass

        wrapped = ValueError("node failed")
        wrapped.__cause__ = FakeAcceleratorError("CUDA error: device-side assert triggered")

        try:
            with patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}):
                # Unrecoverable CUDA device error must abort remaining tasks immediately without running file 2,
                # and aborted tasks must receive an explicit abort reason rather than "NoneType: None".
                worker_protocol.reset_request_reusable()
                self.errors.reset_mock()
                self.processed.clear()
                self.abort_first = wrapped
                self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 1)
                self.assertFalse(worker_protocol.is_request_reusable())
                self.assertEqual(self.live, 0)
                self.assertEqual(self.done(), {})
                self.assertEqual(len(self.processed), 1)
                self.assertEqual(
                    [call.kwargs["task_id"] for call in self.errors.call_args_list],
                    ["simple-batch-0", "simple-batch-1"],
                )
                first_detail = self.errors.call_args_list[0].args[2]
                aborted_detail = self.errors.call_args_list[1].args[2]
                self.assertIn("Traceback", first_detail)
                self.assertNotIn("NoneType: None", aborted_detail)
                self.assertIn("Batch aborted", aborted_detail)
                self.assertIn("simple-batch-0", aborted_detail)

                # Non-OOM ROCm fatal error must also abort remaining tasks immediately
                # without duplicating original_traceback onto skipped tasks.
                worker_protocol.reset_request_reusable()
                self.errors.reset_mock()
                self.events.reset_mock()
                self.processed.clear()
                rocm_fatal = worker_workflows.RocmInferenceError("ROCM_CONTEXT_LOST", RuntimeError("HIP context lost"))
                rocm_fatal.original_traceback = "Original ROCm traceback\n  File rocm_op.py, line 18"
                self.abort_first = rocm_fatal
                self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 1)
                self.assertFalse(worker_protocol.is_request_reusable())
                self.assertEqual(self.done(), {})
                self.assertEqual(len(self.processed), 1)
                self.assertEqual(
                    [call.kwargs["task_id"] for call in self.errors.call_args_list],
                    ["simple-batch-0", "simple-batch-1"],
                )
                self.assertIn("Original ROCm traceback", self.errors.call_args_list[0].args[2])
                rocm_aborted_detail = self.errors.call_args_list[1].args[2]
                self.assertIn("Batch aborted", rocm_aborted_detail)
                self.assertNotIn("Original ROCm traceback", rocm_aborted_detail)
                self.assertNotIn("Traceback", rocm_aborted_detail)

                # All recoverable OOM variants on file 1 still let a smaller file 2 run, while retiring the worker.
                for oom_exc in (
                    RuntimeError("CUDA out of memory"),
                    RuntimeError("CUDA error: out of memory"),
                    RuntimeError("CUBLAS_STATUS_ALLOC_FAILED"),
                    RuntimeError("MPS backend out of memory"),
                    worker_workflows.RocmInferenceError("ROCM_OUT_OF_MEMORY", RuntimeError("HIP out of memory")),
                ):
                    with self.subTest(oom=str(oom_exc)):
                        worker_protocol.reset_request_reusable()
                        self.errors.reset_mock()
                        self.events.reset_mock()
                        self.processed.clear()
                        self.abort_first = oom_exc
                        self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 1)
                        self.assertFalse(worker_protocol.is_request_reusable())
                        self.assertEqual(self.live, 0)
                        self.assertEqual(set(self.done()), {"simple-batch-1"})
                        self.assertEqual(
                            [call.kwargs["task_id"] for call in self.errors.call_args_list],
                            ["simple-batch-0"],
                        )

                # Benign per-file failure continues the batch and keeps the warm worker reusable.
                worker_protocol.reset_request_reusable()
                self.errors.reset_mock()
                self.events.reset_mock()
                self.processed.clear()
                self.abort_first = RuntimeError("Failed to decode heavy_metal.wav")
                self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 1)
                self.assertTrue(worker_protocol.is_request_reusable())
                self.assertEqual(self.live, 1)
                self.assertEqual(set(self.done()), {"simple-batch-1"})
        finally:
            worker_workflows.release_cached_workflow_separators()

    def test_batch_outer_exception_skips_already_terminal_tasks(self):
        original_emit = self.events.side_effect
        started_calls = [0]

        def fail_second_start(event_type, payload, task_id=None, **kwargs):
            if event_type == "task_started":
                started_calls[0] += 1
                if started_calls[0] == 2:
                    raise RuntimeError("stdout broken")
            if callable(original_emit):
                return original_emit(event_type, payload, task_id=task_id, **kwargs)

        self.events.side_effect = fail_second_start
        self.assertEqual(worker_workflows.cmd_infer_workflow(self.payload()), 1)
        self.assertEqual(set(self.done()), {"simple-batch-0"})
        error_task_ids = [call.kwargs["task_id"] for call in self.errors.call_args_list]
        self.assertEqual(error_task_ids, ["simple-batch-1"])

    def test_single_workflow_exception_releases_persisted_cache(self):
        import os
        import worker_protocol

        try:
            with patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}):
                warm = self.payload(("model-a",))
                warm["tasks"] = warm["tasks"][:1]
                self.assertEqual(worker_workflows.cmd_infer_workflow(warm), 0)
                self.assertEqual(self.live, 1)

                worker_protocol.reset_request_reusable()
                self.abort_first = RuntimeError("Unexpected DAG failure")
                single = {
                    "taskId": "single-fail",
                    "workflowName": "Simple",
                    "workflow": warm["workflow"],
                    "input": warm["tasks"][0]["input"],
                    "output": str(self.root / "out"),
                    "outputFormat": "wav",
                    "outputLayout": "flat",
                    "device": "cpu",
                }
                self.assertEqual(worker_workflows.cmd_infer_workflow(single), 1)
                self.assertFalse(worker_protocol.is_request_reusable())
                self.assertEqual(self.live, 0)
        finally:
            worker_workflows.release_cached_workflow_separators()

    def test_oom_retry_releases_failed_traceback_frames_before_retrying(self):
        import weakref

        holder_ref = []
        exc_during_retry = []
        original_run = self.graph.run_dag
        oom_once = [True]

        class LiveTensorStub:
            pass

        def run_with_oom(*args, **kwargs):
            cache = kwargs.get("separator_cache")
            if oom_once[0]:
                oom_once[0] = False
                live_tensor = LiveTensorStub()
                holder_ref.append(weakref.ref(live_tensor))
                cache.get(model_name="model-a", device="cpu", logger=kwargs["logger"])
                cache.get(model_name="model-b", device="cpu", logger=kwargs["logger"])
                raise RuntimeError(f"CUDA out of memory ({id(live_tensor)})")
            exc_during_retry.append(sys.exc_info())
            return original_run(*args, **kwargs)

        with patch.object(
            worker_workflows,
            "_gpu_vram_probe",
            return_value=(4, lambda *_args: 8 * 1024 ** 3, lambda: None),
        ), patch.object(self.graph, "run_dag", side_effect=run_with_oom):
            payload = self.payload(("model-a",))
            payload["device"] = "cuda"
            payload["tasks"] = payload["tasks"][:1]
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)
        self.assertEqual(exc_during_retry, [(None, None, None)])
        self.assertIsNone(holder_ref[0]())

    def test_workflow_oom_retry_via_studio_adapter_releases_failed_separate_frame(self):
        import weakref

        holder_ref = []
        alive_on_retry = []
        created_adapters = []
        oom_once = [True]

        class LiveTensorStub:
            pass

        class FakeBaseSeparator:
            def __init__(self, **kwargs):
                self.model_name = kwargs["model_name"]
                self.model_type = "mel_band_roformer"
                self.device = kwargs.get("device", "cuda")
                self.device_ids = kwargs.get("device_ids")
                self.config = SimpleNamespace(
                    audio={"sample_rate": 44100},
                    training=SimpleNamespace(instruments=["Vocals"]),
                )
                self.logger = kwargs["logger"]
                self.progress_callback = None

            def _stems_to_save(self):
                return ["Vocals"]

            def _stem_batches_to_save(self):
                return [["Vocals"]]

            def separate(self, audio, **_kwargs):
                if self.model_name == "model-b":
                    if oom_once[0]:
                        oom_once[0] = False
                        live_tensor = LiveTensorStub()
                        holder_ref.append(weakref.ref(live_tensor))
                        raise RuntimeError(f"CUDA out of memory ({id(live_tensor)})")
                    alive_on_retry.append(holder_ref[0]() is not None)
                return {"Vocals": audio * 0.5}

            def close(self):
                pass

        fake_pymss = types.ModuleType("pymss")
        fake_pymss.MSSeparator = FakeBaseSeparator
        with patch.dict(sys.modules, {"pymss": fake_pymss}):
            StudioSep = worker_infer._studio_separator_type()

        def adapter_factory(**kwargs):
            sep = StudioSep(**kwargs)
            created_adapters.append(sep)
            return sep

        with patch.object(
            worker_workflows,
            "_gpu_vram_probe",
            return_value=(4, lambda *_args: 8 * 1024 ** 3, lambda: None),
        ), patch.object(worker_workflows, "_workflow_separator_factory", side_effect=adapter_factory):
            payload = self.payload(("model-a", "model-b"))
            payload["device"] = "cuda"
            payload["tasks"] = payload["tasks"][:1]
            self.assertEqual(worker_workflows.cmd_infer_workflow(payload), 0)

        self.assertEqual(alive_on_retry, [False])
        self.assertIsNone(holder_ref[0]())
        self.assertTrue(all(getattr(sep, "_studio_separate_failure", None) is None for sep in created_adapters))

    def test_node_gpu_override_queries_override_device_vram_and_restores_cudnn_benchmark(self):
        probed_devices = []
        fake_cudnn = types.SimpleNamespace(benchmark=False)
        fake_backends = types.SimpleNamespace(cudnn=fake_cudnn)

        class FakeCuda:
            @staticmethod
            def is_available():
                return True

            @staticmethod
            def device_count():
                return 2

            @staticmethod
            def mem_get_info(device=0):
                probed_devices.append(device)
                return (8 * 1024 ** 3, 16 * 1024 ** 3)

            @staticmethod
            def empty_cache():
                pass

        fake_torch = types.SimpleNamespace(
            cuda=FakeCuda(),
            backends=fake_backends,
            version=types.SimpleNamespace(hip=None),
        )

        class FakeBenchmarkSeparator:
            def __init__(self, model_name, device="cuda", **_kwargs):
                self.model_name = model_name
                self.device = device
                self._cudnn_benchmark_initial = fake_cudnn.benchmark
                fake_cudnn.benchmark = True

            def close(self):
                if self._cudnn_benchmark_initial is not None:
                    fake_cudnn.benchmark = self._cudnn_benchmark_initial

        with patch.dict(sys.modules, {"torch": fake_torch}), \
             patch.object(worker_workflows, "_workflow_separator_factory", side_effect=FakeBenchmarkSeparator):
            cache = worker_workflows._create_workflow_separator_cache(
                self.graph, {"device": "cuda", "deviceIds": [0]},
            )
            cache.get(model_name="m1", device="cuda", device_ids=[0])
            self.assertTrue(fake_cudnn.benchmark)
            # Node explicitly targets GPU 1 despite global deviceIds=[0].
            cache.get(model_name="m2", device="cuda", device_ids=[1])
            self.assertEqual(probed_devices, [1])
            self.assertTrue(fake_cudnn.benchmark)
            # Evicting m1 must keep cudnn.benchmark=True while m2 is still cached.
            cache._evict_oldest()
            self.assertTrue(fake_cudnn.benchmark)
            # Closing the cache restores the true initial False instead of leaking True from m2.
            cache.close()
            self.assertFalse(fake_cudnn.benchmark)


if __name__ == "__main__":
    unittest.main()
