from __future__ import annotations

import sys
import tempfile
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from threading import Event
from unittest import mock

try:
    from . import _bootstrap as _worker_test_bootstrap
except ImportError:
    import _bootstrap as _worker_test_bootstrap

import worker_infer


class InferenceLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / "input.wav"
        self.source.write_bytes(b"input")
        self.output = self.root / "outputs"
        self.payload = {
            "taskId": "separation-1", "model": "model.pth", "input": str(self.source),
            "output": str(self.output), "outputLayout": "flat", "outputFormat": "wav",
        }
        self.logger = mock.Mock(spec=["addHandler", "removeHandler"])
        self.pymss = types.ModuleType("pymss")
        self.pymss.get_separation_logger = mock.Mock(return_value=self.logger)
        self.separator = types.SimpleNamespace(
            process_folder=mock.Mock(return_value=[self.source.name]),
            studio_outputs=mock.Mock(return_value=[{"path": str(self.output / "vocals.wav"), "stem": "vocals"}]),
            close=mock.Mock(),
            del_cache=mock.Mock(),
        )

    def run_command(self, *, prepare_error=None, device_error=None):
        with ExitStack() as stack:
            stack.enter_context(mock.patch.dict(sys.modules, {"pymss": self.pymss}))
            self.prepare = stack.enter_context(mock.patch.object(
                worker_infer, "_prepare_separator", return_value=self.separator, side_effect=prepare_error,
            ))
            stack.enter_context(mock.patch.object(worker_infer, "_resolve_separator_device", side_effect=device_error))
            self.emit = stack.enter_context(mock.patch.object(worker_infer, "emit"))
            self.emit_error = stack.enter_context(mock.patch.object(worker_infer, "emit_error", return_value=17))
            return worker_infer.cmd_infer(self.payload)

    def assert_handler_released(self) -> None:
        handler = self.logger.addHandler.call_args.args[0]
        self.logger.removeHandler.assert_called_once_with(handler)

    def test_success_preserves_outputs_and_releases_separator_and_handler(self) -> None:
        self.assertEqual(self.run_command(), 0)
        self.separator.process_folder.assert_called_once_with(str(self.source), 1, None)
        self.separator.close.assert_called_once_with()
        self.separator.del_cache.assert_not_called()
        self.assert_handler_released()
        self.emit_error.assert_not_called()
        self.emit.assert_any_call("task_done", {
            "files": [str(self.output / "vocals.wav")],
            "outputs": self.separator.studio_outputs.return_value,
            "outputDir": str(self.output.resolve()), "outputRoot": str(self.output.resolve()), "outputFormat": "wav",
        }, task_id="separation-1")

    def test_progress_units_follow_the_model_and_preserve_deduplication_in_normal_mode(self) -> None:
        for model_type, expected_unit in [
            ("vr", "patches"), (" VR ", "patches"), ("mel_band_roformer", "seconds"),
            (None, None), ("   ", None),
        ]:
            with self.subTest(model_type=model_type):
                self.separator.model_type = model_type

                def process(*_args):
                    callback = self.prepare.call_args.kwargs["progress_callback"]
                    callback(float("nan"), 231, "Invalid progress")
                    callback(12, float("inf"), "Invalid progress")
                    callback(10 ** 400, 231, "Invalid progress")
                    callback(12, 10 ** 400, "Invalid progress")
                    callback(12, 231, "Custom progress message")
                    callback(12, 231, "Custom progress message")
                    return [self.source.name]

                self.separator.process_folder.side_effect = process
                self.assertEqual(self.run_command(), 0)
                progress = [call for call in self.emit.call_args_list if call.args[0] == "task_progress"]
                self.assertEqual(len(progress), 1)
                self.assertEqual(progress[0].args[1], {
                    "stage": "separating", "message": "Custom progress message",
                    "done": 12.0, "total": 231.0, "unit": expected_unit,
                })
                self.assertEqual(progress[0].kwargs, {"task_id": "separation-1"})

    def test_batch_progress_units_keep_the_active_file_attribution(self) -> None:
        second = self.root / "second.wav"
        second.touch()
        self.payload["tasks"] = [
            {"taskId": "separation-1", "input": str(self.source)},
            {"taskId": "separation-2", "input": str(second)},
        ]
        self.separator.model_type = "vr"

        def process(path, *_args):
            callback = self.prepare.call_args.kwargs["progress_callback"]
            callback(float("inf"), 231, "Invalid progress")
            callback(12, float("nan"), "Invalid progress")
            callback(12, 231, "Processing audio")
            return [Path(path).name]

        self.separator.process_folder.side_effect = process
        self.assertEqual(self.run_command(), 0)
        progress = [call for call in self.emit.call_args_list if call.args[0] == "task_progress"]
        self.assertEqual([call.kwargs["task_id"] for call in progress], ["separation-1", "separation-2"])
        self.assertTrue(all(call.args[1]["unit"] == "patches" for call in progress))

    def test_stem_batches_accumulate_per_file_and_restore_context_after_failure(self) -> None:
        class SeparatorBase:
            def __init__(self, *, groups, progress_callback, model_type="mel_band_roformer"):
                self.groups = groups
                self.progress_callback = progress_callback
                self.model_type = model_type
                self.config = types.SimpleNamespace(training=types.SimpleNamespace(instruments=["vocals", "drums", "bass"]))
                self.logger = mock.Mock()
                self.reject = False

            def _stems_to_save(self):
                return self.config.training.instruments

            def _stem_batches_to_save(self):
                return self.groups

            def process_folder(self, path):
                for stems in self._stem_batches_to_save():
                    self.separate(None, pbar=False, stems=stems)
                return [Path(path).name]

            def separate(self, _mix, **_kwargs):
                self.progress_callback(0, 231, "Processing audio")
                if self.reject:
                    raise RuntimeError("Inference failed")
                self.progress_callback(231, 231, "Processing audio")
                return {}

        self.pymss.MSSeparator = SeparatorBase
        with mock.patch.dict(sys.modules, {"pymss": self.pymss}), \
                mock.patch("worker_infer_accel.optimize_separator_inference", return_value={"autoBatchSize": None, "winSdpaGuardCount": 0}), \
                mock.patch("worker_rocm.configure_rocm_runtime"), \
                mock.patch("worker_rocm.run_rocm_inference", side_effect=lambda action, *_args: action()):
            separator_type = worker_infer._studio_separator_type()
            for model_type, expected_unit in [("mel_band_roformer", "seconds"), ("vr", "patches")]:
                separator = None

                def callback(done, total, message):
                    self.prepare.call_args.kwargs["progress_callback"](done, total, message)

                separator = separator_type(groups=[["vocals"], ["drums"], ["bass"]], progress_callback=callback, model_type=model_type)
                self.separator = separator
                for _ in range(2):
                    self.assertEqual(self.run_command(), 0)
                    emitted = [call.args[1] for call in self.emit.call_args_list if call.args[0] == "task_progress"]
                    self.assertEqual([item["done"] for item in emitted], [0, 231, 231, 462, 462, 693])
                    self.assertTrue(all(item["total"] == 693 and item["unit"] == expected_unit for item in emitted))
                    self.assertEqual([item["stemBatchIndex"] for item in emitted], [1, 1, 2, 2, 3, 3])
                    self.assertTrue(all(item["stemBatchCount"] == 3 for item in emitted))
                separator.reject = True
                self.assertEqual(self.run_command(), 17)
                separator.reject = False
                with mock.patch.object(worker_infer, "emit") as emitter:
                    separator.separate(None, stems="vocals")
                emitted = [call.args[1] for call in emitter.call_args_list if call.args[0] == "task_progress"]
                self.assertEqual([item["total"] for item in emitted], [231, 231])
                self.assertNotIn("stemBatchIndex", emitted[0])
                separator.groups = [["vocals", "drums", "bass"]]
                self.assertEqual(self.run_command(), 0)
                emitted = [call.args[1] for call in self.emit.call_args_list if call.args[0] == "task_progress"]
                self.assertEqual([item["done"] for item in emitted], [0, 231])
                self.assertNotIn("stemBatchIndex", emitted[0])

    def test_generic_errors_preserve_code_message_traceback_and_task_id(self) -> None:
        for message, code in [
            ("No audio stream found in input", "INPUT_AUDIO_STREAM_MISSING"),
            ("Invalid data found when processing input", "INPUT_MEDIA_UNSUPPORTED"),
            ("Could not open input file", "INPUT_MEDIA_UNSUPPORTED"),
            ("unexpected inference failure", "INFERENCE_FAILED"),
        ]:
            with self.subTest(message=message):
                self.logger.reset_mock()
                self.separator.close.reset_mock()
                self.separator.process_folder.side_effect = RuntimeError(message)
                self.assertEqual(self.run_command(), 17)
                args = self.emit_error.call_args.args
                self.assertEqual(args[:2], (code, message))
                self.assertIn("Traceback", args[2])
                self.assertIn(f"RuntimeError: {message}", args[2])
                self.assertEqual(self.emit_error.call_args.kwargs, {"task_id": "separation-1"})
                self.separator.close.assert_called_once_with()
                self.separator.del_cache.assert_not_called()
                self.assert_handler_released()

    def test_prepare_errors_retain_their_model_specific_codes(self) -> None:
        for error, code in [
            (worker_infer.ModelNotFoundError("missing model"), "MODEL_NOT_FOUND"),
            (worker_infer.ModelDownloadError("download failed"), "MODEL_DOWNLOAD_FAILED"),
        ]:
            with self.subTest(code=code):
                self.logger.reset_mock()
                self.assertEqual(self.run_command(prepare_error=error), 17)
                self.assertEqual(self.emit_error.call_args.args[:2], (code, str(error)))
                self.assertIn(type(error).__name__, self.emit_error.call_args.args[2])
                self.assertEqual(self.emit_error.call_args.kwargs, {"task_id": "separation-1"})
                self.separator.close.assert_not_called()
                self.assert_handler_released()

    def test_device_validation_remains_outside_inference_error_mapping(self) -> None:
        self.assertEqual(self.run_command(device_error=ValueError("invalid device")), 17)
        self.emit_error.assert_called_once_with("DEVICE_CONFIG_INVALID", "invalid device", task_id="separation-1")
        self.prepare.assert_not_called()
        self.logger.addHandler.assert_not_called()

    def test_missing_outputs_still_release_resources(self) -> None:
        self.separator.process_folder.return_value = []
        self.assertEqual(self.run_command(), 17)
        self.emit_error.assert_called_once_with(
            "INFERENCE_FAILED", "Separation did not produce outputs for input.wav", task_id="separation-1",
        )
        self.separator.close.assert_called_once_with()
        self.assert_handler_released()

    def test_legacy_separator_without_close_uses_del_cache(self) -> None:
        del self.separator.close
        self.assertEqual(self.run_command(), 0)
        self.separator.del_cache.assert_called_once_with()
        self.assert_handler_released()

    def test_failed_close_does_not_fall_back_to_del_cache(self) -> None:
        self.separator.close.side_effect = RuntimeError("close failed")
        self.assertEqual(self.run_command(), 0)
        self.separator.close.assert_called_once_with()
        self.separator.del_cache.assert_not_called()
        self.assert_handler_released()

    def test_legacy_cleanup_failure_does_not_replace_success(self) -> None:
        self.separator.close = None
        self.separator.del_cache.side_effect = RuntimeError("cache cleanup failed")
        self.assertEqual(self.run_command(), 0)
        self.separator.del_cache.assert_called_once_with()
        self.assert_handler_released()

    def test_handler_removal_failure_still_closes_separator(self) -> None:
        self.logger.removeHandler.side_effect = RuntimeError("handler removal failed")
        self.assertEqual(self.run_command(), 0)
        self.separator.close.assert_called_once_with()


class BatchReadAheadTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.loads = []
        self.processed = []
        self.next_started = Event()
        self.fail_read = None
        self.on_process = lambda name: None
        case = self

        class Kernel:
            @staticmethod
            def _submit_load(executor, paths, index, sample_rate, downmix_stereo=False):
                if index >= len(paths):
                    return None
                return executor.submit(case.load, Path(paths[index]).name, sample_rate, downmix_stereo)

            def process_folder(self, path):
                paths = [path] if Path(path).is_file() else [str(p) for p in Path(path).iterdir()]
                with ThreadPoolExecutor(max_workers=1) as executor:
                    future = self._submit_load(executor, paths, 0, 48000, True)
                    try:
                        audio = future.result()
                    except ValueError:
                        self._submit_load(executor, paths, 1, 48000, True)
                        return []
                    self._submit_load(executor, paths, 1, 48000, True)
                    case.processed.append(audio)
                    case.on_process(audio)
                    return [Path(path).name]

            def process_audio_tracks(self, path, *, audio_tracks):
                case.processed.append((Path(path).name, audio_tracks))
                return [{"success": True}]

            def close(self):
                pass

        with mock.patch.dict(sys.modules, {"pymss": types.SimpleNamespace(MSSeparator=Kernel)}):
            adapter = worker_infer._studio_separator_type()
        self.separator = adapter.__new__(adapter)
        self.enterContext(mock.patch.object(worker_infer, "_prepare_separator", return_value=self.separator))
        self.enterContext(mock.patch.object(worker_infer, "separation_logging"))
        self.events = self.enterContext(mock.patch.object(worker_infer, "emit"))
        self.errors = self.enterContext(mock.patch.object(worker_infer, "emit_error", return_value=1))

    def load(self, name, sample_rate, downmix_stereo):
        self.loads.append((name, sample_rate, downmix_stereo))
        if name == "b.wav":
            self.next_started.set()
        if name == self.fail_read:
            raise ValueError("Invalid audio")
        return name

    def run_batch(self, *names):
        tasks = []
        for index, name in enumerate(names):
            path = self.root / name
            if not path.is_dir():
                path.touch()
            item = {"input": str(path), "taskId": str(index)}
            if path.suffix == ".mkv":
                item["audioTracks"] = [2]
            tasks.append(item)
        return worker_infer.cmd_infer_batch({"tasks": tasks, "output": str(self.root / "out")})

    def test_next_file_load_overlaps_processing_and_keeps_native_decode_options(self):
        def process(name):
            if name == "a.wav":
                self.assertTrue(self.next_started.wait(timeout=2))
                self.assertEqual(len(self.loads), 2)
        self.on_process = process
        self.assertEqual(self.run_batch("a.wav", "b.wav", "c.wav"), 0)
        self.assertEqual(self.processed, ["a.wav", "b.wav", "c.wav"])
        self.assertEqual(self.loads, [(name, 48000, True) for name in self.processed])
        self.assertEqual([call.kwargs["task_id"] for call in self.events.call_args_list
                          if call.args[0] == "task_done"], ["0", "1", "2"])

    def test_slow_prefetch_does_not_hold_back_the_current_terminal_event(self):
        first_done = Event()
        load = self.load

        def wait_for_first(name, *args):
            if name == "b.wav":
                self.next_started.set()
                self.assertTrue(first_done.wait(timeout=3))
            return load(name, *args)

        def observe(kind, payload, *, task_id):
            if kind == "task_done" and task_id == "0":
                first_done.set()

        self.load = wait_for_first
        self.events.side_effect = observe
        self.on_process = lambda _name: self.assertTrue(self.next_started.wait(timeout=2))
        self.assertEqual(self.run_batch("a.wav", "b.wav"), 0)
        self.assertTrue(first_done.is_set())
        self.assertIsNone(self.separator._studio_batch_reader)

    def test_prefetch_failure_belongs_to_its_file_and_the_next_file_runs(self):
        self.fail_read = "b.wav"
        self.assertEqual(self.run_batch("a.wav", "b.wav", "c.wav"), 1)
        self.assertEqual(self.processed, ["a.wav", "c.wav"])
        self.assertEqual([call.kwargs["task_id"] for call in self.errors.call_args_list], ["1"])
        self.assertEqual([row[0] for row in self.loads], ["a.wav", "b.wav", "c.wav"])

    def test_tracks_and_directories_keep_their_native_loaders(self):
        folder = self.root / "album"
        folder.mkdir()
        (folder / "inside.wav").touch()
        self.assertEqual(self.run_batch("a.wav", "clip.mkv", "b.wav", "album", "c.wav"), 0)
        self.assertEqual(self.processed, ["a.wav", ("clip.mkv", [2]), "b.wav", "inside.wav", "c.wav"])
        self.assertEqual([row[0] for row in self.loads], ["a.wav", "b.wav", "inside.wav", "c.wav"])

    def test_disappearing_prefetched_file_does_not_replace_the_following_input(self):
        def process(name):
            if name == "a.wav":
                (self.root / "b.wav").unlink()
        self.on_process = process
        self.assertEqual(self.run_batch("a.wav", "b.wav", "c.wav"), 1)
        self.assertEqual(self.processed, ["a.wav", "c.wav"])
        self.assertEqual(self.errors.call_args.kwargs["task_id"], "1")

    def test_cancellation_syncs_once_before_joining_slow_prefetch_and_cancels_queued_work(self):
        import worker
        from worker_cancel import TaskCancelled

        release_decode = Event()
        synced = Event()
        load = self.load
        queued = []

        def blocked_load(name, *args):
            if name == "b.wav":
                self.next_started.set()
                release_decode.wait(timeout=5)
            return load(name, *args)

        def cancel(_name):
            self.assertTrue(self.next_started.wait(timeout=2))
            reader = self.separator._studio_batch_reader
            queued.append(reader.executor.submit(self.load, "c.wav", 48000, True))
            raise TaskCancelled()

        self.load = blocked_load
        self.on_process = cancel
        cuda = types.SimpleNamespace(is_initialized=lambda: True, synchronize=mock.Mock(side_effect=synced.set))
        with (
            mock.patch.dict(sys.modules, {"torch": types.SimpleNamespace(cuda=cuda)}),
            mock.patch.object(worker, "run_protocol_command", side_effect=lambda *_: self.run_batch("a.wav", "b.wav")),
            ThreadPoolExecutor(max_workers=1) as executor,
        ):
            command = executor.submit(worker.main, ["worker.py", "infer"])
            try:
                self.assertTrue(synced.wait(timeout=2))
                self.assertTrue(queued[0].cancelled())
                self.assertFalse(command.done())
            finally:
                release_decode.set()
            self.assertEqual(command.result(timeout=2), worker.CANCELLED_EXIT_CODE)
        cuda.synchronize.assert_called_once_with()
        self.assertIsNone(self.separator._studio_batch_reader)
        self.assertEqual([row[0] for row in self.loads], ["a.wav", "b.wav"])

    def test_cancelled_batch_does_not_keep_a_pending_load_on_the_separator(self):
        from worker_cancel import TaskCancelled

        def cancel(_name):
            raise TaskCancelled()
        self.on_process = cancel
        with self.assertRaises(TaskCancelled):
            self.run_batch("a.wav", "b.wav", "c.wav")
        self.assertIsNone(self.separator._studio_batch_reader)
        self.assertNotIn("c.wav", [row[0] for row in self.loads])
        self.on_process = lambda name: None
        self.assertEqual(self.run_batch("c.wav", "c.wav"), 0)
        self.assertEqual(self.processed, ["a.wav", "c.wav", "c.wav"])


class BatchInferenceLifecycleTests(unittest.TestCase):
    def test_invalid_inputs_only_fail_their_own_tasks(self) -> None:
        for invalid in (0, 1, 2, "tracks", "all"):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                tasks = []
                valid = []
                for index in range(3):
                    path = root / f"{index}.wav"
                    item = {"taskId": str(index), "input": str(path), "inputIndex": index + 7}
                    if invalid == "tracks" and index == 0:
                        path.touch()
                        item["audioTracks"] = [0]
                    elif invalid == "all" or index == invalid:
                        if index == 1:
                            item["input"] = ""
                    else:
                        path.touch()
                        valid.append(item)
                    tasks.append(item)
                separator = mock.Mock()
                separator.process_folder.side_effect = lambda path, *_: [path]
                separator.studio_outputs.return_value = []
                payload = {"taskId": "0", "tasks": tasks, "output": str(root / "out")}
                with mock.patch.object(worker_infer, "_prepare_separator", return_value=separator) as prepare, \
                     mock.patch.object(worker_infer, "separation_logging") as logs, \
                     mock.patch.object(worker_infer, "emit") as events, \
                     mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                    self.assertEqual(worker_infer.cmd_infer_batch(payload), 1)
                ids = [item["taskId"] for item in valid]
                code = "INFERENCE_FAILED" if invalid == "tracks" else "INPUT_NOT_FOUND"
                self.assertEqual([(e.kwargs["task_id"], e.args[0]) for e in errors.call_args_list],
                                 [(str(i), code) for i in range(3) if str(i) not in ids])
                for kind in ("task_started", "task_done"):
                    self.assertEqual([e.kwargs["task_id"] for e in events.call_args_list if e.args[0] == kind], ids)
                if not valid:
                    prepare.assert_not_called()
                    self.assertFalse((root / "out").exists())
                    continue
                self.assertEqual(prepare.call_count, 1)
                self.assertEqual(prepare.call_args.kwargs["task_id"], ids[0])
                self.assertEqual(logs.call_args.args[0], ids[0])
                self.assertEqual([e.kwargs["task_id"] for e in events.call_args_list
                                  if e.args[1].get("stage") == "checking_device"], ids[:1])
                self.assertEqual(separator.process_folder.call_args_list,
                                 [mock.call(item["input"], item["inputIndex"], None) for item in valid])

    def test_batch_model_failures_keep_the_recovery_code_for_unfinished_tasks(self) -> None:
        for error, code in ((worker_infer.ModelNotFoundError, "MODEL_NOT_FOUND"),
                            (worker_infer.ModelDownloadError, "MODEL_DOWNLOAD_FAILED")):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                source = Path(temporary) / "input.wav"
                source.touch()
                tasks = [{"taskId": "missing"}, *[{"taskId": key, "input": str(source)} for key in ("a", "b")]]
                with mock.patch.object(worker_infer, "_prepare_separator", side_effect=error("model issue")), \
                     mock.patch.object(worker_infer, "emit"), \
                     mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                    self.assertEqual(worker_infer.cmd_infer_batch({"tasks": tasks, "output": temporary}), 1)
                self.assertEqual([(e.kwargs["task_id"], e.args[0]) for e in errors.call_args_list],
                                 [("missing", "INPUT_NOT_FOUND"), ("a", code), ("b", code)])
                self.assertIn("model issue", errors.call_args.args[2])

    def test_denied_input_does_not_fail_other_items_before_or_during_inference(self):
        for stage in ("preflight", "processing"):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                paths = [root / f"{name}.wav" for name in "ABC"]
                for path in paths:
                    path.touch()
                tasks = [{"taskId": path.stem, "input": str(path)} for path in paths]
                separator = mock.Mock()
                separator.studio_outputs.return_value = []
                stat = Path.stat

                def inspect(path, *args, **kwargs):
                    if stage == "preflight" and path == paths[1]:
                        raise PermissionError(13, "Access denied", str(path))
                    return stat(path, *args, **kwargs)

                def process(path, *_):
                    if stage == "processing" and Path(path) == paths[1]:
                        raise PermissionError(13, "Access denied", path)
                    return [path]

                separator.process_folder.side_effect = process
                with (mock.patch.object(worker_infer, "_prepare_separator", return_value=separator),
                      mock.patch.object(Path, "stat", inspect),
                      mock.patch.object(worker_infer, "emit") as events,
                      mock.patch.object(worker_infer, "emit_error", return_value=1) as errors):
                    status = worker_infer.cmd_infer_batch({"tasks": tasks, "output": str(root / "out")})
                self.assertEqual(status, 1)
                self.assertEqual([(c.kwargs["task_id"], c.args[0]) for c in errors.call_args_list], [("B", "INPUT_READ_FAILED")])
                self.assertIn("Access denied", errors.call_args.args[1])
                self.assertEqual([c.kwargs["task_id"] for c in events.call_args_list if c.args[0] == "task_done"], ["A", "C"])

    def test_resolved_error_filename_is_still_attributed_to_the_selected_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tracks").mkdir()
            first, second = root / "first.wav", root / "second.wav"
            first.touch()
            second.touch()
            tasks = [
                {"taskId": "A", "input": str(root / "tracks" / ".." / first.name)},
                {"taskId": "B", "input": str(second)},
            ]
            separator = mock.Mock()
            separator.process_folder.side_effect = [PermissionError(13, "Access denied", str(first)), [second.name]]
            separator.studio_outputs.return_value = []
            with (mock.patch.object(worker_infer, "_prepare_separator", return_value=separator),
                  mock.patch.object(worker_infer, "emit") as events,
                  mock.patch.object(worker_infer, "emit_error", return_value=1) as errors):
                self.assertEqual(worker_infer.cmd_infer_batch({"tasks": tasks, "output": str(root / "out")}), 1)
            self.assertEqual([(e.kwargs["task_id"], e.args[0]) for e in errors.call_args_list], [("A", "INPUT_READ_FAILED")])
            self.assertEqual([e.kwargs["task_id"] for e in events.call_args_list if e.args[0] == "task_done"], ["B"])

    def test_denied_shared_output_still_stops_the_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = [root / "first.wav", root / "second.wav"]
            for path in paths:
                path.touch()
            tasks = [{"taskId": path.stem, "input": str(path)} for path in paths]
            separator = mock.Mock()
            separator.process_folder.side_effect = PermissionError(13, "Access denied", str(root / "out"))
            with (mock.patch.object(worker_infer, "_prepare_separator", return_value=separator),
                  mock.patch.object(worker_infer, "emit"),
                  mock.patch.object(worker_infer, "emit_error", return_value=1) as errors):
                self.assertEqual(worker_infer.cmd_infer_batch({"tasks": tasks, "output": str(root / "out")}), 1)
            self.assertEqual(separator.process_folder.call_count, 1)
            self.assertEqual([e.args[0] for e in errors.call_args_list], ["INFERENCE_FAILED", "INFERENCE_FAILED"])

    def test_missing_shared_file_is_not_misclassified_as_a_disappearing_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = [root / "first.wav", root / "second.wav"]
            for path in paths:
                path.touch()
            tasks = [{"taskId": path.stem, "input": str(path)} for path in paths]
            separator = mock.Mock()
            separator.process_folder.side_effect = FileNotFoundError(2, "Missing dependency", str(root / "shared.bin"))
            with (mock.patch.object(worker_infer, "_prepare_separator", return_value=separator),
                  mock.patch.object(worker_infer, "emit"),
                  mock.patch.object(worker_infer, "emit_error", return_value=1) as errors):
                status = worker_infer.cmd_infer_batch({"tasks": tasks, "output": str(root / "output")})
            self.assertEqual(status, 1)
            self.assertEqual(separator.process_folder.call_count, 1)
            self.assertEqual([(e.kwargs["task_id"], e.args[0]) for e in errors.call_args_list],
                             [("first", "INFERENCE_FAILED"), ("second", "INFERENCE_FAILED")])

    def test_missing_output_marks_the_batch_failed_without_stopping_later_tasks(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            first = root / "first.wav"
            second = root / "second.wav"
            first.touch()
            second.touch()

            class Separator:
                def process_folder(self, path: str, _input_index: int = 1, _audio_tracks: object = None) -> list[str]:
                    return [] if Path(path) == first else [path]

                def studio_outputs(self) -> list[dict[str, str]]:
                    return [{"path": str(root / "vocals.wav"), "stem": "vocals"}]

                def close(self) -> None:
                    pass

            payload = {
                "taskId": "batch",
                "model": "model.pth",
                "output": str(root / "outputs"),
                "outputLayout": "flat",
                "outputFormat": "wav",
                "tasks": [
                    {"taskId": "first-task", "input": str(first)},
                    {"taskId": "second-task", "input": str(second)},
                ],
            }
            emitted: list[tuple[str | None, str]] = []

            def emit_error(*_args, **kwargs):
                emitted.append((kwargs.get("task_id"), "error"))
                return 1

            with mock.patch.object(worker_infer, "_prepare_separator", return_value=Separator()), \
                 mock.patch.object(worker_infer, "emit", side_effect=lambda kind, _value, task_id=None: emitted.append((task_id, kind))), \
                 mock.patch.object(worker_infer, "emit_error", side_effect=emit_error):
                self.assertEqual(worker_infer.cmd_infer_batch(payload), 1)

            self.assertIn(("first-task", "error"), emitted)
            self.assertIn(("second-task", "task_done"), emitted)

    def test_later_failure_does_not_send_an_error_after_an_earlier_task_done(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            first = root / "first.wav"
            second = root / "second.wav"
            first.touch()
            second.touch()

            class Separator:
                def process_folder(self, path: str, _input_index: int = 1, _audio_tracks: object = None) -> list[str]:
                    if Path(path) == second:
                        raise RuntimeError("second failed")
                    return [path]

                def studio_outputs(self) -> list[dict[str, str]]:
                    return [{"path": str(root / "vocals.wav"), "stem": "vocals"}]

                def close(self) -> None:
                    pass

            payload = {
                "taskId": "batch",
                "model": "model.pth",
                "output": str(root / "outputs"),
                "outputLayout": "flat",
                "outputFormat": "wav",
                "tasks": [
                    {"taskId": "first-task", "input": str(first)},
                    {"taskId": "second-task", "input": str(second)},
                ],
            }
            emitted: list[tuple[str | None, str]] = []

            def emit_error(*_args, **kwargs):
                emitted.append((kwargs.get("task_id"), "error"))
                return 1

            with mock.patch.object(worker_infer, "_prepare_separator", return_value=Separator()), \
                 mock.patch.object(worker_infer, "emit", side_effect=lambda kind, _value, task_id=None: emitted.append((task_id, kind))), \
                 mock.patch.object(worker_infer, "emit_error", side_effect=emit_error):
                self.assertEqual(worker_infer.cmd_infer_batch(payload), 1)

            first_events = [kind for task_id, kind in emitted if task_id == "first-task"]
            second_events = [kind for task_id, kind in emitted if task_id == "second-task"]
            self.assertIn("task_done", first_events)
            self.assertNotIn("error", first_events)
            self.assertIn("error", second_events)

    def test_rapid_intermediate_progress_is_throttled_while_boundaries_always_emit(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audio = root / "song.wav"
            audio.write_bytes(b"audio")
            emitted = []
            clock = [100.0]

            class Separator:
                model_type = "mel_band_roformer"

                def process_folder(self, path, *_args):
                    cb = prepare.call_args.kwargs["progress_callback"]
                    cb(0, 100, "Separating")
                    for step in range(1, 50):
                        clock[0] += 0.005  # 5ms apart (well under 80ms throttle)
                        cb(step, 100, "Separating")
                    cb(100, 100, "Separating")
                    return [Path(path).name]

                def studio_outputs(self):
                    return [{"path": str(root / "vocals.wav"), "stem": "vocals"}]

                def close(self):
                    pass

            with mock.patch.object(worker_infer, "_prepare_separator", return_value=Separator()) as prepare, \
                 mock.patch.object(worker_infer, "_resolve_separator_device"), \
                 mock.patch.object(worker_infer.time, "monotonic", side_effect=lambda: clock[0]), \
                 mock.patch.object(worker_infer, "emit", side_effect=lambda kind, payload, task_id=None: emitted.append((kind, payload))):
                self.assertEqual(worker_infer.cmd_infer({
                    "taskId": "throttle-1", "model": "demo", "input": str(audio), "output": str(root),
                }), 0)
            progress = [payload["done"] for kind, payload in emitted if kind == "task_progress"]
            self.assertEqual(progress[0], 0.0)
            self.assertEqual(progress[-1], 100.0)
            self.assertLess(len(progress), 10)

    def test_batch_emits_task_started_lazily_per_file_without_startup_burst(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = []
            for idx in range(5):
                p = root / f"song-{idx}.wav"
                p.write_bytes(b"audio")
                files.append(p)
            started_before_prepare = []
            all_started = []

            def fake_prepare(**_kwargs):
                started_before_prepare.extend(all_started)
                sep = mock.Mock()
                sep.process_folder.side_effect = lambda path, *_: [Path(path).name]
                sep.studio_outputs.return_value = []
                return sep

            def record_emit(kind, _payload, task_id=None):
                if kind == "task_started":
                    all_started.append(task_id)

            payload = {
                "taskId": "b-0",
                "model": "demo",
                "output": str(root / "out"),
                "tasks": [{"taskId": f"b-{idx}", "input": str(p)} for idx, p in enumerate(files)],
            }
            with mock.patch.object(worker_infer, "_prepare_separator", side_effect=fake_prepare), \
                 mock.patch.object(worker_infer, "separation_logging"), \
                 mock.patch.object(worker_infer, "emit", side_effect=record_emit):
                self.assertEqual(worker_infer.cmd_infer_batch(payload), 0)
            self.assertEqual(started_before_prepare, ["b-0"])
            self.assertEqual(all_started, [f"b-{idx}" for idx in range(5)])


class SwallowedSeparateFailureTests(unittest.TestCase):
    def _build_separator(self, *, separate_side_effect, load_fails_first: bool = False):
        calls = []
        closed = []

        class FakeBaseSeparator:
            def __init__(self, **_kwargs):
                self.device = "cuda:0"
                self.device_ids = [0]
                self.logger = mock.Mock()
                self.model_type = "mel_band_roformer"
                self.config = types.SimpleNamespace(training=types.SimpleNamespace(instruments=["Vocals"]))
                self.store_dirs = {"Vocals": str(_kwargs.get("output_dir", ""))}
                self.save_as_folder = False
                self.output_format = "wav"
                self.audio_params = {}
                self.debug = False
                self.progress_callback = None

            def _stems_to_save(self):
                return ["Vocals"]

            def _stem_batches_to_save(self):
                return [["Vocals"]]

            def separate(self, audio, **_kwargs):
                calls.append(audio)
                if callable(separate_side_effect):
                    return separate_side_effect(len(calls), audio)
                raise separate_side_effect

            def process_folder(self, input_folder):
                path = Path(input_folder)
                if load_fails_first and path.name == "first.wav":
                    return []
                try:
                    self.separate(path.name, stems=["Vocals"])
                except Exception:
                    return []
                self._studio_last_outputs.append({"stem": "Vocals", "path": str(path.with_suffix(".out.wav"))})
                return [path.name]

            def process_audio_tracks(self, input_path, *, audio_tracks="all"):
                results = []
                for idx in audio_tracks:
                    record = {"index": idx, "success": False}
                    try:
                        self.separate(f"{Path(input_path).name}#track{idx}", stems=["Vocals"])
                        record["success"] = True
                    except Exception as exc:
                        record["error"] = str(exc)
                    results.append(record)
                return results

            def close(self):
                closed.append(True)

        fake_pymss = types.ModuleType("pymss")
        fake_pymss.MSSeparator = FakeBaseSeparator
        with mock.patch.dict(sys.modules, {"pymss": fake_pymss}):
            StudioSep = worker_infer._studio_separator_type()
        sep = StudioSep(output_naming=None, output_model="demo")
        sep._studio_cache_key = "cuda-cache-key"
        return sep, calls, closed

    def tearDown(self) -> None:
        worker_infer.release_cached_separator()

    def test_swallowed_cuda_fatal_error_in_single_file_forbids_reuse_and_preserves_error(self) -> None:
        import os
        import worker_protocol

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audio = root / "first.wav"
            audio.write_bytes(b"audio")
            sep, calls, closed = self._build_separator(
                separate_side_effect=RuntimeError("CUDA error: device-side assert triggered"),
            )
            worker_protocol.reset_request_reusable()
            with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}), \
                 mock.patch.object(worker_infer, "_prepare_separator", return_value=sep), \
                 mock.patch.object(worker_infer, "_resolve_separator_device"), \
                 mock.patch.object(worker_infer, "separation_logging"), \
                 mock.patch.object(worker_infer, "emit"), \
                 mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                status = worker_infer.cmd_infer({
                    "taskId": "single-cuda", "model": "demo", "input": str(audio), "output": str(root / "out"),
                })
            self.assertEqual(status, 1)
            self.assertEqual(len(calls), 1)
            self.assertFalse(worker_protocol.is_request_reusable())
            self.assertIsNone(worker_infer._SEPARATOR_CACHE["separator"])
            self.assertEqual(len(closed), 1)
            errors.assert_called_once()
            self.assertEqual(errors.call_args.args[:2], ("INFERENCE_FAILED", "CUDA error: device-side assert triggered"))
            self.assertIn("Traceback", errors.call_args.args[2])
            self.assertEqual(errors.call_args.kwargs, {"task_id": "single-cuda"})

    def test_swallowed_cuda_fatal_error_in_batch_aborts_remaining_files_and_forbids_reuse(self) -> None:
        import os
        import worker_protocol

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = [root / name for name in ("first.wav", "second.wav", "third.wav")]
            for p in paths:
                p.write_bytes(b"audio")
            sep, calls, closed = self._build_separator(
                separate_side_effect=RuntimeError("CUDA error: device-side assert triggered"),
            )
            payload = {
                "taskId": "batch-0",
                "model": "demo",
                "output": str(root / "out"),
                "tasks": [{"taskId": f"batch-{i}", "input": str(p)} for i, p in enumerate(paths)],
            }
            worker_protocol.reset_request_reusable()
            with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}), \
                 mock.patch.object(worker_infer, "_prepare_separator", return_value=sep), \
                 mock.patch.object(worker_infer, "separation_logging"), \
                 mock.patch.object(worker_infer, "emit") as events, \
                 mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                status = worker_infer.cmd_infer_batch(payload)
            self.assertEqual(status, 1)
            self.assertEqual(len(calls), 1)
            self.assertFalse(worker_protocol.is_request_reusable())
            self.assertIsNone(worker_infer._SEPARATOR_CACHE["separator"])
            self.assertEqual(len(closed), 1)
            self.assertFalse(any(call.args[0] == "task_done" for call in events.call_args_list))
            self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["batch-0", "batch-1", "batch-2"])
            for call in errors.call_args_list:
                self.assertEqual(call.args[:2], ("INFERENCE_FAILED", "CUDA error: device-side assert triggered"))
            self.assertIn("Traceback", errors.call_args_list[0].args[2])
            for skipped in errors.call_args_list[1:]:
                self.assertIn("Batch aborted", skipped.args[2])
                self.assertIn("batch-0", skipped.args[2])
                self.assertNotIn("Traceback", skipped.args[2])

    def test_swallowed_oom_in_batch_continues_next_file_but_retires_worker(self) -> None:
        import os
        import worker_protocol

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = [root / "first.wav", root / "second.wav"]
            for p in paths:
                p.write_bytes(b"audio")

            def fail_first_oom(call_idx, _audio):
                if call_idx == 1:
                    raise RuntimeError("CUDA out of memory")
                return {"Vocals": "ok"}

            sep, calls, closed = self._build_separator(separate_side_effect=fail_first_oom)
            payload = {
                "taskId": "oom-0",
                "model": "demo",
                "output": str(root / "out"),
                "tasks": [{"taskId": f"oom-{i}", "input": str(p)} for i, p in enumerate(paths)],
            }
            worker_protocol.reset_request_reusable()
            with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}), \
                 mock.patch.object(worker_infer, "_prepare_separator", return_value=sep), \
                 mock.patch.object(worker_infer, "separation_logging"), \
                 mock.patch.object(worker_infer, "emit") as events, \
                 mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                status = worker_infer.cmd_infer_batch(payload)
            self.assertEqual(status, 1)
            self.assertEqual(len(calls), 2)
            self.assertFalse(worker_protocol.is_request_reusable())
            self.assertIsNone(worker_infer._SEPARATOR_CACHE["separator"])
            self.assertEqual(len(closed), 1)
            self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["oom-0"])
            self.assertEqual(errors.call_args_list[0].args[:2], ("INFERENCE_FAILED", "CUDA out of memory"))
            done_ids = [call.kwargs["task_id"] for call in events.call_args_list if call.args[0] == "task_done"]
            self.assertEqual(done_ids, ["oom-1"])

    def test_benign_input_and_local_errors_continue_batch_and_stay_reusable(self) -> None:
        import os
        import worker_protocol

        for mode in ("load_fail", "local_separate_fail"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                worker_infer.release_cached_separator()
                root = Path(directory)
                paths = [root / "first.wav", root / "second.wav"]
                for p in paths:
                    p.write_bytes(b"audio")

                def separate_fn(_call_idx, audio):
                    if mode == "local_separate_fail" and audio == "first.wav":
                        raise ValueError("Unsupported sample count")
                    return {"Vocals": "ok"}

                sep, _calls, closed = self._build_separator(
                    separate_side_effect=separate_fn,
                    load_fails_first=(mode == "load_fail"),
                )
                payload = {
                    "taskId": "benign-0",
                    "model": "demo",
                    "output": str(root / "out"),
                    "tasks": [{"taskId": f"benign-{i}", "input": str(p)} for i, p in enumerate(paths)],
                }
                worker_protocol.reset_request_reusable()
                with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}), \
                     mock.patch.object(worker_infer, "_prepare_separator", return_value=sep), \
                     mock.patch.object(worker_infer, "separation_logging"), \
                     mock.patch.object(worker_infer, "emit") as events, \
                     mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                    status = worker_infer.cmd_infer_batch(payload)
                self.assertEqual(status, 1)
                self.assertTrue(worker_protocol.is_request_reusable())
                self.assertIs(worker_infer._SEPARATOR_CACHE["separator"], sep)
                self.assertEqual(closed, [])
                self.assertEqual([call.kwargs["task_id"] for call in errors.call_args_list], ["benign-0"])
                if mode == "local_separate_fail":
                    self.assertEqual(errors.call_args_list[0].args[1], "Unsupported sample count")
                done_ids = [call.kwargs["task_id"] for call in events.call_args_list if call.args[0] == "task_done"]
                self.assertEqual(done_ids, ["benign-1"])

    def test_swallowed_cuda_fatal_error_in_multi_track_short_circuits_later_tracks(self) -> None:
        import os
        import worker_protocol

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            video = root / "concert.mkv"
            video.write_bytes(b"video")
            sep, calls, closed = self._build_separator(
                separate_side_effect=RuntimeError("CUDA error: device-side assert triggered"),
            )
            worker_protocol.reset_request_reusable()
            with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}), \
                 mock.patch.object(worker_infer, "_prepare_separator", return_value=sep), \
                 mock.patch.object(worker_infer, "_resolve_separator_device"), \
                 mock.patch.object(worker_infer, "separation_logging"), \
                 mock.patch.object(worker_infer, "emit"), \
                 mock.patch.object(worker_infer, "emit_error", return_value=1) as errors:
                status = worker_infer.cmd_infer({
                    "taskId": "tracks-cuda",
                    "model": "demo",
                    "input": str(video),
                    "output": str(root / "out"),
                    "audioTracks": [1, 2],
                })
            self.assertEqual(status, 1)
            self.assertEqual(len(calls), 1)
            self.assertFalse(worker_protocol.is_request_reusable())
            self.assertIsNone(worker_infer._SEPARATOR_CACHE["separator"])
            self.assertEqual(len(closed), 1)
            self.assertEqual(errors.call_args.args[:2], ("INFERENCE_FAILED", "CUDA error: device-side assert triggered"))


class AudioParameterNormalizationTests(unittest.TestCase):
    def test_aac_is_forced_without_mutating_other_saved_audio_parameters(self) -> None:
        for codec in ["aac", " AAC ", "alac", "", None]:
            with self.subTest(codec=codec):
                payload = {"m4a_codec": codec, "m4a_bit_rate": "256k", "flac_bit_depth": "PCM_16"}
                original = dict(payload)
                normalized = worker_infer.normalize_audio_params(payload)
                self.assertEqual(normalized["m4a_codec"], "aac")
                self.assertEqual(normalized["m4a_bit_rate"], "256k")
                self.assertEqual(normalized["flac_bit_depth"], "PCM_16")
                self.assertEqual(payload, original)


if __name__ == "__main__":
    unittest.main()
