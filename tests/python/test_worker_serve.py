import io
import json
import os
import sys
import unittest
from unittest import mock

import worker


class WarmWorkerProtocolTests(unittest.TestCase):
    def serve(self, command, *, poisoned=False):
        requests = [
            {"requestId": task_id, "command": "infer", "payload": {"taskId": task_id}}
            for task_id in ("first", "second")
        ]
        stdin = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
        stdout = io.StringIO()
        stderr = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"PYMSS_STUDIO_LOG_TRANSPORT": ""}),
            mock.patch.object(sys, "stdin", stdin),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.object(sys, "stderr", stderr),
            mock.patch.object(worker, "run_command", side_effect=command),
            mock.patch.object(worker, "rocm_worker_poisoned", return_value=poisoned),
        ):
            result = worker.serve()
        events = [json.loads(line) for line in stdout.getvalue().splitlines()]
        return result, events, stderr.getvalue()

    def test_frames_both_requests_and_keeps_plain_output_off_stdout(self):
        def command(_name, payload):
            print("kernel diagnostic")
            worker.emit("task_done", task_id=payload["taskId"])
            return 0

        code, events, stderr = self.serve(command)
        self.assertEqual(code, 0)
        self.assertIn("kernel diagnostic", stderr)
        self.assertEqual(
            [(event["requestId"], event["type"]) for event in events],
            [
                ("first", "task_done"),
                ("first", "command_finished"),
                ("second", "task_done"),
                ("second", "command_finished"),
            ],
        )

    def test_each_request_reads_the_current_model_catalog(self):
        import worker_models

        with mock.patch.object(worker_models, "reset_model_catalog_cache") as reset:
            code, _, _ = self.serve(lambda _name, _payload: 0)
        self.assertEqual(code, 0)
        self.assertEqual(reset.call_count, 2)

    def test_a_cancelled_request_waits_for_device_work_and_exits_without_serving_more(self):
        from worker_cancel import TaskCancelled

        served = []

        def command(_name, payload):
            served.append(payload["taskId"])
            raise TaskCancelled()

        with mock.patch.object(worker, "finish_device_work") as finish:
            code, events, _ = self.serve(command)
        self.assertEqual(code, worker.CANCELLED_EXIT_CODE)
        self.assertEqual(served, ["first"])
        finish.assert_called_once_with()
        self.assertNotIn("command_finished", [event["type"] for event in events])

    def test_a_request_cancelled_after_its_last_progress_report_still_ends_the_worker(self):
        served = []

        def command(_name, payload):
            served.append(payload["taskId"])
            return 0

        with (
            mock.patch.object(worker, "cancellation_requested", return_value=True),
            mock.patch.object(worker, "finish_device_work") as finish,
        ):
            code, events, _ = self.serve(command)
        self.assertEqual(code, worker.CANCELLED_EXIT_CODE)
        self.assertEqual(served, ["first"])
        finish.assert_called_once_with()
        self.assertNotIn("command_finished", [event["type"] for event in events])

    def test_poisoned_context_exits_even_when_inference_returns_an_error_code(self):
        def command(_name, payload):
            return worker.emit_error("ROCM_CONTEXT_LOST", "Context lost", task_id=payload["taskId"])

        code, events, _ = self.serve(command, poisoned=True)
        self.assertEqual(code, 1)
        self.assertEqual([(event["requestId"], event["type"]) for event in events], [
            ("first", "error"), ("first", "command_finished"),
        ])
        self.assertFalse(events[-1]["payload"]["reusable"])

    def test_serve_supports_infer_workflow_scratch_dir_and_isolated_reusability(self):
        import worker_protocol

        requests = [
            {
                "requestId": "wf-1",
                "command": "infer_workflow",
                "scratchDir": "/tmp/pymss-scratch-wf-1",
                "payload": {"taskId": "wf-1"},
            },
            {
                "requestId": "sep-2",
                "command": "infer",
                "payload": {"taskId": "sep-2"},
            },
        ]
        observed = []

        def command(name, payload):
            observed.append((name, os.environ.get("PYMSS_SCRATCH_DIR")))
            if name == "infer_workflow":
                worker_protocol.mark_request_reusable(True)
                return 1
            return 0

        stdin = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
        stdout = io.StringIO()
        stderr = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"PYMSS_STUDIO_LOG_TRANSPORT": ""}, clear=False),
            mock.patch.object(sys, "stdin", stdin),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.object(sys, "stderr", stderr),
            mock.patch.object(worker, "run_command", side_effect=command),
            mock.patch.object(worker, "rocm_worker_poisoned", return_value=False),
        ):
            code = worker.serve()
        self.assertEqual(code, 0)
        self.assertEqual(observed, [("infer_workflow", "/tmp/pymss-scratch-wf-1"), ("infer", None)])
        events = [json.loads(line) for line in stdout.getvalue().splitlines()]
        finished = [event for event in events if event["type"] == "command_finished"]
        self.assertEqual(finished[0]["payload"], {"code": 1, "reusable": True, "acceleratorResident": False})
        self.assertEqual(finished[1]["payload"], {"code": 0, "reusable": True, "acceleratorResident": False})

    def test_serve_reports_resident_accelerator_after_failing_cpu_request(self):
        import types
        import worker_infer

        fake_gpu_sep = types.SimpleNamespace(device="cuda:0", close=lambda: None)
        worker_infer._SEPARATOR_CACHE["key"] = "gpu-key"
        worker_infer._SEPARATOR_CACHE["separator"] = fake_gpu_sep
        try:
            requests = [{
                "requestId": "cpu-missing",
                "command": "infer",
                "payload": {
                    "taskId": "cpu-missing",
                    "model": "demo",
                    "input": "/definitely/missing/input.wav",
                    "device": "cpu",
                },
            }]
            stdin = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
            stdout = io.StringIO()
            stderr = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"PYMSS_STUDIO_LOG_TRANSPORT": ""}, clear=False),
                mock.patch.object(sys, "stdin", stdin),
                mock.patch.object(sys, "stdout", stdout),
                mock.patch.object(sys, "stderr", stderr),
                mock.patch.object(worker, "rocm_worker_poisoned", return_value=False),
            ):
                code = worker.serve()
            self.assertEqual(code, 0)
            events = [json.loads(line) for line in stdout.getvalue().splitlines()]
            finished = [event for event in events if event["type"] == "command_finished"]
            self.assertEqual(finished[0]["payload"], {"code": 1, "reusable": True, "acceleratorResident": True})
        finally:
            worker_infer.release_cached_separator()

    def test_non_reusable_failure_exits_worker_without_serving_next_request(self):
        served = []

        def command(_name, payload):
            served.append(payload["taskId"])
            return worker.emit_error("INFERENCE_FAILED", "CUDA error: device-side assert triggered", task_id=payload["taskId"])

        code, events, _ = self.serve(command, poisoned=False)
        self.assertEqual(code, 1)
        self.assertEqual(served, ["first"])
        self.assertEqual([(event["requestId"], event["type"]) for event in events], [
            ("first", "error"), ("first", "command_finished"),
        ])
        self.assertFalse(events[-1]["payload"]["reusable"])


if __name__ == "__main__":
    unittest.main()
