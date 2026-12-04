# 连接

远程 Agent 连接文献库有两种方式。按使用者交来的凭据选：交来连接码（通常在设置页“复制给 Agent 的话”里）就用方式二；交来 Web 密钥才用方式一。不要另外向使用者要另一种凭据。

1. **凭 Web 密钥连 HTTP 版 MCP（完整权限）**：直接在 MCP 客户端配置里写文献库地址的 `/mcp` 与 `Authorization: Bearer <Web 密钥>`，无需配对码，拿到读取、整理、导入、任务与维护的完整 MCP 工具集。
2. **设备连接（受限权限 / 可单独撤销 / 入库 HTTP 批次）**：在 Web 设置页生成连接码换取按用途限定的设备令牌，用于只给部分权限、需单独撤销某台设备，或使用 `/api/v1/intake/*` 批量入库脚本的场景。

## 方式一：凭 Web 密钥连接 HTTP 版 MCP

Web 密钥是服务启动时的固定密码（`SCIRETRIEVER_WEB_PASSWORD`），或未设密码时启动终端显示的 API key。把它保存在本机环境变量（例如 `SCIRETRIEVER_WEB_KEY`）里，不要写进对话、命令行参数、URL 查询串或日志。

以 Claude Code 的 `.mcp.json` 为例：

```json
{
  "mcpServers": {
    "sciretriever": {
      "type": "http",
      "url": "<地址>/mcp",
      "headers": {
        "Authorization": "Bearer ${SCIRETRIEVER_WEB_KEY}"
      }
    }
  }
}
```

- `<地址>` 是使用者给出的文献库地址，带端口，例如 `http://127.0.0.1:4174`；不要猜地址或端口。
- 凭 Web 密钥建立的会话只用于 `/mcp`，不签发 Web 登录 Cookie，也不在服务端登记设备连接；与 Web 一样，凭据类工具只返回存在状态，不返回原文。
- HTTP 不加密，密钥在网络上是明文，只在可信局域网、VPN 或 SSH 端口转发中使用。连续输错多次会触发与 Web 登录共用的 60 秒限流锁定（HTTP 429）。
- 更改固定密码或重启使自动 API key 变化后，所有使用旧密钥的客户端立即失效；需要分别撤销单个 Agent 时改用下方设备连接。

## 方式二：设备连接（连接码换令牌）

在文献库“设置 → 设备连接 → 连接 Agent”生成连接码。代使用者经入库 HTTP 批量入库需要“入库”用途；仅经 MCP 检索阅读需要“读取”，发起任务还需要“操作”。已有有效连接时直接使用，不重复配对。

连接码通常在使用者交来的那段话里。它 10 分钟内有效、只能用一次，换成令牌后即失效；令牌才是要保护的。不要把连接码或令牌放进命令行参数或日志，不要回显。用下面的脚本时，把连接码先存进只有本人可读的文件，`PAIRING_FILE` 是这个文件；那段话里用 curl 换令牌的办法与这个脚本结果相同，用哪种都可以。`CONFIG_DIR` 是你选定的私有连接目录，`WORK_DIR` 是本次工作的私有临时目录；用这些变量传递路径。

下面的命令直接保存令牌，不显示回复。它不会使用环境代理，也不跟随重定向。新建目录与连接文件只允许本人访问；已有文件也先收紧权限。连接失败时只显示状态，请按接口说明或设置页提示处理。

```bash
python3 - "$PAIRING_FILE" "$CONFIG_DIR" <<'PY'
import json, os, sys, urllib.error, urllib.parse, urllib.request
from pathlib import Path

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Redirect refused")

try:
    prefix, encoded, pairing = Path(sys.argv[1]).read_text().strip().split(":", 2)
    address = urllib.parse.unquote(encoded).rstrip("/")
    url = urllib.parse.urlsplit(address)
    if (prefix != "sr-connect1" or url.scheme not in ("http", "https")
            or not url.hostname or url.username is not None or url.password is not None
            or url.path or url.query or url.fragment):
        raise ValueError("Invalid connection code")
    request = urllib.request.Request(
        address + "/api/v1/device-connections/exchange",
        data=json.dumps({"pairing_code": pairing}).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=20) as response:
        json_reply = json.load(response)
        token = json_reply["result"]["token"]
    if not isinstance(token, str) or not token or any(c in token for c in '\r\n"\\'):
        raise ValueError("Invalid response")
    directory = Path(sys.argv[2])
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory.chmod(0o700)
    def save(name, value):
        fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(value)
    save("address", address)
    save("purposes", ",".join(json_reply["result"]["connection"]["purposes"]))
    save("curl.conf", 'header = "Authorization: Bearer ' + token + '"\n'
         'header = "X-Sciretriever-Protocol-Version: 1"\n'
         'noproxy = "*"\n')
except urllib.error.HTTPError as error:
    print("连接失败，HTTP " + str(error.code) + "；请检查连接码是否仍有效。", file=sys.stderr)
    sys.exit(1)
except (OSError, ValueError, KeyError, TypeError):
    print("连接失败；请检查地址、端口映射和私有文件。", file=sys.stderr)
    sys.exit(1)
print("连接已保存。")
PY
```

取得接口说明与完整 skill（包含上传脚本）。两样都下到临时目录 `WORK_DIR`：skill 包解压后按下文“安装 skill”放到 skill 目录，之后临时目录可以删掉；接口说明在代使用者入库之前要读，只装 skill 时可以不下。

```bash
ADDR=$(cat "$CONFIG_DIR/address")
mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"
curl -sS --fail --config "$CONFIG_DIR/curl.conf" \
  "$ADDR/api/v1/intake/instructions" -o "$WORK_DIR/instructions.json"
curl -sS --fail --config "$CONFIG_DIR/curl.conf" \
  "$ADDR/api/v1/intake/skill" -o "$WORK_DIR/skill.zip"
python3 -m zipfile -e "$WORK_DIR/skill.zip" "$WORK_DIR/skill"
```

如果客户端只读单篇说明，可用相同鉴权读取 `GET <地址>/api/v1/intake/agent-guide`。所有入库请求以刚取得的接口说明为准。

### 安装 skill

使用者把设置页的“复制给 Agent 的话”交给你时，是要你把文献库装好。换好令牌、下好 skill 之后：

1. 把解压出的 `sciretriever/` 目录（上面是 `$WORK_DIR/skill/sciretriever`）整个放到你存放 skill 的位置，例如 Claude Code 是 `~/.claude/skills/sciretriever/`。已有旧版本时，先把旧目录改名（例如 `sciretriever.old`），放入新目录，确认能用后再删旧的。下文和其他各篇的 `SKILL_DIR` 都指这个安装位置，不是解压用的临时目录；`headersHelper` 指向临时目录的话，临时目录一删 MCP 就断了。`CONFIG_DIR` 指存放 `address` 与 `curl.conf` 的私有目录（那段话里是 `~/.config/sciretriever`）。
2. 读 `SKILL_DIR/SKILL.md`。脚本都在 `SKILL_DIR/scripts/`，只用 Python 标准库。Windows 上的 Python 命令可能是 `py` 或 `python`，不是 `python3`。

### 接上 MCP

把同一地址的 `/mcp` 加进你自己的 MCP 客户端（Streamable HTTP）。请求头里的令牌从私有连接文件读，不写进命令行，也不写进共享或会提交的配置文件。

- **Claude Code**：用户范围，`headersHelper` 运行 skill 自带的 `scripts/mcp_headers.py`，由它从 `CONFIG_DIR/curl.conf` 读出令牌。配置里只有地址和脚本路径，没有令牌；两个路径写成绝对路径。`/mcp` 只需要这一个请求头：

  ```bash
  ADDR=$(cat "$CONFIG_DIR/address")
  claude mcp add-json --scope user sciretriever \
    "{\"type\":\"http\",\"url\":\"$ADDR/mcp\",\"headersHelper\":\"python3 $SKILL_DIR/scripts/mcp_headers.py $CONFIG_DIR\"}"
  ```

  环境里设了 `HTTPS_PROXY` 或 `HTTP_PROXY`，而文献库在本机或局域网时，Claude Code 会把请求发给代理，结果是 502。这时把文献库的主机名加进 `NO_PROXY`，例如在 `~/.claude/settings.json` 的 `env` 里写 `"NO_PROXY": "127.0.0.1,localhost"`。
- **其他客户端**：用它从命令、文件或环境变量读请求头的办法，令牌同样只从 `CONFIG_DIR/curl.conf` 取。客户端只能把令牌写进配置文件时，告诉使用者，由他决定。

确认连通，再向使用者回报三件事：skill 装在哪里、MCP 是否可用、这次连接有哪些用途。不要回报令牌。

- 新加的 MCP 往往要等客户端重新加载或开新会话才出现在你的工具里。出现了就调一次 `status`。
- 当前会话里还没出现时，用客户端自己的检查代替。Claude Code 用 `claude mcp list`，`sciretriever` 显示已连接（Connected）即可；显示 502 时，按上面的说明设 `NO_PROXY`。告诉使用者：开新会话后工具才可用。
- 用途在换令牌的回复里（`result.connection.purposes`：`intake` 入库、`read` 读取、`operate` 操作），上面的脚本把它存在 `CONFIG_DIR/purposes`。这个值不是秘密，可以读出来回报。

这次连接的用途决定你能用哪些工具：
- “读取”：检索与阅读；
- “操作”：发起任务；
- “入库”：建批次、上传文件、运行导入脚本。

缺某个用途时，请使用者在设置页重新连接，勾上这个用途。

连不上时核对连接码中的地址和使用者的端口映射。地址发生变化时，先确认仍指向同一文献库，再更新私有连接文件。连接码过期或已使用、令牌被撤销时，请使用者重新生成连接码；不要尝试复用。你为连接码建过文件（`PAIRING_FILE`）的，令牌写入后删除它；使用者交来的文字不用你处理。
