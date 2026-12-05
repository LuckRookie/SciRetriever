# SciRetriever 安装说明：装文献库服务，或把已有文献库接到你这里

类型：指南
负责：Agent 安装文献库服务、把文献库接到自己电脑的唯一步骤
状态：现行

你是使用者电脑上的 Agent（Claude Code、Codex 等）。这份说明在 GitHub 上（`https://raw.githubusercontent.com/LuckRookie/SciRetriever/master/docs/agent/install.md`），每个文献库也在 `<地址>/agent/install.md` 提供同一份，不需要登录。

它管两件不同的事：

- **装文献库服务**：在要运行文献库的那台 Linux 机器上，装、配并启动 SciRetriever 本身。
- **把已有文献库接到你这里**：只在这台电脑上装 skill 与 MCP，不装 SciRetriever，也不克隆仓库。文献库可以在同一台电脑上，也可以在远程服务器上经 SSH 端口映射访问；地址就是使用者在浏览器里打开文献库用的那个，例如 `http://127.0.0.1:4174`。

接好之后，找文献、导入（包括从 Zotero 导入）、阅读、发起任务，都按装好的 skill 与 MCP 去做，不在这份说明里。

## 先判断是哪种情况

- **使用者给了文献库地址**（以及在另一台电脑时给了服务器的 SSH 主机名），要你接上他的文献库：做“二、把已有文献库接到你这里”。
- **使用者要在这台机器上装文献库**：做“一、装文献库服务”。装好并启动后，如果也要在这台机器上用，再做第二部分。
- 分不清时问使用者。

## 始终遵守

- **Web 密钥**保存在 `~/.sciretriever/web-key`（服务启动时自动写入，权限 0600）。**绝不打开读取并打印它的内容**，不回显、不写进对话、命令行参数、网址查询串或日志，也不要让使用者把密钥贴进对话。使用工具与脚本时只引用这个文件的路径。不向使用者索要模型、来源等服务的密钥：那些由他自己在网页“设置”页填。
- 只做使用者要求的事。不要自己发起会联网取文献、解析 PDF 或调用模型的操作，那些可能产生费用。
- 每一步失败时，先把原始报错给使用者看，再说你打算怎么处理，不要跳过。不要用 `sudo`；缺系统软件包时，把安装命令列给使用者。
- 全程用使用者的语言交流。

## 一、装文献库服务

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
5. **启动服务并回报**：服务启动时不会在终端打印密钥，只输出 `key_file`（绝对路径）和“Web 密钥在 <路径>”，因此 Agent 可以直接启动服务，建议放在 `tmux` 或等价的后台方式里：
   - 例如：`tmux new -d -s sciretriever "cd <仓库目录> && pnpm sciretriever web --port <端口>"`（没有 `tmux` 时可用 `nohup`、`systemd --user` 或其他后台方式）。
   - 首次启动会自动生成 256 位随机密钥并写入 `~/.sciretriever/web-key`（权限 0600）；后续重启沿用同一个文件，已登录浏览器与 Agent 不会失效。若使用者想用固定密码，可请他自行设置 `SCIRETRIEVER_WEB_PASSWORD`（至少 12 个字符）启动；想更换自动密钥时，删掉 `~/.sciretriever/web-key` 后重启即可。
   - 启动确认就绪后，把下面这些交给使用者（**不要读取或打印密钥文件内容**）：
     - **密钥文件位置**：例如 `Web 密钥在 ~/.sciretriever/web-key`（使用者需要登录网页或配置浏览器扩展时，自己打开该文件复制；日后忘记位置时随时再问你即可）。
     - **访问地址**：服务在服务器上时给出两种办法——直接访问服务器 IP，或 `ssh -L <端口>:localhost:<端口> <服务器>` 后访问 `http://127.0.0.1:<端口>`。提醒他目前只有普通 HTTP，只在可信网络或 SSH 端口转发里用。
     - **登录后要他在网页“设置”页亲手填的密钥**：哪个分区、哪一行、填什么，填完点哪里的“测试”。
     - **这次没做或没能验证的事**。

## 二、把已有文献库接到你这里

只装 skill 与 MCP，支持 **Linux、macOS 与 Windows**（只用 Python 标准库；Windows 10 及以上系统自带 `ssh` 与 `scp`）。凭的是文献库的 Web 密钥，与登录网页用的是同一个；凭它可以做网页上能做的所有事。

约定：

- `LIBRARY_ADDRESS`：使用者给的文献库地址，带端口，例如 `http://127.0.0.1:4174`。不要猜地址或端口。
- `CONFIG_DIR`：本机私有连接目录，默认为 `<用户主目录>/.config/sciretriever`（Python 里用 `Path.home() / ".config" / "sciretriever"`，三端通用）。
- `SKILL_DIR`：skill 的安装位置，Claude Code 是 `<用户主目录>/.claude/skills/sciretriever`。
- Python 命令：Linux/macOS 通常是 `python3`，Windows 上可能是 `py` 或 `python`（下文的 `python3` 在 Windows 上换成实际可用的命令即可）。
- 除了服务机器上的 `~/.sciretriever/web-key` 和远程场景下经 SSH 拷来的 `CONFIG_DIR/web-key` 之外，**不再产生第三份密钥副本**（不再使用 `curl.conf`）。

### 1. 配置连接与密钥文件路径

分两种情况：

#### 情况 A：Agent 与文献库服务在同一台电脑上

直接把连接配置指向服务写下的 `~/.sciretriever/web-key`（不拷贝密钥，也不读出内容）：

```bash
python3 - "$LIBRARY_ADDRESS" <<'PY'
import json, os, sys, urllib.parse
from pathlib import Path

address = sys.argv[1].strip().rstrip("/")
url = urllib.parse.urlsplit(address)
if (url.scheme not in ("http", "https") or not url.hostname or url.port is None
        or url.username is not None or url.password is not None
        or url.path or url.query or url.fragment):
    sys.exit("地址无效，需要包含协议、主机和端口，例如 http://127.0.0.1:4174")

key_file = (Path.home() / ".sciretriever" / "web-key").resolve()
if not key_file.is_file() or key_file.is_symlink():
    sys.exit(f"没有找到有效的服务密钥文件：{key_file}。请先启动文献库服务，或确认服务数据目录。")

config_dir = Path.home() / ".config" / "sciretriever"
config_dir.mkdir(parents=True, exist_ok=True)
if os.name != "nt":
    os.chmod(config_dir, 0o700)

def save_text(path: Path, text: str):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    if os.name != "nt":
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)

save_text(config_dir / "address", address + "\n")
save_text(
    config_dir / "connection.json",
    json.dumps({"version": 1, "key_file": str(key_file), "no_proxy": True}, indent=2) + "\n",
)
print(f"连接已保存（指向本机密钥文件：{key_file}）。")
PY
```

如果服务的数据目录不是默认主目录，把上面代码里的 `key_file` 换成服务启动输出里的 `key_file` 绝对路径。

#### 情况 B：Agent 在另一台电脑上，经 SSH 端口转发访问远程文献库

能做 SSH 端口转发，说明这台电脑已经能用 SSH 登上服务器（Linux、macOS 与 Windows 10+ 均自带 `ssh` 和 `scp`）。使用者交给你的话里会给出服务器的 SSH 主机名（记作 `SSH_HOST`，例如 `lab-gpu` 或 `alice@10.0.0.5`；如果服务器上的密钥不在默认路径，再记作 `REMOTE_KEY_FILE`，默认 `~/.sciretriever/web-key`）。

用下面的脚本先以 `scp -o BatchMode=yes`（不弹密码提示、不经 shell）把服务器上的 `web-key` 拷到 `CONFIG_DIR/web-key`（权限 0600），再写入 `address` 与 `connection.json`（含 `ssh_host` 与 `remote_key_file`，后续遇到 401 时脚本会自动重拷一次）：

```bash
python3 - "$LIBRARY_ADDRESS" "$SSH_HOST" "${REMOTE_KEY_FILE:-~/.sciretriever/web-key}" <<'PY'
import json, os, subprocess, sys, urllib.parse
from pathlib import Path

address = sys.argv[1].strip().rstrip("/")
ssh_host = sys.argv[2].strip()
remote_key = sys.argv[3].strip() or "~/.sciretriever/web-key"

url = urllib.parse.urlsplit(address)
if (url.scheme not in ("http", "https") or not url.hostname or url.port is None
        or url.username is not None or url.password is not None
        or url.path or url.query or url.fragment):
    sys.exit("地址无效，需要包含协议、主机和端口，例如 http://127.0.0.1:4174")
if not ssh_host or ssh_host.startswith("-") or any(c.isspace() for c in ssh_host) or ":" in ssh_host:
    sys.exit("SSH 主机名无效。")

config_dir = Path.home() / ".config" / "sciretriever"
config_dir.mkdir(parents=True, exist_ok=True)
if os.name != "nt":
    os.chmod(config_dir, 0o700)

local_key = config_dir / "web-key"
tmp_key = config_dir / ".web-key.tmp"
res = subprocess.run(
    ["scp", "-o", "BatchMode=yes", "--", f"{ssh_host}:{remote_key}", str(tmp_key)],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    check=False,
    timeout=30,
)
if res.returncode == 0:
    if os.name != "nt":
        os.chmod(tmp_key, 0o600)
    os.replace(tmp_key, local_key)
else:
    tmp_key.unlink(missing_ok=True)
    if not local_key.is_file():
        print(
            "无法无密码自动拷贝密钥（例如 SSH 需要输入密码）。请使用者在自己电脑的终端里运行一次：\n"
            f"  scp {ssh_host}:{remote_key} {local_key}\n"
            "完成后告诉你继续。",
            file=sys.stderr,
        )
        sys.exit(1)

def save_text(path: Path, text: str):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    if os.name != "nt":
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)

save_text(config_dir / "address", address + "\n")
save_text(
    config_dir / "connection.json",
    json.dumps(
        {
            "version": 1,
            "key_file": str(local_key.resolve()),
            "ssh_host": ssh_host,
            "remote_key_file": remote_key,
            "no_proxy": True,
        },
        indent=2,
    ) + "\n",
)
print(f"连接已保存（已拷贝密钥到 {local_key}）。")
PY
```

如果 SSH 每次都需要输密码：把脚本打印的那一条 `scp` 命令交给使用者在终端运行一次（Windows 的 PowerShell / 命令提示符、macOS 与 Linux 终端都能直接运行同一条 `scp` 命令）；如果目标目录还不存在，先建好 `CONFIG_DIR` 再请他运行。完成后再跑一次上面的脚本即可写好 `address` 与 `connection.json`。

`connection.json` 里的 `"no_proxy": true` 让请求不经代理；只有文献库只能经代理访问时才改成 `false`。密钥对不对，下一步下载 skill 时就知道：密钥不对返回 401。

### 2. 安装 skill

skill 从你要连接的这个文献库下载，不从 GitHub 取：这样它与文献库的版本一定一致。已有旧版本时先改名为 `sciretriever.old`，装好确认能用后再删。下面这段在 Linux、macOS 和 Windows 上都能跑，不把密钥放进命令行：

```bash
python3 - "$SKILL_DIR" <<'PY'
import json, os, shutil, sys, tempfile, urllib.request, zipfile
from pathlib import Path

skill_dir = Path(sys.argv[1]).expanduser()
config_dir = Path.home() / ".config" / "sciretriever"
address = (config_dir / "address").read_text(encoding="utf-8").strip().rstrip("/")
cfg = json.loads((config_dir / "connection.json").read_text(encoding="utf-8"))
key_file = Path(cfg["key_file"]).expanduser()
if key_file.is_symlink() or not key_file.is_file():
    sys.exit(f"密钥文件无效：{key_file}")
key = key_file.read_text(encoding="utf-8").rstrip("\r\n")

handlers = []
if cfg.get("no_proxy", True):
    handlers.append(urllib.request.ProxyHandler({}))
opener = urllib.request.build_opener(*handlers)
req = urllib.request.Request(
    address + "/api/v1/intake/skill",
    headers={"Authorization": "Bearer " + key, "X-Sciretriever-Protocol-Version": "1"},
)

with tempfile.TemporaryDirectory(prefix="sciretriever-skill-") as work:
    work_dir = Path(work)
    zip_path = work_dir / "skill.zip"
    with opener.open(req, timeout=60) as resp:
        zip_path.write_bytes(resp.read())
    with zipfile.ZipFile(zip_path) as archive:
        archive.extractall(work_dir / "skill")
    extracted = work_dir / "skill" / "sciretriever"
    skill_dir.parent.mkdir(parents=True, exist_ok=True)
    backup = skill_dir.with_name(skill_dir.name + ".old")
    if skill_dir.exists():
        if backup.exists():
            shutil.rmtree(backup)
        skill_dir.rename(backup)
    shutil.copytree(extracted, skill_dir)

print(f"skill 已安装到 {skill_dir}。")
PY
```

然后读 `SKILL_DIR/SKILL.md`。脚本都在 `SKILL_DIR/scripts/`，只用 Python 标准库。装不了 skill 的客户端可改读 `<地址>/api/v1/intake/agent-guide`（用相同请求头），它是同一份 skill 合成的一篇。

### 3. 接上 MCP

把同一地址的 `/mcp`（Streamable HTTP）加进你自己的 MCP 客户端。请求头里的密钥由 skill 自带的 `scripts/mcp_headers.py` 从 `connection.json` 指向的密钥文件读出，不写进命令行，也不写进共享或会提交的配置文件。`/mcp` 只需要 `Authorization` 这一个请求头。

- **Claude Code**：用户范围，`headersHelper` 运行 `scripts/mcp_headers.py`。配置里只有地址和两个绝对路径，没有密钥（Windows 上把 `python3` 换成 `py` 或 `python`，路径用正斜杠或转义反斜杠）：

  ```bash
  ADDR=$(cat "$HOME/.config/sciretriever/address")
  claude mcp add-json --scope user sciretriever \
    "{\"type\":\"http\",\"url\":\"$ADDR/mcp\",\"headersHelper\":\"python3 $SKILL_DIR/scripts/mcp_headers.py $HOME/.config/sciretriever\"}"
  ```

- **其他客户端**：用它从命令、文件或环境变量读请求头的办法，密钥同样只通过 `connection.json` 指向的文件读取。客户端只能把密钥明文写进配置文件时，告诉使用者，由他决定。

**代理（Claude Code）。** 环境里设了代理（`HTTPS_PROXY`、`HTTP_PROXY` 或 `ALL_PROXY`）时，Claude Code 会把发往文献库的请求也交给代理，结果是 502。下面这段在设了代理时，把文献库地址里的主机名追加到 `~/.claude/settings.json` 的 `env.NO_PROXY`，新会话也能用上；保留文件里的其他设置，没设代理时什么都不改（三端通用）：

```bash
python3 - <<'PY'
import json, os, sys
from pathlib import Path
from urllib.parse import urlsplit

names = ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")
if not any(os.environ.get(name) for name in names):
    print("没有设代理，不用写 NO_PROXY。")
    sys.exit(0)
config_dir = Path.home() / ".config" / "sciretriever"
host = urlsplit((config_dir / "address").read_text(encoding="utf-8").strip()).hostname
path = Path.home() / ".claude" / "settings.json"
try:
    settings = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
except ValueError:
    sys.exit(f"{path} 不是合法的 JSON，没有改动；请使用者看一下这个文件。")
env = settings.setdefault("env", {})
hosts = [item.strip() for item in env.get("NO_PROXY", "").split(",") if item.strip()]
if host not in hosts:
    hosts.append(host)
env["NO_PROXY"] = ",".join(hosts)
path.parent.mkdir(parents=True, exist_ok=True)
temporary = path.with_name("settings.json.tmp")
temporary.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
os.replace(temporary, path)
print(f"已把 {host} 写进 {path} 的 env.NO_PROXY。")
PY
```

### 4. 确认并回报

- 新加的 MCP 往往要开新会话才出现在你的工具里。出现了就调一次 `status`。
- 当前会话里还没出现时，用客户端自己的检查代替：Claude Code 在 Linux/macOS 上用 `env -u NO_PROXY -u no_proxy claude mcp list`（Windows PowerShell 先临时清掉 `NO_PROXY` 再跑 `claude mcp list`），`sciretriever` 显示已连接（Connected）即可。显示 502 时，确认上一步那段已经运行。

向使用者回报两件事：skill 装在哪里、MCP 是否可用（当前会话还不能用时说明要开新会话）。不要回报密钥内容。之后使用者会直接告诉你要做什么，按 skill 去做。

### 连不上或失效时

- 连不上：报告所连的地址，提醒使用者检查服务是否在运行或 SSH 端口映射是否在线。HTTP 是明文，只在可信网络、VPN 或 SSH 端口映射中使用。
- 地址变了：先确认仍指向同一文献库，再更新 `CONFIG_DIR/address`。
- 返回 401 `login-failed`：普通重启不会换密钥；通常是使用者改了固定密码，或删掉服务器上的 `~/.sciretriever/web-key` 后重启生成了新密钥。
  - 若 `connection.json` 记了 `ssh_host`：运行 `python3 "$SKILL_DIR/scripts/connection.py" refresh`（skill 里的上传与导入脚本也会在 401 时自动用 `scp -o BatchMode=yes` 重拷一次并重试）。若 SSH 需要输密码导致自动拷贝失败，把脚本给出的单条 `scp` 命令交给使用者运行一次。
  - 若与服务在同一台电脑：确认 `connection.json` 里的 `key_file` 指向正在运行的服务的 `~/.sciretriever/web-key`。
- 返回 429 `login-rate-limited`：失败次数太多被锁定，等 1 分钟再试；不要反复重试。
