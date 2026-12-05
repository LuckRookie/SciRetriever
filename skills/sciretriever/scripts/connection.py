#!/usr/bin/env python3
"""Shared connection-file reader, SSH key refresher, and cross-platform HTTP/MCP helper.

Connection directory (default: ~/.config/sciretriever):
  - address: single-line HTTP/HTTPS origin, e.g. http://127.0.0.1:4174
  - connection.json:
      {
        "version": 1,
        "key_file": "/abs/path/to/web-key",
        "ssh_host": "optional-ssh-host",
        "remote_key_file": "~/.sciretriever/web-key",
        "no_proxy": true
      }

The Web key is never stored in connection.json, never passed on the command line,
and never printed or logged. On HTTP 401, if ssh_host is configured, the helper
runs `scp -o BatchMode=yes` (without a shell) to re-copy the remote key file and
retries once; if that still fails (for example when SSH asks for a password), it
prints the exact copy command for the user to run once.

Usage:
  connection.py [--config-dir DIR] refresh
  connection.py [--config-dir DIR] request METHOD PATH [--data FILE|-]
                [--content-type TYPE] [--header K:V ...] [-o OUTPUT]
  connection.py [--config-dir DIR] mcp (tools/list | TOOL_NAME) [--args JSON_OR_@FILE]
"""

import argparse
import http.client
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

DEFAULT_CONFIG_DIR = Path.home() / ".config" / "sciretriever"
DEFAULT_REMOTE_KEY_FILE = "~/.sciretriever/web-key"
CONNECTION_FILE = "connection.json"
MAX_KEY_FILE_BYTES = 2048
MAX_RESPONSE = 8 * 1024 * 1024
_CONTROL_RE = re.compile(r"[\r\n\x00-\x1f\x7f]")
_WHITESPACE_OR_CONTROL_RE = re.compile(r"[\s\x00-\x1f\x7f]")


class ConnectionConfigError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code
        self.message = message or code


@dataclass(frozen=True)
class ConnectionConfig:
    config_dir: Path
    address: str
    key_file: Path
    ssh_host: str | None = None
    remote_key_file: str | None = None
    no_proxy: bool = True


def _validate_address(raw: str) -> str:
    address = raw.strip().rstrip("/")
    parsed = urllib.parse.urlsplit(address)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise ConnectionConfigError("connection-files-invalid", "Invalid address")
    return address


def _validate_ssh_host(value: object) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 255
        or value.startswith("-")
        or _WHITESPACE_OR_CONTROL_RE.search(value)
        or ":" in value
    ):
        raise ConnectionConfigError("connection-files-invalid", "Invalid ssh_host")
    return value


def _validate_remote_key_file(value: object) -> str:
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value) > 1024
        or value.startswith("-")
        or _CONTROL_RE.search(value)
    ):
        raise ConnectionConfigError(
            "connection-files-invalid", "Invalid remote_key_file"
        )
    return value.strip()


def load_config(directory: Path | str | None = None) -> ConnectionConfig:
    config_dir = (
        Path(directory).expanduser() if directory is not None else DEFAULT_CONFIG_DIR
    )
    try:
        address = _validate_address(
            (config_dir / "address").read_text(encoding="utf-8")
        )
        raw = json.loads(
            (config_dir / CONNECTION_FILE).read_text(encoding="utf-8")
        )
    except ConnectionConfigError:
        raise
    except (OSError, ValueError):
        raise ConnectionConfigError("connection-files-invalid") from None

    if not isinstance(raw, dict) or raw.get("version") != 1:
        raise ConnectionConfigError("connection-files-invalid")
    allowed = {"version", "key_file", "ssh_host", "remote_key_file", "no_proxy"}
    if not set(raw.keys()).issubset(allowed):
        raise ConnectionConfigError("connection-files-invalid")

    raw_key_file = raw.get("key_file")
    if (
        not isinstance(raw_key_file, str)
        or not raw_key_file.strip()
        or _CONTROL_RE.search(raw_key_file)
    ):
        raise ConnectionConfigError("connection-files-invalid")
    key_file = Path(raw_key_file).expanduser()
    if not key_file.is_absolute():
        key_file = config_dir / key_file

    ssh_host = (
        _validate_ssh_host(raw["ssh_host"])
        if raw.get("ssh_host") is not None
        else None
    )
    remote_key_file: str | None = None
    if ssh_host is not None:
        remote_key_file = (
            _validate_remote_key_file(raw["remote_key_file"])
            if raw.get("remote_key_file") is not None
            else DEFAULT_REMOTE_KEY_FILE
        )
    elif raw.get("remote_key_file") is not None:
        raise ConnectionConfigError("connection-files-invalid")

    no_proxy = raw.get("no_proxy", True)
    if not isinstance(no_proxy, bool):
        raise ConnectionConfigError("connection-files-invalid")

    return ConnectionConfig(
        config_dir=config_dir,
        address=address,
        key_file=key_file,
        ssh_host=ssh_host,
        remote_key_file=remote_key_file,
        no_proxy=no_proxy,
    )


def read_key_file(path: Path) -> str:
    """Read a Web key from a regular, non-symlink file without exposing it in errors."""
    try:
        if path.is_symlink():
            raise ConnectionConfigError("key-file-invalid")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(path, flags)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise ConnectionConfigError("key-file-invalid")
            if os.name != "nt" and st.st_nlink != 1:
                raise ConnectionConfigError("key-file-invalid")
            if st.st_size > MAX_KEY_FILE_BYTES:
                raise ConnectionConfigError("key-file-invalid")
            with os.fdopen(fd, "rb") as stream:
                fd = -1
                data = stream.read(MAX_KEY_FILE_BYTES + 1)
        finally:
            if fd >= 0:
                os.close(fd)
    except ConnectionConfigError:
        raise
    except FileNotFoundError:
        raise ConnectionConfigError("key-file-missing") from None
    except OSError:
        raise ConnectionConfigError("key-file-unreadable") from None

    if len(data) > MAX_KEY_FILE_BYTES:
        raise ConnectionConfigError("key-file-invalid")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise ConnectionConfigError("key-file-invalid") from None
    if text.endswith("\r\n"):
        text = text[:-2]
    elif text.endswith("\n"):
        text = text[:-1]
    if not text or _CONTROL_RE.search(text) or len(text.encode("utf-8")) > 1024:
        raise ConnectionConfigError("key-file-invalid")
    return text


def load_connection(
    directory: Path | str | None = None,
) -> tuple[ConnectionConfig, str]:
    """Shared entry point for mcp_headers.py, upload_files.py, import_pdfs.py, and zotero_import.py."""
    config = load_config(directory)
    key = read_key_file(config.key_file)
    return config, key


def _display_arg(value: str) -> str:
    if re.search(r'[\s"\'\\$`]', value):
        return '"' + value.replace('"', '\\"') + '"'
    return value


def manual_copy_command(config: ConnectionConfig) -> str:
    if not config.ssh_host:
        return ""
    remote = config.remote_key_file or DEFAULT_REMOTE_KEY_FILE
    return (
        "scp "
        + _display_arg(f"{config.ssh_host}:{remote}")
        + " "
        + _display_arg(str(config.key_file))
    )


def auth_failure_hint(
    config: ConnectionConfig | None,
    code: str = "login-failed",
    *,
    ssh_attempted: bool = False,
) -> str:
    if config is not None and config.ssh_host:
        cmd = manual_copy_command(config)
        prefix = (
            f"密钥失效（{code}），已尝试通过 SSH 重新拷贝但未能生效（例如 SSH 需要输入密码）。"
            if ssh_attempted
            else f"密钥失效（{code}）或本机密钥文件缺失。"
        )
        return (
            f"{prefix}请使用者在自己电脑的终端里运行一次：\n  {cmd}\n"
            "拷贝完成后再重试。"
        )
    if config is not None:
        return (
            f"密钥失效（{code}）；请确认连接配置指向的密钥文件（{config.key_file}）"
            "与正在运行的文献库一致，或按安装说明（<地址>/agent/install.md）重新配置连接。"
        )
    return (
        f"连接配置不可用（{code}）；请按安装说明（<地址>/agent/install.md）第二部分第 1 步"
        "配置 address 与 connection.json。"
    )


def refresh_key_via_ssh(
    config: ConnectionConfig, *, runner=subprocess.run
) -> tuple[bool, str | None]:
    """Re-copy the remote web-key via `scp -o BatchMode=yes` (no shell, atomic replace)."""
    if not config.ssh_host:
        return False, None
    remote = config.remote_key_file or DEFAULT_REMOTE_KEY_FILE
    target_dir = config.key_file.parent
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
        if os.name != "nt":
            os.chmod(target_dir, 0o700)
    except OSError:
        return False, manual_copy_command(config)
    tmp_path = target_dir / f".web-key-{os.getpid()}-{secrets.token_hex(6)}.tmp"
    argv = [
        "scp",
        "-o",
        "BatchMode=yes",
        "--",
        f"{config.ssh_host}:{remote}",
        str(tmp_path),
    ]
    try:
        result = runner(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
            timeout=30,
        )
        if result.returncode != 0:
            return False, manual_copy_command(config)
        if os.name != "nt":
            os.chmod(tmp_path, 0o600)
        # Verify the newly copied file is a valid key before atomically replacing.
        read_key_file(tmp_path)
        os.replace(tmp_path, config.key_file)
        return True, None
    except (OSError, subprocess.SubprocessError, ConnectionConfigError):
        return False, manual_copy_command(config)
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ConnectionConfigError("redirect-refused", f"HTTP {code} redirect refused")


def _build_opener(no_proxy: bool) -> urllib.request.OpenerDirector:
    handlers: list[urllib.request.BaseHandler] = [_NoRedirect()]
    if no_proxy:
        handlers.insert(0, urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(*handlers)


def _send_http_once(
    opener: urllib.request.OpenerDirector,
    url: str,
    method: str,
    headers: dict[str, str],
    body: bytes | None,
    timeout: int = 70,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            data = resp.read(MAX_RESPONSE + 1)
            if len(data) > MAX_RESPONSE:
                raise ConnectionConfigError("response-too-large")
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, resp_headers, data
    except urllib.error.HTTPError as err:
        data = b""
        try:
            data = err.read(MAX_RESPONSE)
        except (OSError, http.client.HTTPException):
            pass
        resp_headers = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}
        status = err.code
        err.close()
        return status, resp_headers, data
    except (urllib.error.URLError, socket.timeout, OSError, http.client.HTTPException):
        raise ConnectionConfigError("connection-failed") from None


def _extract_error_code(data: bytes, status: int) -> str:
    try:
        payload = json.loads(data)
        candidate = payload.get("code") if isinstance(payload, dict) else None
        if isinstance(candidate, str) and re.fullmatch(r"[a-z][a-z0-9-]{0,95}", candidate):
            return candidate
    except ValueError:
        pass
    return f"http-{status}"


def authenticated_request(
    config: ConnectionConfig,
    key: str,
    method: str,
    path: str,
    *,
    body: bytes | None = None,
    extra_headers: dict[str, str] | None = None,
    runner=subprocess.run,
) -> tuple[int, dict[str, str], bytes, str]:
    """Perform an authenticated request; on 401 with ssh_host, refresh once via scp and retry."""
    if not path.startswith("/"):
        raise ConnectionConfigError("invalid-path", "Path must start with /")
    opener = _build_opener(config.no_proxy)
    url = config.address + path
    current_key = key
    for attempt in range(2):
        headers = {
            "Authorization": "Bearer " + current_key,
            "X-Sciretriever-Protocol-Version": "1",
            **(extra_headers or {}),
        }
        status, resp_headers, data = _send_http_once(
            opener, url, method, headers, body
        )
        if status != 401:
            return status, resp_headers, data, current_key
        if attempt == 0 and config.ssh_host:
            ok, _ = refresh_key_via_ssh(config, runner=runner)
            if ok:
                current_key = read_key_file(config.key_file)
                continue
        code = _extract_error_code(data, status)
        raise ConnectionConfigError(
            code,
            auth_failure_hint(config, code, ssh_attempted=bool(config.ssh_host)),
        )
    raise ConnectionConfigError("login-failed")


def _cmd_refresh(config_dir: Path, output, err_output) -> int:
    try:
        config = load_config(config_dir)
    except ConnectionConfigError as err:
        print(auth_failure_hint(None, err.code), file=err_output)
        return 2
    if not config.ssh_host:
        print(
            f"当前连接指向本机密钥文件（{config.key_file}），不需要通过 SSH 拷贝。",
            file=output,
        )
        return 0
    ok, cmd = refresh_key_via_ssh(config)
    if ok:
        print(f"已重新拷贝密钥到 {config.key_file}。", file=output)
        return 0
    print(
        "自动拷贝密钥失败（例如 SSH 需要输入密码）。请使用者在终端里运行一次：\n"
        f"  {cmd}",
        file=err_output,
    )
    return 1


def _cmd_request(args, config_dir: Path, output, err_output) -> int:
    try:
        config, key = load_connection(config_dir)
    except ConnectionConfigError as err:
        cfg = None
        try:
            cfg = load_config(config_dir)
        except ConnectionConfigError:
            pass
        print(auth_failure_hint(cfg, err.code), file=err_output)
        return 2

    body: bytes | None = None
    if args.data is not None:
        if args.data == "-":
            body = sys.stdin.buffer.read()
        else:
            body = Path(args.data).read_bytes()

    extra: dict[str, str] = {}
    if args.content_type:
        extra["Content-Type"] = args.content_type
    elif body is not None:
        extra["Content-Type"] = "application/json"
    for item in args.header or []:
        name, sep, value = item.partition(":")
        if not sep or name.strip().lower() == "authorization":
            print("无效请求头（不能手动传 Authorization）。", file=err_output)
            return 2
        extra[name.strip()] = value.strip()

    try:
        status, _, data, _ = authenticated_request(
            config, key, args.method.upper(), args.path, body=body, extra_headers=extra
        )
    except ConnectionConfigError as err:
        print(err.message, file=err_output)
        return 2

    if args.output:
        Path(args.output).write_bytes(data)
    else:
        if hasattr(output, "buffer"):
            output.buffer.write(data)
            output.buffer.flush()
        else:
            output.write(data.decode("utf-8", errors="replace"))
    return 0 if 200 <= status < 300 else 1


def _cmd_mcp(args, config_dir: Path, output, err_output) -> int:
    try:
        config, key = load_connection(config_dir)
    except ConnectionConfigError as err:
        cfg = None
        try:
            cfg = load_config(config_dir)
        except ConnectionConfigError:
            pass
        print(auth_failure_hint(cfg, err.code), file=err_output)
        return 2

    mcp_headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }
    init_body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "sciretriever-skill", "version": "1"},
            },
        }
    ).encode("utf-8")

    try:
        status, resp_headers, data, key = authenticated_request(
            config, key, "POST", "/mcp", body=init_body, extra_headers=mcp_headers
        )
    except ConnectionConfigError as err:
        print(err.message, file=err_output)
        return 2
    if status != 200:
        print(data.decode("utf-8", errors="replace"), file=err_output)
        return 1

    sid = resp_headers.get("mcp-session-id")
    if not sid:
        print("服务端未返回 Mcp-Session-Id。", file=err_output)
        return 1
    session_headers = {**mcp_headers, "Mcp-Session-Id": sid}
    try:
        authenticated_request(
            config,
            key,
            "POST",
            "/mcp",
            body=json.dumps(
                {"jsonrpc": "2.0", "method": "notifications/initialized"}
            ).encode("utf-8"),
            extra_headers=session_headers,
        )
        if args.action == "tools/list":
            payload = {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
        else:
            raw_args = args.args or "{}"
            if raw_args.startswith("@"):
                tool_args = json.loads(
                    Path(raw_args[1:]).read_text(encoding="utf-8")
                )
            else:
                tool_args = json.loads(raw_args)
            payload = {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": args.action, "arguments": tool_args},
            }
        status, _, reply, key = authenticated_request(
            config,
            key,
            "POST",
            "/mcp",
            body=json.dumps(payload).encode("utf-8"),
            extra_headers=session_headers,
        )
        text = reply.decode("utf-8", errors="replace")
        print(text, file=output)
        return 0 if status == 200 else 1
    except (ConnectionConfigError, OSError, ValueError) as err:
        print(str(err), file=err_output)
        return 2
    finally:
        try:
            authenticated_request(
                config,
                key,
                "DELETE",
                "/mcp",
                extra_headers={"Mcp-Session-Id": sid},
            )
        except ConnectionConfigError:
            pass


def main(argv=None, output=sys.stdout, err_output=sys.stderr) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--config-dir",
        type=Path,
        help="连接配置目录（含 address 与 connection.json，默认 ~/.config/sciretriever）",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("refresh", help="经 SSH 重新拷贝 web-key")

    req = sub.add_parser("request", help="带 Web 密钥发送 HTTP 请求（不把密钥放进命令行）")
    req.add_argument("method", help="HTTP 方法，如 GET、POST")
    req.add_argument("path", help="以 / 开头的请求路径，如 /api/v1/intake/instructions")
    req.add_argument("--data", help="请求体文件路径，或 - 表示标准输入")
    req.add_argument("--content-type", help="Content-Type 请求头")
    req.add_argument("--header", action="append", default=[], help="附加请求头 Name: Value")
    req.add_argument("-o", "--output", help="响应体输出文件路径")

    mcp = sub.add_parser("mcp", help="经 Streamable HTTP 调用一次 MCP（tools/list 或工具名）")
    mcp.add_argument("action", help="tools/list 或 MCP 工具名（如 search_library）")
    mcp.add_argument("--args", default="{}", help="工具参数 JSON 或 @文件路径")

    args = parser.parse_args(argv)
    config_dir = args.config_dir if args.config_dir is not None else DEFAULT_CONFIG_DIR
    if args.command == "refresh":
        return _cmd_refresh(config_dir, output, err_output)
    if args.command == "request":
        return _cmd_request(args, config_dir, output, err_output)
    return _cmd_mcp(args, config_dir, output, err_output)


if __name__ == "__main__":
    raise SystemExit(main())
