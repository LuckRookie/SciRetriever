#!/usr/bin/env python3
"""Serve SciRetriever's HTTP MCP to a client that speaks stdio only.

For MCP clients that cannot read request headers from a command (Codex keeps
a bearer token only in an environment variable; Antigravity's HTTP servers
take no headers): the client starts this script as a stdio server. Each
newline-delimited JSON-RPC message from stdin is posted to `<address>/mcp`
with the key read from the key file that connection.json names, and every
reply (JSON or SSE) is written to stdout, one message per line. The key never
appears in client configuration, a command line, the environment or output.

When the library forgets the session (idle limit, restart), the script opens
a new one with the client's own initialize message and sends the request
again, so a long-lived client keeps working. It closes its session when the
client ends it, by closing stdin or by a signal.

Usage: mcp_stdio.py [CONFIG_DIR]   (default ~/.config/sciretriever)
"""

import importlib.util
import json
import signal
import sys
import threading
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location(
    "sciretriever_connection", Path(__file__).resolve().with_name("connection.py")
)
connection = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(connection)

# Tool calls that do their work before answering (adding papers, imports)
# may take minutes; the library's own limits end anything longer.
TIMEOUT_SECONDS = 600
# A client that ends the script does not wait long for it.
CLOSE_SECONDS = 5
_HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
}


def _messages(data: bytes, content_type: str) -> list:
    """The JSON-RPC messages of one HTTP reply, JSON or SSE."""
    text = data.decode("utf-8")
    if content_type.split(";", 1)[0].strip().lower() != "text/event-stream":
        return [json.loads(text)] if text.strip() else []
    out, lines = [], []
    for line in text.splitlines() + [""]:
        if line.startswith("data:"):
            lines.append(line[5:].lstrip())
        elif not line.strip() and lines:
            out.append(json.loads("\n".join(lines)))
            lines = []
    return out


class Bridge:
    def __init__(self, config, key: str, output):
        self.config, self.key, self.output = config, key, output
        self.session: str | None = None
        self.initialize: dict | None = None
        self.lock = threading.Lock()
        self.reopening = threading.Lock()

    def write(self, message) -> None:
        line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
        with self.lock:
            self.output.write(line + "\n")
            self.output.flush()

    def post(self, message, session: str | None):
        headers = dict(_HEADERS)
        if session:
            headers["Mcp-Session-Id"] = session
        status, reply_headers, data, self.key = connection.authenticated_request(
            self.config,
            self.key,
            "POST",
            "/mcp",
            body=json.dumps(message).encode("utf-8"),
            extra_headers=headers,
            max_bytes=connection.MAX_MCP_RESPONSE,
            timeout=TIMEOUT_SECONDS,
        )
        return status, reply_headers, data

    def reopen(self, stale: str | None):
        """A new session after the library forgot `stale`; one per loss."""
        with self.reopening:
            if self.session != stale or self.initialize is None:
                return self.session, None
            status, headers, data = self.post(self.initialize, None)
            session = headers.get("mcp-session-id") if status == 200 else None
            if session:
                self.post(
                    {"jsonrpc": "2.0", "method": "notifications/initialized"}, session
                )
                self.session = session
                return session, None
            self.session = None
            return None, (status, headers, data)

    def handle(self, message) -> None:
        ident = message.get("id") if isinstance(message, dict) else None
        opening = isinstance(message, dict) and message.get("method") == "initialize"
        try:
            session = None if opening else self.session
            reopen_failed = False
            status, headers, data = self.post(message, session)
            if status == 404 and not opening and session:
                session, reopen_failure = self.reopen(session)
                if reopen_failure is not None:
                    status, headers, data = reopen_failure
                    reopen_failed = True
                else:
                    status, headers, data = self.post(message, session)
            if opening and status == 200:
                self.close()  # a client that starts over leaves nothing behind
                with self.lock:
                    self.initialize = message
                    self.session = headers.get("mcp-session-id")
            if not reopen_failed and status in (202, 204):
                return
            if not reopen_failed and status == 200:
                for reply in _messages(data, headers.get("content-type", "")):
                    self.write(reply)
                return
            code = (
                "mcp-session-missing"
                if reopen_failed and status == 200
                else connection._extract_error_code(data, status)
            )
            retry_after = headers.get("retry-after")
            suffix = f"，Retry-After: {retry_after}" if retry_after else ""
            error = f"SciRetriever MCP 请求失败（HTTP {status}，{code}{suffix}）"
        except connection.ConnectionConfigError as failure:
            error = failure.message
        except (OSError, ValueError) as failure:
            error = f"SciRetriever MCP 回复无法读取：{failure}"
        if ident is not None:
            self.write(
                {"jsonrpc": "2.0", "id": ident, "error": {"code": -32000, "message": error}}
            )
        else:
            print(error, file=sys.stderr)

    def close(self) -> None:
        if not self.session:
            return
        try:
            connection.authenticated_request(
                self.config,
                self.key,
                "DELETE",
                "/mcp",
                extra_headers={"Mcp-Session-Id": self.session},
                timeout=CLOSE_SECONDS,
            )
        except connection.ConnectionConfigError:
            pass


def main(argv=None, in_stream=None, output=None, err_output=None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    in_stream = in_stream if in_stream is not None else sys.stdin.buffer
    output = output if output is not None else sys.stdout
    err_output = err_output if err_output is not None else sys.stderr
    directory = Path(args[0]).expanduser() if args else connection.default_config_dir()
    try:
        config, key = connection.load_connection(directory)
    except connection.ConnectionConfigError as error:
        cfg = None
        try:
            cfg = connection.load_config(directory)
        except connection.ConnectionConfigError:
            pass
        print(connection.auth_failure_hint(cfg, error.code), file=err_output)
        return 1
    bridge = Bridge(config, key, output)
    running: list[threading.Thread] = []
    try:
        for raw in in_stream:
            line = raw.decode("utf-8").strip() if isinstance(raw, bytes) else raw.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except ValueError:
                bridge.write(
                    {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
                )
                continue
            if isinstance(message, dict) and message.get("method") == "initialize":
                bridge.handle(message)  # the session must exist before the rest
                continue
            thread = threading.Thread(target=bridge.handle, args=(message,), daemon=True)
            thread.start()
            running = [t for t in running if t.is_alive()] + [thread]
        for thread in running:
            thread.join(TIMEOUT_SECONDS)
        _closing.set()
    finally:
        bridge.close()
    return 0


# Clients close stdin and send a signal at once, or send more than one: once the
# script is closing its session, a signal must not stop it from doing so.
_closing = threading.Event()


def _ended(number, _frame):
    if not _closing.is_set():
        _closing.set()
        raise SystemExit(128 + number)


if __name__ == "__main__":
    for ending in ("SIGTERM", "SIGHUP", "SIGINT"):
        if hasattr(signal, ending):  # Windows has no SIGHUP
            signal.signal(getattr(signal, ending), _ended)
    sys.exit(main())
