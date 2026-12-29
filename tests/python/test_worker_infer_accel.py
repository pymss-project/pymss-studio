from __future__ import annotations

import types
import unittest
from unittest import mock

if __package__:
    from . import _bootstrap  # noqa: F401
else:
    import _bootstrap  # noqa: F401
import worker_infer_accel


class _RoformerModel:
    def __init__(self) -> None:
        self.half_calls = 0
        self.band_split = object()

    def half(self) -> "_RoformerModel":
        self.half_calls += 1
        return self

    def modules(self) -> list[object]:
        return [self]


def _cuda_torch(total_memory: int) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        version=types.SimpleNamespace(hip=None),
        device=lambda value: types.SimpleNamespace(type="cuda", index=0),
        cuda=types.SimpleNamespace(
            get_device_properties=lambda index: types.SimpleNamespace(total_memory=total_memory),
        ),
        backends=types.SimpleNamespace(
            cuda=types.SimpleNamespace(matmul=types.SimpleNamespace(allow_tf32=False)),
            cudnn=types.SimpleNamespace(allow_tf32=False),
        ),
    )


class OptimizeSeparatorInferenceTests(unittest.TestCase):
    def test_precision_stays_with_the_kernel(self):
        # Pure FP16 RoFormer weights turn chunks containing digital silence into NaN,
        # which the overlap-add replaces with zeros (silent song intros and endings). TF32
        # matmul likewise makes GUI output drift from the CLI.
        model = _RoformerModel()
        separator = types.SimpleNamespace(
            model=model,
            config=types.SimpleNamespace(inference={"batch_size": 1, "use_amp": True}),
            model_type="bs_roformer",
            device="cuda:0",
        )
        torch_mod = _cuda_torch(8 * 1024 ** 3)
        with mock.patch.dict(worker_infer_accel.os.environ, {}, clear=True):
            result = worker_infer_accel.optimize_separator_inference(
                separator,
                torch_mod=torch_mod,
                platform="win32",
            )

        self.assertEqual(model.half_calls, 0)
        self.assertTrue(separator.config.inference["use_amp"])
        self.assertNotIn("fp16Weights", result)
        self.assertNotIn("tf32", result)
        self.assertFalse(torch_mod.backends.cuda.matmul.allow_tf32)
        self.assertNotIn("autoBatchSize", result)
        self.assertEqual(separator.config.inference["batch_size"], 1)

    def test_batch_is_preserved_independently_of_vram_and_platform(self):
        for platform, gib in (("win32", 8), ("linux", 16)):
            for batch in (1, 2, 4, 8):
                with self.subTest(platform=platform, batch=batch):
                    config = types.SimpleNamespace(inference={"batch_size": batch})
                    sep = types.SimpleNamespace(model=_RoformerModel(), model_type="bs_roformer", config=config, device="cuda:0")
                    worker_infer_accel.optimize_separator_inference(sep, torch_mod=_cuda_torch(gib * 1024**3), platform=platform)
                    self.assertEqual(config.inference, {"batch_size": batch})

    def test_windows_sdpa_guard_keeps_batch_and_wraps_attention_once(self):
        for device, hip in (("xpu", None), ("cuda", "7.2")):
            with self.subTest(device=device), mock.patch.dict(worker_infer_accel.os.environ, {}, clear=True):
                torch = _cuda_torch(16 * 1024**3)
                torch.version.hip = hip
                torch.device = lambda value: types.SimpleNamespace(type=device, index=0)
                model = _RoformerModel()
                model.flash = True
                attention = model._attention = mock.Mock()
                config = types.SimpleNamespace(inference={"batch_size": 1})
                sep = types.SimpleNamespace(model=model, config=config, model_type="bs_roformer", device=device)
                for count in (1, 0):
                    result = worker_infer_accel.optimize_separator_inference(sep, torch_mod=torch, platform="win32")
                    self.assertEqual(result["winSdpaGuardCount"], count)
                query = mock.Mock()
                query.is_contiguous.return_value = False
                model._attention(query, None, None)
                attention.assert_called_once_with(query.contiguous.return_value, None, None)
                self.assertEqual(config.inference["batch_size"], 1)


if __name__ == "__main__":
    unittest.main()
