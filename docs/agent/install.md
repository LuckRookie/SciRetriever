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

- **Web 密钥与 Agent 钥匙**：服务的原 Web 密钥保存在 `~/.sciretriever/web-key`（服务启动时自动写入，权限 0600），网页上为各账号新建的 Agent 钥匙以 `sra_` 开头。**绝不打开读取并打印密钥文件内容**，不回显、不写进对话、命令行参数、环境变量、网址查询串或日志；接入时请使用者在网页上允许，钥匙直接写进本机文件，不经过对话（见第二部分第 2 步）；不要让使用者把密钥贴进对话。他自己给出了一把网页上新建的 Agent 钥匙时，按情况 C 处理。使用工具与脚本时只引用密钥文件的路径。不向使用者索要模型、来源等服务的密钥：那些由他自己在网页“设置”页填。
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
     - **密钥文件位置**：例如 `Web 密钥在 ~/.sciretriever/web-key`（使用者需要登录网页时，自己打开该文件复制；日后忘记位置时随时再问你即可）。
     - **访问地址**：服务在服务器上时给出两种办法——直接访问服务器 IP，或 `ssh -L <端口>:localhost:<端口> <服务器>` 后访问 `http://127.0.0.1:<端口>`。提醒他目前只有普通 HTTP，只在可信网络或 SSH 端口转发里用。
     - **登录后要他在网页“设置”页亲手填的密钥**：哪个分区、哪一行、填什么，填完点哪里的“测试”。
     - **这次没做或没能验证的事**。

## 二、把已有文献库接到你这里

只装 skill 与 MCP，支持 **Linux、macOS 与 Windows**（只用 Python 标准库；Windows 10 及以上系统自带 `ssh`、`scp` 与 `curl.exe`）。凭的是使用者账号的 Agent 钥匙（`sra_` 开头）或管理员的原 Web 密钥；凭它可以访问该账号的文献库。Agent 钥匙能做什么由使用者在网页“设置 → Agent 与扩展”里选的档决定：只读（新钥匙默认）、整理与导入、联网与加工；原 Web 密钥是最高档。

约定：

- `<文献库地址>`：使用者给的文献库地址，带端口，例如 `http://127.0.0.1:4174`。不要猜地址或端口。
- `<SKILL_DIR>`：skill 的安装位置，Claude Code 默认是 `~/.claude/skills/sciretriever`（连接配置默认保存在 `~/.config/sciretriever`，可用 `--config-dir` 指定）。
- **Python 命令**：Linux / macOS 用 `python3`，Windows 用 `py -3` 或 `python`（下文示例里的 `python3` 在 Windows 上换成 `py -3` 或 `python`）。要 **Python 3.10 或更新**；先看 `python3 --version`，不够时请使用者装一个新的（macOS 自带的常常是 3.9），把下文的 `python3` 换成它的路径。
- **一个 Agent 一把钥匙**：每个 Agent 用自己的 skill 目录与连接目录，各允许一次。这样每把钥匙的档位可以分开定，也可以单独吊销。下文示例写的是 Claude Code 的两个目录，其他 Agent 一律换成自己的：

  | Agent       | `--skill-dir`                          | `--config-dir`                                     |
  | ----------- | -------------------------------------- | -------------------------------------------------- |
  | Claude Code | `~/.claude/skills/sciretriever`        | 不写，就是 `~/.config/sciretriever`                |
  | Codex       | `~/.agents/skills/sciretriever`        | `~/.config/sciretriever-codex`                     |
  | Antigravity | `~/.gemini/config/skills/sciretriever` | `~/.config/sciretriever-antigravity`               |
  | 其他        | 它自己的 skill 目录                    | `~/.config/sciretriever-<名字>`，不与别的 Agent 重 |

- 密钥只放在服务机器上的 `~/.sciretriever/web-key` 和连接目录自己的 `web-key`（默认 `~/.config/sciretriever/web-key`）里，**不另存别的副本**（不再使用 `curl.conf`）。

### 1. 下载连接程序 `connection.py`

先从文献库把独立的 `connection.py` 下载到临时文件（免认证，与仓库 `skills/sciretriever/scripts/connection.py` 是同一份）。本机设了代理时，访问 `localhost` / `127.0.0.1` 要绕过代理；只有文献库必须经代理访问时才去掉绕过代理的参数：

- **Linux / macOS（`curl`）**：

  ```bash
  curl -fsSL --noproxy '*' -o /tmp/sciretriever-connection.py <文献库地址>/agent/connection.py
  ```

- **Windows（命令提示符 `cmd` 或 PowerShell，系统自带 `curl.exe`）**：

  ```cmd
  curl.exe -fsSL --noproxy * -o %TEMP%\sciretriever-connection.py <文献库地址>/agent/connection.py
  ```

  （在 PowerShell 里把 `%TEMP%\sciretriever-connection.py` 换成 `$env:TEMP\sciretriever-connection.py`，并给 `--noproxy '*'` 加引号。）

- **Windows PowerShell（`Invoke-WebRequest`）**：

  ```powershell
  Invoke-WebRequest -NoProxy -Uri <文献库地址>/agent/connection.py -OutFile $env:TEMP\sciretriever-connection.py
  ```

  （PowerShell 5.1 没有 `-NoProxy` 时，改用上面的 `curl.exe` 写法，或传 `-Proxy ''`。）

### 2. 一条 `setup` 命令完成配置、校验与 skill 安装

`connection.py setup` 会依次写好连接配置（`address` 与 `connection.json`）、用密钥校验一次连接、从文献库下载 `skill.zip` 并装到 `<SKILL_DIR>`（已有旧版本时先改名为 `sciretriever.old`，装好并自检通过后再删旧版本），用 `--config-dir` 指定了别的连接目录时，把这个目录记在装好的 skill 里（`<SKILL_DIR>/connection-dir`），skill 自带的导入、上传与 MCP 程序不带 `--config-dir` 也找得到它；最后输出一行**不含密钥**的 JSON（包含 `config_dir`、`key_file`、`skill_dir`、`mcp_url`、`headers_helper`）。

把 `<临时文件>` 换成上一步下载的 `connection.py` 路径；只有文献库必须经代理访问时才追加 `--use-proxy`。

#### 首选：请使用者在网页上允许

文献库在同一台电脑上或经 SSH 端口转发访问，都用这一种。同一条命令运行两次，`--name` 写你自己的名字（不超过 40 字节），使用者在网页上可以改。用你自己的那一条：

```bash
# Claude Code
python3 <临时文件> setup --address <文献库地址> --approve --name "Claude Code" --skill-dir ~/.claude/skills/sciretriever
# Codex
python3 <临时文件> setup --address <文献库地址> --approve --name "Codex" --skill-dir ~/.agents/skills/sciretriever --config-dir ~/.config/sciretriever-codex
# Antigravity
python3 <临时文件> setup --address <文献库地址> --approve --name "Antigravity" --skill-dir ~/.gemini/config/skills/sciretriever --config-dir ~/.config/sciretriever-antigravity
```

1. **第一次运行**给出一个网址、一个核对码和会写进哪两个目录，以退出码 3 结束。这不是失败，是在等使用者。先看两个目录是不是你自己的，再把网址和核对码原样交给他，请他：打开网址并登录；确认网页上的核对码与你给的相同；选好这把钥匙能做什么；点“允许”。然后停下等他回话，不要反复运行。
2. 他说允许了，就在 10 分钟内**重新运行同一条命令**。钥匙直接写进连接目录的 `web-key`（权限 0600），接着完成校验与 skill 安装，以退出码 0 结束。

- 第二次仍以 3 结束，说明还没有允许，或者网址已经作废：照它这次给出的网址再请使用者允许一次。
- 换到新钥匙之前，连接目录里原有的连接照常可用；服务的 `~/.sciretriever/web-key` 不会被改动。
- 单库服务（登录页只有一个密码框）没有档位可选，交出的是原 Web 密钥。
- 程序不认识 `--approve`，说明文献库版本较旧：请使用者升级，或改用下面的情况 C。

#### 已经接上，想换成自己的钥匙

1. 先看自己现在用的是哪两个目录，以自己的 MCP 登记为准：`…/scripts/mcp_headers.py` 或 `…/scripts/mcp_stdio.py` 前面的部分是 skill 目录，它后面的参数是连接目录。
   - Claude Code（`claude mcp get` 不显示这一项，用这条只取出它）：

     ```bash
     python3 -c "import json,pathlib; print(json.loads((pathlib.Path.home()/'.claude.json').read_text(encoding='utf-8'))['mcpServers']['sciretriever']['headersHelper'])"
     ```

   - Codex：`codex mcp get sciretriever`，看 `args`；
   - Antigravity：`~/.gemini/config/mcp_config.json` 里 `sciretriever` 的 `args`。

2. 连接目录只有你在用：`--skill-dir` 与 `--config-dir` 都写现在的，照上面运行两次。目录没有变，MCP 不用重新登记，开新会话后就用新钥匙。
3. 连接目录和别的 Agent 共用（几个登记里写着同一个目录）：在原目录里换，会把它们一起换掉。改用上表里你自己的两个目录，照上面运行两次，再按下面“3. 接上 MCP”重新登记你的 MCP。

#### 只更新 skill

先问使用者，他同意后运行装好的那份 skill 自己的 `update`，不带参数：

```bash
python3 <SKILL_DIR>/scripts/connection.py update
```

它沿用这份 skill 记着的连接目录、地址与钥匙，只替换 skill，说明从哪一版更新到哪一版；已是最新或中途失败时，原来的 skill 不变。钥匙与 MCP 登记都不动。Windows 上不要先 `cd` 进 skill 目录再运行，正被占用的目录换不掉。

装着的 skill 还没有 `update`（报 `invalid choice: 'update'`）时，先按第 1 步下载连接程序，再用 `setup`：地址不变，不带任何钥匙参数，两个目录照旧写：

```bash
python3 <临时文件> setup --address <文献库地址> --skill-dir <SKILL_DIR> --config-dir <连接目录>
```

`setup` 沿用这个连接目录里现有的钥匙，不用再允许一次，也不会换成服务的原 Web 密钥。要换回原 Web 密钥，必须明确写 `--key-file`（情况 A）。

#### 其他三种情况

只在写明的条件下用。情况 A 与情况 B 用的是管理员的原 Web 密钥，它固定是最高档，不能单独吊销。

- **情况 A：使用者明确要你用原 Web 密钥，且你与文献库服务在同一台电脑上**（连接直接指向服务的 `~/.sciretriever/web-key`，不拷贝密钥）：

  ```bash
  python3 <临时文件> setup --address <文献库地址> --key-file ~/.sciretriever/web-key --skill-dir ~/.claude/skills/sciretriever
  ```

  服务的数据目录不在默认主目录时，`--key-file` 写服务启动输出的 `key_file` 绝对路径。

- **情况 B：使用者明确要你用原 Web 密钥，而你在另一台电脑上，经 SSH 端口转发访问远程文献库**（他会给出服务器的 `<SSH主机名>`，例如 `lab-gpu` 或 `alice@10.0.0.5`）：

  ```bash
  python3 <临时文件> setup --address <文献库地址> --ssh-host <SSH主机名> --skill-dir ~/.claude/skills/sciretriever
  ```

  远端密钥不在默认 `~/.sciretriever/web-key` 时，追加 `--remote-key-file <远端路径>`。`setup` 会以 `scp -o BatchMode=yes` 把远端密钥拷到本机 `~/.config/sciretriever/web-key`（权限 0600）。

  **如果 SSH 每次都需要输密码**：`setup` 会保存其余配置后停下，并输出一条完整的 `scp` 命令。把那一条 `scp` 命令交给使用者在终端运行一次（Linux、macOS、Windows 的 PowerShell / 命令提示符都能直接运行），他完成后你**重新运行同一条 `setup` 命令**即可继续完成校验与安装。

- **情况 C：使用者已经给了你一把钥匙**（他自己在网页上新建的 Agent 钥匙，以 `sra_` 开头）：

  **不要把钥匙放进命令行参数或环境变量**，只经标准输入喂给 `--key-stdin`（与 `--approve`、`--key-file`、`--ssh-host`、`--remote-key-file` 互斥）：

  ```bash
  python3 <临时文件> setup --address <文献库地址> --key-stdin --skill-dir ~/.claude/skills/sciretriever <<'EOF'
  <使用者给你的钥匙>
  EOF
  ```

  （在 Windows PowerShell 中可通过管道把单行钥匙传给标准输入，或让使用者直接粘贴后按回车与 Ctrl+Z。）`setup` 会校验格式并把钥匙写入本机 `~/.config/sciretriever/web-key`（权限 0600），随后与情况 A 相同完成连接校验与 skill 安装。

`setup` 成功后读 `<SKILL_DIR>/SKILL.md`（先保留 `<临时文件>` 给下一步用；装不了 skill 的客户端可经 `python3 <临时文件> request GET /api/v1/intake/agent-guide` 读取合成版说明）。

### 3. 接上 MCP

把同一地址的 `/mcp`（Streamable HTTP）加进你的 MCP 客户端。请求头里的密钥由 `<SKILL_DIR>/scripts/mcp_headers.py` 从 `connection.json` 指向的密钥文件读出，不写进命令行或配置文件。

- **Claude Code**：直接运行 `claude-code` 子命令（继续用第 1 步下载的 `<临时文件>`，避免在 Windows 上给 `python` 传 `~/...` 脚本路径）。它不经 shell 调用 `claude mcp add-json --scope user sciretriever ...` 登记 HTTP 版 MCP（默认使用 `~/.claude/skills/sciretriever` 与 `~/.config/sciretriever`，第 2 步用了其他目录时补传同样的 `--skill-dir` 与 `--config-dir`）；如果环境里设了代理（`HTTPS_PROXY`、`HTTP_PROXY` 或 `ALL_PROXY`），还会自动把文献库主机名追加到 `~/.claude/settings.json` 的 `env.NO_PROXY`（保留文件原有内容；遇到坏 JSON 不改并报错提示）：

  ```bash
  python3 <临时文件> claude-code
  ```

  已经登记过、这次换了连接目录或 skill 目录时，同名的登记不会被覆盖，先移除旧的再登记：

  ```bash
  claude mcp remove --scope user sciretriever
  python3 <临时文件> claude-code --skill-dir <SKILL_DIR> --config-dir <连接目录>
  ```

- **能从命令读请求头的客户端**：将 Streamable HTTP 地址设为 `setup` 输出 JSON 里的 `mcp_url`，请求头命令设为 `headers_helper`（已按当前 Python 解释器与绝对路径处理好引号，Windows 路径带空格也适用）。
- **不能从命令读请求头的客户端**（例如 Codex 只从环境变量取令牌，Antigravity 的 HTTP 服务不带请求头）：登记为 stdio 服务，命令是 `python3`，参数是 `<SKILL_DIR>/scripts/mcp_stdio.py` 与 `setup` 输出的 `config_dir`。它从密钥文件读出密钥、转发到 `mcp_url`，库端会话过期时自动重开；密钥不进配置、命令行或环境变量。
  - Codex：`codex mcp add sciretriever -- python3 <SKILL_DIR>/scripts/mcp_stdio.py <config_dir>`（同名的登记直接覆盖）；
  - Antigravity：在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 里加 `"sciretriever": {"command": "python3", "args": ["<SKILL_DIR>/scripts/mcp_stdio.py", "<config_dir>"]}`。

完成这一步后可以删掉临时的 `connection.py`（skill 里已自带 `<SKILL_DIR>/scripts/connection.py`）。

### 4. 确认并回报

- 新加的 MCP 往往要开新会话才出现在你的工具里。出现了就调一次 `status`。
- 当前会话里还没出现时，用客户端自己的检查代替：Claude Code 运行 `claude mcp list`（如果当前终端设了代理且刚改过 `settings.json`，新开会话或在无代理环境里检查），`sciretriever` 显示已连接（Connected）即可。显示 502 时，确认 `claude-code` 子命令已把文献库主机写进 `~/.claude/settings.json` 的 `env.NO_PROXY`。

向使用者回报两件事：skill 装在哪里、MCP 是否可用（当前会话还不能用时说明要开新会话）。不要回报密钥内容。之后使用者会直接告诉你要做什么，按 skill 去做。

### 连不上或失效时

- 连不上：报告所连的地址，提醒使用者检查服务是否在运行或 SSH 端口映射是否在线。HTTP 是明文，只在可信网络、VPN 或 SSH 端口映射中使用。
- 地址变了：先确认仍指向同一文献库，再更新 `~/.config/sciretriever/address`（用了别的连接目录就是那里的 `address`），不用换钥匙。
- 返回 401 `login-failed`：普通重启不会换密钥；通常是 Agent 钥匙已被吊销或账号被停用，或是管理员改了固定密码、删掉服务器上的 `~/.sciretriever/web-key` 后重启生成了新密钥。
  - 若用的是 Agent 自己的钥匙（在网页上允许的，或情况 C）：立即停止，**不要自行重试别的路径**；请使用者确认账号未停用，再重新运行接入时的同一条 `setup --approve` 命令，由他在网页上再允许一次。他另外给了一把新钥匙时才按情况 C 做。
  - 若 `connection.json` 记了 `ssh_host`（情况 B）：skill 脚本（`upload_files.py`、`import_files.py`、`zotero_import.py`、`connection.py`）会自动用 `scp -o BatchMode=yes` 重新拷一次密钥并重试一次；HTTP 版 MCP 返回 401 时，先运行 `python3 <SKILL_DIR>/scripts/connection.py refresh` 再重试一次。若 SSH 需要输密码导致自动拷贝失败或重试仍为 401，立即停止并把脚本给出的单条 `scp` 命令交给使用者运行一次。
  - 若与服务在同一台电脑且使用原 Web 密钥（情况 A）：立即停止，请使用者确认 `connection.json` 里的 `key_file` 指向正在运行的文献库的 `~/.sciretriever/web-key`，必要时按情况 A 重新运行，`--key-file` 写对的那个文件。
- 返回 403 `agent-key-tier`，或工具回答“没有做。这把钥匙……是……档”：钥匙没有失效，只是档位不够。告诉使用者要哪一档，请他在网页“设置 → Agent 与扩展”里改；改完再做一次即可，不用重新安装或连接。不要改用别的密钥或别的路径绕过。
- 返回 429 `login-rate-limited`：失败次数太多被锁定，等 1 分钟再试；不要反复重试。
