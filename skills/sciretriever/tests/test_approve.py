"""Offline tests for `connection.py setup --approve`: a key allowed on the web page
goes to the connection's own key file, in two runs of one command.

Run directly:
  python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_approve.py'
"""

import base64
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import tempfile
import threading
import unittest
import urllib.parse
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
_spec = importlib.util.spec_from_file_location(
    "test_approve_connection", SCRIPTS / "connection.py"
)
conn = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(conn)

SERVICE_KEY = "synthetic-original-web-key"
WAITING = 3


def _skill_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("sciretriever/SKILL.md", "# Synthetic skill\n")
        for name in ("connection.py", "mcp_headers.py"):
            zf.writestr(f"sciretriever/scripts/{name}", (SCRIPTS / name).read_bytes())
    return buf.getvalue()


class _Library:
    """A library that hands over allowed keys once, as the real one does."""

    def __init__(self, port: int = 0):
        self.keys = {SERVICE_KEY}
        self.allowed: dict[str, str] = {}
        self.claims = 0
        self.claim_status = 200
        self.skill = _skill_zip()
        library = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _reply(self, status: int, body):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                auth = self.headers.get("Authorization") or ""
                if auth.removeprefix("Bearer ") not in library.keys:
                    self._reply(401, {"code": "login-failed"})
                elif self.path == "/api/v1/intake/skill":
                    self._reply(200, library.skill)
                else:
                    self._reply(200, {"protocol_version": 1, "result": {}})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                assert self.path == "/api/v1/intake/connect/claim"
                assert self.headers.get("Authorization") is None
                assert self.headers["X-Sciretriever-Protocol-Version"] == "1"
                library.claims += 1
                if library.claim_status is None:
                    self.close_connection = True
                    return
                if library.claim_status != 200:
                    self._reply(library.claim_status, {"code": "login-rate-limited"})
                    return
                digest = hashlib.sha256(body["request"]["secret"].encode()).digest()
                request = base64.urlsafe_b64encode(digest).decode().rstrip("=")
                key = library.allowed.pop(request, None)
                if key is None:
                    self._reply(404, {"code": "extension-request-unknown"})
                else:
                    result = {"key": key, "account": None}
                    self._reply(200, {"protocol_version": 1, "result": result})

        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.address = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(
            target=self.server.serve_forever, args=(0.01,), daemon=True
        )
        self.thread.start()

    def allow(self, request: str, fill: str = "n") -> str:
        key = "sra_" + fill * 43
        self.keys.add(key)
        self.allowed[request] = key
        return key

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class ApproveTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="sciretriever-approve-")).resolve()
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        home = {"HOME": str(self.root), "USERPROFILE": str(self.root)}
        patched = mock.patch.dict(os.environ, home)
        patched.start()
        self.addCleanup(patched.stop)
        self.library = _Library()
        self.addCleanup(lambda: self.library.close())
        self.config = self.root / ".config" / "sciretriever"
        self.skill = self.root / "skill"
        self.state = self.config / "approval.json"
        self.own_key = self.config / "web-key"
        self.service_key = conn.default_service_key_file()
        self.assertEqual(self.service_key.parent.parent, self.root)
        self.service_key.parent.mkdir()
        self.service_key.write_text(SERVICE_KEY + "\n", encoding="utf-8")
        self.said = ""

    def setup_(
        self, *flags: str, address: str | None = None, typed: str = ""
    ) -> tuple[int, str]:
        out, err = io.StringIO(), io.StringIO()
        address = address or self.library.address
        code = conn.main(
            ["setup", "--address", address, "--skill-dir", str(self.skill), *flags],
            output=out,
            err_output=err,
            in_stream=io.StringIO(typed),
        )
        self.said += out.getvalue() + err.getvalue()
        return code, out.getvalue() + err.getvalue()

    def approve(self, *flags: str) -> tuple[int, str]:
        return self.setup_("--approve", *flags)

    def ask(self) -> str:
        """The request of a run that waits for the user."""
        code, text = self.approve()
        self.assertEqual(code, WAITING, text)
        return self.request_in(text)

    def stored(self) -> dict:
        return json.loads(self.state.read_text(encoding="utf-8"))

    def store(self, **changes) -> None:
        self.state.write_text(json.dumps({**self.stored(), **changes}), encoding="utf-8")

    @staticmethod
    def request_in(text: str) -> str:
        found = re.search(r"/connect/agent\?request=([A-Za-z0-9_-]{43})&name=", text)
        assert found, text
        return found.group(1)

    @staticmethod
    def snapshot(*paths: Path):
        return [(p.read_bytes(), p.stat().st_ino, p.stat().st_mtime_ns) for p in paths]

    def test_code_matches_the_page(self):
        def request(head: bytes) -> str:
            return base64.urlsafe_b64encode(head.ljust(32, b"\0")).decode().rstrip("=")

        self.assertEqual(conn.approval_code(request(b"")), "000-000")
        self.assertEqual(conn.approval_code(request(b"\xff" * 4)), "ZZZ-ZZZ")

    def test_replaces_a_service_key_connection_and_leaves_the_service_key_alone(self):
        self.assertEqual(self.setup_()[0], 0)
        connection = self.config / "connection.json"
        files = (connection, self.config / "address")
        self.assertEqual(
            json.loads(connection.read_text())["key_file"], str(self.service_key)
        )
        service, before = self.snapshot(self.service_key), self.snapshot(*files)

        code, text = self.approve("--name", "Claude Code")
        self.assertEqual(code, WAITING, text)
        request, secret = self.request_in(text), self.stored()["secret"]
        self.assertIn(
            f"{self.library.address}/connect/agent?request={request}&name=Claude%20Code",
            text,
        )
        self.assertIn(conn.approval_code(request), text)
        self.assertEqual(self.library.claims, 0)
        # The earlier connection is as it was and still works.
        self.assertEqual(self.snapshot(*files), before)
        self.assertEqual(conn.load_connection(self.config)[1], SERVICE_KEY)
        if os.name != "nt":
            self.assertEqual(self.state.stat().st_mode & 0o777, 0o600)

        # Not allowed yet: one claim, the same address again.
        code, text = self.approve("--name", "Claude Code")
        self.assertEqual(
            (code, self.request_in(text), self.library.claims), (WAITING, request, 1)
        )
        self.assertIn("还没有允许", text)
        self.assertEqual(self.snapshot(*files), before)

        key = self.library.allow(request)
        code, text = self.approve("--name", "Claude Code")
        self.assertEqual(code, 0, text)
        self.assertEqual(json.loads(text)["key_file"], str(self.own_key))
        self.assertEqual(self.own_key.read_text(encoding="utf-8"), key + "\n")
        if os.name != "nt":
            self.assertEqual(self.own_key.stat().st_mode & 0o777, 0o600)
        self.assertEqual(
            json.loads(connection.read_text())["key_file"], str(self.own_key)
        )
        self.assertFalse(self.state.exists())
        self.assertTrue((self.skill / "SKILL.md").is_file())
        self.assertEqual(self.snapshot(self.service_key), service)
        self.assertNotIn(secret, self.said)
        self.assertNotIn(key, self.said)

    def test_refuses_the_directory_of_a_service(self):
        # Started with another home, a service keeps its key beside no connection.
        elsewhere = self.root / "other-service"
        elsewhere.mkdir()
        (elsewhere / "web-key").write_text("another-service-key\n", encoding="utf-8")
        for directory in (self.service_key.parent, elsewhere):
            before = self.snapshot(directory / "web-key")
            code, text = self.approve("--config-dir", str(directory))
            self.assertEqual(code, 2, text)
            self.assertIn("--config-dir", text)
            self.assertEqual([p.name for p in directory.iterdir()], ["web-key"])
            self.assertEqual(self.snapshot(directory / "web-key"), before)

    def test_refuses_a_service_directory_that_holds_a_connection_too(self):
        for name in ("accounts.sqlite", "catalog.sqlite"):
            directory = self.root / f"service-with-{name}"
            directory.mkdir()
            key = directory / "web-key"
            key.write_text(SERVICE_KEY + "\n", encoding="utf-8")
            where = ["--config-dir", str(directory)]
            self.assertEqual(self.setup_("--key-file", str(key), *where)[0], 0)
            (directory / name).touch()
            before = self.snapshot(key, directory / "connection.json")
            for flags in (["--approve"], ["--key-stdin"]):
                code, text = self.setup_(*flags, *where, typed="sra_" + "x" * 43 + "\n")
                self.assertEqual(code, 2, text)
                self.assertIn("--config-dir", text)
            self.assertEqual(self.snapshot(key, directory / "connection.json"), before)
            self.assertFalse((directory / "approval.json").exists())

    def test_setup_without_a_key_option_keeps_the_key_the_connection_has(self):
        key = self.library.allow(self.ask())
        self.assertEqual(self.approve()[0], 0)
        own, service = self.snapshot(self.own_key), self.snapshot(self.service_key)
        claims = self.library.claims
        (self.skill / "SKILL.md").write_text("an earlier skill\n", encoding="utf-8")
        # The same library, whichever way the loopback address is written.
        by_name = self.library.address.replace("127.0.0.1", "localhost")
        for address in (self.library.address, by_name):
            code, text = self.setup_(address=address)
            self.assertEqual(code, 0, text)
            self.assertEqual(json.loads(text)["key_file"], str(self.own_key))
            config, used = conn.load_connection(self.config)
            self.assertEqual((config.address, used), (address, key))
        self.assertNotIn("earlier", (self.skill / "SKILL.md").read_text(encoding="utf-8"))
        self.assertEqual(self.library.claims, claims)
        self.assertEqual(self.snapshot(self.own_key), own)

        # Gone: say so; the service's key is not a stand-in for it.
        self.own_key.rename(self.root / "kept")
        code, text = self.setup_()
        self.assertEqual(code, 2, text)
        self.assertIn("--approve", text)
        self.assertEqual(conn.load_config(self.config).key_file, self.own_key)
        (self.root / "kept").rename(self.own_key)

        # The service's key only when it is named.
        self.assertEqual(self.setup_("--key-file", str(self.service_key))[0], 0)
        self.assertEqual(conn.load_connection(self.config)[1], SERVICE_KEY)
        self.assertEqual(self.snapshot(self.service_key), service)

    def test_setup_without_a_key_option_does_not_send_the_key_to_another_library(self):
        self.library.allow(self.ask())
        self.assertEqual(self.approve()[0], 0)
        other = _Library()
        self.addCleanup(other.close)
        self.assertEqual(self.setup_(address=other.address)[0], 0)
        self.assertEqual(conn.load_config(self.config).key_file, self.service_key)

    def test_setup_without_a_key_option_keeps_a_connection_over_ssh(self):
        self.config.mkdir(parents=True)
        self.own_key.write_text(SERVICE_KEY + "\n", encoding="utf-8")
        before = conn.ConnectionConfig(
            self.config, self.library.address, self.own_key, "lab-gpu", "~/k", False
        )
        conn.save_connection_files(before)
        with mock.patch.dict(os.environ, {"PATH": str(self.root)}):  # no scp there
            code, text = self.setup_()
        self.assertEqual(code, 0, text)
        self.assertEqual(conn.load_config(self.config), before)

    def test_says_where_the_key_goes_and_who_else_will_use_it(self):
        text = self.approve()[1]
        self.assertIn(str(self.config), text)
        self.assertIn(str(self.skill), text)
        self.assertNotIn("都会换成", text)
        self.assertEqual(self.setup_()[0], 0)
        text = self.approve()[1]
        self.assertIn("用这个目录的 Agent 都会换成这把钥匙", text)
        self.assertIn("--config-dir", text)

    def test_replaces_a_link_to_the_service_key_instead_of_following_it(self):
        self.assertEqual(self.setup_()[0], 0)
        service = self.snapshot(self.service_key)
        try:
            self.own_key.symlink_to(self.service_key)
        except OSError:
            self.skipTest("no symbolic links here")
        key = self.library.allow(self.ask())
        self.assertEqual(self.approve()[0], 0)
        self.assertFalse(self.own_key.is_symlink())
        self.assertEqual(self.own_key.read_text(encoding="utf-8"), key + "\n")
        self.assertEqual(self.snapshot(self.service_key), service)

    def test_starts_again_when_the_request_can_no_longer_be_used(self):
        first = self.ask()
        # Allowed long ago: the service has dropped it, and will not allow it twice.
        self.store(created_at=self.stored()["created_at"] - 601)
        code, text = self.approve()
        second = self.request_in(text)
        self.assertEqual(code, WAITING)
        self.assertNotEqual(second, first)
        self.assertIn("作废", text)
        # Stopped between taking the key and writing it down.
        self.store(claiming=True)
        third = self.ask()
        self.assertNotIn(third, (first, second))
        # Another library: the secret is not sent there.
        claims = self.library.claims
        code, text = self.setup_("--approve", address="http://127.0.0.1:9")
        self.assertEqual((code, self.library.claims), (WAITING, claims))
        self.assertNotEqual(self.request_in(text), third)

    def test_an_allowed_key_still_counts_however_long_ago_it_was_asked_for(self):
        request = self.ask()
        self.store(created_at=self.stored()["created_at"] - 3600)
        self.library.allow(request)
        self.assertEqual(self.approve()[0], 0)

    def test_a_run_after_a_failed_install_uses_the_key_it_has(self):
        self.library.allow(self.ask())
        good, self.library.skill = self.library.skill, b"not a zip"
        self.assertEqual(self.approve()[0], 1)
        self.assertNotIn("secret", self.stored())
        self.library.skill = good
        claims = self.library.claims
        code, text = self.approve()
        self.assertEqual((code, self.library.claims), (0, claims), text)
        self.assertFalse(self.state.exists())

    def test_a_withdrawn_key_is_replaced_by_running_the_same_command_again(self):
        key = self.library.allow(self.ask())
        self.assertEqual(self.approve()[0], 0)
        self.library.keys.discard(key)
        out, err = io.StringIO(), io.StringIO()
        code = conn.main(["request", "GET", "/x"], output=out, err_output=err)
        self.assertNotEqual(code, 0)
        self.assertIn("--approve", err.getvalue())
        self.assertIn("同一条", err.getvalue())
        # Withdrawn between the claim and the check: the next run asks anew.
        self.library.keys.discard(self.library.allow(self.ask(), "m"))
        self.assertEqual(self.approve()[0], 1)
        self.ask()

    def test_other_failures_keep_the_request(self):
        request = self.ask()
        self.library.claim_status = 429
        code, text = self.approve()
        self.assertEqual(code, 1)
        self.assertIn("1 分钟", text)
        self.library.claim_status = 200
        self.assertEqual(self.ask(), request)

        # Never reached: nobody has used the request up, so its address still stands.
        port = self.library.server.server_address[1]
        self.library.close()
        code, text = self.approve()
        self.assertEqual(code, 1)
        self.assertIn("连不上", text)
        self.library = _Library(port)
        code, text = self.approve()
        self.assertEqual((code, self.request_in(text)), (WAITING, request))
        self.assertIn("还没有允许", text)

        # Reached, no answer: the key may have been handed over and lost.
        self.library.claim_status = None
        self.assertEqual(self.approve()[0], 1)
        self.library.claim_status = 200
        code, text = self.approve()
        self.assertEqual(code, WAITING)
        self.assertNotEqual(self.request_in(text), request)
        self.assertIn("作废", text)

    @unittest.skipIf(os.name == "nt" or os.geteuid() == 0, "needs file permissions")
    def test_an_unwritable_directory_is_found_before_the_key_is_taken(self):
        self.library.allow(self.ask())
        self.config.chmod(0o500)
        try:
            code, text = self.approve()
        finally:
            self.config.chmod(0o700)
        self.assertEqual((code, self.library.claims), (2, 0))
        self.assertIn("无法写入连接配置目录", text)
        self.assertEqual(self.approve()[0], 0)

    def test_flags(self):
        for other in (
            ["--key-stdin"],
            ["--key-file", str(self.root / "some-key")],
            ["--ssh-host", "lab-gpu"],
            ["--remote-key-file", "~/some-key"],
        ):
            code, text = self.approve(*other)
            self.assertEqual(code, 2)
            self.assertIn("--approve", text)
        self.assertEqual(self.setup_("--name", "Codex")[0], 2)
        self.assertEqual(self.approve("--name", "名" * 14)[0], 2)
        self.assertEqual(self.approve("--name", "a\nb")[0], 2)
        self.assertFalse(self.config.exists())
        code, text = self.approve("--name", "名" * 13)
        self.assertEqual(code, WAITING)
        self.assertIn("name=" + urllib.parse.quote("名" * 13), text)
        self.assertIn("name=Agent\n", self.approve()[1])


if __name__ == "__main__":
    unittest.main()
