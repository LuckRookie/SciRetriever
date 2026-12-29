"""Offline tests for mcp_stdio.py: the stdio bridge to the HTTP MCP.

Run directly:
  python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_*.py'
"""

import importlib.util
import io
import json
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
KEY = "sra_" + "k" * 40


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


bridge = _load("test_sciretriever_mcp_stdio", "mcp_stdio.py")


class FakeMcp:
    """An HTTP MCP endpoint: sessions it can forget, JSON and SSE replies."""

    def __init__(self):
        self.sessions: set[str] = set()
        self.opened = 0
        self.next_init_error: tuple[int, bytes, dict[str, str]] | None = None
        self.seen: list[tuple[str, str | None, str | None, dict | None]] = []
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _reply(self, status, body=b"", content_type="application/json", headers=None):
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def do_DELETE(self):
                parent.seen.append(("DELETE", self.headers.get("Authorization"), self.headers.get("Mcp-Session-Id"), None))
                parent.sessions.discard(self.headers.get("Mcp-Session-Id"))
                self._reply(200, b"{}")

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or "0")
                msg = json.loads(self.rfile.read(length))
                sid = self.headers.get("Mcp-Session-Id")
                parent.seen.append(("POST", self.headers.get("Authorization"), sid, msg))
                if self.headers.get("Authorization") != "Bearer " + KEY:
                    return self._reply(401, b'{"code":"login-failed"}')
                if msg.get("method") == "initialize":
                    if parent.next_init_error is not None:
                        st, body, hdrs = parent.next_init_error
                        parent.next_init_error = None
                        return self._reply(st, body, headers=hdrs)
                    parent.opened += 1
                    new = f"sid-{parent.opened}"
                    parent.sessions.add(new)
                    body = json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake"}}})
                    return self._reply(200, body.encode(), headers={"Mcp-Session-Id": new})
                if sid not in parent.sessions:
                    return self._reply(404, b'{"code":"session-not-found"}')
                if "id" not in msg:
                    return self._reply(202)
                result = {"jsonrpc": "2.0", "id": msg["id"], "result": {"method": msg["method"], "text": "文献"}}
                if msg["method"] == "tools/list":
                    event = "event: message\ndata: " + json.dumps(result, ensure_ascii=False) + "\n\n"
                    return self._reply(200, event.encode("utf-8"), "text/event-stream")
                return self._reply(200, json.dumps(result).encode())

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.address = f"http://127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class McpStdioTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="sciretriever-stdio-")
        root = Path(self.tmp.name)
        self.config_dir = root / "config"
        self.config_dir.mkdir(mode=0o700)
        key_file = root / "web-key"
        key_file.write_text(KEY + "\n", encoding="utf-8")
        key_file.chmod(0o600)
        self.fake = FakeMcp()
        (self.config_dir / "address").write_text(self.fake.address + "\n", encoding="utf-8")
        (self.config_dir / "connection.json").write_text(
            json.dumps({"version": 1, "key_file": str(key_file)}), encoding="utf-8"
        )

    def tearDown(self):
        self.fake.close()
        self.tmp.cleanup()

    def run_bridge(self, *messages) -> tuple[int, list[dict], str]:
        stdin = io.BytesIO(b"".join(json.dumps(m).encode() + b"\n" for m in messages))
        out, err = io.StringIO(), io.StringIO()
        code = bridge.main([str(self.config_dir)], in_stream=stdin, output=out, err_output=err)
        return code, [json.loads(line) for line in out.getvalue().splitlines()], out.getvalue() + err.getvalue()

    def test_relays_a_session_with_json_and_sse_replies_and_closes_it(self):
        code, replies, text = self.run_bridge(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "status"}},
        )
        self.assertEqual(code, 0)
        by_id = {r["id"]: r for r in replies}
        self.assertEqual(sorted(by_id), [1, 2, 3])  # the notification has no reply
        self.assertEqual(by_id[2]["result"]["text"], "文献")  # SSE, UTF-8 kept
        self.assertEqual(by_id[3]["result"]["method"], "tools/call")
        posts = [s for s in self.fake.seen if s[0] == "POST"]
        self.assertIsNone(posts[0][2])
        self.assertTrue(all(s[2] == "sid-1" for s in posts[1:]))
        self.assertEqual(self.fake.seen[-1][:3], ("DELETE", "Bearer " + KEY, "sid-1"))
        self.assertNotIn(KEY, text)

    def test_closes_its_session_when_the_client_ends_it_by_a_signal(self):
        for ending in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            with self.subTest(signal=ending.name):
                self.fake.seen.clear()
                process = subprocess.Popen(
                    [sys.executable, "-B", bridge.__file__, str(self.config_dir)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                try:
                    process.stdin.write(b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n')
                    process.stdin.flush()
                    self.assertIn(b'"id":1', process.stdout.readline())
                    process.send_signal(ending)
                    _, err = process.communicate(timeout=30)
                finally:
                    process.kill()
                self.assertEqual(self.fake.seen[-1][0], "DELETE")
                self.assertEqual(self.fake.sessions, set())
                self.assertEqual(err, b"")

    def test_closes_its_session_though_a_signal_comes_while_it_closes(self):
        request = bridge.connection.authenticated_request

        def signalled(config, key, method, *args, **options):
            if method == "DELETE":
                signal.raise_signal(signal.SIGTERM)
            return request(config, key, method, *args, **options)

        def messages(signalled_first):
            yield b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n'
            if signalled_first:
                signal.raise_signal(signal.SIGTERM)

        before = signal.signal(signal.SIGTERM, bridge._ended)
        self.addCleanup(signal.signal, signal.SIGTERM, before)
        for signalled_first in (False, True):
            with (
                self.subTest(signalled_first=signalled_first),
                mock.patch.object(bridge, "_closing", threading.Event()),
                mock.patch.object(bridge.connection, "authenticated_request", signalled),
            ):
                self.fake.seen.clear()
                try:
                    bridge.main(
                        [str(self.config_dir)], in_stream=messages(signalled_first), output=io.StringIO()
                    )
                except SystemExit:
                    pass
                self.assertEqual([s[0] for s in self.fake.seen], ["POST", "DELETE"])

    def test_closes_the_session_it_had_when_the_client_initializes_again(self):
        initialize = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
        self.run_bridge(initialize, {**initialize, "id": 2})
        self.assertEqual([s[2] for s in self.fake.seen if s[0] == "DELETE"], ["sid-1", "sid-2"])

    def test_opens_a_new_session_when_the_library_forgot_the_old_one(self):
        original = bridge.Bridge.handle
        forgotten = threading.Event()

        def handle(self_bridge, message):
            if message.get("id") == 2 and not forgotten.is_set():
                self.fake.sessions.clear()  # idle limit or restart
                forgotten.set()
            return original(self_bridge, message)

        bridge.Bridge.handle = handle
        try:
            code, replies, _ = self.run_bridge(
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "status"}},
            )
        finally:
            bridge.Bridge.handle = original
        self.assertEqual(code, 0)
        self.assertEqual([r["id"] for r in replies], [1, 2])
        self.assertIn("result", replies[1])
        self.assertEqual(self.fake.opened, 2)
        reopened = [s for s in self.fake.seen if s[3] and s[3].get("method") == "notifications/initialized"]
        self.assertEqual([s[2] for s in reopened], ["sid-2"])

    def test_answers_a_request_with_an_error_when_the_key_is_refused(self):
        (self.config_dir.parent / "web-key").write_text("sra_" + "x" * 40 + "\n", encoding="utf-8")
        code, replies, text = self.run_bridge(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        )
        self.assertEqual(code, 0)
        self.assertEqual(replies[0]["id"], 1)
        self.assertEqual(replies[0]["error"]["code"], -32000)
        self.assertNotIn("x" * 40, text)

    def test_reports_a_missing_connection_without_starting(self):
        out, err = io.StringIO(), io.StringIO()
        code = bridge.main([str(self.config_dir.parent / "nowhere")], in_stream=io.BytesIO(b""), output=out, err_output=err)
        self.assertEqual(code, 1)
        self.assertEqual(out.getvalue(), "")
        self.assertTrue(err.getvalue())


    def test_reopen_failure_returns_reopen_error_and_retry_after_without_resending(self):
        for status, code_str, extra_headers in (
            (429, "mcp-session-limit", {"Retry-After": "42"}),
            (503, "service-unavailable", {"Retry-After": "15"}),
        ):
            with self.subTest(status=status):
                self.fake.seen.clear()
                self.fake.sessions.clear()
                self.fake.opened = 0
                config, key = bridge.connection.load_connection(self.config_dir)
                out = io.StringIO()
                b = bridge.Bridge(config, key, out)
                b.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
                # Expire the session on the server and force reopen initialize to fail.
                self.fake.sessions.clear()
                self.fake.next_init_error = (
                    status,
                    json.dumps({"code": code_str}).encode("utf-8"),
                    extra_headers,
                )
                b.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "status"}})
                replies = [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]
                err_msg = replies[-1]["error"]["message"]
                self.assertIn(f"HTTP {status}", err_msg)
                self.assertIn(code_str, err_msg)
                self.assertIn(f"Retry-After: {extra_headers['Retry-After']}", err_msg)
                # Must NOT resend the original tools/call with session=None after reopen failed.
                tool_calls = [s for s in self.fake.seen if s[3] and s[3].get("method") == "tools/call"]
                self.assertEqual(len(tool_calls), 1)
                self.assertEqual(tool_calls[0][2], "sid-1")

    def test_reopen_200_without_session_id_reports_error_not_initialize_reply(self):
        self.fake.seen.clear()
        self.fake.sessions.clear()
        self.fake.opened = 0
        config, key = bridge.connection.load_connection(self.config_dir)
        out = io.StringIO()
        b = bridge.Bridge(config, key, out)
        b.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        # Expire session, then return 200 without Mcp-Session-Id on reopen initialize.
        self.fake.sessions.clear()
        self.fake.next_init_error = (
            200,
            json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "fake"}}}).encode("utf-8"),
            {},
        )
        b.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "status"}})
        replies = [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]
        self.assertEqual(replies[-1]["id"], 2)
        self.assertIn("error", replies[-1])
        self.assertNotIn("result", replies[-1])
        self.assertIn("mcp-session-missing", replies[-1]["error"]["message"])
        tool_calls = [s for s in self.fake.seen if s[3] and s[3].get("method") == "tools/call"]
        self.assertEqual(len(tool_calls), 1)


if __name__ == "__main__":
    unittest.main()
