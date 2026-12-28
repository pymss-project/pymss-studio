from __future__ import annotations

import sys
from contextlib import nullcontext
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

if __package__:
    from . import _bootstrap as _worker_test_bootstrap  # noqa: F401
else:
    import _bootstrap as _worker_test_bootstrap  # noqa: F401

import worker_infer
import worker_workflows


class WorkflowInvocationTests(unittest.TestCase):
    def run_graph(self, run_dag):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            graph = types.SimpleNamespace(
                EXECUTION_EVENT_VERSION=1,
                load_comfy_graph=lambda _: types.SimpleNamespace(nodes=[]),
                run_dag=run_dag,
            )
            with patch.object(worker_workflows, "_workflow_graph", return_value=graph), \
                 patch("worker_plugins.operation_runtime"), \
                 patch("worker_workflow_logs.workflow_logging", return_value=nullcontext(types.SimpleNamespace(logger=None))):
                return worker_workflows._run_pymss(
                    {"workflow": {"nodes": []}}, "invocation", None, None,
                    str(root / "out"), "flat", separator_cache=object(),
                )

    def test_legacy_signature_runs_once_without_node_results(self):
        calls = []

        def legacy(dag, *, output_dir, input_path, inputs, execution_event_callback,
                   logger, device, model_dir, download, source, output_format,
                   audio_params, debug, strict, separator_cache):
            calls.append(dag)
            return []

        self.run_graph(legacy)
        self.assertEqual(len(calls), 1)

    def test_native_signature_receives_intermediate_result_collector(self):
        collectors = []

        def native(dag, *, node_results, **kwargs):
            collectors.append(node_results)
            return []

        self.run_graph(native)
        self.assertEqual(collectors, [{}])

    def test_execution_type_error_is_not_retried(self):
        effects = []
        failure = TypeError("node failed after writing output")

        def failing(dag, *, node_results=None, **kwargs):
            effects.append("output written")
            raise failure

        with self.assertRaises(TypeError) as caught:
            self.run_graph(failing)
        self.assertIs(caught.exception, failure)
        self.assertEqual(effects, ["output written"])


class WorkflowProgressTests(unittest.TestCase):
    def test_native_execution_preserves_failure_identity_and_state(self):
        with patch.object(worker_workflows, "emit") as emit:
            worker_workflows._emit_execution("advanced")({
                "event": "node_failed", "version": 1, "node_id": "save", "node_type": "SaveAudio",
                "node_fraction": 0.25, "overall_fraction": 0.6, "error_type": "DAGError", "message": "Missing input",
            })
        self.assertEqual(emit.call_args.args, ("workflow_execution", {
            "event": "node_failed", "version": 1, "nodeId": "save", "nodeType": "SaveAudio",
            "nodeProgress": 0.25, "overallFraction": 0.6, "errorType": "DAGError", "message": "Missing input",
        }))
        self.assertEqual(emit.call_args.kwargs, {"task_id": "advanced"})

    def test_graph_completion_does_not_invent_an_active_node(self):
        with patch.object(worker_workflows, "emit") as emit:
            worker_workflows._emit_execution("advanced")({
                "event": "execution_completed", "version": 1, "node_id": None,
                "node_fraction": None, "overall_fraction": 1,
            })
        self.assertIsNone(emit.call_args.args[1]["nodeId"])
        self.assertIsNone(emit.call_args.args[1]["nodeProgress"])

    def test_native_overall_fraction_is_forwarded_and_audio_seconds_are_preserved(self):
        with patch.object(worker_workflows, "emit") as emit:
            callback = worker_workflows._emit_progress("workflow")
            callback({"overall_fraction": 0.5, "done": 50, "total": 100, "unit": "seconds", "message": "Processing audio"})
        payload = emit.call_args.args[1]
        self.assertEqual(payload["progress"], 62)
        self.assertEqual((payload["done"], payload["total"]), (50, 100))
        self.assertEqual(emit.call_args.kwargs, {"task_id": "workflow"})

    def test_node_completion_and_vr_batches_are_not_displayed_as_audio_seconds(self):
        with patch.object(worker_workflows, "emit") as emit:
            callback = worker_workflows._emit_progress("workflow")
            callback({"overall_fraction": 0.5, "done": 20, "total": 40, "unit": "batches"})
            callback({"overall_fraction": 0.75, "message": "Audio processing completed"})
        for call in emit.call_args_list:
            self.assertNotIn("done", call.args[1])
            self.assertNotIn("total", call.args[1])
        self.assertEqual([call.args[1]["progress"] for call in emit.call_args_list], [62, 76])

    def test_old_runtime_is_rejected_with_an_actionable_update_message(self):
        pymss, graph = types.ModuleType("pymss"), types.ModuleType("pymss.graph")
        pymss.graph = graph
        with patch.dict(sys.modules, {"pymss": pymss, "pymss.graph": graph}):
            with self.assertRaisesRegex(RuntimeError, "Update the runtime core") as caught:
                worker_workflows._run_pymss({}, "old-runtime", None, None, "outputs", "flat")
            self.assertNotIn("2.1.9", str(caught.exception))


class WorkflowDeviceTests(unittest.TestCase):
    def test_simple_workflow_replaces_compiler_gpu_zero_for_inherited_and_matching_devices(self):
        for backend in ("cuda", "xpu"):
            with self.subTest(backend=backend):
                inherited = ["model", "auto", True, "modelscope", "0", False]
                matching = ["model", "bs_roformer", backend, "0", False]
                cpu = ["model", "cpu", True, "modelscope", "0", False]
                dag = types.SimpleNamespace(nodes=[
                    types.SimpleNamespace(type="mss_separate", data={"widgets_values": inherited}),
                    types.SimpleNamespace(type="custom_mss_separate", data={"widgets_values": matching}),
                    types.SimpleNamespace(type="vr_separate", data={"widgets_values": cpu}),
                ])
                worker_workflows._apply_runtime_device(dag, {"device": backend, "deviceIds": [1]}, simple=True)
                self.assertEqual((inherited[1], inherited[4]), (backend, "1"))
                self.assertEqual(matching[2:4], [backend, "1"])
                self.assertEqual((cpu[1], cpu[4]), ("cpu", "0"))

    def test_advanced_cuda_inherits_only_missing_ids_on_compatible_nodes(self):
        for device, ids, expected in (
            ("auto", "", ("cuda", "1")),
            ("cuda", None, ("cuda", "1")),
            ("cuda", "0", ("cuda", "0")),
            ("auto", 0, ("auto", 0)),
            ("xpu", "", ("xpu", "")),
        ):
            with self.subTest(device=device, ids=ids):
                widgets = ["model", device, True, "modelscope", ids, False]
                dag = types.SimpleNamespace(nodes=[types.SimpleNamespace(
                    type="pymss_vr_separate_list", data={"widgets_values": widgets},
                )])
                worker_workflows._apply_runtime_device(dag, {"device": "cuda", "deviceIds": [1]}, simple=False)
                self.assertEqual((widgets[1], widgets[4]), expected)

    def test_simple_auto_workflow_inherits_the_selected_gpu(self):
        widgets = ["model", "auto", True, "modelscope", "0", False]
        dag = types.SimpleNamespace(nodes=[types.SimpleNamespace(
            type="mss_separate", data={"widgets_values": widgets},
        )])
        worker_workflows._apply_runtime_device(dag, {"device": "auto", "deviceIds": [2]}, simple=True)
        self.assertEqual(widgets[1], "auto")
        self.assertEqual(widgets[4], "2")

    def test_advanced_auto_workflow_preserves_explicit_gpu_ids(self):
        for ids in ("0", "1", "1,2", 0):
            with self.subTest(ids=ids):
                widgets = ["model", "auto", True, "modelscope", ids, False]
                before = list(widgets)
                dag = types.SimpleNamespace(nodes=[types.SimpleNamespace(
                    type="mss_separate", data={"widgets_values": widgets},
                )])
                with patch.object(worker_infer, "_normalize_device_ids", side_effect=AssertionError("Explicit IDs must not resolve the global GPU")):
                    worker_workflows._apply_runtime_device(dag, {"device": "auto", "deviceIds": [-1]}, simple=False)
                self.assertEqual(widgets, before)

    def test_advanced_auto_workflow_inherits_missing_ids_for_all_separator_layouts(self):
        for kind in ("mss_separate", "vr_separate", "custom_mss_separate"):
            with self.subTest(kind=kind):
                custom = kind == "custom_mss_separate"
                widgets = ["model", "bs_roformer", "auto", ""] if custom else ["model", "auto", False, "modelscope", ""]
                dag = types.SimpleNamespace(nodes=[types.SimpleNamespace(
                    type="pymss_" + kind + "_list", data={"widgets_values": widgets},
                )])
                worker_workflows._apply_runtime_device(dag, {"device": "auto", "deviceIds": [2]}, simple=False)
                self.assertEqual(widgets[3 if custom else 4], "2")

    def test_device_matching_normalizes_case_and_inherits_gpu_ids_in_auto_mode(self):
        upper_auto = ["model", " Auto ", True, "modelscope", "0", False]
        upper_cuda = ["model", "bs_roformer", "CUDA", "0", False]
        dag = types.SimpleNamespace(nodes=[
            types.SimpleNamespace(type="mss_separate", data={"widgets_values": upper_auto}),
            types.SimpleNamespace(type="custom_mss_separate", data={"widgets_values": upper_cuda}),
        ])
        worker_workflows._apply_runtime_device(dag, {"device": "cuda", "deviceIds": [1]}, simple=True)
        self.assertEqual((upper_auto[1], upper_auto[4]), ("cuda", "1"))
        self.assertEqual(upper_cuda[2:4], ["cuda", "1"])

        simple_cuda = ["model", "CUDA", True, "modelscope", "0", False]
        simple_cpu = ["model", "CPU", True, "modelscope", "0", False]
        simple_mps = ["model", "mps", True, "modelscope", "0", False]
        auto_dag = types.SimpleNamespace(nodes=[
            types.SimpleNamespace(type="mss_separate", data={"widgets_values": simple_cuda}),
            types.SimpleNamespace(type="vr_separate", data={"widgets_values": simple_cpu}),
            types.SimpleNamespace(type="mss_separate", data={"widgets_values": simple_mps}),
        ])
        worker_workflows._apply_runtime_device(auto_dag, {"device": "auto", "deviceIds": [2]}, simple=True)
        self.assertEqual((simple_cuda[1], simple_cuda[4]), ("cuda", "2"))
        self.assertEqual((simple_cpu[1], simple_cpu[4]), ("cpu", "0"))
        self.assertEqual((simple_mps[1], simple_mps[4]), ("mps", "0"))

        adv_missing = ["model", "CUDA", True, "modelscope", "", False]
        adv_explicit = ["model", "CUDA", True, "modelscope", "0", False]
        adv_dag = types.SimpleNamespace(nodes=[
            types.SimpleNamespace(type="pymss_mss_separate", data={"widgets_values": adv_missing}),
            types.SimpleNamespace(type="pymss_mss_separate", data={"widgets_values": adv_explicit}),
        ])
        worker_workflows._apply_runtime_device(adv_dag, {"device": "auto", "deviceIds": [2]}, simple=False)
        self.assertEqual((adv_missing[1], adv_missing[4]), ("cuda", "2"))
        self.assertEqual((adv_explicit[1], adv_explicit[4]), ("cuda", "0"))

    def test_explicit_adapter_lists_use_the_native_graph_format_without_changing_order(self):
        for requested in (None, "cpu", "auto", "cuda", "mps", "mlx"):
            with self.subTest(requested=requested):
                widgets = ["model", "bs_roformer", " CUDA ", [2, 0]]
                dag = types.SimpleNamespace(nodes=[types.SimpleNamespace(
                    type="pymss_custom_mss_separate_list", data={"widgets_values": widgets},
                )])
                with patch.object(worker_infer, "_normalize_device_ids", side_effect=AssertionError("Unexpected inheritance")):
                    worker_workflows._apply_runtime_device(dag, {"device": requested, "deviceIds": [1]}, simple=False)
                self.assertEqual(widgets[2:4], ["cuda", "2,0"])

    def test_imported_graph_devices_pass_the_pymss_parsers(self):
        try:
            import pymss.graph as graph
            from pymss.graph.core import parse_device_ids
        except ImportError as exc:
            self.skipTest(f"Native pymss graph runtime is unavailable: {exc}")
        for device, ids, expected_device, expected_ids in (
            ("CPU", "0", "cpu", [0]),
            (" CUDA ", "0", "cuda", [0]),
            ("CUDA", [1, 2], "cuda", [1, 2]),
            (" Auto ", [], "auto", [3]),
        ):
            with self.subTest(device=device, ids=ids):
                dag = graph.load_comfy_graph({"nodes": [{
                    "id": 1, "type": "pymss_mss_separate", "inputs": [],
                    "widgets_values": ["model", device, False, "modelscope", ids, False],
                }], "links": []})
                worker_workflows._apply_runtime_device(dag, {"device": "auto", "deviceIds": [3]}, simple=False)
                widgets = dag.nodes[0].data["widgets_values"]
                self.assertEqual(widgets[1], expected_device)
                self.assertEqual(parse_device_ids(widgets[4]), expected_ids)


if __name__ == "__main__":
    unittest.main()
