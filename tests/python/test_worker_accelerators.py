import types
import unittest
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap
else:
    import _bootstrap as _worker_test_bootstrap

import worker_accelerators


def vendor_device(count=2, available=True, names=("Device A", "Device B"), memory=32 * 1024 ** 3):
    return types.SimpleNamespace(
        is_available=lambda: available,
        device_count=lambda: count,
        get_device_name=lambda index: names[index],
        get_device_properties=lambda index: types.SimpleNamespace(total_memory=memory),
    )


class AcceleratorInventoryTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(worker_accelerators, "_vendor_backends", return_value=[])
        self.vendor_backends = patcher.start()
        self.addCleanup(patcher.stop)

    def test_cuda_lists_every_device_id_even_when_a_name_could_not_be_read(self):
        env = {"torchBackend": "cuda", "cudaAvailable": True, "cudaDeviceCount": 2,
               "cudaDevices": [{"id": 1, "name": "GPU B", "totalMemoryBytes": 8}]}
        with mock.patch.object(worker_accelerators, "_cuda_vendor", return_value="nvidia"):
            inventory = worker_accelerators.accelerator_inventory(object(), env)
        self.assertEqual(inventory, [{"backend": "cuda", "vendor": "nvidia", "available": True,
                                      "devices": [{"id": 0}, {"id": 1, "name": "GPU B", "totalMemoryBytes": 8}]}])

    def test_unavailable_cuda_build_is_reported_without_devices(self):
        env = {"torchBackend": "rocm", "cudaAvailable": False, "cudaDeviceCount": 1, "cudaDevices": [{"id": 0, "name": "GPU"}]}
        inventory = worker_accelerators.accelerator_inventory(object(), env)
        self.assertEqual(inventory, [{"backend": "rocm", "vendor": "rocm", "available": False, "devices": []}])

    def test_domestic_gpu_behind_the_cuda_api_keeps_the_cuda_backend(self):
        env = {"torchBackend": "cuda", "cudaAvailable": True, "cudaDeviceCount": 1, "cudaDevices": [{"id": 0, "name": "DCU K100"}]}
        with mock.patch.dict("sys.modules", {"pymss_core.device": types.SimpleNamespace(detect_vendor=lambda device_type: "hygon")}):
            inventory = worker_accelerators.accelerator_inventory(object(), env)
        self.assertEqual((inventory[0]["backend"], inventory[0]["vendor"]), ("cuda", "hygon"))

    def test_xpu_and_apple_backends(self):
        env = {"torchBackend": "xpu", "xpuAvailable": True, "xpuDeviceCount": 0, "xpuDevices": []}
        self.assertEqual(worker_accelerators.accelerator_inventory(object(), env),
                         [{"backend": "xpu", "vendor": "xpu", "available": True, "devices": [{"id": 0}]}])
        env = {"torchBackend": "cpu", "mlxAvailable": True, "mpsAvailable": True}
        self.assertEqual([item["backend"] for item in worker_accelerators.accelerator_inventory(object(), env)], ["mlx", "mps"])

    def test_cpu_build_without_extensions_has_no_accelerators(self):
        self.assertEqual(worker_accelerators.accelerator_inventory(object(), {"torchBackend": "cpu"}), [])


class VendorBackendTests(unittest.TestCase):
    def core_device(self, prepare):
        profiles = {
            "npu": types.SimpleNamespace(vendor="ascend", plugin="torch_npu", device_type="npu"),
            "musa": types.SimpleNamespace(vendor="moore", plugin="torch_musa", device_type="musa"),
            "moore": types.SimpleNamespace(vendor="moore", plugin="torch_musa", device_type="musa"),
            "tpu": types.SimpleNamespace(vendor="tpu", plugin="torch_tpu", device_type="tpu"),
            "cuda": types.SimpleNamespace(vendor="nvidia", plugin=None, device_type="cuda"),
        }
        return types.SimpleNamespace(
            DEVICE_ALIASES=("cpu", "cuda", "npu", "musa", "moore", "tpu"),
            profile_for_alias=profiles.get,
            prepare_device_alias=prepare,
        )

    def test_vendor_list_comes_from_pymss_core_once_per_vendor_without_tpu(self):
        with mock.patch.dict("sys.modules", {"pymss_core.device": self.core_device(lambda alias: alias)}):
            self.assertEqual(worker_accelerators._vendor_backends(),
                             [("npu", "ascend", "torch_npu", "npu"), ("musa", "moore", "torch_musa", "musa")])

    def test_installed_extension_reports_its_devices(self):
        torch = types.SimpleNamespace(npu=vendor_device())
        with mock.patch.dict("sys.modules", {"pymss_core.device": self.core_device(lambda alias: "npu")}), \
             mock.patch.object(worker_accelerators, "_plugin_installed", side_effect=lambda plugin: plugin == "torch_npu"):
            inventory = worker_accelerators.accelerator_inventory(torch, {"torchBackend": "cpu"})
        self.assertEqual(inventory, [{"backend": "npu", "vendor": "ascend", "available": True, "devices": [
            {"id": 0, "name": "Device A", "totalMemoryBytes": 32 * 1024 ** 3},
            {"id": 1, "name": "Device B", "totalMemoryBytes": 32 * 1024 ** 3},
        ]}])

    def test_extension_that_fails_to_load_is_reported_with_the_error(self):
        def prepare(alias):
            raise ImportError("libascendcl.so: cannot open shared object file")

        with mock.patch.dict("sys.modules", {"pymss_core.device": self.core_device(prepare)}), \
             mock.patch.object(worker_accelerators, "_plugin_installed", side_effect=lambda plugin: plugin == "torch_npu"):
            inventory = worker_accelerators.accelerator_inventory(types.SimpleNamespace(), {"torchBackend": "cpu"})
        self.assertEqual(len(inventory), 1)
        self.assertFalse(inventory[0]["available"])
        self.assertIn("libascendcl.so", inventory[0]["error"])

    def test_extension_without_visible_devices_is_unavailable(self):
        torch = types.SimpleNamespace(musa=vendor_device(available=False))
        with mock.patch.dict("sys.modules", {"pymss_core.device": self.core_device(lambda alias: "musa")}), \
             mock.patch.object(worker_accelerators, "_plugin_installed", side_effect=lambda plugin: plugin == "torch_musa"):
            inventory = worker_accelerators.accelerator_inventory(torch, {"torchBackend": "cpu"})
        self.assertEqual(inventory, [{"backend": "musa", "vendor": "moore", "available": False, "devices": []}])

    def test_stack_exposing_devices_through_cuda_is_left_to_the_cuda_entry(self):
        with mock.patch.dict("sys.modules", {"pymss_core.device": self.core_device(lambda alias: "cuda")}), \
             mock.patch.object(worker_accelerators, "_plugin_installed", return_value=True):
            self.assertEqual(worker_accelerators.accelerator_inventory(types.SimpleNamespace(), {"torchBackend": "cpu"}), [])

    def test_known_extensions_are_probed_before_pymss_core_is_installed(self):
        torch = types.SimpleNamespace(npu=vendor_device(count=1, names=("Ascend 910B",)))
        imported = []
        with mock.patch.dict("sys.modules", {"pymss_core.device": None}),              mock.patch.object(worker_accelerators, "_plugin_installed", side_effect=lambda plugin: plugin == "torch_npu"),              mock.patch.object(worker_accelerators.importlib, "import_module", side_effect=imported.append):
            self.assertEqual(worker_accelerators._vendor_backends(), list(worker_accelerators._KNOWN_VENDOR_BACKENDS))
            inventory = worker_accelerators.accelerator_inventory(torch, {"torchBackend": "cpu"})
        self.assertEqual(imported, ["torch_npu"])
        self.assertEqual(inventory, [{"backend": "npu", "vendor": "ascend", "available": True, "devices": [
            {"id": 0, "name": "Ascend 910B", "totalMemoryBytes": 32 * 1024 ** 3}]}])

    def test_older_supa_releases_without_pymss_core_are_left_to_the_cuda_entry(self):
        with mock.patch.dict("sys.modules", {"pymss_core.device": None}),              mock.patch.object(worker_accelerators.importlib, "import_module"):
            self.assertEqual(worker_accelerators._prepare_vendor(types.SimpleNamespace(), "supa", "torch_br", "supa"), "cuda")

    def test_missing_extension_is_not_imported(self):
        prepare = mock.Mock()
        with mock.patch.dict("sys.modules", {"pymss_core.device": self.core_device(prepare)}), \
             mock.patch.object(worker_accelerators, "_plugin_installed", return_value=False):
            self.assertEqual(worker_accelerators.accelerator_inventory(types.SimpleNamespace(), {"torchBackend": "cpu"}), [])
        prepare.assert_not_called()


if __name__ == "__main__":
    unittest.main()
