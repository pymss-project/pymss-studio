from __future__ import annotations

import json
import re
import socket
import ssl
import time
from importlib.machinery import PathFinder
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError

from worker_protocol import emit
from worker_proxy import (
    ProxyConfigError,
    configure_process_proxy,
    parse_proxy_config,
    proxy_urlopen,
    redacted_proxy,
)


def _safe_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _download_repository(source: str) -> str:
    # Use the bundled catalog, not a remote refresh or a Studio override.
    # It ships with the downloader and can be read without importing Torch.
    official = "pymss-project/pymss-models"
    spec = PathFinder.find_spec("pymss")
    if not spec or not spec.origin:
        return official  # The bootstrap interpreter can test proxies before installation.
    catalog = Path(spec.origin).parent / "resources" / "model_catalog.json"
    try:
        data = json.loads(catalog.read_bytes())
    except (OSError, ValueError):
        return official
    repositories = data.get("source_repository") if isinstance(data, dict) else None
    provider = "huggingface" if source in {"huggingface", "hf-mirror"} else "modelscope"
    url = repositories.get(provider) if isinstance(repositories, dict) else None
    if isinstance(url, str) and url.rstrip("/").endswith("/baicai1145/pymss"):
        return "baicai1145/pymss"
    return official


def _test_url_for_source(source: str) -> str:
    repo = _download_repository(source)
    urls = {
        "modelscope": f"https://www.modelscope.cn/api/v1/models/{repo}/repo/files?Revision=master&Recursive=true",
        "huggingface": f"https://huggingface.co/api/models/{repo}",
        "hf-mirror": f"https://hf-mirror.com/api/models/{repo}",
    }
    return urls.get(source, urls["modelscope"])


def _socks_authentication_failed(error: BaseException) -> bool:
    # Requests and urllib3 wrap PySocks failures several times. Classify by type;
    # exception messages may contain proxy credentials or the destination URL.
    try:
        from socks import SOCKS5AuthError
    except ImportError:
        return False
    seen: set[int] = set()
    cause: BaseException | None = error
    while cause is not None and id(cause) not in seen:
        if isinstance(cause, SOCKS5AuthError):
            return True
        seen.add(id(cause))
        cause = cause.__cause__ or (None if cause.__suppress_context__ else cause.__context__)
    return False


def _connection_error_details(exc: Exception) -> dict[str, str]:
    # Transport exception text can include proxy credentials or an entire URL.
    reason = exc
    if isinstance(exc, URLError) and not isinstance(exc, HTTPError):
        if isinstance(exc.reason, Exception):
            reason = exc.reason
        elif exc.__cause__ is not None:
            # proxy_urlopen preserves the requests exception as the cause of URLError.
            reason = exc.__cause__
            if _socks_authentication_failed(reason):
                return {"error": "SOCKS5 proxy authentication failed", "code": "PROXY_AUTH_REQUIRED"}
    # urllib uses HTTPError.code; the SOCKS transport wraps a requests exception.
    status = reason.code if isinstance(reason, HTTPError) else getattr(getattr(reason, "response", None), "status_code", None)
    if status is None and isinstance(exc, URLError) and isinstance(reason, OSError):
        # http.client reports a refused CONNECT as OSError, without a status attribute.
        # Only the numeric status in that specific format is safe to return.
        tunnel = re.match(r"Tunnel connection failed: ([1-5][0-9]{2})(?: |$)", str(reason))
        if tunnel:
            status = int(tunnel[1])
    if isinstance(status, int):
        details = {"error": f"Connection test failed (HTTP {status})"}
        if status == 407:
            details["code"] = "PROXY_AUTH_REQUIRED"
        return details
    if isinstance(reason, socket.gaierror):
        return {"error": "DNS lookup failed (getaddrinfo)"}
    if isinstance(reason, TimeoutError):
        return {"error": "Connection timed out"}
    if isinstance(reason, ConnectionRefusedError):
        return {"error": "Connection refused"}
    if isinstance(reason, ConnectionResetError):
        return {"error": "Connection reset"}
    if isinstance(reason, ssl.SSLCertVerificationError):
        return {"error": "TLS certificate verification failed"}
    errno = reason.errno if isinstance(reason, OSError) else None
    category = type(reason).__name__
    if isinstance(errno, int):
        category += f", errno {errno}"
    return {"error": f"Connection test failed ({category})"}


def cmd_test_connection(payload: dict[str, Any]) -> int:
    mode = str(payload.get("mode") or "system").strip().lower()
    raw_url = str(payload.get("url") or "")
    bypass = payload.get("bypass") or ""
    source = str(payload.get("source") or "modelscope").strip()
    timeout = _safe_int(payload.get("timeout"), 15) or 15
    try:
        config = parse_proxy_config({"mode": mode, "url": raw_url, "bypass": bypass})
    except ProxyConfigError as exc:
        emit("test_connection_result", {
            "ok": False,
            "code": exc.code,
            "error": f"{exc.code}: {exc}",
            "elapsedMs": 0,
            "mode": mode if mode in {"custom", "none", "system"} else "unknown",
            "proxy": "",
        })
        return 0

    try:
        # The test payload is authoritative even if the debounced settings sync
        # has not reached Rust yet.
        configure_process_proxy(config)
    except (ValueError, OSError) as exc:
        emit("test_connection_result", {
            "ok": False,
            "code": exc.code if isinstance(exc, ProxyConfigError) else "PROXY_CONFIGURATION_FAILED",
            "error": f"Cannot apply proxy settings ({type(exc).__name__})",
            "elapsedMs": 0,
            "mode": config.mode,
            "proxy": redacted_proxy(config),
        })
        return 0

    test_url = _test_url_for_source(source)
    started = time.time()
    try:
        with proxy_urlopen(test_url, timeout, config) as response:
            status_code = getattr(response, "status", 200)
            raw = response.read().decode("utf-8", errors="replace")
            elapsed = time.time() - started
            ip_addr = ""
            try:
                ip_addr = response.fp.raw._sock.getpeername()[0] if hasattr(response, "fp") else ""
            except Exception:
                pass
            data = {}
            try:
                data = json.loads(raw) if raw else {}
            except Exception:
                pass
            files_count = len(data.get("Data", {}).get("Files", [])) if isinstance(data, dict) else 0
            emit("test_connection_result", {
                "ok": True,
                "status": int(status_code),
                "ip": ip_addr,
                "filesCount": files_count,
                "elapsedMs": int(elapsed * 1000),
                "mode": config.mode,
                "proxy": redacted_proxy(config),
            })
            return 0
    except Exception as exc:
        elapsed = time.time() - started
        emit("test_connection_result", {
            "ok": False,
            **_connection_error_details(exc),
            "elapsedMs": int(elapsed * 1000),
            "mode": config.mode,
            "proxy": redacted_proxy(config),
        })
        return 0
