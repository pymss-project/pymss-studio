"""Studio-side integration with pymss's remote catalog.

These tests keep the worker hermetic: they patch ``_model_catalog_path`` to a
temporary packaged catalog and ``_catalog_remote_module`` to a stand-in that
models ``pymss.catalog_remote``'s resolution contract. No real network or
user cache directory is touched. A separate integration class loads the real
``catalog_remote.py`` from a pymss source checkout when one is available and
skips otherwise.
"""

import importlib.util
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap
else:
    import _bootstrap as _worker_test_bootstrap

import worker_models


TEST_URL = "https://catalog.test/catalog.json"
TEST_TTL = 86400.0


def model_entry(name, category="test"):
    return {
        "name": name,
        "aliases": [],
        "model_type": "bs_roformer",
        "architecture": "bs_roformer",
        "supported": True,
        "unsupported_reason": "",
        "relpath": f"{category}/{name}",
        "config_relpath": f"{category}/{name}.yaml",
        "auxiliary_relpaths": [],
        "size_bytes": 1024,
        "sha256": "",
        "primary_category": category,
        "primary_category_cn": category,
        "secondary_category": "",
        "secondary_category_cn": "",
        "target_stem": "vocals",
    }


def catalog_with(name, category="test"):
    return {"schema_version": 1, "models": [model_entry(name, category)]}


class FakeCatalogRemote:
    """Minimal stand-in for ``pymss.catalog_remote``'s resolution contract.

    It mirrors only the behaviour the worker depends on: fresh cache short
    circuits the network, a 200 response updates the cache, failures degrade to
    a stale cache and then the packaged catalog.
    """

    class CatalogResponse:
        def __init__(self, status, data, raw, headers, unchanged=False):
            self.status = status
            self.data = data
            self.raw = raw
            self.headers = headers
            self.unchanged = unchanged

    def __init__(self):
        self.fetch_result = None
        self.fetch_error = None
        self.fetch_calls = []
        self.resolved_source = None

    def _cache_dir(self):
        return Path(os.environ["PYMSS_CATALOG_CACHE_DIR"])

    def _load_cache(self):
        cache_dir = self._cache_dir()
        try:
            raw = (cache_dir / "catalog.json").read_bytes()
            data = json.loads(raw.decode("utf-8"))
        except (OSError, ValueError):
            return None
        if not (isinstance(data, dict) and isinstance(data.get("models"), list)):
            return None
        meta = {}
        try:
            loaded = json.loads((cache_dir / "catalog.meta.json").read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta = loaded
        except (OSError, ValueError):
            pass
        return data, raw, meta

    def _is_fresh(self, meta):
        try:
            fetched_at = datetime.fromisoformat(str(meta["fetched_at"]).replace("Z", "+00:00"))
        except (KeyError, ValueError):
            return False
        ttl = float(os.environ.get("PYMSS_CATALOG_TTL", TEST_TTL))
        return (datetime.now(timezone.utc) - fetched_at).total_seconds() < ttl

    def fetch_remote_catalog(self, meta, deadline):
        self.fetch_calls.append(meta)
        if self.fetch_error is not None:
            raise self.fetch_error
        return self.fetch_result

    def resolve_catalog(self, builtin_loader):
        cache_dir = self._cache_dir()
        cached = self._load_cache()
        if cached is not None and self._is_fresh(cached[2]):
            self.resolved_source = "cache"
            return cached[0], {"source": "cache"}

        offline = os.environ.get("PYMSS_CATALOG_OFFLINE", "").strip().lower() in {"1", "true", "yes", "on"}
        if not offline:
            try:
                result = self.fetch_remote_catalog(cached[2] if cached is not None else None, time.monotonic() + 8)
            except Exception:  # noqa: BLE001 - mirrors catalog_remote's silent failure
                result = None
            if result is not None and result.status == 200 and result.data is not None:
                raw = result.raw
                if raw is None:
                    raw = json.dumps(result.data, ensure_ascii=False).encode("utf-8")
                meta = {
                    "url": TEST_URL,
                    "fetched_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
                }
                cache_dir.mkdir(parents=True, exist_ok=True)
                (cache_dir / "catalog.json").write_bytes(raw)
                (cache_dir / "catalog.meta.json").write_text(json.dumps(meta), encoding="utf-8")
                self.resolved_source = "remote"
                return result.data, {"source": "remote"}

        if cached is not None:
            self.resolved_source = "cache"
            return cached[0], {"source": "cache"}

        self.resolved_source = "builtin"
        return builtin_loader(), {"source": "builtin"}


class NoNetworkFakeCatalogRemote(FakeCatalogRemote):
    def fetch_remote_catalog(self, meta, deadline):
        raise AssertionError("the network must not be used when the cache is fresh")


def _real_catalog_remote_source():
    """Locate the real module from a source checkout, if one is available."""
    candidates = []
    root = os.environ.get("PYMSS_SOURCE_ROOT")
    if root:
        candidates.append(Path(root) / "pymss" / "catalog_remote.py")
    try:
        import pymss  # type: ignore

        candidates.append(Path(pymss.__file__).resolve().parent / "catalog_remote.py")
    except Exception:
        pass
    for candidate in candidates:
        try:
            if candidate.is_file():
                return candidate
        except OSError:
            continue
    return None


REAL_CATALOG_REMOTE_SOURCE = _real_catalog_remote_source()


class CatalogRemoteBase(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, True)
        self.cache_dir = self.root / "cache"
        self.packaged = self.root / "model_catalog.json"
        self.packaged.write_text(json.dumps(catalog_with("packaged.ckpt", "packaged")), encoding="utf-8")

        self.env = mock.patch.dict(os.environ, {
            "PYMSS_CATALOG_CACHE_DIR": str(self.cache_dir),
            "PYMSS_CATALOG_TTL": str(TEST_TTL),
            "PYMSS_CATALOG_URL": TEST_URL,
            "PYMSS_CATALOG_OFFLINE": "0",
        })
        self.env.start()
        self.addCleanup(self.env.stop)

        self.path_patch = mock.patch.object(
            worker_models, "_model_catalog_path", return_value=self.packaged,
        )
        self.path_patch.start()
        self.addCleanup(self.path_patch.stop)

        self.addCleanup(worker_models._model_catalog_path.cache_clear)
        self.addCleanup(worker_models._catalog_remote_module.cache_clear)
        self.addCleanup(worker_models.load_model_catalog.cache_clear)
        worker_models.load_model_catalog.cache_clear()

    def write_cache(self, data, fetched_at=None):
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        (self.cache_dir / "catalog.json").write_bytes(raw)
        fetched_at = fetched_at or datetime.now(timezone.utc).replace(microsecond=0)
        meta = {"url": TEST_URL, "fetched_at": fetched_at.isoformat()}
        (self.cache_dir / "catalog.meta.json").write_text(json.dumps(meta), encoding="utf-8")

    def use_module(self, module):
        return mock.patch.object(worker_models, "_catalog_remote_module", return_value=module)


class FreshCacheTests(CatalogRemoteBase):
    def test_fresh_cache_short_circuits_network_and_packaged_catalog(self):
        self.write_cache(catalog_with("cache.ckpt", "cache"))
        fake = NoNetworkFakeCatalogRemote()

        with self.use_module(fake):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["cache.ckpt"])
        self.assertEqual(fake.fetch_calls, [])
        self.assertEqual(fake.resolved_source, "cache")


class RemoteSuccessTests(CatalogRemoteBase):
    def test_remote_catalog_is_used_and_cache_is_written(self):
        remote_data = catalog_with("remote.ckpt", "remote")
        fake = FakeCatalogRemote()
        fake.fetch_result = fake.CatalogResponse(
            200, remote_data, json.dumps(remote_data).encode("utf-8"), {"etag": '"abc"'}, False,
        )

        with self.use_module(fake):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["remote.ckpt"])
        self.assertEqual(fake.resolved_source, "remote")
        self.assertEqual(len(fake.fetch_calls), 1)

        written = json.loads((self.cache_dir / "catalog.json").read_text(encoding="utf-8"))
        self.assertEqual([item["name"] for item in written["models"]], ["remote.ckpt"])
        meta = json.loads((self.cache_dir / "catalog.meta.json").read_text(encoding="utf-8"))
        self.assertIn("fetched_at", meta)


class OfflineAndFailureTests(CatalogRemoteBase):
    def test_offline_uses_stale_cache(self):
        self.write_cache(
            catalog_with("stale.ckpt", "stale"),
            fetched_at=datetime.now(timezone.utc) - timedelta(days=2),
        )
        fake = FakeCatalogRemote()

        with mock.patch.dict(os.environ, {"PYMSS_CATALOG_OFFLINE": "1"}), self.use_module(fake):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["stale.ckpt"])
        self.assertEqual(fake.fetch_calls, [])

    def test_offline_without_cache_uses_packaged_catalog(self):
        fake = FakeCatalogRemote()
        stdout, stderr = io.StringIO(), io.StringIO()

        with mock.patch.dict(os.environ, {"PYMSS_CATALOG_OFFLINE": "1"}), \
             self.use_module(fake), redirect_stdout(stdout), redirect_stderr(stderr):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["packaged.ckpt"])
        self.assertEqual(fake.fetch_calls, [])
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "")

    def test_fetch_failure_uses_stale_cache(self):
        self.write_cache(
            catalog_with("stale.ckpt", "stale"),
            fetched_at=datetime.now(timezone.utc) - timedelta(days=2),
        )
        fake = FakeCatalogRemote()
        fake.fetch_error = urllib.error.URLError("no network")
        stdout, stderr = io.StringIO(), io.StringIO()

        with self.use_module(fake), redirect_stdout(stdout), redirect_stderr(stderr):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["stale.ckpt"])
        self.assertEqual(len(fake.fetch_calls), 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "")

    def test_fetch_failure_without_cache_uses_packaged_catalog(self):
        fake = FakeCatalogRemote()
        fake.fetch_error = urllib.error.URLError("no network")

        with self.use_module(fake):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["packaged.ckpt"])
        self.assertEqual(len(fake.fetch_calls), 1)


class ModuleLoadFailureTests(CatalogRemoteBase):
    def test_missing_module_uses_packaged_catalog(self):
        with self.use_module(None):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["packaged.ckpt"])

    def test_module_import_failure_uses_packaged_catalog(self):
        broken = mock.Mock(side_effect=ImportError("pymss unavailable"))

        with mock.patch.object(worker_models, "_catalog_remote_module", broken):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["packaged.ckpt"])

    def test_resolve_failure_uses_packaged_catalog(self):
        broken = mock.Mock()
        broken.resolve_catalog.side_effect = RuntimeError("cache exploded")

        with self.use_module(broken):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["packaged.ckpt"])

    def test_malformed_payload_uses_packaged_catalog(self):
        broken = mock.Mock()
        broken.resolve_catalog.return_value = ({"models": "not-a-list"}, {"source": "remote"})

        with self.use_module(broken):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["packaged.ckpt"])


class DebugOverlayOutermostTests(CatalogRemoteBase):
    def test_debug_overlay_applies_on_top_of_remote_aware_base(self):
        self.write_cache(catalog_with("remote.ckpt", "remote"))
        fake = NoNetworkFakeCatalogRemote()
        debug_catalog = self.root / "debug" / "model-catalog.json"
        debug_catalog.parent.mkdir(parents=True, exist_ok=True)
        debug_catalog.write_text(json.dumps({
            "schema_version": 1,
            "storage_format": "overlay-v1",
            "models": [],
            "overrides": {"remote.ckpt": {"primary_category_cn": "覆盖"}},
            "removed": [],
        }), encoding="utf-8")

        worker_models.load_model_catalog.cache_clear()
        with self.use_module(fake), mock.patch.object(
            worker_models, "_debug_catalog_path", return_value=debug_catalog,
        ):
            catalog = worker_models.load_model_catalog()

        names = [entry.name for entry in catalog["models"]]
        self.assertEqual(names, ["remote.ckpt"])
        self.assertEqual(catalog["models"][0].primary_category_cn, "覆盖")
        self.assertTrue(catalog["debug_status"]["active"])
        self.assertEqual(catalog["debug_status"]["changedModels"], ["remote.ckpt"])


@unittest.skipUnless(
    REAL_CATALOG_REMOTE_SOURCE is not None,
    "pymss catalog_remote.py source is not available",
)
class RealCatalogRemoteIntegrationTests(CatalogRemoteBase):
    def load_real_module(self):
        spec = importlib.util.spec_from_file_location(
            "test_real_catalog_remote", REAL_CATALOG_REMOTE_SOURCE,
        )
        self.assertIsNotNone(spec)
        module = importlib.util.module_from_spec(spec)
        # dataclasses needs the module in sys.modules while it processes types.
        sys.modules["test_real_catalog_remote"] = module
        spec.loader.exec_module(module)
        return module

    def test_real_resolve_uses_fresh_cache_without_network(self):
        self.write_cache(catalog_with("cache.ckpt", "cache"))
        real = self.load_real_module()
        real.fetch_remote_catalog = mock.Mock(side_effect=AssertionError("network must not be used"))

        with self.use_module(real):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["cache.ckpt"])
        real.fetch_remote_catalog.assert_not_called()

    def test_real_resolve_fetches_and_writes_cache(self):
        remote_data = catalog_with("remote.ckpt", "remote")
        raw = json.dumps(remote_data).encode("utf-8")
        real = self.load_real_module()
        real.fetch_remote_catalog = mock.Mock(
            return_value=real.CatalogResponse(200, remote_data, raw, {}, False),
        )

        with self.use_module(real):
            data = worker_models._base_catalog_data()

        self.assertEqual([item["name"] for item in data["models"]], ["remote.ckpt"])
        self.assertEqual(
            json.loads((self.cache_dir / "catalog.json").read_text(encoding="utf-8")),
            remote_data,
        )
        meta = json.loads((self.cache_dir / "catalog.meta.json").read_text(encoding="utf-8"))
        self.assertEqual(meta["sha256"], hashlib.sha256(raw).hexdigest())


if __name__ == "__main__":
    unittest.main()
