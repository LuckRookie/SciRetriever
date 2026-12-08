"""Offline tests for connection.py (setup, claude-code, refresh, request, mcp),
mcp_headers.py, and 401 SSH key refresh.

Run directly:
  python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_*.py'
"""

import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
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


def _build_skill_zip(extra_entries: list[tuple[str, bytes, int | None]] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("sciretriever/SKILL.md", "# Synthetic skill\n")
        zf.writestr(
            "sciretriever/scripts/connection.py",
            (SCRIPTS / "connection.py").read_bytes(),
        )
        zf.writestr(
            "sciretriever/scripts/mcp_headers.py",
            (SCRIPTS / "mcp_headers.py").read_bytes(),
        )
        for name, data, mode in extra_entries or []:
            info = zipfile.ZipInfo(name)
            if mode is not None:
                info.external_attr = (mode & 0xFFFF) << 16
            zf.writestr(info, data)
    return buf.getvalue()


class _SyntheticAuthServer:
    def __init__(self, expected_key: str, *, skill_zip: bytes | None = None):
        self.expected_key = expected_key
        self.skill_zip = skill_zip if skill_zip is not None else _build_skill_zip()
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
                if self.path == "/api/v1/intake/instructions" and method == "GET":
                    self._send(200, {"protocol_version": 1, "result": {"formats": ["bibtex"]}})
                    return
                if self.path == "/api/v1/intake/skill" and method == "GET":
                    data = parent.skill_zip
                    self.send_response(200)
                    self.send_header("Content-Type", "application/zip")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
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
                            "result": {
                                "ok": True,
                                "method": msg.get("method"),
                                "params": msg.get("params"),
                            },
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

    def _isolated_env(self, home: Path, extra_bin: Path | None = None, extra: dict[str, str] | None = None):
        env = {
            "PATH": (str(extra_bin) + os.pathsep if extra_bin else "") + os.environ.get("PATH", ""),
            "HOME": str(home),
            "USERPROFILE": str(home),
        }
        if extra:
            env.update(extra)
        return env

    def _standalone_script(self) -> Path:
        standalone_dir = self.root / "standalone"
        standalone_dir.mkdir(exist_ok=True)
        target = standalone_dir / "connection.py"
        shutil.copy2(SCRIPTS / "connection.py", target)
        return target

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
            self.assertEqual([m for m, _, _ in srv.calls], ["POST", "POST", "POST", "DELETE"])
        finally:
            srv.close()

    def test_setup_same_machine_replaces_old_skill_and_outputs_clean_json(self):
        secret = "same-machine-" + "z" * 30
        srv = _SyntheticAuthServer(secret)
        try:
            home = self.root / "fake home"
            (home / ".sciretriever").mkdir(parents=True, mode=0o700)
            service_key = home / ".sciretriever" / "web-key"
            service_key.write_text(secret, encoding="utf-8")
            service_key.chmod(0o600)

            skill_dir = home / ".claude" / "skills" / "sciretriever"
            skill_dir.mkdir(parents=True)
            (skill_dir / "OLD_MARKER").write_text("old", encoding="utf-8")

            script = self._standalone_script()
            res = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(script),
                    "setup",
                    "--address",
                    srv.address,
                    "--skill-dir",
                    str(skill_dir),
                ],
                env=self._isolated_env(home),
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertNotIn(secret, res.stdout)
            self.assertNotIn(secret, res.stderr)

            # Single-line JSON output with quoted paths containing spaces.
            lines = [line for line in res.stdout.splitlines() if line.strip()]
            self.assertEqual(len(lines), 1)
            info = json.loads(lines[0])
            expected_cfg = (home / ".config" / "sciretriever").resolve()
            self.assertEqual(info["config_dir"], str(expected_cfg))
            self.assertEqual(info["key_file"], str(service_key.resolve()))
            self.assertEqual(info["skill_dir"], str(skill_dir.resolve()))
            self.assertEqual(info["mcp_url"], f"{srv.address}/mcp")
            self.assertIn(os.path.abspath(sys.executable), info["headers_helper"])
            self.assertIn(f'"{(skill_dir / "scripts" / "mcp_headers.py").resolve()}"', info["headers_helper"])
            self.assertIn(f'"{expected_cfg}"', info["headers_helper"])

            # Old skill was backed up and removed after verification; new skill is in place.
            self.assertFalse((skill_dir / "OLD_MARKER").exists())
            self.assertFalse((skill_dir.with_name("sciretriever.old")).exists())
            self.assertTrue((skill_dir / "SKILL.md").is_file())
            self.assertFalse((expected_cfg / "web-key").exists())  # Same-machine: no copy!
        finally:
            srv.close()

    def test_setup_remote_ssh_handles_scp_failure_then_manual_copy_and_scp_success(self):
        secret = "remote-secret-" + "r" * 29
        srv = _SyntheticAuthServer(secret)
        try:
            home = self.root / "remote-home"
            home.mkdir()
            fake_bin = self.root / "fake-bin"
            fake_bin.mkdir()
            scp_log = self.root / "scp-args.txt"
            scp_mode = self.root / "scp-mode.txt"
            scp_key = self.root / "scp-secret.txt"
            scp_key.write_text(secret, encoding="utf-8")

            fake_scp = fake_bin / "scp"
            fake_scp.write_text(
                f"#!{sys.executable}\n"
                "import pathlib, sys\n"
                f"pathlib.Path({str(scp_log)!r}).write_text('\\n'.join(sys.argv[1:]), encoding='utf-8')\n"
                f"mode = pathlib.Path({str(scp_mode)!r}).read_text(encoding='utf-8').strip()\n"
                "if mode == 'fail':\n"
                "    sys.stderr.write('Permission denied (publickey,password).\\n')\n"
                "    sys.exit(1)\n"
                f"secret = pathlib.Path({str(scp_key)!r}).read_text(encoding='utf-8')\n"
                "pathlib.Path(sys.argv[-1]).write_text(secret, encoding='utf-8')\n",
                encoding="utf-8",
            )
            fake_scp.chmod(0o755)

            script = self._standalone_script()
            skill_dir = home / ".claude" / "skills" / "sciretriever"
            cmd = [
                sys.executable,
                "-I",
                str(script),
                "setup",
                "--address",
                srv.address,
                "--ssh-host",
                "lab-gpu",
                "--remote-key-file",
                "~/.sciretriever/web-key",
                "--skill-dir",
                str(skill_dir),
            ]

            # 1. BatchMode scp fails -> saves address & connection.json, prints manual scp command.
            scp_mode.write_text("fail", encoding="utf-8")
            fail_res = subprocess.run(
                cmd,
                env=self._isolated_env(home, fake_bin),
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertNotEqual(fail_res.returncode, 0)
            cfg_dir = (home / ".config" / "sciretriever").resolve()
            local_key = cfg_dir / "web-key"
            self.assertTrue((cfg_dir / "address").is_file())
            self.assertEqual(
                json.loads((cfg_dir / "connection.json").read_text(encoding="utf-8"))["ssh_host"],
                "lab-gpu",
            )
            self.assertIn(f"scp lab-gpu:~/.sciretriever/web-key {local_key}", fail_res.stderr)
            self.assertEqual(
                scp_log.read_text(encoding="utf-8").splitlines()[:4],
                ["-o", "BatchMode=yes", "--", "lab-gpu:~/.sciretriever/web-key"],
            )

            # 2. User manually copies key, then re-running the exact same setup command succeeds.
            local_key.write_text(secret, encoding="utf-8")
            local_key.chmod(0o600)
            manual_res = subprocess.run(
                cmd,
                env=self._isolated_env(home, fake_bin),
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(manual_res.returncode, 0, manual_res.stderr)
            self.assertNotIn(secret, manual_res.stdout)
            self.assertTrue((skill_dir / "SKILL.md").is_file())

            # 3. Clean run where BatchMode scp succeeds directly.
            home2 = self.root / "remote-home-2"
            home2.mkdir()
            skill_dir2 = home2 / ".claude" / "skills" / "sciretriever"
            scp_mode.write_text("ok", encoding="utf-8")
            ok_res = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(script),
                    "setup",
                    "--address",
                    srv.address,
                    "--ssh-host",
                    "lab-gpu",
                    "--skill-dir",
                    str(skill_dir2),
                ],
                env=self._isolated_env(home2, fake_bin),
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(ok_res.returncode, 0, ok_res.stderr)
            copied = home2 / ".config" / "sciretriever" / "web-key"
            self.assertEqual(copied.read_text(encoding="utf-8"), secret)
            if os.name != "nt":
                self.assertEqual(copied.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(secret, ok_res.stdout)
        finally:
            srv.close()

    def test_setup_reports_401_and_rejects_malicious_skill_zips_without_losing_existing(self):
        secret = "good-secret-" + "g" * 31
        # 1. 401 on wrong key
        srv401 = _SyntheticAuthServer(secret)
        try:
            home = self.root / "home-401"
            (home / ".sciretriever").mkdir(parents=True, mode=0o700)
            (home / ".sciretriever" / "web-key").write_text("wrong-" + "w" * 37, encoding="utf-8")
            res = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(self._standalone_script()),
                    "setup",
                    "--address",
                    srv401.address,
                    "--skill-dir",
                    str(home / "skill"),
                ],
                env=self._isolated_env(home),
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("login-failed", res.stderr)
            self.assertNotIn("wrong-" + "w" * 37, res.stderr)
        finally:
            srv401.close()

        # 2. Malicious zip entries: .. traversal, absolute path, symlink
        bad_cases = [
            ("dotdot", [("../escape.txt", b"bad", None)]),
            ("absolute", [("/etc/evil.txt", b"bad", None)]),
            ("symlink", [("sciretriever/link", b"/etc/passwd", stat.S_IFLNK | 0o777)]),
        ]
        for label, extra in bad_cases:
            srv = _SyntheticAuthServer(secret, skill_zip=_build_skill_zip(extra))
            try:
                home = self.root / f"home-zip-{label}"
                (home / ".sciretriever").mkdir(parents=True, mode=0o700)
                (home / ".sciretriever" / "web-key").write_text(secret, encoding="utf-8")
                skill_dir = home / "skill"
                skill_dir.mkdir(parents=True)
                (skill_dir / "KEEP_ME").write_text("intact", encoding="utf-8")

                res = subprocess.run(
                    [
                        sys.executable,
                        "-I",
                        str(self._standalone_script()),
                        "setup",
                        "--address",
                        srv.address,
                        "--skill-dir",
                        str(skill_dir),
                    ],
                    env=self._isolated_env(home),
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=30,
                )
                self.assertNotEqual(res.returncode, 0, label)
                self.assertTrue((skill_dir / "KEEP_ME").is_file(), label)
            finally:
                srv.close()

    def test_claude_code_registers_mcp_and_handles_no_proxy_and_corrupt_settings(self):
        secret = "claude-secret-" + "c" * 29
        home = self.root / "claude-home"
        cfg_dir = home / ".config" / "sciretriever"
        cfg_dir.mkdir(parents=True, mode=0o700)
        key_file = cfg_dir / "web-key"
        key_file.write_text(secret, encoding="utf-8")
        key_file.chmod(0o600)
        (cfg_dir / "address").write_text("http://127.0.0.1:4174\n", encoding="utf-8")
        (cfg_dir / "connection.json").write_text(
            json.dumps({"version": 1, "key_file": str(key_file)}), encoding="utf-8"
        )
        skill_dir = home / ".claude" / "skills" / "sciretriever"
        (skill_dir / "scripts").mkdir(parents=True)
        shutil.copy2(SCRIPTS / "connection.py", skill_dir / "scripts" / "connection.py")
        shutil.copy2(SCRIPTS / "mcp_headers.py", skill_dir / "scripts" / "mcp_headers.py")

        fake_bin = self.root / "claude-bin"
        fake_bin.mkdir()
        recorded = self.root / "claude-args.json"
        fake_claude = fake_bin / "claude"
        fake_claude.write_text(
            f"#!{sys.executable}\n"
            "import json, pathlib, sys\n"
            f"pathlib.Path({str(recorded)!r}).write_text(json.dumps(sys.argv[1:]), encoding='utf-8')\n",
            encoding="utf-8",
        )
        fake_claude.chmod(0o755)

        settings_path = home / ".claude" / "settings.json"
        settings_path.write_text(
            json.dumps({"theme": "dark", "env": {"NO_PROXY": "localhost"}}),
            encoding="utf-8",
        )

        # 1. With HTTP_PROXY set -> registers MCP and appends 127.0.0.1 to env.NO_PROXY, preserving other keys.
        res = subprocess.run(
            [
                sys.executable,
                "-I",
                str(skill_dir / "scripts" / "connection.py"),
                "claude-code",
                "--skill-dir",
                str(skill_dir),
            ],
            env=self._isolated_env(home, fake_bin, {"HTTP_PROXY": "http://127.0.0.1:7890"}),
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn(secret, res.stdout)
        argv = json.loads(recorded.read_text(encoding="utf-8"))
        self.assertEqual(argv[:5], ["mcp", "add-json", "--scope", "user", "sciretriever"])
        mcp_json = json.loads(argv[5])
        self.assertEqual(mcp_json["type"], "http")
        self.assertEqual(mcp_json["url"], "http://127.0.0.1:4174/mcp")
        self.assertIn("mcp_headers.py", mcp_json["headersHelper"])
        self.assertNotIn(secret, argv[5])

        updated = json.loads(settings_path.read_text(encoding="utf-8"))
        self.assertEqual(updated["theme"], "dark")
        self.assertEqual(updated["env"]["NO_PROXY"], "localhost,127.0.0.1")

        # 2. Corrupt settings.json with proxy set -> does not modify the file and exits non-zero.
        corrupt_text = "{not valid json"
        settings_path.write_text(corrupt_text, encoding="utf-8")
        bad_res = subprocess.run(
            [
                sys.executable,
                "-I",
                str(skill_dir / "scripts" / "connection.py"),
                "claude-code",
                "--skill-dir",
                str(skill_dir),
            ],
            env=self._isolated_env(home, fake_bin, {"HTTPS_PROXY": "http://127.0.0.1:7890"}),
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        self.assertNotEqual(bad_res.returncode, 0)
        self.assertEqual(settings_path.read_text(encoding="utf-8"), corrupt_text)

        # 3. Without proxy env vars -> leaves settings.json untouched (even if corrupt).
        no_proxy_res = subprocess.run(
            [
                sys.executable,
                "-I",
                str(skill_dir / "scripts" / "connection.py"),
                "claude-code",
                "--skill-dir",
                str(skill_dir),
            ],
            env=self._isolated_env(home, fake_bin),
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        self.assertEqual(no_proxy_res.returncode, 0, no_proxy_res.stderr)
        self.assertEqual(settings_path.read_text(encoding="utf-8"), corrupt_text)
        self.assertFalse(json.loads(no_proxy_res.stdout)["no_proxy_updated"])

    def test_mcp_args_file_path_stdin_and_mutual_exclusion(self):
        secret = "mcp-args-file-" + "m" * 28
        srv = _SyntheticAuthServer(secret)
        try:
            key_path = self.config_dir / "web-key"
            key_path.write_text(secret, encoding="utf-8")
            key_path.chmod(0o600)
            self._write_config(srv.address, key_path)
            cfg = self.config_dir

            payload_path = self.root / "args.json"
            payload_path.write_text(
                json.dumps({"query": {"text": 'quoted "phrase" & space'}}),
                encoding="utf-8",
            )

            # 1. --args-file PATH
            out, err = io.StringIO(), io.StringIO()
            rc = conn.main(
                [
                    "--config-dir",
                    str(cfg),
                    "mcp",
                    "search_library",
                    "--args-file",
                    str(payload_path),
                ],
                output=out,
                err_output=err,
            )
            self.assertEqual(rc, 0, err.getvalue())
            reply = json.loads(out.getvalue())
            self.assertEqual(reply["result"]["method"], "tools/call")
            self.assertEqual(
                reply["result"]["params"],
                {
                    "name": "search_library",
                    "arguments": {"query": {"text": 'quoted "phrase" & space'}},
                },
            )

            # 2. --args-file - (stdin) via subprocess
            script = self._standalone_script()
            stdin_payload = json.dumps({"query": {"text": "from-stdin"}})
            res = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(script),
                    "--config-dir",
                    str(cfg),
                    "mcp",
                    "search_library",
                    "--args-file",
                    "-",
                ],
                input=stdin_payload,
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertNotIn(secret, res.stdout)
            reply2 = json.loads(res.stdout)
            self.assertEqual(
                reply2["result"]["params"],
                {
                    "name": "search_library",
                    "arguments": {"query": {"text": "from-stdin"}},
                },
            )

            # 3. Both --args and --args-file -> rejected without contacting server.
            before_calls = len(srv.calls)
            out3, err3 = io.StringIO(), io.StringIO()
            rc3 = conn.main(
                [
                    "--config-dir",
                    str(cfg),
                    "mcp",
                    "search_library",
                    "--args",
                    "{}",
                    "--args-file",
                    str(payload_path),
                ],
                output=out3,
                err_output=err3,
            )
            self.assertEqual(rc3, 2)
            self.assertIn("--args-file", err3.getvalue())
            self.assertEqual(len(srv.calls), before_calls)
        finally:
            srv.close()

    def test_setup_key_stdin_writes_0600_agent_key_and_completes_install(self):
        agent_key = "sra_" + "A" * 20 + "-" + "b" * 21 + "_"
        self.assertEqual(len(agent_key), 47)
        srv = _SyntheticAuthServer(agent_key)
        try:
            home = self.root / "stdin-home"
            home.mkdir()
            skill_dir = home / ".claude" / "skills" / "sciretriever"
            script = self._standalone_script()

            res = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(script),
                    "setup",
                    "--address",
                    srv.address,
                    "--key-stdin",
                    "--skill-dir",
                    str(skill_dir),
                ],
                input=agent_key + "\n",
                env=self._isolated_env(home),
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertNotIn(agent_key, res.stdout)
            self.assertNotIn(agent_key, res.stderr)

            info = json.loads(res.stdout.strip())
            expected_cfg = (home / ".config" / "sciretriever").resolve()
            expected_key_file = (expected_cfg / "web-key").resolve()
            self.assertEqual(info["config_dir"], str(expected_cfg))
            self.assertEqual(info["key_file"], str(expected_key_file))
            self.assertTrue(expected_key_file.is_file())
            self.assertEqual(expected_key_file.read_text(encoding="utf-8"), agent_key + "\n")
            if os.name != "nt":
                self.assertEqual(expected_key_file.stat().st_mode & 0o777, 0o600)
                self.assertEqual(expected_cfg.stat().st_mode & 0o777, 0o700)

            conn_json = json.loads((expected_cfg / "connection.json").read_text(encoding="utf-8"))
            self.assertEqual(conn_json["key_file"], str(expected_key_file))
            self.assertNotIn("ssh_host", conn_json)
            self.assertNotIn(agent_key, (expected_cfg / "connection.json").read_text(encoding="utf-8"))
            self.assertTrue((skill_dir / "SKILL.md").is_file())
        finally:
            srv.close()

        # Also accepts both original web-key formats (43-char auto key & >=12-char password).
        for legacy_key in ("K" * 43, "fixed-passphrase-123"):
            srv_legacy = _SyntheticAuthServer(legacy_key)
            try:
                cfg = self.root / f"legacy-{len(legacy_key)}" / "cfg"
                skill = self.root / f"legacy-{len(legacy_key)}" / "skill"
                out, err = io.StringIO(), io.StringIO()
                rc = conn.main(
                    [
                        "setup",
                        "--address",
                        srv_legacy.address,
                        "--key-stdin",
                        "--config-dir",
                        str(cfg),
                        "--skill-dir",
                        str(skill),
                    ],
                    output=out,
                    err_output=err,
                    in_stream=io.StringIO(legacy_key + "\r\n"),
                )
                self.assertEqual(rc, 0, err.getvalue())
                self.assertEqual((cfg / "web-key").read_text(encoding="utf-8"), legacy_key + "\n")
                self.assertNotIn(legacy_key, out.getvalue())
            finally:
                srv_legacy.close()

    def test_setup_key_stdin_rejects_invalid_formats_and_conflicting_flags(self):
        cfg = self.root / "bad-stdin-cfg"
        skill = self.root / "bad-stdin-skill"
        bad_keys = [
            "",
            "short",
            "sra_too_short",
            "sra_" + "!" * 43,
            "has-control-\x07-character-1234",
        ]
        for bad in bad_keys:
            out, err = io.StringIO(), io.StringIO()
            rc = conn.main(
                [
                    "setup",
                    "--address",
                    "http://127.0.0.1:4174",
                    "--key-stdin",
                    "--config-dir",
                    str(cfg),
                    "--skill-dir",
                    str(skill),
                ],
                output=out,
                err_output=err,
                in_stream=io.StringIO(bad + "\n"),
            )
            self.assertEqual(rc, 2)
            if bad:
                self.assertNotIn(bad, err.getvalue())
            self.assertFalse((cfg / "web-key").exists())

        # Mutually exclusive with --key-file, --ssh-host, --remote-key-file.
        for extra_flags in (
            ["--key-file", "/tmp/some-key"],
            ["--ssh-host", "lab-gpu"],
            ["--remote-key-file", "~/.sciretriever/web-key"],
        ):
            out, err = io.StringIO(), io.StringIO()
            rc = conn.main(
                [
                    "setup",
                    "--address",
                    "http://127.0.0.1:4174",
                    "--key-stdin",
                    "--config-dir",
                    str(cfg),
                    "--skill-dir",
                    str(skill),
                    *extra_flags,
                ],
                output=out,
                err_output=err,
                in_stream=io.StringIO("sra_" + "A" * 43 + "\n"),
            )
            self.assertEqual(rc, 2)
            self.assertIn("--key-stdin", err.getvalue())

        # 401 auth failure prints Agent key hint without leaking key.
        wrong_key = "sra_" + "Z" * 43
        srv = _SyntheticAuthServer("sra_" + "Y" * 43)
        try:
            out, err = io.StringIO(), io.StringIO()
            rc = conn.main(
                [
                    "setup",
                    "--address",
                    srv.address,
                    "--key-stdin",
                    "--config-dir",
                    str(cfg),
                    "--skill-dir",
                    str(skill),
                ],
                output=out,
                err_output=err,
                in_stream=io.StringIO(wrong_key + "\n"),
            )
            self.assertEqual(rc, 1)
            self.assertNotIn(wrong_key, err.getvalue())
            self.assertIn("Agent 钥匙", err.getvalue())
            self.assertIn("--key-stdin", err.getvalue())
        finally:
            srv.close()


if __name__ == "__main__":
    unittest.main()
