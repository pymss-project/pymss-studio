"""Make the worker modules importable for package and direct-file test runs."""

import os
import sys
import tempfile
from pathlib import Path


WORKER_DIR = Path(__file__).resolve().parents[2] / "python"
worker_path = str(WORKER_DIR)
if worker_path not in sys.path:
    sys.path.insert(0, worker_path)

# Worker tests never fetch the remote model catalog or reuse a user cache;
# tests of that path set these variables explicitly.
os.environ.setdefault("PYMSS_CATALOG_OFFLINE", "1")
os.environ.setdefault("PYMSS_CATALOG_CACHE_DIR", os.path.join(tempfile.gettempdir(), "pymss-studio-test-catalog-cache"))
