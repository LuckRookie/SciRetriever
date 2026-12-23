#!/usr/bin/env python3
"""Shared connection-file reader, first-time setup, SSH key refresher, and HTTP/MCP helper.

Standalone, for Python 3.10 or later: uses only the Python standard library so Agents can download this single
file from GET <address>/agent/connection.py before the skill is installed.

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
and never printed or logged. `setup` without a key option keeps the key of the
connection the directory already has to that address, and renews the rest. On HTTP 401, if ssh_host is configured, the helper
runs `scp -o BatchMode=yes` (without a shell) to re-copy the remote key file and
retries once; if that still fails (for example when SSH asks for a password), it
prints the exact copy command for the user to run once.

`setup --approve` gets the connection a key of its own without the key passing
through the conversation: the first run prints a page address and a code and exits
with 3; once the user has allowed it there, the same command takes the key, writes
it to the connection directory's own web-key file and finishes the setup.

Usage:
  connection.py setup --address URL --skill-dir DIR --approve [--name NAME]
                      [--config-dir DIR]
  connection.py setup --address URL --skill-dir DIR [--ssh-host HOST]
                      [--remote-key-file PATH] [--key-file PATH] [--key-stdin]
                      [--config-dir DIR]
  connection.py update [--config-dir DIR]
  connection.py claude-code [--skill-dir DIR] [--config-dir DIR] [--name sciretriever]
  connection.py refresh [--config-dir DIR]
  connection.py request [--config-dir DIR] METHOD PATH [--data FILE|-]
                        [--content-type TYPE] [--header K:V ...] [-o OUTPUT]
  connection.py mcp [--config-dir DIR] (tools/list | TOOL_NAME) [--args JSON_OR_@FILE]
"""

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path

DEFAULT_REMOTE_KEY_FILE = "~/.sciretriever/web-key"
CONNECTION_FILE = "connection.json"
# Where `setup --approve` stands between its two runs; gone once it is done.
APPROVAL_FILE = "approval.json"
# The service keeps an allowed key this long.
APPROVAL_SECONDS = 10 * 60
EXIT_WAITING_FOR_APPROVAL = 3
# Either of these marks the data directory of a service, whose web-key is not ours.
SERVICE_DATA_FILES = ("accounts.sqlite", "catalog.sqlite")
MAX_CLIENT_NAME_BYTES = 40
MAX_KEY_FILE_BYTES = 2048
MAX_RESPONSE = 8 * 1024 * 1024
# Matches server MCP structuredContent JSON UTF-8 budget (4 MiB) plus worst-case
# JSON string escaping in content[0].text (<= 2x) and JSON-RPC / SSE framing overhead.
MAX_SERVER_MCP_PAYLOAD = 4 * 1024 * 1024
MAX_MCP_ENVELOPE_OVERHEAD = 64 * 1024
MAX_MCP_RESPONSE = MAX_SERVER_MCP_PAYLOAD * 3 + MAX_MCP_ENVELOPE_OVERHEAD
MAX_SKILL_ZIP_BYTES = 8 * 1024 * 1024
_CONTROL_RE = re.compile(r"[\r\n\x00-\x1f\x7f]")
_WHITESPACE_OR_CONTROL_RE = re.compile(r"[\s\x00-\x1f\x7f]")
_AGENT_KEY_RE = re.compile(r"^sra_[A-Za-z0-9_-]{43}$")
_AUTO_WEB_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
_PROXY_ENV_NAMES = (
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
)


# Written by `setup --config-dir` into the installed skill, so the skill's own
# programs find that connection without being told (one skill per client).
SKILL_CONNECTION_POINTER = "connection-dir"
# The line scripts/build-agent-access.mjs writes into the packaged SKILL.md.
_SKILL_VERSION_RE = re.compile(r"^skill 版本：`([0-9a-f]+)`$", re.MULTILINE)


def home_config_dir() -> Path:
    return Path.home() / ".config" / "sciretriever"


def default_config_dir() -> Path:
    """The installed skill's recorded connection, else ~/.config/sciretriever."""
    skill = Path(__file__).resolve().parent.parent
    pointer = skill / SKILL_CONNECTION_POINTER
    if (skill / "SKILL.md").is_file() and pointer.is_file() and not pointer.is_symlink():
        try:
            recorded = Path(pointer.read_text(encoding="utf-8").strip())
        except (OSError, UnicodeDecodeError):
            recorded = None
        if recorded is not None and recorded.is_absolute():
            return recorded
    return home_config_dir()


def default_service_key_file() -> Path:
    return Path.home() / ".sciretriever" / "web-key"


def default_claude_skill_dir() -> Path:
    return Path.home() / ".claude" / "skills" / "sciretriever"


def default_claude_settings_file() -> Path:
    return Path.home() / ".claude" / "settings.json"


# Backwards-compatible alias for callers inspecting DEFAULT_CONFIG_DIR.
DEFAULT_CONFIG_DIR = default_config_dir()


class ConnectionConfigError(Exception):
    def __init__(self, code: str, message: str = "", *, unsent: bool = False):
        super().__init__(message or code)
        # The request never left, so the library cannot have acted on it.
        self.unsent = unsent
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


def _validate_setup_key(value: str) -> str:
    """Validate a key supplied via stdin without ever echoing its value."""
    if not value or _CONTROL_RE.search(value) or len(value.encode("utf-8")) > 1024:
        raise ConnectionConfigError("key-invalid", "Invalid key format")
    if value.startswith("sra_"):
        if not _AGENT_KEY_RE.fullmatch(value):
            raise ConnectionConfigError("key-invalid", "Invalid Agent key format")
        return value
    if _AUTO_WEB_KEY_RE.fullmatch(value) or len(value.strip()) >= 12:
        return value
    raise ConnectionConfigError("key-invalid", "Invalid key format")


def _atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}-{os.getpid()}-{secrets.token_hex(6)}.tmp")
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
    )
    fd = -1
    try:
        fd = os.open(tmp, flags, mode)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            fd = -1
            if hasattr(os, "fchmod"):
                os.fchmod(stream.fileno(), mode)
            stream.write(text)
        os.replace(tmp, path)
    finally:
        if fd >= 0:
            os.close(fd)
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def save_connection_files(config: ConnectionConfig) -> None:
    config.config_dir.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        os.chmod(config.config_dir, 0o700)
    _atomic_write_text(config.config_dir / "address", config.address + "\n", 0o600)
    payload: dict[str, object] = {
        "version": 1,
        "key_file": str(config.key_file),
        "no_proxy": config.no_proxy,
    }
    if config.ssh_host is not None:
        payload["ssh_host"] = config.ssh_host
        payload["remote_key_file"] = config.remote_key_file or DEFAULT_REMOTE_KEY_FILE
    _atomic_write_text(
        config.config_dir / CONNECTION_FILE,
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        0o600,
    )


def load_config(directory: Path | str | None = None) -> ConnectionConfig:
    config_dir = (
        Path(directory).expanduser() if directory is not None else default_config_dir()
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
    """Shared entry point for mcp_headers.py, upload_files.py, import_files.py, and zotero_import.py."""
    config = load_config(directory)
    key = read_key_file(config.key_file)
    return config, key


def _quote_cli_token(value: str) -> str:
    if value and re.fullmatch(r"[A-Za-z0-9_./:\\@~-]+", value):
        return value
    return '"' + value.replace('"', '\\"') + '"'


def format_headers_helper(skill_dir: Path, config_dir: Path, python_exe: str | None = None) -> str:
    py = os.path.abspath(python_exe or sys.executable)
    script = str((skill_dir / "scripts" / "mcp_headers.py").resolve())
    cfg = str(config_dir.resolve())
    return " ".join(_quote_cli_token(part) for part in (py, script, cfg))


def manual_copy_command(config: ConnectionConfig) -> str:
    if not config.ssh_host:
        return ""
    remote = config.remote_key_file or DEFAULT_REMOTE_KEY_FILE
    return (
        "scp "
        + _quote_cli_token(f"{config.ssh_host}:{remote}")
        + " "
        + _quote_cli_token(str(config.key_file))
    )


def _has_own_key(config: ConnectionConfig) -> bool:
    """Whether the key is the connection's own, not the service's file."""
    return config.key_file.parent.resolve() == config.config_dir.resolve()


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
    if config is not None and _has_own_key(config):
        return (
            f"这个连接自己的 Agent 钥匙失效了（{code}；密钥文件 {config.key_file}），不要自行重试其他路径。"
            "请重新运行接入时的同一条 connection.py setup 命令（带 --approve），"
            "由使用者在网页上再允许一次；使用者另外给了新钥匙时才用 --key-stdin。"
        )
    if config is not None:
        return (
            f"密钥失效（{code}）；请确认连接配置指向的密钥文件（{config.key_file}）"
            "与正在运行的文献库一致，或按安装说明（<地址>/agent/install.md）重新配置连接。"
        )
    return (
        f"连接配置不可用（{code}）；请按安装说明（<地址>/agent/install.md）第二部分"
        "运行 connection.py setup。"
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
    max_bytes: int = MAX_RESPONSE,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise ConnectionConfigError("response-too-large")
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, resp_headers, data
    except urllib.error.HTTPError as err:
        data = b""
        try:
            data = err.read(max_bytes)
        except (OSError, http.client.HTTPException):
            pass
        resp_headers = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}
        status = err.code
        err.close()
        return status, resp_headers, data
    except urllib.error.URLError:
        # urllib wraps what fails up to sending the request, and nothing after it.
        raise ConnectionConfigError("connection-failed", unsent=True) from None
    except (OSError, http.client.HTTPException):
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
    allow_ssh_refresh: bool = True,
    max_bytes: int = MAX_RESPONSE,
    timeout: int = 70,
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
            opener, url, method, headers, body, timeout=timeout, max_bytes=max_bytes
        )
        if status != 401:
            return status, resp_headers, data, current_key
        if attempt == 0 and allow_ssh_refresh and config.ssh_host:
            ok, _ = refresh_key_via_ssh(config, runner=runner)
            if ok:
                current_key = read_key_file(config.key_file)
                continue
        code = _extract_error_code(data, status)
        raise ConnectionConfigError(
            code,
            auth_failure_hint(
                config,
                code,
                ssh_attempted=bool(config.ssh_host and allow_ssh_refresh),
            ),
        )
    raise ConnectionConfigError("login-failed")


def safe_extract_skill_zip(zip_path: Path, dest_dir: Path) -> Path:
    """Safely extract skill.zip, rejecting absolute paths, .., and symlinks."""
    dest_root = dest_dir.resolve()
    dest_root.mkdir(parents=True, exist_ok=True)
    total_uncompressed = 0
    max_uncompressed = MAX_SKILL_ZIP_BYTES * 4
    try:
        with zipfile.ZipFile(zip_path, "r") as archive:
            infos = archive.infolist()
            if not infos:
                raise ConnectionConfigError("skill-zip-invalid", "skill.zip 为空。")
            # First pass: validate every entry before writing anything.
            validated: list[tuple[zipfile.ZipInfo, Path, bool]] = []
            for info in infos:
                name = info.filename
                if (
                    not name
                    or name.startswith("/")
                    or name.startswith("\\")
                    or re.match(r"^[A-Za-z]:", name)
                    or _CONTROL_RE.search(name)
                ):
                    raise ConnectionConfigError(
                        "skill-zip-invalid", f"skill.zip 包含不安全路径：{name}"
                    )
                unix_mode = info.external_attr >> 16
                file_type = stat.S_IFMT(unix_mode)
                if file_type == stat.S_IFLNK:
                    raise ConnectionConfigError(
                        "skill-zip-invalid", f"skill.zip 禁止包含符号链接：{name}"
                    )
                if file_type not in (0, stat.S_IFREG, stat.S_IFDIR):
                    raise ConnectionConfigError(
                        "skill-zip-invalid", f"skill.zip 包含不支持的文件类型：{name}"
                    )
                parts = [p for p in re.split(r"[/\\]", name) if p != ""]
                if not parts or any(p in (".", "..") for p in parts):
                    raise ConnectionConfigError(
                        "skill-zip-invalid", f"skill.zip 包含非法路径段：{name}"
                    )
                is_dir = info.is_dir() or file_type == stat.S_IFDIR
                target = dest_root.joinpath(*parts)
                try:
                    target.resolve().relative_to(dest_root)
                except ValueError:
                    raise ConnectionConfigError(
                        "skill-zip-invalid", f"skill.zip 路径越界：{name}"
                    ) from None
                if not is_dir:
                    total_uncompressed += info.file_size
                    if total_uncompressed > max_uncompressed:
                        raise ConnectionConfigError(
                            "skill-zip-invalid", "skill.zip 解压后体积超出上限。"
                        )
                validated.append((info, target, is_dir))

            for info, target, is_dir in validated:
                if is_dir:
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(info, "r") as src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst, 65536)
    except ConnectionConfigError:
        raise
    except (zipfile.BadZipFile, OSError) as err:
        raise ConnectionConfigError(
            "skill-zip-invalid", f"skill.zip 损坏或无法解压：{err}"
        ) from None

    extracted = dest_root / "sciretriever"
    if (
        not extracted.is_dir()
        or not (extracted / "SKILL.md").is_file()
        or not (extracted / "scripts" / "mcp_headers.py").is_file()
    ):
        raise ConnectionConfigError(
            "skill-zip-invalid",
            "skill.zip 缺少 sciretriever/SKILL.md 或 scripts/mcp_headers.py。",
        )
    return extracted


def _remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def _verify_installed_skill(skill_dir: Path, config_dir: Path) -> None:
    script = skill_dir / "scripts" / "mcp_headers.py"
    if not (skill_dir / "SKILL.md").is_file() or not script.is_file():
        raise ConnectionConfigError("skill-install-failed", "安装后的 skill 文件不完整。")
    res = subprocess.run(
        [os.path.abspath(sys.executable), str(script), str(config_dir)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
        timeout=15,
    )
    if res.returncode != 0:
        raise ConnectionConfigError(
            "skill-install-failed", "安装后的 mcp_headers.py 自检失败。"
        )
    try:
        parsed = json.loads(res.stdout)
    except ValueError:
        raise ConnectionConfigError(
            "skill-install-failed", "安装后的 mcp_headers.py 输出不是合法 JSON。"
        ) from None
    if not isinstance(parsed, dict) or not str(parsed.get("Authorization", "")).startswith(
        "Bearer "
    ):
        raise ConnectionConfigError(
            "skill-install-failed", "安装后的 mcp_headers.py 未返回有效的 Authorization 头。"
        )


def skill_version(skill_dir: Path) -> str | None:
    """The version its SKILL.md gives; None for a copy of the sources or an old package."""
    text = (skill_dir / "SKILL.md").read_text(encoding="utf-8", errors="replace")
    match = _SKILL_VERSION_RE.search(text)
    return match[1] if match else None


def _install_skill(
    config: ConnectionConfig,
    key: str,
    skill_dir: Path,
    err_output,
    *,
    installed: str | None = None,
) -> bool:
    """Put the library's skill in place of the one in `skill_dir`, which stays as it
    was when anything fails or the library's version is the `installed` one."""
    try:
        status, _, zip_bytes, _ = authenticated_request(
            config,
            key,
            "GET",
            "/api/v1/intake/skill",
            allow_ssh_refresh=False,
            max_bytes=MAX_SKILL_ZIP_BYTES,
        )
    except ConnectionConfigError as err:
        if not _print_request_failure(config, err, err_output):
            print(f"下载 skill 失败（{err.code}）：{err.message}", file=err_output)
        return False
    if status != 200:
        code = _extract_error_code(zip_bytes, status)
        print(f"下载 skill 失败（HTTP {status}，{code}）。", file=err_output)
        return False

    config_dir = config.config_dir.resolve()
    backup = skill_dir.with_name(skill_dir.name + ".old")
    moved_backup = False
    try:
        with tempfile.TemporaryDirectory(prefix="sciretriever-skill-") as work:
            work_dir = Path(work)
            zip_path = work_dir / "skill.zip"
            zip_path.write_bytes(zip_bytes)
            extracted = safe_extract_skill_zip(zip_path, work_dir / "extracted")
            if installed is not None and skill_version(extracted) == installed:
                return True
            skill_dir.parent.mkdir(parents=True, exist_ok=True)
            if skill_dir.exists() or skill_dir.is_symlink():
                _remove_path(backup)
                # Also when this very program runs from there: Python has read it
                # whole and closed it, so Windows lets the directory go too.
                skill_dir.rename(backup)
                moved_backup = True
            shutil.copytree(extracted, skill_dir, symlinks=False)
            if config_dir != home_config_dir().resolve():
                _atomic_write_text(
                    skill_dir / SKILL_CONNECTION_POINTER,
                    str(config_dir) + "\n",
                    mode=0o644,
                )
            _verify_installed_skill(skill_dir, config_dir)
    except (ConnectionConfigError, OSError, subprocess.SubprocessError) as err:
        if moved_backup:
            try:
                _remove_path(skill_dir)
                backup.rename(skill_dir)
            except OSError:
                print(f"原来的 skill 没能放回，它在 {backup}。", file=err_output)
        msg = err.message if isinstance(err, ConnectionConfigError) else str(err)
        print(f"安装 skill 失败：{msg}", file=err_output)
        return False
    try:
        if moved_backup:
            _remove_path(backup)
    except OSError:
        print(f"新的 skill 已装好，但旧的没能删掉，请手动删除 {backup}。", file=err_output)
    return True


def approval_request(secret: str) -> str:
    """What the page is asked to allow; only the holder of the secret can take the key."""
    digest = hashlib.sha256(secret.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def approval_code(request: str) -> str:
    """The first 30 bits of a request, five to a character: the page shows the same."""
    bits = int.from_bytes(base64.urlsafe_b64decode(request + "=")[:4], "big") >> 2
    alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    code = "".join(alphabet[bits >> shift & 31] for shift in range(25, -1, -5))
    return f"{code[:3]}-{code[3:]}"


def _read_approval(config: ConnectionConfig) -> dict:
    try:
        state = json.loads((config.config_dir / APPROVAL_FILE).read_text(encoding="utf-8"))
        return state if state["address"] == config.address else {}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def _write_approval(config: ConnectionConfig, **state) -> None:
    text = json.dumps({"address": config.address, **state}) + "\n"
    _atomic_write_text(config.config_dir / APPROVAL_FILE, text)


def _print_request_failure(
    config: ConnectionConfig, err: ConnectionConfigError, err_output
) -> bool:
    """Say why no answer came from the library; False when it did answer."""
    if err.code == "connection-failed":
        print(
            f"连不上文献库（{config.address}）；请检查服务是否已启动，或 SSH 端口转发是否在线。",
            file=err_output,
        )
    elif err.code == "redirect-refused":
        print(
            f"文献库地址（{config.address}）返回了重定向；请确认地址与端口正确。",
            file=err_output,
        )
    else:
        return False
    return True


def _obtain_approved_key(
    config: ConnectionConfig, skill_dir: Path, name: str, err_output
) -> int | None:
    """One run of `setup --approve`: None once the connection's own key file has the key.

    Takes the key at most once a run, because a refused claim counts as a failed login.
    """
    state = _read_approval(config)
    if state.get("key_saved"):
        return None
    lead = "还差一步。"
    if state:
        # Written first: it shows the directory can take the key, and a run stopped
        # half way through may have used the request up.
        _write_approval(config, **{**state, "claiming": True})
        body = {"protocol_version": 1, "request": {"secret": state["secret"]}}
        try:
            status, _, data = _send_http_once(
                _build_opener(config.no_proxy),
                config.address + "/api/v1/intake/connect/claim",
                "POST",
                {
                    "Content-Type": "application/json",
                    "X-Sciretriever-Protocol-Version": "1",
                },
                json.dumps(body).encode("utf-8"),
            )
            if status == 200:
                key = _validate_setup_key(json.loads(data)["result"]["key"])
                _atomic_write_text(config.key_file, key + "\n")
                _write_approval(config, key_saved=True)
                return None
        except (ConnectionConfigError, ValueError, KeyError, TypeError) as err:
            if not isinstance(err, ConnectionConfigError):
                err = ConnectionConfigError("answer-invalid")
            if err.unsent or err.code == "redirect-refused":
                _write_approval(config, **state)
            if not _print_request_failure(config, err, err_output):
                print(f"文献库（{config.address}）的回答无法识别；请检查地址与端口。", file=err_output)
            return 1
        code = _extract_error_code(data, status)
        if code != "extension-request-unknown":
            _write_approval(config, **state)
            print(
                "失败次数太多被锁定（429 login-rate-limited）；请等 1 分钟再运行同一条命令。"
                if status == 429
                else f"取钥匙失败（HTTP {status}，{code}）；请确认 {config.address} 是正在运行的 SciRetriever 文献库。",
                file=err_output,
            )
            return 1
        if state["claiming"] or time.time() - state["created_at"] > APPROVAL_SECONDS:
            state = {}
            lead = "上一次的网址已经作废，请改用下面这个新的。"
        else:
            lead = "还没有允许。"
    if not state:
        state = {
            "secret": secrets.token_urlsafe(32),
            "created_at": int(time.time()),
            "claiming": False,
        }
    _write_approval(config, **state)
    request = approval_request(state["secret"])
    print(
        f"{lead}请使用者在浏览器里打开这个网址并登录，确认网页上的核对码与这里相同，"
        "选好这把钥匙能做什么，再点“允许”：\n"
        f"  网址：{config.address}/connect/agent?request={request}"
        f"&name={urllib.parse.quote(name, safe='')}\n"
        f"  核对码：{approval_code(request)}\n"
        "他允许之后，在 10 分钟内重新运行同一条 setup 命令：\n"
        f"  钥匙写进连接目录：{config.config_dir}\n"
        f"  skill 装到：{skill_dir}"
        + (
            "\n这个连接目录里已有连接，换好之前照常可用。换好之后，用这个目录的 Agent 都会换成这把钥匙；"
            "只想换其中一个，请用 --config-dir 另选目录。"
            if (config.config_dir / CONNECTION_FILE).exists()
            else ""
        ),
        file=err_output,
    )
    return EXIT_WAITING_FOR_APPROVAL


def _connection_to(address: str, config_dir: Path) -> ConnectionConfig | None:
    """The connection a directory already has to this library: `setup` without a key
    option renews it, and never trades its key for the service's."""
    try:
        config = load_config(config_dir)
    except ConnectionConfigError:
        return None
    same = config.address.replace("//localhost", "//127.0.0.1") == address.replace(
        "//localhost", "//127.0.0.1"
    )
    return config if same else None


def _cmd_setup(
    args,
    config_dir: Path,
    output,
    err_output,
    *,
    runner=subprocess.run,
    in_stream=None,
) -> int:
    try:
        address = _validate_address(args.address)
    except ConnectionConfigError:
        print(
            "地址无效；需要包含协议、主机（和端口），例如 http://127.0.0.1:4174。",
            file=err_output,
        )
        return 2

    use_key_stdin = bool(getattr(args, "key_stdin", False))
    service_key_named = (
        args.key_file is not None
        or args.ssh_host is not None
        or args.remote_key_file is not None
    )
    if args.approve + use_key_stdin + service_key_named > 1:
        print(
            "--approve、--key-stdin 只能用一个，也不能与 --key-file、--ssh-host 或 --remote-key-file 同时使用。",
            file=err_output,
        )
        return 2

    client_name = (args.name or "Agent").strip()
    if args.name is not None and not args.approve:
        print("--name 只能与 --approve 一起使用。", file=err_output)
        return 2
    if (
        not client_name
        or _CONTROL_RE.search(client_name)
        or len(client_name.encode("utf-8")) > MAX_CLIENT_NAME_BYTES
    ):
        print(f"--name 无效；不超过 {MAX_CLIENT_NAME_BYTES} 字节，不含控制字符。", file=err_output)
        return 2

    stdin_key: str | None = None
    if use_key_stdin:
        stream = sys.stdin if in_stream is None else in_stream
        raw_line = stream.readline(MAX_KEY_FILE_BYTES + 1)
        if not isinstance(raw_line, str) or len(raw_line) > MAX_KEY_FILE_BYTES:
            print("从标准输入读取的密钥无效。", file=err_output)
            return 2
        if raw_line.endswith("\r\n"):
            raw_line = raw_line[:-2]
        elif raw_line.endswith("\n"):
            raw_line = raw_line[:-1]
        try:
            stdin_key = _validate_setup_key(raw_line)
        except ConnectionConfigError:
            print(
                "从标准输入读取的密钥格式无效；需要网页新建的 Agent 钥匙（sra_ 开头）或有效的 Web 密钥。",
                file=err_output,
            )
            return 2

    ssh_host: str | None = None
    remote_key_file: str | None = None
    if args.ssh_host is not None:
        try:
            ssh_host = _validate_ssh_host(args.ssh_host)
            remote_key_file = _validate_remote_key_file(
                args.remote_key_file or DEFAULT_REMOTE_KEY_FILE
            )
        except ConnectionConfigError:
            print("SSH 主机名或远端密钥路径无效。", file=err_output)
            return 2
    elif args.remote_key_file is not None:
        print("--remote-key-file 只能与 --ssh-host 一起使用。", file=err_output)
        return 2

    skill_dir = Path(args.skill_dir).expanduser().resolve()
    config_dir = config_dir.expanduser().resolve()
    kept: ConnectionConfig | None = None
    if use_key_stdin or args.approve:
        # Not resolved: a link to the service's own key is replaced, never followed.
        key_file = config_dir / "web-key"
        if (
            config_dir == default_service_key_file().parent.resolve()
            or any((config_dir / name).exists() for name in SERVICE_DATA_FILES)
            or (
                key_file.exists()
                and not (config_dir / CONNECTION_FILE).exists()
                and not (config_dir / APPROVAL_FILE).exists()
            )
        ):
            print(
                f"{config_dir} 像是文献库服务自己的数据目录，里面的密钥文件不能覆盖，没有改动；"
                "请用 --config-dir 另选一个连接配置目录。",
                file=err_output,
            )
            return 2
    elif args.key_file is not None:
        raw_kf = str(args.key_file)
        if not raw_kf.strip() or _CONTROL_RE.search(raw_kf):
            print("密钥文件路径无效。", file=err_output)
            return 2
        key_file = Path(raw_kf).expanduser()
        if not key_file.is_absolute():
            key_file = (config_dir / key_file).resolve()
        else:
            key_file = key_file.resolve()
    elif ssh_host is not None:
        key_file = (config_dir / "web-key").resolve()
    elif (kept := _connection_to(address, config_dir)) is not None:
        key_file = kept.key_file
        ssh_host, remote_key_file = kept.ssh_host, kept.remote_key_file
    else:
        key_file = default_service_key_file().resolve()

    config = ConnectionConfig(
        config_dir=config_dir,
        address=address,
        key_file=key_file,
        ssh_host=ssh_host,
        remote_key_file=remote_key_file,
        no_proxy=not args.use_proxy and (kept is None or kept.no_proxy),
    )

    try:
        if args.approve:
            waiting = _obtain_approved_key(config, skill_dir, client_name, err_output)
            if waiting is not None:
                return waiting
        save_connection_files(config)
        if stdin_key is not None:
            _atomic_write_text(key_file, stdin_key + "\n", 0o600)
    except OSError:
        print(f"无法写入连接配置目录：{config_dir}", file=err_output)
        return 2

    ssh_attempted = False
    if ssh_host is not None:
        ssh_attempted = True
        ok, cmd = refresh_key_via_ssh(config, runner=runner)
        if not ok:
            # If the user already copied the key file manually, verify it below instead of failing immediately.
            try:
                read_key_file(config.key_file)
            except ConnectionConfigError:
                print(
                    "已写入地址与连接配置，但无法无密码自动拷贝远端密钥（例如 SSH 需要输入密码）。\n"
                    "请使用者在自己电脑的终端里运行一次：\n"
                    f"  {cmd}\n"
                    "拷贝完成后，再运行同一条 setup 命令即可继续。",
                    file=err_output,
                )
                return 1

    try:
        key = read_key_file(config.key_file)
    except ConnectionConfigError as err:
        if ssh_host is not None:
            print(
                auth_failure_hint(config, err.code, ssh_attempted=ssh_attempted),
                file=err_output,
            )
            return 1
        if _has_own_key(config):
            print(auth_failure_hint(config, err.code), file=err_output)
            return 2
        print(
            f"没有找到有效的本机密钥文件（{config.key_file}，{err.code}）。"
            "请先启动文献库服务，或用 --key-file 指定服务的 web-key 路径。",
            file=err_output,
        )
        return 2

    # 1. Verify connectivity and Web key with GET /api/v1/intake/instructions.
    try:
        status, _, body, key = authenticated_request(
            config,
            key,
            "GET",
            "/api/v1/intake/instructions",
            runner=runner,
            allow_ssh_refresh=False,
        )
    except ConnectionConfigError as err:
        if not _print_request_failure(config, err, err_output):
            # Refused: the next run of the same command asks for another key.
            (config_dir / APPROVAL_FILE).unlink(missing_ok=True)
            print(
                auth_failure_hint(config, err.code, ssh_attempted=ssh_attempted),
                file=err_output,
            )
        return 1

    if status == 429:
        print("失败次数太多被锁定（429 login-rate-limited）；请等 1 分钟再试。", file=err_output)
        return 1
    if status != 200:
        code = _extract_error_code(body, status)
        print(
            f"地址校验失败（HTTP {status}，{code}）；请确认 {config.address} 是正在运行的 SciRetriever 文献库。",
            file=err_output,
        )
        return 1
    try:
        parsed_info = json.loads(body)
        if not isinstance(parsed_info, dict) or not isinstance(parsed_info.get("result"), dict):
            raise ValueError("not intake instructions")
    except ValueError:
        print(
            f"地址（{config.address}）返回的不是 SciRetriever 接口说明；请检查地址与端口。",
            file=err_output,
        )
        return 1

    # 2. Download skill.zip and install safely into --skill-dir.
    if not _install_skill(config, key, skill_dir, err_output):
        return 1

    (config_dir / APPROVAL_FILE).unlink(missing_ok=True)
    headers_helper = format_headers_helper(skill_dir, config_dir)
    summary = {
        "config_dir": str(config_dir),
        "key_file": str(config.key_file),
        "skill_dir": str(skill_dir),
        "mcp_url": f"{config.address}/mcp",
        "headers_helper": headers_helper,
    }
    print(json.dumps(summary, ensure_ascii=False), file=output)
    return 0


def _cmd_claude_code(
    args, config_dir: Path, output, err_output, *, runner=subprocess.run
) -> int:
    try:
        config = load_config(config_dir)
    except ConnectionConfigError as err:
        print(auth_failure_hint(None, err.code), file=err_output)
        return 2

    skill_dir = (
        Path(args.skill_dir).expanduser().resolve()
        if args.skill_dir is not None
        else default_claude_skill_dir().resolve()
    )
    if not (skill_dir / "scripts" / "mcp_headers.py").is_file():
        print(
            f"在 {skill_dir} 下没有找到 scripts/mcp_headers.py；请先运行 connection.py setup 安装 skill。",
            file=err_output,
        )
        return 2

    mcp_url = f"{config.address}/mcp"
    headers_helper = format_headers_helper(skill_dir, config.config_dir)
    mcp_payload = {
        "type": "http",
        "url": mcp_url,
        "headersHelper": headers_helper,
    }
    claude_argv = [
        args.claude_bin,
        "mcp",
        "add-json",
        "--scope",
        "user",
        args.name,
        json.dumps(mcp_payload, ensure_ascii=False),
    ]
    try:
        res = runner(
            claude_argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
            timeout=30,
        )
    except OSError as err:
        print(f"无法运行 {args.claude_bin}：{err}", file=err_output)
        return 1
    if res.returncode != 0:
        detail = (res.stderr or res.stdout or "").strip()
        print(
            f"登记 Claude Code MCP 失败（退出码 {res.returncode}）"
            + (f"：{detail}" if detail else "。"),
            file=err_output,
        )
        return 1

    settings_path = (
        Path(args.settings_file).expanduser().resolve()
        if args.settings_file is not None
        else default_claude_settings_file()
    )
    no_proxy_updated = False
    if any(os.environ.get(name) for name in _PROXY_ENV_NAMES):
        host = urllib.parse.urlsplit(config.address).hostname or ""
        try:
            settings_data = (
                json.loads(settings_path.read_text(encoding="utf-8"))
                if settings_path.exists()
                else {}
            )
            if not isinstance(settings_data, dict):
                raise ValueError("not an object")
        except (OSError, ValueError):
            print(
                f"{settings_path} 不是合法的 JSON，没有改动；请使用者检查这个文件。",
                file=err_output,
            )
            return 1
        env = settings_data.get("env")
        if env is None:
            env = {}
            settings_data["env"] = env
        elif not isinstance(env, dict):
            print(
                f"{settings_path} 的 env 字段不是对象，没有改动；请使用者检查这个文件。",
                file=err_output,
            )
            return 1
        existing = env.get("NO_PROXY", "")
        if not isinstance(existing, str):
            print(
                f"{settings_path} 的 env.NO_PROXY 不是字符串，没有改动；请使用者检查这个文件。",
                file=err_output,
            )
            return 1
        hosts = [item.strip() for item in existing.split(",") if item.strip()]
        if host and host not in hosts:
            hosts.append(host)
            env["NO_PROXY"] = ",".join(hosts)
            _atomic_write_text(
                settings_path,
                json.dumps(settings_data, ensure_ascii=False, indent=2) + "\n",
                0o600,
            )
            no_proxy_updated = True

    summary = {
        "mcp_name": args.name,
        "mcp_url": mcp_url,
        "headers_helper": headers_helper,
        "no_proxy_updated": no_proxy_updated,
        "settings_file": str(settings_path) if no_proxy_updated else None,
    }
    print(json.dumps(summary, ensure_ascii=False), file=output)
    return 0


def _cmd_update(config_dir: Path, output, err_output) -> int:
    """Bring the skill this program belongs to up to the library's; nothing else changes."""
    skill_dir = Path(__file__).resolve().parent.parent
    sources = skill_dir.parent.parent / "scripts" / "build-agent-access.mjs"
    if sources.exists() or not (skill_dir / "SKILL.md").is_file():
        print(
            "这份 connection.py 不在装好的 skill 里，没有改动；请运行要更新的那份 skill 里的 scripts/connection.py。",
            file=err_output,
        )
        return 2
    config = None
    try:
        config = load_config(config_dir)
        key = read_key_file(config.key_file)
    except ConnectionConfigError as err:
        print(auth_failure_hint(config, err.code), file=err_output)
        return 2
    before = skill_version(skill_dir)
    if not _install_skill(config, key, skill_dir, err_output, installed=before):
        return 1
    after = skill_version(skill_dir)
    if before is not None and after == before:
        print(f"skill 已是最新（{after}），没有改动：{skill_dir}", file=output)
        return 0
    print(
        f"skill 已从 {before or '没有版本号的旧版'} 更新到 {after or '没有版本号的一版'}：{skill_dir}\n"
        "请重新读一遍 SKILL.md，再按新的说明做。",
        file=output,
    )
    return 0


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


def _load_mcp_tool_args(args) -> object:
    if args.args_file is not None and args.args is not None:
        raise ValueError("不能同时传 --args 与 --args-file。")
    if args.args_file is not None:
        if args.args_file == "-":
            raw = sys.stdin.read()
        else:
            raw = Path(args.args_file).read_text(encoding="utf-8")
        return json.loads(raw)
    raw_args = args.args if args.args is not None else "{}"
    if raw_args.startswith("@"):
        return json.loads(Path(raw_args[1:]).read_text(encoding="utf-8"))
    return json.loads(raw_args)


def _parse_mcp_jsonrpc_message(
    reply: bytes, resp_headers: dict[str, str], expected_id: int
) -> tuple[dict | None, str | None]:
    """Parse an MCP HTTP 200 body (JSON or SSE) into a single JSON-RPC dict."""
    try:
        text = reply.decode("utf-8")
    except UnicodeDecodeError:
        return None, "MCP 响应不是有效的 UTF-8 文本。"
    content_type = (resp_headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if content_type == "text/event-stream":
        messages: list[dict] = []
        data_lines: list[str] = []

        def flush_event() -> str | None:
            if not data_lines:
                return None
            raw_event = "\n".join(data_lines).strip()
            data_lines.clear()
            if not raw_event:
                return None
            try:
                parsed = json.loads(raw_event)
            except ValueError:
                return "MCP SSE 响应包含无效 JSON。"
            if isinstance(parsed, dict):
                messages.append(parsed)
            return None

        for line in text.splitlines():
            if not line.strip():
                err = flush_event()
                if err:
                    return None, err
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
        err = flush_event()
        if err:
            return None, err
        if not messages:
            return None, "MCP SSE 响应未包含 JSON-RPC 消息。"
        for msg in messages:
            if msg.get("id") == expected_id:
                return msg, None
        return messages[-1], None

    try:
        parsed = json.loads(text)
    except ValueError:
        return None, "MCP 响应不是有效的 JSON。"
    if not isinstance(parsed, dict):
        return None, "MCP 响应不是有效的 JSON-RPC 对象。"
    return parsed, None


def _inspect_mcp_reply(
    reply: bytes, resp_headers: dict[str, str], expected_id: int
) -> str | None:
    """Return an error summary for stderr when an MCP reply signals failure, or None on success."""
    msg, parse_error = _parse_mcp_jsonrpc_message(reply, resp_headers, expected_id)
    if parse_error is not None or msg is None:
        return parse_error or "MCP 响应无效。"
    if "error" in msg and msg["error"] is not None:
        err = msg["error"]
        if isinstance(err, dict):
            code = err.get("code")
            message = err.get("message")
            if message:
                return f"MCP JSON-RPC 错误（{code}）：{message}"
            return f"MCP JSON-RPC 错误（{code}）。"
        return f"MCP JSON-RPC 错误：{err}"
    if msg.get("id") != expected_id:
        return f"MCP 响应编号不匹配（期望 {expected_id}，实际 {msg.get('id')!r}）。"
    result = msg.get("result")
    if not isinstance(result, dict):
        return "MCP 响应缺少有效的 result 字段。"
    if result.get("isError") is True:
        structured = result.get("structuredContent")
        inner = structured.get("result") if isinstance(structured, dict) else None
        failure = inner.get("failure") if isinstance(inner, dict) else None
        if isinstance(failure, dict) and isinstance(failure.get("code"), str):
            detail_parts = [failure["code"]]
            for field_name in ("reason", "message"):
                val = failure.get(field_name)
                if isinstance(val, str) and val.strip():
                    detail_parts.append(val.strip()[:200])
            return "MCP 工具调用失败：" + " — ".join(detail_parts)
        content = result.get("content")
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and isinstance(block.get("text"), str):
                    snippet = block["text"].strip()
                    if snippet:
                        return "MCP 工具调用失败：" + snippet[:200]
        return "MCP 工具调用失败（isError: true）。"
    return None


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

    if args.action == "tools/list":
        payload = {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
    else:
        try:
            tool_args = _load_mcp_tool_args(args)
        except (OSError, ValueError) as err:
            print(str(err), file=err_output)
            return 2
        payload = {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": args.action, "arguments": tool_args},
        }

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
        status, reply_headers, reply, key = authenticated_request(
            config,
            key,
            "POST",
            "/mcp",
            body=json.dumps(payload).encode("utf-8"),
            extra_headers=session_headers,
            max_bytes=MAX_MCP_RESPONSE,
        )
        text = reply.decode("utf-8", errors="replace")
        print(text, file=output)
        if status != 200:
            code = _extract_error_code(reply, status)
            print(f"MCP 请求失败（HTTP {status}，{code}）。", file=err_output)
            return 1
        failure_msg = _inspect_mcp_reply(reply, reply_headers, payload["id"])
        if failure_msg is not None:
            print(failure_msg, file=err_output)
            return 1
        return 0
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


def _add_config_dir_arg(target: argparse.ArgumentParser, dest: str) -> None:
    target.add_argument(
        "--config-dir",
        dest=dest,
        type=Path,
        default=None,
        help="连接配置目录（含 address 与 connection.json，默认 ~/.config/sciretriever）",
    )


def main(argv=None, output=sys.stdout, err_output=sys.stderr, in_stream=None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    _add_config_dir_arg(parser, "root_config_dir")
    sub = parser.add_subparsers(dest="command", required=True)

    setup_p = sub.add_parser("setup", help="一次完成连接配置、密钥校验与 skill 安装")
    _add_config_dir_arg(setup_p, "sub_config_dir")
    setup_p.add_argument("--address", required=True, help="文献库地址，例如 http://127.0.0.1:4174")
    setup_p.add_argument("--skill-dir", required=True, help="skill 安装目录")
    setup_p.add_argument(
        "--approve",
        action="store_true",
        help="请使用者在网页上允许，钥匙直接写进配置目录；分两次运行同一条命令，等待允许时退出码为 3",
    )
    setup_p.add_argument(
        "--name",
        default=None,
        help="与 --approve 一起用：钥匙在网页上的名字，如 Claude Code（默认 Agent，不超过 40 字节）",
    )
    setup_p.add_argument("--ssh-host", default=None, help="远程服务器的 SSH 主机名")
    setup_p.add_argument(
        "--remote-key-file",
        default=None,
        help="远程服务器上的 web-key 路径（默认 ~/.sciretriever/web-key）",
    )
    setup_p.add_argument("--key-file", default=None, help="本机密钥文件路径")
    setup_p.add_argument(
        "--key-stdin",
        action="store_true",
        help="从标准输入读入一行密钥并写入配置目录的 web-key（0600），不经命令行或环境变量传递",
    )
    setup_p.add_argument(
        "--use-proxy",
        action="store_true",
        help="允许通过环境代理访问文献库（默认绕过代理）",
    )

    update_p = sub.add_parser(
        "update", help="把这份 skill 更新到文献库现在的版本；先问使用者，不改钥匙与 MCP 登记"
    )
    _add_config_dir_arg(update_p, "sub_config_dir")

    claude_p = sub.add_parser(
        "claude-code", help="为 Claude Code 登记 HTTP 版 MCP，并在设了代理时写入 NO_PROXY"
    )
    _add_config_dir_arg(claude_p, "sub_config_dir")
    claude_p.add_argument(
        "--skill-dir",
        default=None,
        help="skill 安装目录（默认 ~/.claude/skills/sciretriever）",
    )
    claude_p.add_argument("--name", default="sciretriever", help="MCP 服务名，默认 sciretriever")
    claude_p.add_argument("--claude-bin", default="claude", help="claude 可执行文件名或路径")
    claude_p.add_argument("--settings-file", default=None, help="settings.json 路径（默认 ~/.claude/settings.json）")

    refresh_p = sub.add_parser("refresh", help="经 SSH 重新拷贝 web-key")
    _add_config_dir_arg(refresh_p, "sub_config_dir")

    req = sub.add_parser("request", help="带 Web 密钥发送 HTTP 请求（不把密钥放进命令行）")
    _add_config_dir_arg(req, "sub_config_dir")
    req.add_argument("method", help="HTTP 方法，如 GET、POST")
    req.add_argument("path", help="以 / 开头的请求路径，如 /api/v1/intake/instructions")
    req.add_argument("--data", help="请求体文件路径，或 - 表示标准输入")
    req.add_argument("--content-type", help="Content-Type 请求头")
    req.add_argument("--header", action="append", default=[], help="附加请求头 Name: Value")
    req.add_argument("-o", "--output", help="响应体输出文件路径")

    mcp = sub.add_parser("mcp", help="经 Streamable HTTP 调用一次 MCP（tools/list 或工具名）")
    _add_config_dir_arg(mcp, "sub_config_dir")
    mcp.add_argument("action", help="tools/list 或 MCP 工具名（如 find）")
    mcp.add_argument("--args", default=None, help="工具参数 JSON 或 @文件路径")
    mcp.add_argument(
        "--args-file",
        default=None,
        help="从文件或标准输入（-）读取工具参数 JSON（Windows 上可避免命令行引号转义问题）",
    )

    args = parser.parse_args(argv)
    chosen_dir = args.sub_config_dir if args.sub_config_dir is not None else args.root_config_dir
    config_dir = chosen_dir if chosen_dir is not None else default_config_dir()

    if args.command == "setup":
        return _cmd_setup(args, config_dir, output, err_output, in_stream=in_stream)
    if args.command == "update":
        return _cmd_update(config_dir, output, err_output)
    if args.command == "claude-code":
        return _cmd_claude_code(args, config_dir, output, err_output)
    if args.command == "refresh":
        return _cmd_refresh(config_dir, output, err_output)
    if args.command == "request":
        return _cmd_request(args, config_dir, output, err_output)
    return _cmd_mcp(args, config_dir, output, err_output)


if __name__ == "__main__":
    raise SystemExit(main())
