import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import worker_infer


class _Separator:
    def __init__(self):
        self.closed = False
        self._studio_cache_key = ("model",)

    def close(self):
        self.closed = True


class SeparatorCacheTests(unittest.TestCase):
    def setUp(self):
        worker_infer._SEPARATOR_CACHE["key"] = None
        worker_infer._SEPARATOR_CACHE["separator"] = None

    def tearDown(self):
        worker_infer._SEPARATOR_CACHE["key"] = None
        worker_infer._SEPARATOR_CACHE["separator"] = None

    def test_successful_job_keeps_the_loaded_separator(self):
        separator = _Separator()
        with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}):
            worker_infer._release_separator(separator, reuse=True)
        self.assertIs(worker_infer._SEPARATOR_CACHE["separator"], separator)
        self.assertFalse(separator.closed)

    def test_failed_job_unloads_the_separator(self):
        separator = _Separator()
        with mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}):
            worker_infer._release_separator(separator, reuse=False)
        self.assertIsNone(worker_infer._SEPARATOR_CACHE["separator"])
        self.assertTrue(separator.closed)

    def test_cache_key_changes_when_the_model_changes(self):
        first = worker_infer._separator_cache_key(
            {"model_type": "bs_roformer", "model_path": "a.ckpt", "config_path": "a.yaml"},
            device="xpu", device_ids=[0], use_tta=False, inference_params={"chunk_size": 1},
        )
        second = worker_infer._separator_cache_key(
            {"model_type": "bs_roformer", "model_path": "b.ckpt", "config_path": "a.yaml"},
            device="xpu", device_ids=[0], use_tta=False, inference_params={"chunk_size": 1},
        )
        self.assertNotEqual(first, second)

    def test_inference_settings_still_distinguish_cached_models(self):
        resolved = {"model_type": "bs_roformer", "model_path": "model.ckpt"}
        settings = {"device": "cpu", "device_ids": [0], "use_tta": False, "inference_params": {"use_amp": True}}
        key = worker_infer._separator_cache_key(resolved, **settings)
        for name, value in (
            ("device", "xpu"), ("device_ids", [1]), ("use_tta", True), ("inference_params", {"use_amp": False}),
        ):
            with self.subTest(name=name):
                self.assertNotEqual(key, worker_infer._separator_cache_key(resolved, **{**settings, name: value}))

    def test_cache_key_changes_when_a_model_file_is_replaced_at_the_same_path(self):
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory) / "model.ckpt"
            model.write_bytes(b"first")
            resolved = {"model_type": "bs_roformer", "model_path": str(model), "config_path": ""}

            def key():
                return worker_infer._separator_cache_key(
                    resolved, device="cpu", device_ids=[], use_tta=False, inference_params={},
                )

            before = key()
            self.assertEqual(before, key())
            model.write_bytes(b"replaced weights")
            os.utime(model, ns=(1_000_000_000, 1_000_000_000))
            self.assertNotEqual(before, key())

    def test_wav_job_reuses_model_and_rebinds_normalized_encoding_settings(self):
        resolved = {"model_type": "bs_roformer", "model_path": "model.ckpt"}
        separator = mock.Mock()
        separator.config.training.instruments = ["vocals"]
        load_model = mock.Mock(return_value=separator)
        payload = {"model": "model", "output": ".", "device": "cpu", "outputFormat": "wav"}

        def prepare(audio_params):
            return worker_infer._prepare_separator(
                payload={**payload, "audioParams": audio_params},
                task_id="job", progress_callback=None, logger=None,
            )

        with (
            mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}),
            mock.patch.object(worker_infer, "_studio_separator_type", return_value=load_model),
            mock.patch.object(worker_infer, "_resolve_studio_model", return_value=resolved),
            mock.patch.object(worker_infer, "emit"),
        ):
            first = prepare({"mp3_bit_rate": "128k"})
            worker_infer._release_separator(first, reuse=True)
            second = prepare({"mp3_bit_rate": "192k"})
            load_model.assert_called_once()
            self.assertIs(first, second)
            self.assertEqual(second.audio_params, worker_infer.normalize_audio_params({"mp3_bit_rate": "192k"}))
            worker_infer._release_separator(second, reuse=True)
            third = prepare({"wav_bit_depth": "PCM_16", "m4a_codec": "alac"})
            load_model.assert_called_once()
            self.assertEqual(third.audio_params["wav_bit_depth"], "PCM_16")
            self.assertEqual(third.audio_params["mp3_bit_rate"], "320k")
            self.assertEqual(third.audio_params["m4a_codec"], "aac")

    def test_cache_miss_releases_old_model_before_loading_new_model(self):
        previous = _Separator()
        resolved = {"model_type": "bs_roformer", "model_path": "new.ckpt"}

        def load_model(**kwargs):
            self.assertTrue(previous.closed)
            self.assertIsNone(worker_infer._SEPARATOR_CACHE["separator"])
            self.assertEqual(kwargs["model_path"], "new.ckpt")
            return _Separator()

        with (
            mock.patch.dict(os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "1"}),
            mock.patch.object(worker_infer, "_studio_separator_type", return_value=load_model),
            mock.patch.object(worker_infer, "_resolve_studio_model", return_value=resolved),
            mock.patch.object(worker_infer, "emit"),
        ):
            worker_infer._release_separator(previous, reuse=True)
            current = worker_infer._prepare_separator(
                payload={"model": "next", "output": ".", "device": "cpu"},
                task_id="next", progress_callback=None, logger=None,
            )

        self.assertIsNot(current, previous)


if __name__ == "__main__":
    unittest.main()
