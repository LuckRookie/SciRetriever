# 工作台服务端适配

提供默认对外监听、Web 统一登录与 Web 密钥机器接入（`/mcp` 与 `/api/v1/intake/*`）的 HTTP、页面资产、Browser 会话观看与控制，以及统一任务、文献阅读、配置和维护操作的传输边界。页面交互代码在 Web 前端源码，生产接线在 [bootstrap/workbench.ts](../bootstrap/workbench.ts)。

## 内容入口

- [access.ts](access.ts)：单用户 IP 直连的地址准入、scrypt 密码验证、有界临时登录与撤销，以及与门户共用的限流、地址校验和身份头编解码工具；不持久化或拥有文献事实。
- [account-store.ts](account-store.ts)：门户主控的 `<home>/.sciretriever/accounts.sqlite`（WAL、0600、版本化 STRICT 表，含 `agent_keys` v2 与 `account_quotas`/`usage_monthly`/`usage_entries` v3 增补）、单事务管理员迁移、账号管理（建号、停启用、改名、改身份、删除、重置密码、额度与历月用量读取、审计读取）、Agent 钥匙增删查、预编译会话读写，以及 CLI `--account` 维护入口的只追加 `maintenance-enter` 审计写入。
- [account-lifecycle.ts](account-lifecycle.ts)：账号改名（`/api/account/profile`、`/api/accounts/:id/profile`）、改身份（`/api/accounts/:id/role`）与删除（`/api/accounts/:id/delete`）的 SQLite 事务与门户路由处理，以及 `AccountStore` 共用的 `BEGIN IMMEDIATE` 事务包装。
- [account-keys.ts](account-keys.ts)：Agent 钥匙的档位列升级（`agent-key-tier`，不升版本号）、改档事务与审计，以及 `/api/account/keys*` 的列出、新建、改档与吊销。
- [key-tier.ts](key-tier.ts)：每个入库操作要的钥匙档位（漏一个编译不过），`/pages/save` 带后续时的档位，以及 403 `agent-key-tier` 回答；路由由 `machine-http.ts` 统一核对，接受钥匙而没声明档位的路由使启动失败。
- [extension-connect.ts](extension-connect.ts)：在网页上允许浏览器扩展与 Agent 连接（`POST /api/extension/grant`、`POST /api/agent/grant` 与两者共用的免认证限流 `POST /api/v1/intake/connect/claim`）的内存一次性暂存、多账号建钥匙与审计、单库交出原 Web 密钥，两者的不同只在各自的 `GrantKind` 里，以及 `/api/v1/intake/account` 的扩展版本比较；所带扩展的版本读自构建写在安装包旁的 `browser-extension.version.json`，从源码运行时读扩展的清单。
- [data-root-fs.ts](data-root-fs.ts)：检查成员库 `[accounts] data_root` 所在挂载点是否为白名单本机磁盘文件系统，提供 `statfs` 总量与可用量读取以及保存前的绝对路径/父目录可写/0700 创建校验（返回 `accounts-data-root-not-absolute`、`accounts-data-root-not-writable` 或 `accounts-data-root-unsupported`）。
- [library-stats.ts](library-stats.ts)：门户侧的各库篇数与磁盘占用缓存（`<home>/.sciretriever/accounts-library-stats.json`，0600 原子替换，丢失或损坏自动恢复）与后台磁盘统计器（按 `st_blocks * 512` 计、硬链接去重、不跟符号链接、分批 `setImmediate` 让出事件循环、单库 6 小时自动最小间隔、全局单库串行队列）。
- [portal-http.ts](portal-http.ts)：门户 HTTP/WS 入口，处理用户名密码登录、必须改密码、账号与会话管理路由（含 `/api/accounts/*`、`/api/accounts/:id/usage-history`、`/api/accounts/:id/measure-disk`、`/api/accounts/data-root`、`/api/account/keys*`、`/api/account/audit`、不经库进程的 `/api/account/services/reset` 与管理员 `/api/accounts/:id/reset-services`）、管理员原 Web 密钥与 `sra_` Agent 钥匙 Bearer 核对、容量 503 提示与身份转发分发。
- [portal-proxy.ts](portal-proxy.ts)：门户到库进程私有 Unix socket 的 HTTP/SSE 双向流式转发、WebSocket 升级直通、身份头清洗注入，以及会话撤销、钥匙吊销与账号停用时的活动连接断开联动。
- [portal-library-forward.ts](portal-library-forward.ts)：门户 HTTP 与 WebSocket 转发到库进程的解析错误处理（含 `library-restarting` 与 `Retry-After`）及连接前失败的一次重解析重试。连上后、还没收到响应头就断开，只对 `GET`/`HEAD`/`OPTIONS` 自动重试；这几种方法下的接口不能有副作用。
- [writing-forward.ts](writing-forward.ts)：门户把 `/api/writing/*` 转给写作进程：改数据的请求核对同源 `Origin`，附上显示名，写作进程刚退出时再连一次，起不来返回 503 `writing-unavailable`。`accounts/` 下的两条（停用账号的稿件）只有管理员能问，账号停没停用、转给的人在不在用都在这里核对，转交成功后记一行审计。`agent/` 对网页一律 404；`askWritingForAgent` 替一个账号的 Agent 问写作进程一次，只问 `agent/` 下的，账号须在用。
- [portal-resources.ts](portal-resources.ts)：门户资源总闸协调器，统一管理 `model`、`parsing`、`browser`、`lane1`、`lane2` 跨库名额池（同池内按账号轮转、同账号内先来先得）与唯一的 `NetworkBudgetCoordinator`（`network:<AccessScope>`），并在库进程断开或退出时自动收回其全部名额与等待项。
- [socket-path.ts](socket-path.ts)：解析账号库进程私有 Unix socket 路径；默认使用 `<home>/.sciretriever/run/<account_id>.sock`，超过 100 字节时切换到 `$XDG_RUNTIME_DIR/sciretriever/` 或 `/tmp/sciretriever-<uid>/`，严格校验目录归属、非符号链接与 `0700` 权限，必要时采用短 hash 文件名。
- [web-key.ts](web-key.ts)：管理 `<home>/.sciretriever/web-key`（0600 原子写入）；设了 `SCIRETRIEVER_WEB_PASSWORD` 时以它为准并覆盖，未设时沿用已有文件或首次生成 256 位 Base64url 随机密钥，拒绝符号链接、非普通单硬链接文件、空或非法内容，权限过宽时收紧并记日志。
- [machine-client.ts](machine-client.ts)：CLI/MCP 到显式 IPv4 runtime 的受控适配；所有连接采用同一登录边界，内部持有客户端授权材料，复用会话/epoch 和任务 owner。
- [http.ts](http.ts)：工作台认证、任务与配置接口，以及正式工作台和独立阅读入口共享的查询/维护路由。
- [client-grants.ts](client-grants.ts)：网页与 CLI/MCP 连接的登记，以及 16 个名额用完时让出哪一个。
- [production-session.ts](production-session.ts)：正式 Browser 会话投影与人工协作；无初始文章时 `article_id` 为 `null`，选择和执行真实文章操作时仍验证 Literature ID。
- [session.ts](session.ts)：单个文章页面的观看、接管、交还、指导与动作边界；操作的人断开后何时继续在 [controller-return.ts](controller-return.ts)。
- [assets.ts](assets.ts)：随 server 发布的 Web 静态资源清单。
- [content-disposition.ts](content-disposition.ts)：下载时的文件名响应头，附件与写作共用。
- [attachment-bytes.ts](attachment-bytes.ts)：`GET /api/v1/query/attachment-bytes/:attachment_id/:asset_sha256` 的安全响应头（PDF 内联与单段 Range、位图 `nosniff`+CSP、HTML 快照 `sandbox` CSP、其余含 SVG/XML 一律 `attachment` 下载）与完整性校验流式送出。
- [browser-frame-bytes.ts](browser-frame-bytes.ts)：`GET /api/v1/query/browser-frames/:session_id/:frame`，一步的截图；认不出、别的库的与已清理的同样回 404。
- [conditional-bytes.ts](conditional-bytes.ts)：附件、材料与截图字节读取共用的 HTTP `If-None-Match` 弱比较与单区间 `Range` 解析助手。
- [attachment-http.ts](attachment-http.ts)：`POST /api/v1/intake/literatures/:literature_id/attachments` 的原始字节直传路由（接受网页登录与 Bearer Web 密钥，不建入库批次）与附件/笔记错误码 HTTP 状态映射。
- [synthetic-fixture.ts](synthetic-fixture.ts)：离线合成预览数据与站点。

## 正式工作台接口

正式工作台与独立查询入口对资源清单中 `/assets/` 下带八位内容 hash 的 JS、CSS、WOFF/WOFF2 成功响应使用 `Cache-Control: private, max-age=31536000, immutable`。登录页另外通过 `auth-fonts.json` 登记同源 `/auth-fonts/` 下带八位内容 hash 的 WOFF2，允许未登录 GET 访问并采用相同缓存策略；清单以外的字体、工作台资源及业务数据不因此公开。HTML、登录 JS/CSS、API、阅读材料、不带 hash 的资源和拒绝响应均保持 `no-store`；CSP 保持不变。

正式主页面使用 `live.html` / `workspace.css` 和库中心 UI bundle；静态入口允许经校验的 `view`、`reader`、查询条件和固定产物/任务参数。Browser 的 `GET /api/view` 直接返回 WorkbenchView，命令回执仍以 `view` 字段封装。

正式工作台绑定启动配置选中的同一组 catalog 与资产根目录。所有业务调用复用 Application、Entry 或只读 QueryApplication，不在 HTTP 内另建业务库或任务事实。

`GET /api/v1/query/material-bytes/:literature_id/:asset_id/:asset_sha256` 读取固定 PDF。正式工作台使用登录和工作台 Cookie、同源及当前登录会话的 `X-Sciretriever-Client-Id`，带查询参数返回 `invalid-query`，带 Bearer 返回 403 `bearer-not-allowed`。单段返回 206，多段使用整份 200。成功响应以 SHA-256 为 ETag 支持浏览器私有长期缓存，整份流在全文校验结束后交付最后一块。HTTP 选择与头部见 [material-bytes.ts](material-bytes.ts)。

`POST /api/v1/query/folders-export` 接受协议版本 1 和空 request，在单个只读快照中流式输出 `sciretriever-folders` JSON 附件，成员嵌在各自文件夹下；按 HTTP 背压逐批读取书目，连接中断后释放快照。`POST /api/v1/query/filters` 的 `export` 一次返回 `sciretriever-filters`。两者走现有 Web 登录、client/Origin/CSRF 校验；外部 Agent 通过凭 Web 密钥认证的 HTTP MCP 对应查询工具读取。

`POST /api/v1/maintenance/library-collect` 走现有维护授权。协议版本 1 的 `request` 为 `{selector}`，`result` 为 `{target_count, newly_collected}`。`POST /api/v1/maintenance/library-uncollect` 授权与请求相同，`result` 为 `{target_count, removed, folder_members_removed}`；库还在回填时返回 409 `library-collection-pending`。`POST /api/v1/maintenance/library-trash` 同样走维护授权，`request` 为 `{operation, selector}`；`POST /api/v1/query/library-trash` 接受 `{operation: list|count, request}`。`POST /api/v1/query/search` 给文献池里的文献附上 `discovery_origin`。

| 路径                                            | 当前用途                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/workspace`                            | 实际启动绑定、schema、配置 revision 与已组装能力；配置保存后不自动切换正在使用的库。                                                                                                                                                                                                                                                                                                                             |
| `GET /api/tasks`、`GET /api/tasks/:id`          | 最近任务、目标、结果、失败、人工介入、预算和活动。列表按创建时间新到旧截取，`ended` 组按已保存的结束时间排序（历史缺值时回退创建时间），以 `cursor` / `next_cursor` 翻阅历史；`status_group=active/attention/ended` 在 SQL 截取前筛选现有状态，避免旧活动任务被新完成任务挤出首页。详情活动保留最近 1000 项并用 `events_truncated` 标记省略的早期记录。                                                          |
| `POST /api/tasks`                               | 提交 PDF 获取范围与可选策略，或已有 `ProcessingTaskRequest`；只提交，不自动运行。                                                                                                                                                                                                                                                                                                                                |
| `POST /api/tasks/:id/start`                     | 明确启动或排队，返回 202；执行归同一 ProcessingTaskService。                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/tasks/:id/pause/cancel/resume/retry` | 路径最后一级选一个动作；恢复与重试会明确重新启动，取消不删除已提交材料。                                                                                                                                                                                                                                                                                                                                         |
| `/api/v1/query/*`                               | 文献、文档、证据、知识、综合与检索上下文的既有只读合同。                                                                                                                                                                                                                                                                                                                                                         |
| `/api/v1/maintenance/*`                         | 手动 PDF、解析、知识分析、综合、索引与提取交付的既有维护合同。新 UI 的长时间加工优先提交 durable task。                                                                                                                                                                                                                                                                                                          |
| `POST /api/discovery`                           | 显式主题发现或引用扩展；`kind: "citation"` 接受 1–1,000 个 `seed_literature_ids`（或单篇 `seed_literature_id`）及 `direction: "references" \| "cited-by" \| "both"`，保存并在服务进程内启动元数据任务，立即返回 `{job_id}`，进度与来源汇总经任务读取。                                                                                                                                                           |
| `POST /api/import`                              | 显式导入 BibTeX、BibLaTeX、RIS 或 CSL JSON 文本；委托入库批次，保留原请求和结果。                                                                                                                                                                                                                                                                                                                                |
| `POST /api/library/add-from-reference`          | 从已解析参考文献同步入库单篇（`{literature_id, reference_id, doi?}`），走既有 Web 登录、client_id、同源 Origin 与 CSRF，经 `archiveOperation("add-from-reference")` 执行；优先用已解析 DOI，缺省时用合法请求 `doi`；不合法 `doi` 返回 400 `invalid-command`，无 DOI 返回 422 `reference-without-doi`，文献或归属不符返回 404 `reference-not-found`，成功返回 `{result:{outcome,literature_id,batch_id,title}}`。 |
| `/api/configuration/*`                          | 配置、凭据状态、显式保存与 probe；连接测试仅由用户明确操作触发。                                                                                                                                                                                                                                                                                                                                                 |

工作台先通过同源 `POST /api/clients` 取得 tab grant，后续请求携带 `client_id`；POST 同时携带 `x-workbench-csrf`。所有连接先经 `/auth/login` 取得 HttpOnly 会话（自最后一次使用起 30 天滑动有效，上限 64 个，令牌摘要、随机公开编号、浏览器与系统简写及加盐 `scrypt` 密钥指纹以 `0600` 原子写入 `<home>/.sciretriever/web-sessions.json`，最近使用时间最多每小时写盘一次；换固定密码、删掉 `web-key` 重新生成密钥或文件损坏时全部作废，重启本身沿用 `web-key` 不作废，不阻断启动），tab grant 绑定该会话；不提供本机免登录。Host 接受 IPv4 字面地址或 localhost，Origin 按当前 Host 校验，无需公开 origin 配置；对满足 `GET`/`HEAD`、`Sec-Fetch-Mode: navigate`、`Sec-Fetch-Dest: document` 且不带 `Authorization` 的跨站页面打开请求（`/` 与 `/auth`，库进程内仅 `/`）放行页面外壳，API、`/auth/*`、事件流、WebSocket、写路由与 Bearer 路由仍要求同源且不放宽 Host 检查。Host、Origin、cookie 与 grant 在调用共享路由前验证；共享 query handler 继承已验证的请求 origin，不再次要求 loopback。`/auth/status` 固定声明需要认证，并显示是否已登录；`/auth/logout` 撤销当前登录及其 tab grants；`GET /api/auth/sessions`、`POST /api/auth/sessions/revoke` 与 `POST /api/auth/sessions/revoke-all` 仅接受网页登录（带既有 CSRF 与同源校验，Bearer 返回 403 `bearer-not-allowed`），分别列出已登录浏览器、逐个退出或全部退出。正式工作台的 `/api/v1/maintenance/session` 返回同一 tab 的 CSRF；独立阅读/维护 HTTP 入口继续使用自己的原有本机安全边界。

Browser 指导、接管/交还和人工动作继续经过当前文章的控制 epoch。有效事件由 Browser owner 记录到该文章的临时 Agent 历史；切换前台所选文章不改变后台会话归属，也不授予旧工具调用新的动作资格。工作台不展示或持久化模型的私有续接数据。

HTTP 关闭先取消并排空正在处理的请求；生产组装随后停止 durable runtime 与 Browser owner，再释放数据库资源。关闭浏览器标签不等于关闭 server，也不承诺进程退出后继续执行。重启读取持久任务与已提交事实，不恢复外部 Browser 页面或自动重新执行旧任务。

[上级目录](../README.md)

机器连接使用现有 HTTP 授权边界，`POST /api/clients/disconnect` 需要当前 Cookie、client_id 与 CSRF，显式撤销连接；仍控制页面时按既有 detach/pause 政策处理。该客户端的事件流随撤销结束。客户端达到 16 个上限时，新的注册先占用已经不在的客户端的名额：打开过事件流而现在没有的网页，或从未打开事件流且 60 秒没有请求的客户端（CLI 与 MCP 每 30 秒请求一次），其中最久没有请求的一个被撤销；它若仍在，下一次请求得到 `401 / client-required` 后重新注册。16 个都在使用时注册返回 `429 / viewer-limit`，不代表工作台关闭；只有实际关闭才返回 `409 / session-closed`。意外断开仍保留原有的 grant 过期回收与事件流重连行为。

会话摘要带获取 operation、冻结标题、排队/结束时间与结束结果；所选会话的 `actions` 保留最近 100 条动作。生产与合成会话复用 Browser 的内存投影，点击坐标绑定执行时画面，不把输入内容或 URL 查询参数送入动作记录。

正式会话的结束状态按文章 owner 的 outcome 投影；清理使用的 abort 不覆盖已发布或失败结果，只有明确取消才显示 cancelled。

`source-presentation.ts` 只处理公开错误投影：平台错误显示 error，稳定原因码只进技术详情；Agent 停止说明与内部发布/取消事实不改写。任务与 task-run 返回 source_results，来源统计经 `/api/v1/query/source-statistics` 只读聚合。

实时观看由 `screencast-relay.ts` 管理认证 WebSocket、二进制帧与有限背压，`screencast-port.ts` 定义进程内会话端口；`session.ts` 拥有控制权与活动页重绑定。`synthetic-screencast.ts` 提供明确注入的离线合成源，不是生产截图回退。

`machine-http.ts` 在 Web 会话之前分流 `/mcp` 与带 `Authorization` 的机器接入请求：非 `/mcp`、非带 Bearer 的 `/api/v1/intake/*` 路径直接返回 403 `bearer-not-allowed`（不核对密钥也不消耗登录失败计数）；允许的路径统一经 `access.ts` 核对 Web 密钥（不对返回 401 `login-failed`，锁定返回 429 `login-rate-limited`，URL 含认证材料返回 400 `credential-in-url`），不回退也不签发 Web Cookie。凭 Web 密钥与通过原 client/同源准入的登录 Web 用户共用安装后的 agent-access 只读下载，缺失或不合格返回 503 `artifact-unavailable`；不在认证层生成 skill 内容。`http.ts` 另在机器分流与 Web 会话之前仅放行 `GET /agent/install.md` 与 `GET /agent/connection.py`（复用 `machine-http.ts` 对 `agent-access/` 产物的同套普通文件、单硬链接、非符号链接、1 MiB 上限与读取中变化检查），免认证、不计入登录失败计数，前者以 `text/markdown; charset=utf-8` 非附件直接返回，后者以 `text/x-python; charset=utf-8` 作为附件 `connection.py` 交付，产物缺失或不合格时返回 503 `artifact-unavailable`，其他方法返回 405。界面地址的 `setting` 白名单以 `agents` 取代 `devices`。业务接口登记在源码树内的 `bootstrap/machine-routes.ts`。`/mcp` 由相邻的 `mcp/http.ts` 处理 GET/POST/DELETE；工作台关闭先释放该 registry 的协议连接。

`POST /api/v1/query/document-draft-differences` 返回固定初稿片段中已保存差异的有界 JSON UTF-8 分片，经原 Web 登录、Cookie、client、Origin 与 CSRF 准入后读取。这条查询路径不登记于机器路由表，带 Bearer 访问返回 403 `bearer-not-allowed`。文档与证据的 JSON 读取结果按固定版本给出 text_level，初稿 describe 另带 draft_summary。

[import-http.ts](import-http.ts) 提供 `/api/v1/intake/` 下的接口说明、批次、预览/确认、文件清单/流式上传与报告。凭 Web 密钥与登录 Web 共用处理函数，均可查看和续做全部批次（含历史 `device:<id>` 批次）；Web 密钥新批次 `initiated_by` 与审计身份为 `web-key`，撤回/恢复五条路由仅限网页登录（带 Bearer 返回 403 `bearer-not-allowed`）。确认只固定 running 并返回进度，接纳在后台继续。data 为 8 MiB，其余批次 JSON 为 64 KiB。

`POST /api/v1/query/intake-batches` 的 `list-summary` 操作为工作台提供批次摘要页，使用现有版本 1 查询封套和 `list` 游标。每项是省去 `full_text` 与 `estimates` 的 `IntakeBatch`。`list` 和 `get` 继续返回完整字段。

[shared-view.ts](shared-view.ts) 负责工作台与 HTTP 版 MCP 之间的共同视野：内存保存最多 16 份打开页面的实时视野（3 分钟无心跳淘汰、按 `interacted_at` 计算唯一 `current`、`browser` 由登录会话填入并去掉地址里的 `client_id` 参数）与最近 10 项“给你看”（24 小时过期、建立时核对目标存在、resolve 幂等），并将开关与最近一次被 Agent 读取记录以 `0600` 原子写入 `<home>/.sciretriever/web-shared-view.json`（默认开，损坏时记告警按开处理，读取写盘节流为每分钟一次，关掉时立即清空视野表）。网页路由为 `POST /api/shared-view`、`POST /api/shared-view/close`、`GET/POST /api/shared-view/settings`、`GET /api/shared-view/shows` 与 `POST /api/shared-view/shows/resolve`，仅接受网页登录并带既有 CSRF 与同源校验，带 `Authorization` 返回 403 `bearer-not-allowed`。

`POST /api/v1/intake/literatures/:literature_id/pdf` 接受登录 Web 与 Bearer Web 密钥。正文为 PDF/八位字节流，文件名头 X-Sciretriever-File-Name 是百分号编码 UTF-8 的 basename；回应 result 包含 batch_id 和 file。它复用同一流式文件通道与按本地入口或 `supplement:web-key` 的每日开放批次，没有 16 MiB 限制。原维护 PDF 地址保留 receipt 响应，生产组装同样传入流式接纳方法。

`POST /api/v1/intake/folders` 通过 Bearer Web 密钥或原网页登录准入后只读调用文件夹服务的 list，返回完整文件夹树。批次、报告含按论文的 full_text；批次 estimates 对应按批次筛选创建获取 PDF/解析任务的预估。既有 `/api/tasks` 接受 acquire-pdf 与 parse-documents 两种范围任务，创建不启动执行。

[task-http.ts](task-http.ts) 是 `/api/tasks` 与 `/api/task-attention` 的路由，`http.ts` 完成登录与同源检查后交给它。

[capture-http.ts](capture-http.ts) 登记 `/api/v1/intake/pages/preview|save`。保存暂收扩展已解读的书目字段，有标题即可入库；所有扩展每天共用一个 `web-key` 开放批次，重放幂等以 `web-key` 为单位，文件经相同的 batches 文件通道交付。单篇收藏只接受 Bearer Web 密钥，网页登录调用返回 403 `intake-key-required`。扩展、Agent 指南与 skill 下载由 `machine-http.ts` 的显式 intake GET 路由读取固定构建产物，允许登录 Web 与 Web 密钥。

正文时限由 http.ts 统一接收守卫管理：数据分段、批次文件字节、补 PDF、MCP 与原维护 PDF 输入使用 60 秒空闲时限，其他正文为 5 秒总时限，头部为 5 秒。提前响应后的未收完正文最多再排空 5 秒，持续发送不续期；及时收完仍可复用 socket。
