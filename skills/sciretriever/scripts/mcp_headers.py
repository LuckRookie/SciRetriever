#!/usr/bin/env python3
"""Print the HTTP MCP request header for SciRetriever as JSON.

An MCP client that reads headers from a command (Claude Code's
`headersHelper`) runs this script; the Web key stays in the private connection
file written during install (docs/agent/install.md) and never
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
        print("连接文件不存在；请先运行存密钥的命令，再按安装说明（<地址>/agent/install.md）第二部分第 1 步取用密钥。", file=sys.stderr)
        return 1
    match = re.search(
        r'^header = "Authorization: Bearer ([^"\r\n\\]+)"$', text, re.MULTILINE
    )
    if not match:
        print("连接文件里没有密钥；请重新取用（运行存密钥的命令，再做安装说明第二部分第 1 步）。", file=sys.stderr)
        return 1
    print(json.dumps({"Authorization": "Bearer " + match.group(1)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
