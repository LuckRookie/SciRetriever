"""Offline tests for connection.py, mcp_headers.py, and 401 SSH key refresh.

Run directly:
  python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_*.py'
"""

import importlib.util
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


conn = _load("test_sciretriever_connection", "connection.py")
mcp_headers = _load("test_sciretriever_mcp_headers", "mcp_headers.py")
upload = _load("test_sciretriever_upload", "upload_files.py")


class _SyntheticAuthServer:
    def __init__(self, expected_key: str):
        self.expected_key = expected_key
        self.calls: list[tuple[str, str, str | None]] = []
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _handle(self, method: str):
                auth = self.headers.get("Authorization")
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length else b""
                parent.calls.append((method, self.path, auth))
                if auth != "Bearer " + parent.expected_key:
                    self._send(401, {"code": "login-failed"})
                    return
                if self.path == "/mcp" and method == "POST":
                    msg = json.loads(raw) if raw else {}
                    if msg.get("method") == "initialize":
                        self._send(
                            200,
                            {"jsonrpc": "2.0", "id": msg.get("id"), "result": {}},
                            {"Mcp-Session-Id": "sid-test-1"},
                        )
                        return
                    if msg.get("method") == "notifications/initialized":
                        self._send(200, {})
                        return
                    self._send(
                        200,
                        {
                            "jsonrpc": "2.0",
                            "id": msg.get("id"),
                            "result": {"ok": True, "method": msg.get("method")},
                        },
                    )
                    return
                if self.path == "/mcp" and method == "DELETE":
                    self._send(200, {})
                    return
                self._send(200, {"protocol_version": 1, "result": {"ok": True}})

            def do_GET(self):
                self._handle("GET")

            def do_POST(self):
                self._handle("POST")

            def do_DELETE(self):
                self._handle("DELETE")

            def _send(self, status: int, body: dict, headers: dict | None = None):
                data = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.address = f"http://127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class ConnectionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="sciretriever-conn-")
        self.root = Path(self.tmp.name)
        self.config_dir = self.root / "config"
        self.config_dir.mkdir(mode=0o700)

    def tearDown(self):
        self.tmp.cleanup()

    def _write_config(
        self,
        address: str,
        key_file: Path,
        *,
        ssh_host: str | None = None,
        remote_key_file: str | None = None,
    ):
        (self.config_dir / "address").write_text(address + "\n", encoding="utf-8")
        payload = {"version": 1, "key_file": str(key_file)}
        if ssh_host is not None:
            payload["ssh_host"] = ssh_host
        if remote_key_file is not None:
            payload["remote_key_file"] = remote_key_file
        (self.config_dir / "connection.json").write_text(
            json.dumps(payload), encoding="utf-8"
        )

    def test_reads_same_machine_key_and_mcp_headers_outputs_bearer_json(self):
        service_key = self.root / "service-web-key"
        secret = "s" * 43
        service_key.write_text(secret + "\n", encoding="utf-8")
        service_key.chmod(0o600)
        self._write_config("http://127.0.0.1:4174", service_key)

        cfg, loaded = conn.load_connection(self.config_dir)
        self.assertEqual(loaded, secret)
        self.assertEqual(cfg.key_file, service_key)
        self.assertIsNone(cfg.ssh_host)

        out, err = io.StringIO(), io.StringIO()
        code = mcp_headers.main([str(self.config_dir)], output=out, err_output=err)
        self.assertEqual(code, 0)
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(json.loads(out.getvalue()), {"Authorization": "Bearer " + secret})

    def test_rejects_symlink_key_file_and_option_like_ssh_host(self):
        real_key = self.root / "real-key"
        real_key.write_text("k" * 43, encoding="utf-8")
        link_key = self.root / "link-key"
        link_key.symlink_to(real_key)
        self._write_config("http://127.0.0.1:4174", link_key)
        with self.assertRaises(conn.ConnectionConfigError) as ctx:
            conn.load_connection(self.config_dir)
        self.assertEqual(ctx.exception.code, "key-file-invalid")

        out, err = io.StringIO(), io.StringIO()
        code = mcp_headers.main([str(self.config_dir)], output=out, err_output=err)
        self.assertEqual(code, 1)
        self.assertNotIn("k" * 43, err.getvalue())

        self._write_config("http://127.0.0.1:4174", real_key, ssh_host="-oProxyCommand=bad")
        with self.assertRaises(conn.ConnectionConfigError):
            conn.load_config(self.config_dir)

    def test_ssh_401_auto_refreshes_with_batch_mode_scp_and_retries_once(self):
        old_key = "old-key-" + "a" * 35
        new_key = "new-key-" + "b" * 35
        srv = _SyntheticAuthServer(new_key)
        try:
            local_key = self.config_dir / "web-key"
            local_key.write_text(old_key, encoding="utf-8")
            local_key.chmod(0o600)
            self._write_config(
                srv.address,
                local_key,
                ssh_host="lab-server",
                remote_key_file="~/.sciretriever/web-key",
            )

            scp_calls: list[list[str]] = []

            def fake_scp(argv, **kwargs):
                scp_calls.append(list(argv))
                self.assertEqual(kwargs.get("stdin"), subprocess.DEVNULL)
                self.assertNotIn("shell", kwargs)
                # Write rotated key to the temporary destination argument.
                Path(argv[-1]).write_text(new_key, encoding="utf-8")
                return subprocess.CompletedProcess(argv, 0, b"", b"")

            client = upload.Client(self.config_dir, scp_runner=fake_scp)
            res = client.call("/api/v1/intake/batches/list", {})
            self.assertEqual(res, {"ok": True})
            self.assertEqual(len(scp_calls), 1)
            self.assertEqual(
                scp_calls[0][:5],
                ["scp", "-o", "BatchMode=yes", "--", "lab-server:~/.sciretriever/web-key"],
            )
            self.assertEqual(local_key.read_text(encoding="utf-8"), new_key)
            if os.name != "nt":
                self.assertEqual(local_key.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(srv.calls), 2)
        finally:
            srv.close()

    def test_ssh_401_failure_reports_manual_scp_command_without_leaking_key(self):
        old_key = "old-secret-" + "x" * 32
        srv = _SyntheticAuthServer("different-secret-" + "y" * 26)
        try:
            local_key = self.config_dir / "web-key"
            local_key.write_text(old_key, encoding="utf-8")
            local_key.chmod(0o600)
            self._write_config(
                srv.address,
                local_key,
                ssh_host="lab-server",
                remote_key_file="~/.sciretriever/web-key",
            )

            def failing_scp(argv, **kwargs):
                return subprocess.CompletedProcess(argv, 1, b"", b"Permission denied")

            client = upload.Client(self.config_dir, scp_runner=failing_scp)
            with self.assertRaises(upload.ConnectionLost) as ctx:
                client.call("/api/v1/intake/batches/list", {})
            self.assertIn(
                f"scp lab-server:~/.sciretriever/web-key {local_key}",
                ctx.exception.hint or "",
            )
            self.assertNotIn(old_key, ctx.exception.hint or "")
            # Only the single failing HTTP call was attempted (no loop).
            self.assertEqual(len(srv.calls), 1)
        finally:
            srv.close()

    def test_cli_mcp_and_request_subcommands_work_without_key_on_cli(self):
        secret = "m" * 43
        srv = _SyntheticAuthServer(secret)
        try:
            key_file = self.config_dir / "web-key"
            key_file.write_text(secret, encoding="utf-8")
            key_file.chmod(0o600)
            self._write_config(srv.address, key_file)

            out, err = io.StringIO(), io.StringIO()
            rc = conn.main(
                ["--config-dir", str(self.config_dir), "mcp", "tools/list"],
                output=out,
                err_output=err,
            )
            self.assertEqual(rc, 0)
            self.assertEqual(err.getvalue(), "")
            reply = json.loads(out.getvalue())
            self.assertEqual(reply["result"]["method"], "tools/list")
            self.assertNotIn(secret, out.getvalue())
            # initialize, notifications/initialized, tools/list, DELETE /mcp
            self.assertEqual([m for m, _, _ in srv.calls], ["POST", "POST", "POST", "DELETE"])
        finally:
            srv.close()


if __name__ == "__main__":
    unittest.main()
