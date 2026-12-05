#!/usr/bin/env python3
"""Print the HTTP MCP request header for SciRetriever as JSON.

An MCP client that reads headers from a command (Claude Code's
`headersHelper`) runs this script; the Web key stays in the key file
referenced by connection.json (same-machine ~/.sciretriever/web-key or
SSH-copied ~/.config/sciretriever/web-key) and never appears in client
configuration, a command line, or the conversation.

Usage: mcp_headers.py [CONFIG_DIR]   (default ~/.config/sciretriever)
"""

import importlib.util
import json
import sys
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location(
    "sciretriever_connection", Path(__file__).resolve().with_name("connection.py")
)
connection = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(connection)


def main(argv=None, output=sys.stdout, err_output=sys.stderr) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    directory = (
        Path(args[0]).expanduser() if args else connection.default_config_dir()
    )
    try:
        _, key = connection.load_connection(directory)
    except connection.ConnectionConfigError as error:
        cfg = None
        try:
            cfg = connection.load_config(directory)
        except connection.ConnectionConfigError:
            pass
        print(connection.auth_failure_hint(cfg, error.code), file=err_output)
        return 1
    print(json.dumps({"Authorization": "Bearer " + key}), file=output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
