import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap
else:
    import _bootstrap as _worker_test_bootstrap

from worker_connection import _test_url_for_source
from worker_proxy import ProxyConfigError, configure_process_proxy, effective_proxy_url, parse_proxy_config, redacted_proxy


class ProxyConfigTests(unittest.TestCase):
    def test_http_proxy_with_credentials_is_redacted(self):
        config = parse_proxy_config({"mode": "custom", "url": "https://user:secret@example.com:8443"})
        self.assertEqual(redacted_proxy(config), "https://example.com:8443")
        self.assertEqual(effective_proxy_url(config), "https://user:secret@example.com:8443")

    def test_socks5_proxy_passes_through_for_pymss(self):
        # pymss 2.1.1+ routes SOCKS itself (PySocks via pymss[proxy]) and decides
        # the downloader (aria2c cannot do SOCKS); the worker no longer translates
        # proxy settings into aria2c arguments.
        config = parse_proxy_config({"mode": "custom", "url": "socks5h://127.0.0.1:1080"})
        self.assertEqual(effective_proxy_url(config), "socks5h://127.0.0.1:1080")

    def test_bypass_accepts_common_separators(self):
        config = parse_proxy_config({"mode": "custom", "url": "127.0.0.1:7890", "bypass": "localhost; 127.0.0.1\n*.local"})
        self.assertEqual(config.bypass, ("localhost", "127.0.0.1", "*.local"))

    def test_invalid_proxy_url_has_stable_error_code(self):
        with self.assertRaises(ProxyConfigError) as raised:
            parse_proxy_config({"mode": "custom", "url": "ftp://127.0.0.1:21"})
        self.assertEqual(raised.exception.code, "UNSUPPORTED_PROXY_SCHEME")

    def test_connection_url_follows_download_source(self):
        # The connection test is available before installing a runtime.
        with mock.patch.object(sys, "path", []):
            self.assertIn("/pymss-project/pymss-models", _test_url_for_source("modelscope"))
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(sys, "path", [directory]):
            package = Path(directory) / "pymss"
            (package / "resources").mkdir(parents=True)
            (package / "__init__.py").write_text("raise AssertionError('unexpected kernel import')", encoding="utf-8")
            catalog = package / "resources" / "model_catalog.json"
            for repo in ("baicai1145/pymss", "pymss-project/pymss-models"):
                with self.subTest(repo=repo):
                    catalog.write_text(json.dumps({"source_repository": {
                        "modelscope": f"https://www.modelscope.cn/models/{repo}",
                        "huggingface": f"https://huggingface.co/{repo}",
                    }}), encoding="utf-8")
                    self.assertEqual(_test_url_for_source("modelscope"),
                                     f"https://www.modelscope.cn/api/v1/models/{repo}/repo/files?Revision=master&Recursive=true")
                    for source, host in (("huggingface", "huggingface.co"), ("hf-mirror", "hf-mirror.com")):
                        self.assertEqual(_test_url_for_source(source), f"https://{host}/api/models/{repo}")

    def test_invalid_proxy_returns_a_connection_result_without_echoing_input(self):
        worker = _worker_test_bootstrap.WORKER_DIR / "worker.py"
        for mode, url, code in (
            ("custom", "https://private-name:private-pass@[broken", "INVALID_PROXY_URL"),
            ("custom", "https://private-name:private-pass@host:invalid", "INVALID_PROXY_PORT"),
            ("private-mode", "", "INVALID_PROXY_MODE"),
        ):
            with self.subTest(code=code):
                result = subprocess.run(
                    [sys.executable, "-S", str(worker), "test_connection", "--payload",
                     json.dumps({"mode": mode, "url": url})],
                    capture_output=True, text=True, timeout=15,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("private-", result.stdout + result.stderr)
                event = json.loads(result.stdout.splitlines()[-1])
                self.assertEqual(event["type"], "test_connection_result")
                self.assertFalse(event["payload"]["ok"])
                self.assertEqual((event["payload"]["code"], event["payload"]["proxy"]), (code, ""))

    def test_configure_and_network_failures_keep_diagnostics_but_not_credentials(self):
        import worker_connection as connection
        from urllib.error import HTTPError, URLError

        url = "http://private-name:private-pass@[::1]:8000/path?token=private-token"
        for stage, failure, expected in (
            ("configure", ProxyConfigError("INVALID_PROXY_CONFIG", url), "Cannot apply proxy settings"),
            ("network", HTTPError(url, 407, "private-pass", {}, None), "HTTP 407"),
            ("network", URLError(OSError("unrelated 407 private-reason")), "OSError"),
            ("network", HTTPError(url, 403, "private-pass", {}, None), "HTTP 403"),
            ("network", URLError(ConnectionRefusedError(111, url)), "Connection refused"),
            ("network", RuntimeError("could not authenticate private-name:private-pass"), "RuntimeError"),
        ):
            with (
                self.subTest(stage=stage, failure=type(failure).__name__),
                mock.patch.object(connection, "configure_process_proxy",
                                  side_effect=failure if stage == "configure" else None),
                mock.patch.object(connection, "proxy_urlopen", side_effect=failure) as request,
                mock.patch.object(connection, "emit") as emit,
            ):
                self.assertEqual(connection.cmd_test_connection({"mode": "custom", "url": url}), 0)
                event, payload = emit.call_args.args
                self.assertEqual(event, "test_connection_result")
                self.assertEqual(payload["proxy"], "http://[::1]:8000")
                self.assertFalse(payload["ok"])
                self.assertIn(expected, payload["error"])
                self.assertNotIn("private-", json.dumps(payload))
                if stage == "configure":
                    request.assert_not_called()
                else:
                    self.assertEqual(payload.get("code"), "PROXY_AUTH_REQUIRED" if expected == "HTTP 407" else None)

    def test_https_connect_407_returns_auth_code_without_proxy_credentials_or_reason(self):
        targets = []

        class AuthProxy(BaseHTTPRequestHandler):
            def do_CONNECT(self):
                targets.append(self.path)
                self.send_response(407, "private-reason")
                self.send_header("Proxy-Authenticate", 'Basic realm="proxy"')
                self.end_headers()

            def log_message(self, *_):
                pass

        worker = _worker_test_bootstrap.WORKER_DIR / "worker.py"
        with HTTPServer(("127.0.0.1", 0), AuthProxy) as proxy:
            proxy.timeout = 5
            payload = {"mode": "custom", "url": f"http://private-user:private-pass@127.0.0.1:{proxy.server_port}",
                       "source": "huggingface", "timeout": 3}
            with ThreadPoolExecutor(max_workers=1) as pool:
                serving = pool.submit(proxy.handle_request)
                result = subprocess.run(
                    [sys.executable, "-S", str(worker), "test_connection", "--payload", json.dumps(payload)],
                    capture_output=True, text=True, timeout=10,
                )
                serving.result()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(targets, ["huggingface.co:443"])
        self.assertNotIn("private-", result.stdout + result.stderr)
        event = json.loads(result.stdout.splitlines()[-1])
        self.assertEqual(event["type"], "test_connection_result")
        self.assertFalse(event["payload"]["ok"])
        self.assertEqual(event["payload"].get("code"), "PROXY_AUTH_REQUIRED")
        self.assertIn("HTTP 407", event["payload"]["error"])

    def test_connection_command_runs_without_site_packages(self):
        worker = _worker_test_bootstrap.WORKER_DIR / "worker.py"
        payload = json.dumps({
            "mode": "custom",
            "url": "http://127.0.0.1:1",
            "timeout": 1,
        })
        result = subprocess.run(
            [sys.executable, "-S", str(worker), "test_connection", "--payload", payload],
            capture_output=True,
            check=False,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        event = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(event["type"], "test_connection_result")
        self.assertFalse(event["payload"]["ok"])

    def test_local_model_path_remap_does_not_initialize_the_proxy(self):
        worker = _worker_test_bootstrap.WORKER_DIR / "worker.py"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            payload = json.dumps({
                "fromRoot": str(root / "old"),
                "toRoot": str(root / "new"),
                "copiedFiles": ["weights.ckpt"],
            })
            env = {**os.environ,
                   "PYMSS_USER_MODELS": str(root / "user_models.json"),
                   "PYMSS_STUDIO_PROXY_CONFIG": json.dumps({"mode": "custom", "url": "http://::1:7890"})}
            result = subprocess.run(
                [sys.executable, "-S", str(worker), "remap_custom_model_paths", "--payload", payload],
                capture_output=True, text=True, env=env, timeout=20,
            )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        event = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(event["type"], "custom_models_remapped")
        self.assertTrue(event["payload"]["committed"])

    def test_socks_probe_classifies_only_authentication_failures(self):
        worker = _worker_test_bootstrap.WORKER_DIR / "worker.py"
        for scheme, credentials, reply, auth_required in (
            ("socks5h", "private-user:private-pass@", b"\x05\x02", True),  # wrong credentials
            ("socks5", "", b"\x05\xff", True),  # no acceptable authentication method
            ("socks5h", "", b"", False),  # connection closed before negotiation
        ):
            with self.subTest(scheme=scheme, reply=reply), socket.create_server(("127.0.0.1", 0)) as proxy:
                proxy.settimeout(5)

                def respond():
                    connection, _ = proxy.accept()
                    with connection, connection.makefile("rb") as stream:
                        connection.settimeout(3)
                        self.assertEqual(stream.read(1), b"\x05")
                        methods = stream.read(stream.read(1)[0])
                        self.assertEqual(methods, b"\x00\x02" if credentials else b"\x00")
                        if reply:
                            connection.sendall(reply)
                        if credentials:
                            self.assertEqual(stream.read(1), b"\x01")
                            self.assertEqual(stream.read(stream.read(1)[0]), b"private-user")
                            self.assertEqual(stream.read(stream.read(1)[0]), b"private-pass")
                            connection.sendall(b"\x01\x01")

                payload = {"mode": "custom", "url": f"{scheme}://{credentials}127.0.0.1:{proxy.getsockname()[1]}",
                           "source": "huggingface", "timeout": 3}
                with ThreadPoolExecutor(max_workers=1) as pool:
                    serving = pool.submit(respond)
                    result = subprocess.run([sys.executable, str(worker), "test_connection", "--payload", json.dumps(payload)],
                                            capture_output=True, text=True, timeout=10)
                    serving.result()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("private-", result.stdout + result.stderr)
                event = json.loads(result.stdout.splitlines()[-1])
                self.assertEqual(event["type"], "test_connection_result")
                self.assertFalse(event["payload"]["ok"])
                self.assertEqual(event["payload"].get("code"), "PROXY_AUTH_REQUIRED" if auth_required else None)
                if auth_required:
                    self.assertIn("SOCKS5", event["payload"]["error"])
                    self.assertNotIn("407", event["payload"]["error"])


class SocksRoutingTests(unittest.TestCase):
    """Downloading is delegated to pymss, which calls urllib.request.urlopen directly. urllib
    rejects a socks5:// proxy value outright, so a SOCKS proxy has to reach it some other way."""

    def setUp(self):
        self.enterContext(mock.patch("worker_proxy._configured_proxy", None))
        import socket
        # Both are replaced, so both have to be put back or the rest of the suite inherits a
        # process still pointed at a proxy that does not exist.
        self._socket = socket.socket
        self._create_connection = socket.create_connection
        self._env = {k: os.environ.get(k) for k in
                     ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy")}
        self.addCleanup(self._restore)

    def _restore(self):
        import socket
        socket.socket = self._socket
        socket.create_connection = self._create_connection
        for key, value in self._env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_a_socks_proxy_replaces_the_socket_layer(self):
        import socket
        try:
            import socks
        except ImportError:
            self.skipTest("PySocks is not installed for this interpreter")
        configure_process_proxy(parse_proxy_config(
            {"mode": "custom", "url": "socks5://127.0.0.1:1080", "bypass": ""}))
        # A subclass rather than socksocket itself: it adds the bypass check on top.
        self.assertTrue(issubclass(socket.socket, socks.socksocket))
        self.assertIsNot(socket.create_connection, self._create_connection)

    def test_socks_clears_the_proxy_variables_urllib_would_choke_on(self):
        try:
            import socks  # noqa: F401
        except ImportError:
            self.skipTest("PySocks is not installed for this interpreter")
        os.environ["HTTP_PROXY"] = "http://stale:1"
        configure_process_proxy(parse_proxy_config(
            {"mode": "custom", "url": "socks5://127.0.0.1:1080", "bypass": ""}))
        # Leaving socks5:// in these makes urllib fail with "unknown url type" before the
        # socket layer ever gets a chance.
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
            self.assertIsNone(os.environ.get(name), name)

    def test_an_http_proxy_still_travels_by_environment(self):
        configure_process_proxy(parse_proxy_config(
            {"mode": "custom", "url": "http://127.0.0.1:7890", "bypass": ""}))
        self.assertEqual(os.environ.get("HTTP_PROXY"), "http://127.0.0.1:7890")
        self.assertEqual(os.environ.get("https_proxy"), "http://127.0.0.1:7890")


class BypassRoutingTests(unittest.TestCase):
    """A bypass list is written in host names, but the socket layer only ever sees addresses."""

    def setUp(self):
        self._env = {k: os.environ.get(k) for k in ("NO_PROXY", "no_proxy")}
        self.addCleanup(self._restore)

    def _restore(self):
        from worker_proxy import _connect_target
        _connect_target.host = None
        for key, value in self._env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_bypass_matching_follows_no_proxy_semantics(self):
        from worker_proxy import _host_is_bypassed

        os.environ["no_proxy"] = "localhost,.example.com,modelscope.cn"

        self.assertTrue(_host_is_bypassed("localhost"))
        self.assertTrue(_host_is_bypassed("x.example.com"))
        # A bare entry covers its subdomains, which is how NO_PROXY has always read.
        self.assertTrue(_host_is_bypassed("www.modelscope.cn"))
        self.assertFalse(_host_is_bypassed("huggingface.co"))
        self.assertFalse(_host_is_bypassed(""))

    def test_create_connection_carries_the_hostname_to_the_socket(self):
        # create_connection resolves the name to an address before building a socket, so without
        # this the socket only ever sees an IP and no bypass entry could match.
        from worker_proxy import _bypass_aware_create_connection, _connect_target

        seen = []

        def original(address, *_args, **_kwargs):
            seen.append(getattr(_connect_target, "host", None))
            return "socket"

        wrapped = _bypass_aware_create_connection(original)

        self.assertEqual(wrapped(("example.com", 443)), "socket")
        self.assertEqual(seen, ["example.com"])
        # It must not outlive the call, or the next connection inherits the wrong name.
        self.assertIsNone(getattr(_connect_target, "host", None))

    def test_a_bypassed_host_skips_the_proxy(self):
        try:
            import socks
        except ImportError:
            self.skipTest("PySocks is not installed for this interpreter")
        from worker_proxy import _bypass_aware_socket_class, _connect_target

        os.environ["no_proxy"] = "internal.test"
        socket_class = _bypass_aware_socket_class(socks)
        instance = socket_class.__new__(socket_class)  # no real socket needed
        _connect_target.host = "internal.test"

        with mock.patch.object(socks._BaseSocket, "connect") as direct, \
             mock.patch.object(socks.socksocket, "connect") as through_proxy:
            socket_class.connect(instance, ("10.0.0.5", 443))

        direct.assert_called_once()
        through_proxy.assert_not_called()

    def test_other_hosts_still_go_through_the_proxy(self):
        try:
            import socks
        except ImportError:
            self.skipTest("PySocks is not installed for this interpreter")
        from worker_proxy import _bypass_aware_socket_class, _connect_target

        os.environ["no_proxy"] = "internal.test"
        socket_class = _bypass_aware_socket_class(socks)
        instance = socket_class.__new__(socket_class)
        _connect_target.host = "www.modelscope.cn"

        with mock.patch.object(socks._BaseSocket, "connect") as direct, \
             mock.patch.object(socks.socksocket, "connect") as through_proxy:
            socket_class.connect(instance, ("39.1.2.3", 443))

        through_proxy.assert_called_once()
        direct.assert_not_called()


if __name__ == "__main__":
    unittest.main()
