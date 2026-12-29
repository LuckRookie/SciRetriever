# 10 · 账号与门户技术设计

类型：技术正文
负责：账号库、门户进程、登录与会话、请求转发、库进程启停、账号管理、Agent 钥匙与维护记录、两层配置、额度与总闸
状态：现行。第 1–8 节是第一期（已部署）；第 9 节是第二期（已完成）；第 10 节是第三期（已完成）；第 11 节是第四期（已部署），11.6 是以后的目标；第 12 节是第五期。

[设计总览](../design.md) · [模块技术导航](../technical.md) · [计划 29](../../plans/2026-12-08-accounts/README.md)（分期与进度）

## 现在是怎样

本模块负责账号、登录、钥匙、额度，并把请求转给本人的文献库。它不打开任何文献库，也不改变库里的内容。

- 对外只有门户一个入口；每个账号有自己的库和自己的库进程，互相看不见（[第 1 节](#1-边界与连接)）。
- 库进程按需启动，空闲 30 分钟且不忙时关闭；同时最多打开 40 个，最初那位管理员的库常开、不计在内（[3.3](#33-空闲关闭与上限)）。
- 账号由管理员建，用用户名和密码登录（[4.1](#41-登录)）；管理员能看库有多大、用了多少，看不到成员库的内容（[第 12 节](#12-管理员看库第五期)）。
- 每个账号最多 20 把 Agent 钥匙，分三档，新钥匙默认只读，在网页上建和改档（[9.1](#91-钥匙)）。
- Agent 与浏览器扩展首选在网页上点“允许”取得钥匙，钥匙不经过对话（[9.6](#96-浏览器扩展在网页上允许连接)）。
- 配置分两层：管理员决定哪些模型和解析服务提供给成员，成员从中选，也可以用自己的（[第 10 节](#10-两层配置放出与自选第三期adr-0082-修订)）。
- 来源、代理、浏览器和并发只由管理员设（[10.2](#102-自选账号层)）。
- 额度按月计，只算统一服务；用完时任务暂停，额度恢复后自动继续（[11.3](#113-额度与账本)）。
- 模型、解析、浏览器、建档和对文献来源的访问，由门户跨库统一限量（[11.2](#112-总闸)）。
- 停用账号会断开它的会话与钥匙；删除账号不删磁盘上的库（[第 6 节](#6-账号管理管理员)）。
- 测试与预览用的单库模式没有门户（[第 1 节](#1-边界与连接)）。

**容易看错的**

- ADR 0081 第 5 节的成员配置，以 [ADR 0082](../decisions/0082-admin-shares-services-members-choose.md) 为准。
- ADR 0085 第 1 条的四档，现为三档，以 [9.1](#91-钥匙)为准。
- ADR 0035 的单用户登录、ADR 0012 的进程内限速，在正式服务里以 [ADR 0081](../decisions/0081-accounts-each-with-own-library.md) 为准。
- 5.1 与第 7 节写“第一期只有管理员的 Web 密钥”，现在每个账号都有自己的钥匙，以[第 9 节](#9-agent-钥匙与维护记录第二期)为准。
- [11.6](#116-以后尚未排期) 是以后的目标。

## 1. 边界与连接

- **门户**：生产 `web` 命令的父进程。它原本只是监督进程，现在扩展为：
  - 唯一对外的 HTTP 监听；
  - 账号库的唯一写入者；
  - 各库进程的监督者。
    门户不打开任何文献库的 catalog。
- **库进程**：一个账号的库由一个库进程服务，它就是原来的 web worker（`cli/web-worker-runtime.ts`）。不同之处：
  - 不监听 TCP，只监听私有 unix socket；
  - 不自己做登录，信任门户转发来的身份。
- **单库模式**：测试与预览中，进程内直接调用 `startProductionWorkbench` 时，不经过门户。这时照旧使用 `WorkbenchAccess` 的密钥登录（[01 2.4.1](01-product-interface.md#241-机器接入web-密钥)）。
- **不变的部分**：库进程里的客户端登记、CSRF、Origin 检查、各业务路由，以及配置发布协议的库内部分（[01 4.3.3](01-product-interface.md#433-web-守护与应用配置)）。
- **CLI 与本机 stdio MCP**：第一期不变，仍然操作系统配置目录下的库，也就是管理员的库。

## 2. 目录与文件

| 路径                              | 内容                                                                                                                                                                                                                                                                             | 谁写                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `~/.sciretriever/`                | 系统配置目录。`config.toml`、`credentials.toml` 是系统层配置；`web-key` 是管理员的钥匙                                                                                                                                                                                           | 管理员（经配置中心）             |
| `~/.sciretriever/accounts.sqlite` | 账号库（第 8 节）                                                                                                                                                                                                                                                                | 门户                             |
| `~/.sciretriever/run/`            | 各库进程的 socket，`<账号 id>.sock`；写作进程的是 `writing.sock`。目录 0700。路径超过 100 字节（Unix socket 上限 107）时改放 `$XDG_RUNTIME_DIR/sciretriever/`，没有它时放 `/tmp/sciretriever-<uid>/`：须是本用户的真实目录、0700，否则拒绝启动；文件名仍过长时用账号 id 的短哈希 | 门户建目录，库进程建 socket      |
| 管理员的库目录                    | 就是 `~/.sciretriever/`。catalog 与文件位置照 `config.toml [paths]`，与现在相同                                                                                                                                                                                                  | —                                |
| `<数据根>/<账号 id>/`             | 成员的库目录，以及后来新建的管理员的库目录（迁移出的第一个管理员除外）。下设 `.sciretriever/`，放 `catalog.sqlite`、`artifacts/`、缓存与运行文件                                                                                                                                 | 门户建目录（0700），库进程写内容 |

- 数据根来自系统配置 `[accounts] data_root`，须是绝对路径；没设时，默认为 `~/.sciretriever/accounts`。
- 数据根所在的文件系统必须是本机磁盘，用白名单判断（`workbench/data-root-fs.ts`，读 `/proc/self/mountinfo`，先解析符号链接）。NFS、SMB、FUSE 等网络或用户态文件系统，以及重启即丢的 tmpfs，都不在白名单内。门户启动时检查一次，建成员前再检查一次；不通过时拒绝创建成员库，返回 `accounts-data-root-unsupported`。
- 账号 id 是随机 UUID，创建后不变。改用户名不搬目录，删除账号不删目录（第 6 节）。
- 成员库进程使用的配置：
  - 读系统层的 `config.toml` 与 `credentials.toml`；
  - 只有 catalog 路径与文件根，改为自己库目录下的默认位置；
  - 不把这些路径写回系统配置。
- 原来按 home 存放的单库文件，在成员库里都放进成员库目录下的 `.sciretriever/`：
  - 任务详情缓存；
  - `web-shared-view.json`；
  - 重启准入的运行目录；
  - 浏览器 Profile（各库一份，见 11.2）。
- 原来的 `web-sessions.json` 在门户模式下不再使用。迁移时保留原文件，不读不写。

## 3. 门户进程

### 3.1 启动

1. 打开账号库，必要时创建（第 8 节）。没有任何账号时，执行迁移（第 7 节）。
2. 在配置的地址与端口上监听，规则与原 `web` 命令相同，包括端口 0 的处理。
3. 启动管理员的库进程，等它就绪后，就绪输出与原来相同。管理员的库常开。

### 3.2 库进程的启动与就绪

- 门户 fork 一个库进程，通过 IPC 给出以下信息：
  - 账号 id 与角色；
  - 库目录；
  - 系统配置目录；
  - socket 路径；
  - 门户对外的地址，供库进程做 Host 与 Origin 检查；
  - 一次性的启动许可。
    所有信息都不经 argv、环境变量或文件传递。
- 库进程在 socket 上监听，并在 IPC 上报告 ready。60 秒内没有就绪，按启动失败处理。
- 请求到达时，若该账号的库进程没有打开，就启动它，请求等它就绪，最多 60 秒。
  - 超时或启动失败时，返回 503 `library-unavailable`。
  - 同一账号并发到达的请求，共用同一次启动。
- 起不来的库（启动失败或超时），下一次有请求到达时再启动，两次启动之间至少隔 10 秒；管理员的库也一样。
- 异常退出的重启规则与原监督进程相同：1、2、4 秒退避，60 秒内最多 3 次。超过之后，该库标为 failed，请求返回 503 `library-unavailable`，直到管理员在账号页上重新打开它。
- 一个库进程退出不影响其他库进程。

### 3.3 空闲关闭与上限

- 门户记录每个库最后一次被请求的时间。
- 库进程通过 IPC 回答“现在忙吗”。忙指以下任一情况：
  - 有进行中或排队的任务；
  - 有进行中的导入或前台写入；
  - 有打开的 WebSocket 或事件流。
- 关闭条件：空闲 30 分钟，且不忙。关闭走库进程的正常关闭路径。
- 同时打开的库进程上限为 40，迁移出的第一个管理员的库不计在内。之后新建的管理员账号与成员一样按需启停、计入上限。
  - 要打开新库而已到上限时，关闭最久没被请求、且不忙的那个。
  - 全都在忙时，返回 503 `library-capacity`，并带 `Retry-After: 60`；页面写明“同时打开的文献库已满，请稍后再试”。
- 30 分钟与 40 是常量，写在一处。

### 3.4 关闭

- 门户收到 SIGINT 或 SIGTERM 时，先停止接收新请求并拒绝新的额度检查，再并行正常关闭所有库进程；关闭期间库进程退出前发出的已发生用量上报仍照常记账，门户在有上限的等待内排空后再关闭账号库并退出。
- 正常关闭卡住时，只报告，不强杀。规则同原监督进程。

### 3.5 配置发布

- 只有管理员的库可以发布系统配置。成员的库进程对所有配置写入路由返回 403 `admin-only`，读取照旧。会发起网络探针、或写系统目录下来源状态的路由（来源测试、probe）也算写入；只比较差异的 `diff` 算读取。
- 任何一个管理员发布后，管理员库自动换代（[01 4.3.3](01-product-interface.md#433-web-守护与应用配置)）；另建的管理员账号发布时，由门户告诉管理员库，这个账号自己的库也各自换代。`[paths]` 说的是管理员库的位置，另建的管理员改了它，要在管理员库的页头点“应用配置”。
- 换代完成后，门户把其他已打开的库标为“配置已过期”：
  - 不忙的，立即正常关闭，下次请求时用新配置启动；
  - 忙的，等它不忙时再关闭。
- 门户自身不缓存配置内容。系统 `config.toml` 不存在时按默认值处理；若读取、权限或解析失败，启动或运行中均不得将默认额度与数据根退回默认值，额度检查与建库/数据根/用量读取拒绝放行（记录日志并在状态/接口返回 `system-configuration-invalid`）。

### 3.6 库结构升级

- **部署统一升级**：`sciretriever storage upgrade-libraries`（不接受 `--account`）只读系统 `config.toml` 与账号库（`accounts.sqlite`），不读密钥，列出本服务的全部库（管理员的库与账号库里登记的每个成员库，含已停用的），逐库按本版本声明的增补集依次补上缺项（已有的跳过，未初始化的跳过，指纹不符照既有规则报错不强改，库被其他进程占用时立即报 `write-admission-conflict` 不等待）。逐库输出 JSON（账号 id、用户名、补了哪些、各自耗时与失败原因）；任一库失败时退出码非 0，但其余库照常完成。
- **启动兜底**：门户启动某个库进程时，若库进程因 `catalog-addition-required` 退出，门户在子进程退出后对这一个库调用同一个增补集升级函数，成功后重启一次；仍失败或升级本身失败才标为失败并向网页返回“文献库暂时打不开”。补增补集期间该库的请求照旧等待本次启动，网页照现有“正在启动”处理，不新增页面。

## 4. 登录与会话

### 4.1 登录

- 登录页 GET `/auth` 与它的静态资源由门户提供，资源来自同一份前端构建产物。
- POST `/auth/login` 的请求体为 `{username, password}`。
  - 用户名按 Unicode NFC 规范化，比较时不区分大小写，最长 64 字节；
  - 密码最长 1024 字节。
- 以下规则与原登录相同：
  - CSRF 前提：POST、同源 Origin、`x-workbench-init: 1`、JSON；
  - 请求体上限；
  - 每 IP 与全局的失败计数和 429 锁定。
    另加一条：每个用户名在 60 秒内失败 10 次后锁定 60 秒。
- 以下情况一律返回 401 `login-failed`，不区分原因，比对时间也不随原因变化：
  - 用户不存在；
  - 账号已停用；
  - 密码错误。
- 密码用加盐 scrypt 存储，参数与 `access.ts` 相同。
- 登录成功后，签发会话 Cookie，属性与原来相同。会话的 TTL 与续期写入间隔沿用 `WEB_SESSION_TTL_MS` 与 `WEB_SESSION_TOUCH_WRITE_INTERVAL_MS`。
- 每个账号最多 20 个会话，超出时返回 429 `login-session-limit`。
- POST `/auth/logout`：删除当前会话。
- GET `/auth/status`：与原来相同，另有 `writing: true`，表示有写作（[11 · 写作](11-writing.md#1-边界与连接)）。

### 4.2 必须改密码

- 账号带有 `must_change_password` 时，登录后只能访问以下路径：
  - GET `/api/account`；
  - POST `/api/account/password`；
  - `/auth/logout`；
  - 登录页及其资源。
- 其他请求一律返回 403 `password-change-required`，网页据此显示改密码表单；只有工作台页面本身（GET `/`）重定向到 `/auth?next=…`，由登录页显示改密码那一步。
- 这时浏览器拿不到库进程签发的客户端与 CSRF 令牌，所以这一状态下的 POST `/api/account/password` 采用与 `/auth/login` 相同的前提：同源 Origin、`x-workbench-init: 1`、JSON。当前密码照常核对。

### 4.3 门户自己处理的路由

以下路由由门户处理，不转发：

| 路由                                            | 谁能用   | 内容                                                                                              |
| ----------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------- |
| GET `/api/account`                              | 已登录者 | `{id, username, display_name, role, must_change_password}`                                        |
| POST `/api/account/profile`                     | 已登录者 | `{display_name}`，改本人的显示名；用户名只能由管理员改（成员带 `username` 返回 403 `admin-only`） |
| POST `/api/account/password`                    | 已登录者 | `{current_password, new_password}`。成功后清除 `must_change_password`，并作废本账号的其他会话     |
| GET `/api/auth/sessions`                        | 已登录者 | 本账号的会话列表，字段同原接口                                                                    |
| POST `/api/auth/sessions/revoke`、`/revoke-all` | 已登录者 | 只作用于本账号的会话                                                                              |
| `/api/accounts/*`                               | 管理员   | 账号管理（第 6 节）                                                                               |

- 新密码规则：8 到 1024 字节，不能与用户名相同，不能与当前密码相同。
- 这些路由的 CSRF 规则与库进程的写路由相同：同源 Origin，加上库进程签发的客户端与 CSRF 令牌。门户通过 IPC `verify-client` 请该账号的库进程核对，库进程不可用时返回 503。必须改密码期间的例外见 4.2。
- 会话被作废时，门户做三件事：
  - 断开属于它的 WebSocket 与事件流；
  - 通过 IPC 通知该账号的库进程 `session-revoked {session_id}`；
  - 库进程照原来的 `revoked(id)` 回调，清掉这个会话登记的客户端。

## 5. 转发

### 5.1 谁的请求转到哪里

| 请求                                             | 门户的处理                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `/agent/install.md`、`/agent/connection.py`      | 原样转发给管理员的库进程，不需要认证                                            |
| 带 `Authorization` 的 `/mcp`、`/api/v1/intake/*` | 按钥匙核对。第一期只有管理员的 Web 密钥。核对通过后，转发给钥匙所属账号的库进程 |
| 带 `Authorization` 的其他路径                    | 403 `bearer-not-allowed`，同原规则                                              |
| 有有效会话 Cookie 的 `/api/writing/*`            | 转发给写作进程，不经过库进程（[11 · 写作](11-writing.md#1-边界与连接)）         |
| 有有效会话 Cookie 的请求                         | 转发给会话所属账号的库进程                                                      |
| 其余                                             | 照原规则：GET `/` 重定向到登录页，其他返回 401                                  |

- URL 里出现认证材料时，在路由前拒绝，返回 400 `credential-in-url`。
- Host 地址检查在门户做，规则同原来，不信任转发头。

### 5.2 转发给库进程的身份

- 门户转发前，删掉请求里下面这六个身份头（不论客户端是否带来），再按核实的身份加上。其他 `x-sciretriever-` 头是业务头（客户端 id、CSRF、协议版本、文件名等），照原样转发：
  - `x-sciretriever-account`：账号 id；
  - `x-sciretriever-role`：`admin` 或 `member`；
  - `x-sciretriever-actor`：`account:<id>/web-session:<会话 id>`，或 `account:<id>/agent:<钥匙名>`。钥匙名可以含中文，所以这个头的值按 UTF-8 百分号编码，库进程解码后使用；
  - `x-sciretriever-session`：会话 id，只在凭 Cookie 时出现；
  - `x-sciretriever-bearer: 1`：只在凭钥匙时出现；
  - `x-sciretriever-key-tier`：这把钥匙的档位（9.1），只在凭钥匙时出现。
- 客户端带来的 `x-sciretriever-display-name` 也一律删掉；门户只在转给写作进程时加上它（[11 · 写作](11-writing.md#1-边界与连接)）。
- 原请求的 Cookie 头删掉会话 Cookie 后再转发。`Authorization` 不转发。
- 库进程只在门户模式下读这些头。它的 socket 只有门户能连，所以信任它们。
- 库进程用 `x-sciretriever-actor` 作为操作记录的 actor。
- 凭钥匙的请求，库进程按原 Bearer 路径的规则处理：不签发 Cookie，不能观看 Browser WebSocket。
- 操作记录的 actor 没有取值约束，直接写门户给的值。入库批次的 `initiated_by` 与开放批次的 `opener` 有 CHECK 约束（`schema.ts` 的 intake 表），第一期不改 schema，照旧写 `web-key` 或 `local:web`。
- 界面上，`account:<id>/web-session:…` 显示为“网页登录”，`account:<id>/agent:<钥匙名>` 显示为“Agent · <钥匙名>”；笔记作者按后者记为 Agent。

### 5.3 流与升级

- HTTP 请求与响应双向流式转发，不缓冲。事件流（SSE）与大文件下载要能边到边发。
- WebSocket 升级请求按同样的身份规则转发，之后双向直通。
- 客户端断开时，门户也断开对库进程的连接，反之亦然。
- 转发不改变响应码、响应头与响应体。只有一个例外：库进程无法连接时，门户返回 503 `library-unavailable`。

## 6. 账号管理（管理员）

| 路由                                         | 内容                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/api/accounts`                          | 账号列表：`id, username, display_name, role, status, created_at, last_login_at, library: {open, busy, failed}`                                                                                                                                                                                                              |
| POST `/api/accounts`                         | `{username, display_name, role, initial_password}`。建账号、建库目录（0700），`must_change_password=true`。库进程在第一次请求时启动并建空库                                                                                                                                                                                 |
| POST `/api/accounts/<id>/disable`、`/enable` | 停用时作废该账号全部会话，关闭它的库进程（忙也关，任务记为中断，照原恢复规则）                                                                                                                                                                                                                                              |
| POST `/api/accounts/<id>/reset-password`     | `{new_password}`。设 `must_change_password=true`，作废该账号全部会话                                                                                                                                                                                                                                                        |
| POST `/api/accounts/<id>/profile`            | `{username?, display_name?}`（至少一项），可改任何账号含自己；与建号同一校验（NFC、`username_key` 唯一），重名 409 `username-taken`；id、库目录、会话与钥匙不变                                                                                                                                                             |
| POST `/api/accounts/<id>/role`               | `{role: "admin" \| "member"}`；不能降自己（409 `cannot-demote-self`），须保留至少一个启用管理员（409 `last-admin-required`）；库进程启动时固定身份，变更后按停用方式关闭、下次请求按新身份重开，响应带 `library_restarted`                                                                                                  |
| POST `/api/accounts/<id>/delete`             | `{confirm_username}`（按 `username_key` 核对，否则 400 `confirm-username-mismatch`）；只能删已停用账号（409 `account-not-disabled`），不能删自己（409 `cannot-delete-self`）；删账号、会话、Agent 钥匙与额度覆盖行，关库进程，保留磁盘库目录、用量账本与审计行；响应带 `library_home`，删除后用户名可重建（新 id 与新目录） |
| POST `/api/accounts/<id>/reopen`             | 清除 failed 状态                                                                                                                                                                                                                                                                                                            |

- 管理员不能停用自己，不能把自己降为成员，不能删除自己，系统里至少保留一个启用的管理员。
- 改名、改身份、删除与其它管理操作均写入审计表：谁、何时、做了什么、对象是谁（改名记旧值与新值，改身份记旧/新身份，删除记用户名、显示名、身份与 `library_home`，均不含密码）。
- 改身份后，额度与“向成员提供”的规则直接按新身份生效（第 10、11 节）。
- 这些路由不提供读取或删除成员库文件的途径。

## 7. 迁移：现有的单用户服务

门户第一次启动、账号库里没有账号时，执行一次：

1. 建管理员账号：
   - 用户名 `admin`，显示名“管理员”；
   - 库目录是系统配置目录本身；
   - 密码哈希由现有 Web 密钥算出：密钥文件的内容，或启动时给出的固定密码；
   - `must_change_password=false`。

   Owner 用现在的密钥登录，之后可以自己改密码，也可以改用户名与显示名（第 6 节）。

2. 把现有 Web 密钥登记为管理员的钥匙，名字为“原 web 钥匙”。第一期只在内存里登记，按密钥文件核对，规则同 [01 2.4.1](01-product-interface.md#241-机器接入web-密钥)。
3. 原 `web-sessions.json` 不导入，所有浏览器重新登录一次。

迁移只新建账号库，不改 catalog、不改系统配置文件、不搬文件。迁移在一个事务里完成；失败时删掉半成品的账号库，拒绝启动并报告原因。

## 8. 账号库

位置 `~/.sciretriever/accounts.sqlite`：

- WAL 模式；
- 文件权限 0600；
- 只由门户读写；
- 表结构有版本号，升级规则同 catalog 的增补集：只加不改。

```sql
CREATE TABLE accounts(
  account_id TEXT PRIMARY KEY,               -- UUID
  username TEXT NOT NULL,                    -- NFC
  username_key TEXT NOT NULL UNIQUE,         -- NFC + 小写，用于查找与唯一性
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','member')),
  status TEXT NOT NULL CHECK(status IN ('active','disabled')),
  library_home TEXT NOT NULL UNIQUE,         -- 库目录的绝对路径
  password_salt BLOB NOT NULL,
  password_hash BLOB NOT NULL,
  must_change_password INTEGER NOT NULL CHECK(must_change_password IN (0,1)),
  created_at TEXT NOT NULL,
  password_changed_at TEXT NOT NULL,
  last_login_at TEXT
) STRICT;

CREATE TABLE account_sessions(
  session_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(account_id),
  token_sha256 BLOB NOT NULL UNIQUE,
  browser TEXT, os TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

CREATE TABLE account_audit(
  audit_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor_account_id TEXT,                     -- 系统动作为 NULL
  action TEXT NOT NULL,
  target_account_id TEXT,
  detail_json TEXT NOT NULL
) STRICT;
```

- 会话的最后使用时间按原来的续期间隔写入，不在每个请求时写。
- 每个请求按 Cookie 查一次会话，并核对账号状态。查询走预编译语句。

## 9. Agent 钥匙与维护记录（第二期）

### 9.1 钥匙

- 每个账号可以建多把有名字的 Agent 钥匙，最多 20 把（不含管理员的“原 web 钥匙”）。
- 名字 1–64 字节，同一账号的未吊销钥匙之间不区分大小写不重名。
- 钥匙的样子：`sra_` 加 43 个字符的 Base64url（256 位随机）。
  - 明文只在创建时返回一次；
  - 账号库只存它的 SHA-256。钥匙本身是高熵随机数，所以不用 scrypt。
- 账号停用时，它的钥匙一并失效；重新启用后恢复。吊销则是永久的。
- 管理员的“原 web 钥匙”照旧按服务器上的密钥文件核对（第 7 节），列在管理员的钥匙表里，不能在网页上吊销。要换它，删掉密钥文件并重启。
- 钥匙表随账号库版本 2 加入，只加不改：

```sql
CREATE TABLE agent_keys(
  key_id TEXT PRIMARY KEY,                   -- UUID
  account_id TEXT NOT NULL REFERENCES accounts(account_id),
  name TEXT NOT NULL,                        -- NFC
  name_key TEXT NOT NULL,                    -- NFC + 小写
  key_sha256 BLOB NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
) STRICT;
CREATE UNIQUE INDEX agent_keys_active_name
  ON agent_keys(account_id, name_key) WHERE revoked_at IS NULL;
```

- 档位是后来加的一列，不升版本，只在 `account_schema_additions` 记一行 `agent-key-tier`：

```sql
ALTER TABLE agent_keys ADD COLUMN tier TEXT NOT NULL DEFAULT 'network-process'
  CHECK(tier IN ('read','organize-intake','network-process'));
```

- 没有档位的旧版本仍能打开这个库，此时不分档，它建的钥匙取默认值。
- 加列与其他升级在同一个事务里，失败时整个撤回并拒绝启动。

**档位**（[ADR 0085](../decisions/0085-agent-keys-by-tier.md)，Owner 2026-12-23 修订为三档）：每把钥匙属于一档，后一档包含前一档。

| `tier`            | 网页上的名字 | 能做什么                                                                                                              |
| ----------------- | ------------ | --------------------------------------------------------------------------------------------------------------------- |
| `read`            | 只读         | 搜索、阅读、核对引文、看任务进度；在网页上指一处给使用者看（只放一条提示，不改库）                                    |
| `organize-intake` | 整理与导入   | 另可整理文件夹与标签、写批注、导入文献、移到最近删除；暂停或取消任务                                                  |
| `network-process` | 联网与加工   | 另可到外面找文献、取 PDF、解析、翻译、运行算子，会联网或花钱；启动或重试任务，以及尚未移出 MCP 的索引与目录库维护工具 |

- 导入归第二档，包括它自己会做的两件事：到书目来源查这一篇；对认不出的 PDF，用模型读一次前 3 页。
- 导入时另外要求取 PDF 或解析全文（`/pages/save` 的 `follow_up` 任一项为真），要第三档。
- 新钥匙默认只读；浏览器扩展连接时新建的钥匙是第三档，因为扩展有“取 PDF”“解析全文”两个选项。有档位之前建的钥匙保留全部权力，是第三档。原 web 钥匙固定第三档，不能改。
- 分档防的是误操作。能在服务器上以同一用户运行命令的程序可以自己去读密钥文件，不归它管。

### 9.2 核对与转发

- 带 `Authorization: Bearer` 的 `/mcp` 与 `/api/v1/intake/*`，按以下顺序核对：
  1. 原 web 钥匙；
  2. 以 `sra_` 开头的，按 SHA-256 查 `agent_keys`：未吊销，且账号启用。
- 核对失败一律返回 401 `login-failed`；失败计数与锁定沿用原规则。
- 通过后转发给钥匙所属账号的库进程，库进程没打开时按需启动。actor 为 `account:<id>/agent:<钥匙名>`。
- 档位随这次查钥匙取到，经 `x-sciretriever-key-tier`（5.2）交给库进程，不另查一次库，也不记在 MCP 会话上：
  - 同一个会话里换了钥匙，各按各的档；改档后的下一个请求就按新档，已经开始的调用与任务照常做完，打开的流不断开。
  - 库进程收到凭钥匙的请求而没有这个头、或取值不认识时，返回 403 `bearer-not-allowed`。
  - 单库服务只有原 web 钥匙，按第三档。本机 stdio 版 MCP 不凭钥匙，不分档。
- 检查在库进程，每个请求一次：
  - MCP 的每次工具调用按“工具 + 具体操作”的分类表（`mcp/access-classification.ts`），不论直接调用、经转调还是按旧名调用；表里没有的拒绝。
  - 入库接口的每条路由声明自己要哪一档（`workbench/key-tier.ts`），接受钥匙而没有声明的路由使服务不能启动。
  - 档位不够时什么都不做：MCP 与 HTTP 的回答见[产品接口 2.4.1](01-product-interface.md#241-机器接入web-密钥)。
- 最后使用时间按会话的续期间隔写入，不在每个请求时写。
- 钥匙被吊销或账号被停用时，门户立即断开以该钥匙打开的流，例如 MCP 的事件流。之后的请求按上面的规则被拒。

### 9.3 路由（门户处理，不转发）

| 路由                                     | 谁能用   | 内容                                                                                                                                                                                                      |
| ---------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/api/account/keys`                  | 已登录者 | 本账号的钥匙：`key_id, name, tier, tier_editable, created_at, last_used_at`；管理员另有一行原 web 钥匙，`kind: "key-file"`，带密钥文件的路径，不可吊销，`tier: "network-process"`、`tier_editable: false` |
| POST `/api/account/keys`                 | 已登录者 | `{name, tier?}`，不写 `tier` 为 `read`；返回 `{key_id, name, tier, key, created_at}`；`key` 只出现这一次                                                                                                  |
| POST `/api/account/keys/<key_id>/tier`   | 已登录者 | `{tier}`，改本账号一把钥匙的档，返回 `{key_id, tier}`；不是本账号的、已吊销的、不存在的一律 404 `agent-key-not-found`                                                                                     |
| POST `/api/account/keys/<key_id>/revoke` | 已登录者 | 只能吊销本账号的钥匙                                                                                                                                                                                      |
| GET `/api/account/audit`                 | 已登录者 | 以本账号为对象的审计记录，最近的在前，分页；内容见 9.5                                                                                                                                                    |
| POST `/api/extension/grant`              | 已登录者 | `{request, browser}`，允许浏览器扩展连接；单库服务亦提供同路径；规则见 [9.6](#96-浏览器扩展在网页上允许连接)                                                                                              |
| POST `/api/agent/grant`                  | 已登录者 | `{request, name, tier}`，允许 Agent 连接；单库服务同路径，只收 `{request}`；规则见 [9.6](#agent-用同一套)                                                                                                 |

- CSRF 与客户端校验同 4.3。
- 钥匙只能在网页上登录后建、改档，不能凭钥匙再建钥匙或改档。
- 改档写一行审计：`action = "agent-key.tier"`，`detail` 为 `{key_id, key_name, from, to}`；改成原来的档不写。
- `tier` 取值不对（含 null）返回 400 `agent-key-input-invalid`。
- 钥匙列表每行带 `kind`（`agent-key` 或 `key-file`）与 `revocable`；原 web 钥匙一行的 `key_id`、时间为 null，另带 `key_file`。
- 错误码：`agent-key-input-invalid`、`agent-key-name-exists`、`agent-key-limit`、`agent-key-not-found`、`audit-query-invalid`、`extension-grant-invalid`、`extension-request-used`、`extension-request-unknown`、`agent-grant-invalid`、`agent-request-used`。
- 审计读取用 `limit`（默认 20，上限 100）与不透明的 `cursor`，返回 `{items: [{audit_id, at, action, actor_name, actor_username, detail}], next_cursor}`。

### 9.4 Agent 接入

- 首选在网页上允许，钥匙不经过对话：Agent 运行 `connection.py setup --approve`，见 [9.6](#agent-用同一套)。
- 使用者也可以自己在网页上新建钥匙。新建后显示一次一段可以整段复制的话，交给他的 Agent：
  - 文献库地址；
  - 安装说明的地址 `<地址>/agent/install.md`；
  - 这把钥匙。
- 安装说明增加“使用者给了你一把钥匙”这种情况：
  - `connection.py setup --key-stdin` 从标准输入读钥匙，写入 Agent 本机配置目录下的 `web-key`（0600），之后与原来的情况相同；
  - 钥匙不经命令行参数或环境变量传递；
  - 收到 401 时请使用者在网页上再允许一次（或新建一把），不能自行重试别的路径。
- 原来的两种情况（同机引用服务的密钥文件；经 SSH 拷贝）只适用于管理员的原 web 钥匙，保持不变。
- 钥匙所属的账号：`POST /api/v1/intake/account` 只接受钥匙，由门户回答这把钥匙所属账号的 `display_name` 与 `username`，以及这把钥匙的 `tier`，不返回钥匙，也不含其他账号；单库服务答 `account: null`、`tier: "network-process"`。浏览器扩展连接后据此写出所连账号（Owner 2026-12-12 决定）。

### 9.5 维护命令与维护记录

- CLI 与本机 stdio MCP 加全局参数 `--account <用户名>`：
  - 按账号库找到该账号的库目录，以“系统配置目录 + 该库目录”运行，与成员库进程的配置方式相同（第 2 节）；
  - 不加这个参数时，照旧操作管理员的库。
- 每次带 `--account` 运行，在启动时向账号库的审计表追加一行：
  - `action = "maintenance-enter"`；
  - 对象是该账号；
  - `detail` 写命令名与运行它的 OS 用户，不写参数内容。
  - 追加失败时不运行命令。
- 管理员忘记密码时，可在服务器本机执行 `sciretriever accounts reset-password <用户名>` 重设密码（不接受 `--account`）：
  - 只在门户服务已停止时运行：门户持有 `accounts.sqlite` 的跨进程排他锁（沿用 `write-admission` 锁协议），服务仍在运行时拒绝执行并提示先停服务。
  - 新密码从标准输入读取（交互终端不回显、输入两次一致；非交互读一行），不接受命令行参数也不打印；规则与门户改密码相同（8 到 1024 字节、不能等于用户名）。
  - 复用账号库的重设密码操作：使该账号全部会话失效并标记下次登录须改密码；账号不存在或已停用时明确报错、退出码非 0。
  - 追加一行审计记录（`action = "account.reset-password"`，`actor_account_id = NULL`，`detail` 记 `revoked_sessions`、`via: "cli"` 与本机 `os_user`），网页“维护记录”可见。
- 除门户之外，只有上述两条 CLI 路径写入账号库：`--account` 启动时仅追加审计行，`accounts reset-password` 仅在停服并取得排他锁后重设密码与追加审计行。
- 网页“设置 → 账号”给每个人一块“维护记录”，列出以本人为对象的审计行：
  - 管理员或服务器本机 CLI 的重置密码，以及停用、启用；
  - 维护命令进入本人的库；
  - 本人改了一把 Agent 钥匙的档（9.3）；
  - 停用期间管理员转交了本人的一份稿件（[写作 3.3](11-writing.md#33-一起写第二步)）。
    只写时间、事项与操作者的名字。

### 9.6 浏览器扩展在网页上允许连接

Owner 2026-12-15：分了账号之后，扩展不该再让人找密钥、粘贴密钥；扩展“最好做好之后就不再改了，要不然来回改还需要用户来回安装”。扩展不填密钥，在文献库的网页上登录并点“允许”，文献库把钥匙直接交给扩展。单库服务与多账号服务走同一条路。

- **发起**（扩展）：生成 32 字节随机数 S（Base64url），请求号 R = Base64url(SHA-256(S 的 Base64url 文本))，Base64url 都不带填充；S 只留在扩展的本地存储里。先取得访问文献库地址的权限，再在新标签页打开 `<地址>/connect/extension?request=<R>&browser=<浏览器名>`。浏览器名取 `navigator.userAgentData` 的品牌（Chrome、Edge 等），取不到写“浏览器”。
- **允许**（网页，要登录；没登录先走登录页，登录后回到这一页）：POST `/api/extension/grant` `{request, browser}`，CSRF 与客户端校验同 4.3。
  - 多账号服务：为本账号新建一把第三档的 Agent 钥匙（9.1），名字“浏览器扩展 · <浏览器名> · <M月D日>”，重名时后加“ (2)”“ (3)”；钥匙数到上限时返回 `agent-key-limit`。
  - 单库服务：交出原 web 钥匙（第 7 节的密钥文件）。
  - 钥匙明文只放在门户（单库服务是服务本身）的内存里，按 R 记下，10 分钟后或取走后丢弃；不写盘。服务重启后未取走的作废，扩展照常可以重新连接。
  - 同一个 R 只能允许一次，再允许返回 `extension-request-used`。
- **取走**（扩展）：POST `/api/v1/intake/connect/claim` `{secret: S}`，不带钥匙。服务算 SHA-256(S) 找到这次允许，返回 `{key, account}` 并丢弃；`account` 同 9.4 的 `/api/v1/intake/account`（单库服务为 null）。找不到、已过期或已取走一律 404 `extension-request-unknown`。这条路由按来源地址限流，沿用登录的失败计数。
  - 扩展在允许页的标签页里看到地址变为 `…/connect/extension?request=<R>&done=1` 时立即取走，关掉这个标签页，回到原来的页面；扩展错过了这一刻时（例如浏览器先关了），下次打开弹窗时再取一次。
- **收回**：扩展的钥匙就是一把普通的 Agent 钥匙，列在“设置 → Agent 与扩展”里，在那里吊销；扩展之后收到 401，回到未连接，写“连接已被收回，请重新连接”。
- **扩展不再改**：扩展只做三件事：在网页上允许（本节）、读当前页的标签原样交给文献库（产品接口 2.4.2）、把文献库的回答显示出来。显示什么、怎样判断已在库、PDF 怎样取，都由文献库回答，改动只发生在服务端与网页上。
  - 扩展的每个请求带 `X-Sciretriever-Protocol-Version: 1`。服务端对协议 1 保持兼容；要改不兼容的协议时另起版本号，旧版本照常服务。
  - 扩展另带 `X-Sciretriever-Extension-Version: <版本>`。`/api/v1/intake/account` 的回答多一个 `extension: {current, update: "none" | "suggested" | "required"}`（`current` 是这次服务带的扩展版本）。`suggested` 时弹窗底部一行“有新版扩展，可在文献库“设置 → Agent 与扩展”下载”；`required` 只在旧扩展确实不能再用时才给，弹窗只显示这一句。
  - 已用密钥连接的扩展照常可用，不要求重新连接。

#### Agent 用同一套

依据 [ADR 0085](../decisions/0085-agent-keys-by-tier.md) 第 6 条。S、R、暂存、10 分钟期限、一次性与取走路由都与扩展共用；下面只写不同之处。

- **发起**（Agent 本机的 `connection.py setup --approve --name <名字>`）：给出 `<地址>/connect/agent?request=<R>&name=<名字>` 与核对码，以退出码 3 结束。使用者打开网址，核对、选档、允许，Agent 再运行同一条命令取走。名字只作初值，人可以改。
- **核对码**：取 R 解码后的前 30 位，每 5 位一个字符，字母表 `0123456789ABCDEFGHJKMNPQRSTVWXYZ`，写成 `XXX-XXX`；Agent 与网页各自从 R 算出，两边相同才允许。
- **允许**：POST `/api/agent/grant`，CSRF 与客户端校验同 4.3，回 `{granted: true, key_name, tier, expires_at}`。
  - 多账号服务：`{request, name, tier}` 三项必填。`name` 的规则同 9.1，重名时后加“ (2)”“ (3)”，放不下时截短名字；`tier` 由人选。
  - 单库服务：`{request}`，交出原 web 钥匙，`key_name` 与 `tier` 为 null。
  - 错误：400 `agent-grant-invalid`；409 `agent-request-used`、`agent-key-limit`。取走失败仍是 404 `extension-request-unknown`，为兼容扩展不改。
  - 建钥匙写一行审计：`action = "account.agent-grant"`，`detail` 为 `{key_id, key_name, tier, summary}`。
- **本机**：
  - 等待期间 S 存在连接目录的 `approval.json`（0600），取到钥匙后删去；S 与钥匙不出现在输出里。
  - 钥匙写进连接目录自己的 `web-key`，之后才改 `connection.json`；原有的连接在此之前不变。原来指着服务密钥文件的连接改指自己的文件，服务的密钥文件不写。连接目录是服务的数据目录（默认位置，或里面有 `accounts.sqlite` 或 `catalog.sqlite`）时，`--approve` 与 `--key-stdin` 都拒绝运行。
  - 一次运行最多取一次，因为失败的取走计入登录限流。取不到时重新给出同一个网址；发起超过 10 分钟、或上次发出取走请求后没有收到回答的，换一个新的请求；请求没有发出去的不算。
  - 第一次运行写明会写进哪个连接目录与 skill 目录；目录里已有连接时，写明用这个目录的 Agent 都会换成新钥匙。
  - 不带钥匙参数的 `setup`，地址与连接目录里现有的连接相同时沿用它的钥匙，只更新配置与 skill；要换回服务的密钥文件必须写 `--key-file`。
  - 取到钥匙后校验或安装没做完，再运行时用已有的钥匙接着做；钥匙被拒绝时下一次运行重新请求。

## 10. 两层配置：放出与自选（第三期，ADR 0082 修订）

### 10.1 放出（系统层）

- 系统层的每个模型多一个字段 `shared`，统一解析服务的 `[parsing]` 也多一个 `shared`，都是布尔，默认 `false`：

```toml
[models."openai/gpt-x"]
reasoning = "medium"
shared = true          # 提供给成员

[parsing]
connection_mode = "remote"
shared = true
```

- 只有 `shared = true` 的模型与解析服务对成员可见、可选。Provider 本身不放出；放出某个模型，成员用的是这个模型所在 Provider 的地址与密钥，但看不到密钥。
- 管理员自己的库照旧使用系统层的全部模型，不受 `shared` 影响。
- 浏览器与它的模型（`[browser]`）只在系统层，成员不选。

### 10.2 自选（账号层）

成员的账号层可以写这些，各项都可省略：

| 项                       | 普通配置（账号层 `config.toml`）                                                                                                  | 凭据（账号层 `credentials.toml`） |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 自己的模型               | `[providers.*]`、`[models.*]`                                                                                                     | `[providers.<名字>]`              |
| 默认模型与每类工作的选择 | `[defaults].model`；`[analyze].model`、`[proofread].model`、`[tags].model`、`[tags].consolidation_model`、`[tags].backfill_model` | —                                 |
| 自己的解析服务           | `[parsing]`                                                                                                                       | `[mineru]`                        |
| 解析服务的选择           | `[parsing].source = "shared"` 或 `"own"`（省略时：有自己的就是 `own`，否则 `shared`）                                             | —                                 |

- **引用放出的模型**写成 `shared:<provider>/<model>`，例如 `[analyze].model = "shared:openai/gpt-x"`；不带前缀的引用只指本人的模型。所以两边同名也不会混淆。
- 自己的服务必须是远程的：`[parsing].connection_mode` 只能是 `remote`（https、主机名、明确授权上传），`[providers.*].base_url` 只能是 https。主机名解析到内网地址的情形本期不拦，以后放开注册时补。
- 账号层出现上表以外的 section 或字段时，该库进程拒绝启动，返回 `account-configuration-invalid`。账号页写明原因，管理员库不受影响。
- 并发、数量、路径、来源、代理、浏览器等其余各项，只在系统层。

### 10.3 生效规则

库进程启动时把两层合成一份运行配置，交给现有的 Configuration owner 校验，校验规则不变。

- **默认模型**：系统层与账号层都可以写 `[defaults].model`。系统层没写时，取系统层的 `[analyze].model`，所以现有配置不用迁移。
- **每类模型工作**依次取第一个可用的：
  1. 本人对这类工作的指定；
  2. 本人的默认模型；
  3. 管理员对这类工作的指定；
  4. 管理员的默认模型；
  5. 都没有：这类工作不可用，需要它的步骤照现有的“缺少配置”处理。
  - 管理员自己的库只走第 1、2 步，用的是系统层。
  - “可用”指：`shared:` 引用要求那个模型仍是 `shared = true`；不带前缀的要求本人有这个模型；并且模型具备这类工作所需的能力（全文校订、浏览器要图像）。不可用的跳过。
  - 原来“未指定时用分析模型”的回退，由默认模型取代；分析只是普通的一类工作。
- 第 1、2 步的指定失效时（停止放出、本人删掉了模型、能力不够），不让库起不来：记下 `selection-unavailable`，往下一步走，设置页在这一行写明原因。
- **解析服务**：`source = "own"` 用本人的 `[parsing]` 与 `[mineru]`；`shared` 用系统层的，要求它 `shared = true`；不满足时解析不可用，设置页写明原因。
- 合成结果写入运行快照，每类工作一行，供额度判断（11.3）与设置页显示：

```json
{"assignments": [{"work": "default" | "analyze" | ..., "model": "shared:openai/gpt-x", "source": "shared" | "own", "via": "own-work" | "own-default" | "admin-work" | "admin-default" | "none", "problem": null | "selection-unavailable"}],
 "parsing": {"source": "shared" | "own" | null, "problem": null | "not-shared"}}
```

- 合成后，放出的模型在运行配置里换成一个只存在于这个进程里的内部名字，带系统层 Provider 的地址与密钥；成员的接口与日志里只出现 `shared:` 引用，不出现系统层的密钥与 Provider 配置。

### 10.4 编辑与生效

- 成员的写入只写自己库目录下的账号层文件。规则同系统层：0600、临时文件加改名、revision CAS、凭据不回显。其余配置写入照旧返回 `admin-only`。
- 读取：成员读到的“可选模型”= 放出的模型（只给名字、Provider 名、能力：图像、流式、推理强度；不给地址与密钥）+ 本人的模型（完整，凭据只显示是否已存）。
- 应用之前先做启动前校验：两层合成、Configuration owner 校验，以及本人选到的服务所需的凭据都在。不通过就不应用，库进程保持原来那一代：人发起的返回 400 `{code, reason}`，自动应用的把原因写进应用状态。
- 库进程起不来时，门户记下安全的原因码与说明，放进 `/api/account` 与 `/api/accounts` 的 `library.failure_code` / `failure_reason`，不含密钥。账号层无效时原因码为 `account-configuration-invalid`，缺凭据时为 `configuration-credential-missing`。
- 不经库进程的恢复，用于库因账号层起不来、网页进不去的时候：
  - 本人：POST `/api/account/services/reset`，`{category: "agents" | "parsing" | "all"}`。库进程不可用时，CSRF 用登录那一套（同源、`X-Workbench-Init: 1`、JSON）。
  - 管理员：POST `/api/accounts/<id>/reset-services`，同样的请求体，默认 `all`。
  - `agents` 删除本人的模型、Provider 凭据与全部工作选择；`parsing` 删除本人的 `[parsing]`、`[mineru]` 与 `source`。都不读内容，然后重开库，写审计 `account.service-reset`。
  - 库起不来时，打开工作台页面（GET `/`）的请求重定向到 `/auth?next=%2F&library=<原因码>`，由登录页说明原因并提供恢复；API 请求照旧 503。
- 管理员的写入写系统层，与现在相同；`shared` 开关也是系统层写入。管理员自己的库不使用账号层。
- 账号层改动后，由该库自己换代，只重启这一个库进程，时机与失败的处理同管理员库（[01 4.3.3](01-product-interface.md#433-web-守护与应用配置)）。系统层发布后，照 3.5 关闭其他库，重开时按 10.3 重新合成。
- 连接测试：成员能测试自己的服务；放出的服务由管理员测试，成员只看到管理员最近一次测试的结果（通过与否、时间），不能发起。

### 10.5 界面

见 [page-specs](../web/page-specs.md)“设置”。要点：

- 放出的与自己的在同一个列表里，来源标记区分；每类工作一行，从这个列表里选。
- 管理员是同一个页面，每个模型、解析服务多一个“提供给成员”开关。

## 11. 额度与总闸（第四期）

### 11.1 设置项

系统层 `config.toml` 的 `[accounts]` 增加以下项，都只在系统层：

```toml
[accounts]
data_root = "..."
# 每月默认额度；省略表示不限。0 表示不能用统一服务。
default_agents_quota = 20000000       # 折算 token
default_parsing_quota = 5000          # 页
# 统一服务的跨库总并发
model_concurrency = 16                # 同时进行的统一模型请求
parsing_concurrency = 2               # 同时进行的统一解析请求
browser_sessions = 2                  # 同时打开的浏览器会话

[accounts.model_weights]              # 折算系数，省略为 1
"openai/operator-selected-model" = 1.0
```

- 每人的额度覆盖默认值，存在账号库里（11.3），不写进配置文件。
- 默认额度与三项总并发，管理员也能在网页上改（ADR 0082 第 6 条）：写的是系统层 `[accounts]` 的这几项，走系统层配置发布；`model_weights` 仍只在配置文件里；`data_root` 见 12.3。
- 本机同时解析与建档的篇数，总量沿用 `ARCHIVE_LANE_CONCURRENCY`（第一道、第二道各 4），由所有库共享，不另设配置项。

### 11.2 总闸

- 门户持有一个资源协调器，管理以下名额池：

| 池                      | 总量                       | 谁申请                             |
| ----------------------- | -------------------------- | ---------------------------------- |
| `model`                 | `model_concurrency`        | 用系统层 Agents 服务的每次模型请求 |
| `parsing`               | `parsing_concurrency`      | 用系统层解析服务的每次解析请求     |
| `browser`               | `browser_sessions`         | 每个浏览器会话，从打开到关闭       |
| `lane1`、`lane2`        | `ARCHIVE_LANE_CONCURRENCY` | 每篇进入建档第一道、第二道         |
| `network:<AccessScope>` | ADR 0012 的规则            | 每次文献 Provider 与网页访问       |

- **申请与归还**：
  - 库进程通过 IPC 发 `acquire {pool, request_id}`，拿到 `lease_id` 后才开始；做完发 `release {lease_id}`。
  - 申请可以取消，例如任务被取消时。
  - 库进程退出时，门户收回它的全部名额。
- **分配**：同一个池里，有人在等时，按账号轮转：每次把空出来的名额给下一个在等的账号，同一账号内先来先得。一个人的大批量任务不能占满整个池。
- **网络池**：ADR 0012 的规则（速率、并发、退避）照旧由 adapter 声明，改由门户里唯一的协调器执行。库进程注入一个经 IPC 转发的协调器，接口不变（`application.ts` 的 `networkBudget` 注入点）。
- **用自己服务的调用**：Agents 或解析用账号层服务的，不进 `model` / `parsing` 池，只受库进程内原有的并发限制。
- 单库模式（测试与预览）没有门户，照旧用进程内的协调器与上限。
- 门户模式下，库进程对统一 Agents 与解析服务的 HTTP 传输，改用进程内单独的一份限额，不再与文献 Provider 共用进程内的网络协调器；统一服务的总量由 `model` / `parsing` 池控制，自配服务只受这份进程内限额。
- IPC：`resource-acquire {pool, request_id}` / `resource-release {lease_id}` / `resource-cancel {request_id}`，回 `resource-granted` / `resource-denied`；网络为 `network-acquire {request_id, scope, host, limits, timeout_ms?}` / `network-release` / `network-cancel` / `network-retry-after`，回 `network-granted` / `network-denied`。取消后迟到的授予，由库进程立即归还。
- 浏览器 Profile 仍是各库一份（第 2 节）。统一托管一套 Profile 留到以后（11.6）。

### 11.3 额度与账本

账号库升一个版本，只加不改：

```sql
CREATE TABLE account_quotas(
  account_id TEXT NOT NULL REFERENCES accounts(account_id),
  category TEXT NOT NULL CHECK(category IN ('agents','parsing')),
  monthly_limit INTEGER CHECK(monthly_limit IS NULL OR monthly_limit >= 0),  -- NULL 表示不限
  PRIMARY KEY(account_id, category)
) STRICT;
CREATE TABLE usage_monthly(
  account_id TEXT NOT NULL, month TEXT NOT NULL,       -- YYYY-MM（服务器本地时区）
  category TEXT NOT NULL, amount INTEGER NOT NULL,
  PRIMARY KEY(account_id, month, category)
) STRICT;
CREATE TABLE usage_entries(
  entry_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, at TEXT NOT NULL,
  category TEXT NOT NULL, amount INTEGER NOT NULL,
  job_id TEXT, literature_id TEXT, step TEXT,
  model_ref TEXT, input_tokens INTEGER, output_tokens INTEGER, pages INTEGER
) STRICT;
```

- 一个账号某一类的额度：有 `account_quotas` 行就用它，没有就用系统层的默认额度。
- **记账**：
  - 库进程在每一步结束时，按这一步实际用的统一服务，发 IPC `usage`：
    - Agents：每个 Model 的输入、输出 token；（混用时按这一步用的模型来源判断：只有 `shared:` 的模型计入）
    - 解析：页数。
  - 门户折算，并在一个事务里写 `usage_entries`、累加 `usage_monthly`。
  - Agents 的折算量为 `ceil((输入 + 输出) × 系数)`。
  - 用量来源与 `task_model_usage` 相同，不另行估算。
- **检查**：
  - 需要统一服务的一步开始前，库进程发 `quota-check {category}`；交互式划词翻译（`POST /api/translation`）未命中缓存且选用统一模型时同样在调用前复用同一 `agents` 额度检查，额度用完返回 429 `quota-exhausted`（系统配置不可读返回 503 `system-configuration-invalid`），命中缓存或选用自配模型不检查额度。
  - 已用量达到额度时，这一步不开始。已开始的一步照常做完，所以最多超出一步的量。
- **暂停与恢复**：
  - 额度用完时，这一篇停在这一步，任务按现有的暂停机制暂停，原因码 `quota-exhausted`，不判失败。
  - 能否不改 catalog schema 就记下这个原因，由实现核对。不能时先停下报告，不改 schema。
  - 管理员调高额度、清除额度，或到了下个月，门户发 IPC `quota-available {category}`，库进程分页遍历全部暂停任务并恢复因此暂停的任务（不限前 1,000 个）。
  - 库进程没打开时，下次打开会在恢复任务时重新检查。
- **暂停的记法（不改 catalog schema）**：沿用现有的暂停（任务 `paused`），这次尝试的 `failure_code` 为 `quota-exhausted`，并写一条 `attempt-paused-for-assistance` 事件，载荷带 `failure.code` 与 `category`。任务读取与恢复通过按序号倒序的有界查询读取最近一条暂停/控制事件投影 `pause_reason` 与 `pause_category`，不受 100,000 条历史事件预算影响；单项读取失败时列表按原因未知降级、恢复跳过该项而不中断其余任务。已开始的并行步骤照常做完。
- 因 `quota-exhausted` 暂停的篇在进度里算未处理，不算失败；任务读取的 `failures` 里也不列这次暂停。解析服务连不上时用同样的记法，原因码 `parser-unavailable`（[04 的 9.11](04-document-evidence.md#911-初稿的译文)）。
- 每一类的用量带 `limit_source`：`account`（单独设的）或 `default`（用默认值）。
- `limit` 为 0 时，`exhausted` 为 true、`warning` 为 false。`/api/account/usage` 不需要库进程打开。
- **提示**：
  - 某一类用到 80% 时，`GET /api/account/usage` 带 `warning: true`；
  - 用完时带 `exhausted: true`。

### 11.4 路由

| 路由                            | 谁能用   | 内容                                                                                                                              |
| ------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| GET `/api/account/usage`        | 已登录者 | 本月：`{month, categories: [{category, used, limit, warning, exhausted}]}`，`limit` 为 null 表示不限；另带 `services`（10.2）     |
| GET `/api/accounts`             | 管理员   | 在原字段上加 `usage`（同上，每类本月的已用与额度）                                                                                |
| POST `/api/accounts/<id>/quota` | 管理员   | `{agents?: number \| null, parsing?: number \| null, reset?: ["agents" \| "parsing"]}`。`null` 表示不限；`reset` 表示回到默认额度 |

- 改额度写审计。
- CSRF 同 4.3。

### 11.5 界面

- 设置 → 账号，每个人有“本月用量”一块，两行：Agents、文件解析。每行写已用、额度（或“不限”）、进度条；某一类用的是自己的服务时写“使用你自己的服务，不计额度”。
- 管理员的账号管理表加一列“本月用量”，并在行内操作里加“额度”：可以设两类的额度，或恢复默认。
- 任务页：某任务因额度暂停时，状态写“额度已用完”，并说明“管理员调高额度或下月初会自动继续”。
- 用到 80% 时，任务页顶部一行提示“本月 Agents 额度已用 80%”（或文件解析），每类每月只提示到用户关掉为止。
- 页面规格见 [page-specs](../web/page-specs.md)。

### 11.6 以后（尚未排期）

- 浏览器由门户统一托管一套 Profile 与会话。
- 管理员页面的库篇数、磁盘占用与数据根设置已移到第 12 节（第五期）。

## 12. 管理员看库（第五期）

管理员在“成员”里看到每个库有多大、用了多少，并能在网页上改新库放在哪里。只读库的规模，不读库的内容（第 6 节）。不改 catalog schema，也不改账号库的表。

### 12.1 篇数与磁盘占用

- **篇数**：库进程自己报，和文献库页显示的总数是同一个数，不另建计数或索引。
  - 库进程就绪时、每次入库批次或回收站操作结束时，经 IPC `library-stats {literatures}` 告诉门户。
- **磁盘占用**：门户在后台统计库目录（管理员的库是 `config.toml [paths]` 里的 catalog、旁边的 `agent-frames` 与文件根）里文件的实际占用（按块计，硬链接只算一次，不跟符号链接）。
  - 同一个库至少隔 6 小时才重新统计一次；同一时间只统计一个库；统计时让出事件循环，不阻塞请求。
  - 管理员可以对一个库点“重新统计”，仍受“同一时间一个”的限制。
- **记在哪里**：门户把这两项和各自的时间写进 `~/.sciretriever/accounts-library-stats.json`（0600，原子替换），以账号 id 为键：`{literatures, literatures_at, disk_bytes, disk_at}`。这是可以重算的缓存，丢了就重新统计；库没开过、还没报过篇数时为 null。
- **数据根的剩余空间**：门户读数据根所在文件系统的总量与可用量（statfs），每次请求时读。

### 12.2 历月用量

- 从 `usage_monthly` 读，不另行汇总。
- 最多读 12 个月，从本月往前；没有用量的月份照样列出，用量为 0。

### 12.3 数据根

- 管理员可以在网页上改 `[accounts] data_root`，写系统层配置，走系统层配置发布（10.4）。
- 只影响以后新建的库：每个已有账号的库目录记在 `accounts.library_home`，不搬、不改。
- 保存前检查：
  - 绝对路径；
  - 已存在的目录，或者它的上一级存在且可写（这时新建为 0700）；
  - 本机磁盘白名单（第 2 节）；
  - 当前用户可写。
- 不通过时不保存，返回原因码：`accounts-data-root-not-absolute`、`accounts-data-root-not-writable`、`accounts-data-root-unsupported`。
- 改了写审计。

### 12.4 路由

| 路由                                   | 谁能用 | 内容                                                                                        |
| -------------------------------------- | ------ | ------------------------------------------------------------------------------------------- |
| GET `/api/accounts`                    | 管理员 | 每个账号另带 `library_stats: {literatures, literatures_at, disk_bytes, disk_at, measuring}` |
| GET `/api/accounts/<id>/usage-history` | 管理员 | `{months: [{month, agents, parsing}]}`，最近的在前，最多 12 个月                            |
| POST `/api/accounts/<id>/measure-disk` | 管理员 | 排队重新统计这个库的磁盘占用；已在统计或排队时照样返回成功                                  |
| GET `/api/accounts/data-root`          | 管理员 | `{path, total_bytes, free_bytes, supported}`                                                |
| POST `/api/accounts/data-root`         | 管理员 | `{path}`，检查见 12.3                                                                       |

- CSRF 同 4.3。
- 这些路由不经库进程，库进程没开时也能用。
