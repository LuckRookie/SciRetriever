#!/usr/bin/env python3
"""Print the HTTP MCP request header for SciRetriever as JSON.

An MCP client that reads headers from a command (Claude Code's
`headersHelper`) runs this script; the token stays in the private connection
file written when the connection code was exchanged (docs/agent/install.md) and never
appears in the client's configuration, a command line or the conversation.

Usage: mcp_headers.py [CONFIG_DIR]   (default ~/.config/sciretriever)
"""

import json
import re
import sys
from pathlib import Path


def main() -> int:
    directory = (
        Path(sys.argv[1]).expanduser()
        if len(sys.argv) > 1
        else Path.home() / ".config" / "sciretriever"
    )
    try:
        text = (directory / "curl.conf").read_text(encoding="utf-8")
    except OSError:
        print("连接文件不存在；请先按安装说明（<地址>/agent/install.md）用连接码连接。", file=sys.stderr)
        return 1
    match = re.search(
        r'^header = "Authorization: Bearer ([^"\r\n\\]+)"$', text, re.MULTILINE
    )
    if not match:
        print("连接文件里没有令牌；请重新连接。", file=sys.stderr)
        return 1
    print(json.dumps({"Authorization": "Bearer " + match.group(1)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
