# 安装 SciRetriever（给 Agent 读）

类型：指南
负责：Agent 安装文献库服务、把文献库接到自己电脑的唯一步骤
状态：现行

你是使用者电脑上的 Agent（Claude Code、Codex 等）。使用者让你按这份说明安装 SciRetriever。这份说明在 GitHub 上（`https://raw.githubusercontent.com/LuckRookie/SciRetriever/master/docs/agent/install.md`），每个文献库也在 `<地址>/agent/install.md` 提供同一份，不需要登录。

装好之后，找文献、导入（包括从 Zotero 导入）、阅读、发起任务，都按装好的 skill 与 MCP 去做，不在这份说明里。

## 先判断是哪种情况

- **使用者给了文献库地址和连接码**（或 Web 密钥）：文献库已经在运行，做“二、把文献库接到这台电脑”。
- **使用者要在这台机器上装文献库**：做“一、安装文献库服务”。装好、使用者启动并登录后，如果也要在这台机器上用，再请他在“设置 → 设备连接 → 连接 Agent”生成连接码，做第二部分。
- 分不清时问使用者。

## 始终遵守

- **密钥、令牌、密码不打印、不回显**，不写进对话、命令行参数、网址查询串或日志。不向使用者索要模型、来源等服务的密钥：那些由他自己在网页“设置”页填。
- **连接码**只有 10 分钟有效、只能用一次，换成令牌后即失效；令牌才是要保护的。连接码同样不要放进命令行参数。
- 只做使用者要求的事。不要自己发起会联网取文献、解析 PDF 或调用模型的操作，那些可能产生费用。
- 每一步失败时，先把原始报错给使用者看，再说你打算怎么处理，不要跳过。不要用 `sudo`；缺系统软件包时，把安装命令列给使用者。
- 全程用使用者的语言交流。

## 一、安装文献库服务

只支持 Linux x64。需要 Node 22.19.0、pnpm（`corepack enable`）、`gcc` 与 `make`；第一次构建会下载并编译读取 PDF 用的 MuPDF，要联网，几分钟。完整条件见 [安装指南](../guides/installation.md)。

1. **先一次问完**，等使用者回答：
   1. 仓库放在哪个目录（已经克隆了就问路径）；
   2. 服务用哪个端口（默认 4174）；他在本机用，还是服务在服务器上、从自己电脑访问；
   3. 数据放在哪里（默认 `~/.sciretriever/`）；
   4. 打算用哪些功能：只导入和阅读 PDF；按主题找文献；自动获取 PDF；解析全文（要有 MinerU 解析服务和一个大模型服务）；翻译、标签、加工（要有大模型服务）；
   5. 要解析全文或用模型时：MinerU 服务的地址，模型服务的地址、接口类型与模型名（只要地址和名字，不要密钥）；
   6. 获取 PDF 时要不要启用 Unpaywall（要一个联系邮箱，不是密钥）。
2. **检查环境并报告**：是否 Linux x64；`node --version` 是否 22.19.0（不是就告诉他怎样用 nvm 或 fnm 装这个版本，不要改系统级的 Node）；`corepack enable` 后 pnpm 是否可用；`flock`、`prlimit`、`Xvfb`、`gcc`、`make` 是否存在。
3. **安装与构建**，在仓库目录里：没有仓库就 `git clone https://github.com/LuckRookie/SciRetriever.git`；然后 `pnpm install --frozen-lockfile`、`pnpm build`（失败时构建会写明原因，给使用者看）；最后 `pnpm sciretriever doctor --json`，把结果解释给他。`cloakbrowser` 为 `blocked` 是正常的，除非他要用受控浏览器取 PDF。
4. **写不含密钥的配置**，只写使用者要的功能涉及的项：
   - 字段名和取值去 [配置手册](../guides/configuration.md) 对应小节查，模板是 `example/config.example.toml`。拿不准的项不要写，改为告诉他在“设置”页哪一块可以配。
   - 不要读取、打印或修改 `~/.sciretriever/credentials.toml`。
   - `~/.sciretriever/config.toml` 已经存在时，先给他看你打算改哪几行，同意后再改，不要用模板覆盖。新建时目录权限 0700，文件 0600。
   - 写完把新增或改动的内容列给他。
5. **不要自己启动服务**：启动时终端会打印登录用的 `api_key`，应当只有使用者看到。把下面这些交给他：
   - 启动命令，建议放在 tmux 里：`cd <仓库目录> && pnpm sciretriever web --port <端口>`。想用固定密码，就在启动前自己设 `SCIRETRIEVER_WEB_PASSWORD`（至少 12 个字符）；不设则每次启动打印一个新的 `api_key`。
   - 访问地址。服务在服务器上时给两种办法：直接访问服务器 IP，或 `ssh -L <端口>:localhost:<端口> <服务器>` 后访问 localhost。提醒他目前只有普通 HTTP，只在可信网络里用。
   - 登录后要他亲手在“设置”页填的密钥：哪个分区、哪一行、填什么，填完点哪里的“测试”。
   - 这次没做或没能验证的事。

## 二、把文献库接到这台电脑

使用者给你的是文献库地址和连接码（来自网页“设置 → 设备连接 → 连接 Agent”）。连接码里也带着地址。不要猜地址或端口。

下面的命令用这几个变量，先按你的环境设好。路径一律写成绝对路径（用 `$HOME` 拼，不要在引号里写 `~`，那样不会展开）：

- `CONFIG_DIR`：私有连接目录，默认 `$HOME/.config/sciretriever`；
- `SKILL_DIR`：skill 的安装位置，Claude Code 是 `$HOME/.claude/skills/sciretriever`；
- `WORK_DIR`：本次工作的私有临时目录，先建好，例如 `WORK_DIR=$(mktemp -d)`，权限 0700；
- `PAIRING_FILE`：放在 `WORK_DIR` 里、只有本人可读的文件，里面是连接码。连接码在使用者交来的话里：用 heredoc 写进去，或用程序从使用者给的文件里取出来；不要把它作为参数传给程序，命令行参数在进程列表里看得到。

Windows 上的 Python 命令可能是 `py` 或 `python`，不是 `python3`。

### 1. 换令牌

下面的命令把令牌、地址与这次连接的用途存进 `CONFIG_DIR`，不显示回复，不经环境代理，不跟随重定向；目录 0700，文件 0600。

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

成功后删掉 `PAIRING_FILE`。`curl.conf` 最后一行 `noproxy = "*"` 让请求不经代理；只有文献库只能经代理访问时才去掉这一行。

### 2. 安装 skill

skill 从你要连接的这个文献库下载，不从 GitHub 取：这样它与文献库的版本一定一致。已有旧版本时先改名为 `sciretriever.old`，装好确认能用后再删。

```bash
ADDR=$(cat "$CONFIG_DIR/address")
mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"
curl -sS --fail --config "$CONFIG_DIR/curl.conf" \
  "$ADDR/api/v1/intake/skill" -o "$WORK_DIR/skill.zip"
python3 -m zipfile -e "$WORK_DIR/skill.zip" "$WORK_DIR/skill"
mkdir -p "$(dirname "$SKILL_DIR")"
if [ -e "$SKILL_DIR" ]; then
  rm -rf "$SKILL_DIR.old"
  mv "$SKILL_DIR" "$SKILL_DIR.old"
fi
cp -R "$WORK_DIR/skill/sciretriever" "$SKILL_DIR"
```

然后读 `SKILL_DIR/SKILL.md`。脚本都在 `SKILL_DIR/scripts/`，只用 Python 标准库。临时目录里的 `skill.zip` 与解压出的副本可以删掉。装不了 skill 的客户端改读 `<地址>/api/v1/intake/agent-guide`（请求头同上），它是同一份 skill 合成的一篇。

### 3. 接上 MCP

把同一地址的 `/mcp`（Streamable HTTP）加进你自己的 MCP 客户端。请求头里的令牌从 `CONFIG_DIR/curl.conf` 读，不写进命令行，也不写进共享或会提交的配置文件。`/mcp` 只需要 `Authorization` 这一个请求头。

- **Claude Code**：用户范围，`headersHelper` 运行 skill 自带的 `scripts/mcp_headers.py`，由它读出令牌。配置里只有地址和两个绝对路径，没有令牌：

  ```bash
  ADDR=$(cat "$CONFIG_DIR/address")
  claude mcp add-json --scope user sciretriever \
    "{\"type\":\"http\",\"url\":\"$ADDR/mcp\",\"headersHelper\":\"python3 $SKILL_DIR/scripts/mcp_headers.py $CONFIG_DIR\"}"
  ```

  环境里设了 `HTTPS_PROXY` 或 `HTTP_PROXY`、而文献库在本机或局域网时，Claude Code 会把请求发给代理，结果是 502。只要设了代理，就把文献库的主机名写进 `~/.claude/settings.json` 的 `env.NO_PROXY`，例如 `"NO_PROXY": "127.0.0.1,localhost"`，新会话也能用上；当前终端里已经有 `NO_PROXY` 不算数。`settings.json` 已存在时把这一项合并进去，不要覆盖别的设置；已有 `NO_PROXY` 时在原值后面追加主机名。

- **其他客户端**：用它从命令、文件或环境变量读请求头的办法，令牌同样只从 `CONFIG_DIR/curl.conf` 取。客户端只能把令牌写进配置文件时，告诉使用者，由他决定。

### 4. 确认并回报

- 新加的 MCP 往往要开新会话才出现在你的工具里。出现了就调一次 `status`。
- 当前会话里还没出现时，用客户端自己的检查代替：Claude Code 用 `claude mcp list`，`sciretriever` 显示已连接（Connected）即可；显示 502 时，按上一步把 `NO_PROXY` 写进 `settings.json`。
- 用途在 `CONFIG_DIR/purposes`：`intake` 入库、`read` 读取、`operate` 操作。它不是秘密，可以读出来回报。回报时说明没有的用途意味着什么，例如没有“操作”就不能发起获取 PDF、解析全文等任务；使用者要做的事需要它时，请他在设置页重新连接并勾上。

向使用者回报三件事：skill 装在哪里、MCP 是否可用（当前会话还不能用时说明要开新会话）、这次连接有哪些用途。不要回报令牌。之后使用者会直接告诉你要做什么，按 skill 去做。

### 使用者给的是 Web 密钥

使用者交来的是 Web 密钥（服务的固定密码，或启动终端打印的 `api_key`）而不是连接码时，它有与网页相同的完整权限：

- 把它存进只有本人可读的文件，由客户端从文件或环境变量读出，放进 `Authorization: Bearer <Web 密钥>`；Claude Code 同样用 `headersHelper`。不要向使用者另要连接码，也不要反过来。
- 只接 MCP，不需要第 1 步；skill 用 `<地址>/api/v1/intake/skill` 下载时，同样以这个请求头认证。
- 更换密码或重启使 `api_key` 变化后，旧配置立即失效。

### 连不上或失效时

- 连不上：报告所连的地址，提醒使用者检查端口映射。HTTP 是明文，只在可信网络、VPN 或 SSH 端口映射中使用。
- 地址变了：先确认仍指向同一文献库，再更新 `CONFIG_DIR/address`。
- 连接码过期或已用、令牌被撤销（`device-revoked`）：请使用者重新生成连接码，回到第 1 步；不要尝试复用。
