# MCP 入口适配

把项目公开能力提供为 MCP stdio 与同一工作台地址上的 Streamable HTTP；两种传输共用工具定义、验证和 Application/Entry 处理。

## 内容入口

- [server.ts](server.ts)：共用 MCP 服务、工具调用与对象生命周期；HTTP 连接借用 Web owner、每次调用按它自己那把钥匙的档位核对，固定审计身份 `mcp:web-key`，`tools/list` 只列出核心工具（`HTTP_CORE_TOOL_NAMES`）与 `more_tools`、`call_readonly_tool`、`call_write_tool`、`call_tool`（`call_write_tool` 的别名）；其余工具按 `HTTP_ON_DEMAND_TOPICS` 的 9 个类别按需取用（`more_tools` 支持 `{}`、`{topic}` 与单工具完整定义 `{tool}`），服务端按“工具 + 具体操作”的访问分类表校验（`call_readonly_tool` 只放行只读，`call_write_tool`/`call_tool` 放行已登记的写入/联网/加工及只读按需工具），复用与直接调用相同的校验、执行、错误、审计与操作记录路径，关闭连接不关闭共享 owner；stdio 照旧列出全部工具且不提供 `more_tools`/`call_*_tool`。`discover_metadata`、`discover_citations` 与 `lookup_metadata` 准入后保存并在服务进程启动元数据任务，立即返回。
- [access-classification.ts](access-classification.ts)：MCP 工具 + 具体操作的访问分类表（`MCP_TOOL_ACCESS_TABLE`、`classifyMcpToolCall`、`assertMcpAccessTableComplete`），每项直接写档位（`read` / `organize-intake` / `network-process`），供钥匙分档检查（`server.ts` 的 `invokeTool`，所有调用的唯一入口）与 `call_readonly_tool` 共用，启动时校验与已声明工具集合一致。
- [key-tier.ts](key-tier.ts)：钥匙档位在 MCP 里的三件事：把请求的钥匙（档位与名字）随 SDK 的 `authInfo` 交给它带来的调用，连接时的说明，档位不够时的回答（文字工具一句话，其他工具 `failure`）。
- [public-configuration.ts](public-configuration.ts)：`configuration_read` 专用的公开配置快照投影（`readMcpPublicConfigurationSnapshot`），多账号复用 `LayeredConfigurationOwner.readPublicSnapshot()`、单库读取后再经字段白名单裁剪，不输出凭据、密钥、私有服务/代理地址或服务器路径。
- [discovery-args.ts](discovery-args.ts)：`discover_metadata` 与 `discover_citations` 的工具参数映射与默认值补齐（含 `discover_citations` 默认 `result_limit = 200`）。
- [intake-withdrawal.ts](intake-withdrawal.ts)：`intake_batch_withdrawal_preview`（只读，复用 `ImportSessionReadService.withdrawalPreview` 并签发当前会话内 10 分钟有效的 `preview_token`）、`intake_batch_withdraw`（需 `--maintenance`/HTTP 写入授权，校验并单次消费 `preview_token` 及最新预估摘要一致后经 `ImportSessionService.withdraw` 撤回）与 `intake_batch_restore`（需写入授权，经 `ImportSessionService.restore` 整批恢复），写操作均写入 `operation_records`。
- [image-content.ts](image-content.ts)：`proofread_page` 与 `document_inspect`（`operation: "resource"`）共用的 MCP 图片内容返回与缩放（`content` 返回文本说明与 `{type:"image", mimeType, data}`，`structuredContent` 只放 `ImageDescription`）；超过 2 MiB 时经 `@napi-rs/canvas` 缩至长边 `<= 2000` 像素（含透明通道编码为 PNG，否则 JPEG 质量 85），仍超限时以 `image-too-large` 报错且省略图片块。
- [read/](read/README.md)：`read` 工具：一篇文献从手上最好的材料读，没解析过的直接读 PDF 自带的文字和页面图像；返回给模型读的文字，自己校验参数并说明错误。`server.ts` 只登记和转交。
- [find/](find/README.md)：`find` 工具：找文献，说明每篇能读到什么、为什么命中。
- [quote/](quote/README.md)：`check_quote` 工具：核对一句引文是不是原话、出自哪里。
- [look/](look/README.md)：`look` 与 `show` 工具：使用者打开着的网页在看什么，和放一处给他看。
- [annotate/](annotate/README.md)：`annotate` 工具：划线、写笔记，改、去掉、放回；只有 PDF 的也能划。
- [manuscript/](manuscript/README.md)：`manuscript` 与 `suggest` 工具：读使用者的稿件、在上面写批注；只在有写作的服务里列出。
- [add.ts](add.ts)：`add` 工具：把几行标识、标题或一个书目文件交给入库批次，等几秒，再用 `jobs/` 的说法给出结果。
- [jobs/](jobs/README.md)：`jobs` 工具：入库批次与后台任务合成一种“任务”，看结果，暂停、继续、重做、取消。
- [folders.ts](folders.ts)：`folders` 工具：列出、新建、改名、移动、删除文件夹；写操作经 `executeMaintenance`，与 `folders_manage` 同一条路。
- [organize.ts](organize.ts)：`organize` 工具：先把文献、文件夹、标签和书目全部核对，排成一串改动，再逐项经 `executeMaintenance` 写；只因某一篇而整批被拒时改为逐篇，说明哪几篇没成。
- [export.ts](export.ts)：`export` 工具：书目按次给出，`more` 只记位置和范围的校验码。
- [work/](work/README.md)：`get`、`discover`、`process` 工具：取 PDF、解析、翻译，到外面找，运行算子。
- [papers.ts](papers.ts)：一批 id 和 DOI 认成文献，一次读完，写错的全部说出来；一个文件夹里的文献。
- [agent-tools.ts](agent-tools.ts)：上面几个工具的登记表；`tools.ts` 取定义，`server.ts` 按名字转交。
- [agent-arguments.ts](agent-arguments.ts)：这些工具共用的参数检查；`ReadProblem` 的文字就是给 Agent 的说明。
- [agent-tool.ts](agent-tool.ts)：`read` 以外几个工具共用的返回拼法、错误说明、截短与署名行，以及服务交给工具的写入口、打开着的网页和去写作进程的路（`AgentHost`）。
- [place.ts](place.ts)：位置串的生成、解析与核对（材料种类、页、UTF-8 范围、文字校验值前 8 位），无状态；查找、核对引文、批注与指给使用者看都用它。
- [http.ts](http.ts)：Web 密钥认证后的 HTTP 协议会话与关闭；全库最多 64 个会话，满了关掉一个没有未完成请求的（先从会话最多的钥匙里、先选没有打开流的、再选最久没用的），都在干活时才返回 429；不保存认证原值。
- [transport.ts](transport.ts)：SDK 1.27.1 的 exact-optional 类型适配，透传会话 ID、消息和生命周期，不实现第二套协议。
- [tools.ts](tools.ts)：唯一工具声明、封闭请求 schema 与 HTTP 核心/按需分类表（`HTTP_CORE_TOOL_NAMES`、`HTTP_ON_DEMAND_TOPICS`、`HTTP_DISCOVERY_TOOLS`），加载时校验与已声明工具集合完全一致；`document_read`（`describe`/`outline`/`layers`/`slice`/`locate`，均支持直接传 `literature_id` 解析默认可读正文）与 `document_inspect`（其余 13 种读法，其中 `reference-texts` 按条分页返回完整 JSON 对象）在 stdio 与 HTTP 均保持同一拆分，读法传错工具时返回 `mcp-input-invalid` 与 `data.hint`。
- [task-read-schema.ts](task-read-schema.ts)：`inspect_task`/`read_task` 共用的任务分页参数 schema 与参数/合同校验错误文案辅助。
- [pdf-upload.ts](pdf-upload.ts)：当前连接的 PDF 磁盘暂存，按块增量 hash，无整文件内存分配或 16 MiB 上限；最多四个在途句柄、每块 192 KiB、十分钟过期，关闭/丢弃/提交后回收自身暂存。

查询、任务投影、书目导入与提取交付复用 `entry/*-operations.ts`；MCP 不再暴露配置写入、预览、发布、应用、凭据变更与来源/服务探测工具（保留在 Web 与 CLI），只保留 `status`、`configuration_status` 与返回脱敏公开快照的 `configuration_read`。`prepare_extraction`、`read_extraction`、`read_extraction_receipt` 及上述只读配置工具属于只读工具组（`QUERY_TOOLS`），只读模式与维护模式均可用；其余写入/维护工具要求 `--maintenance`。PDF 提交以受控流交给入库公共文件通道：`commit_pdf_upload`（stdio 与 HTTP 会话均提供）保留 receipt 格式，`supplement_pdf_upload`（stdio 与 HTTP 均提供）返回 `{batch_id, file}` 并归入各自当天的补充文件开放批次。文件读取使用固定 hash 与有界块；`--workbench-url` 显式连接活 Web owner，提供 Browser 协作与服务任务调用。书目导入（`import_bibliography`）与指定文献（`add_literatures`）同步完成，不启动其它批次的恢复/过期维护；在 stdio 与 HTTP 版均开放。

`search_library` 接受完整的 LibraryQuery，包括主 PDF 默认文本的等级和初稿事实筛选、四种事实降序及分页，且每条结果直接携带默认可读正文的 `document_version_id`（无可读正文时为 `null`）；`read_literature` 默认省略原始 `metadata_observations`（返回 `metadata_observations_count`），传 `include: ["observations"]` 显式包含，并返回主 PDF 事实与各 PDF 的 `default_text`；`archive_query` 在各部分返回同一默认版本的事实。读取这些计数只查 catalog，不形成初稿或启动校订。

文本搜索在 `scan_incomplete` 时返回当前窗口的计数下界，零条也可能有更早命中。`scan_side` 表明窗口按原始命中（`hits`）或工作集成员（`members`）划定。保留同一检索词，把 `next_window_cursor` 作为 `window_cursor` 传给 `search_library`、`library_counts` 或 `library_facets` 可查更早一窗。成员窗须保留同一工作集，带 `match_in` 的搜索须保留同一位置；后者没有 `scan_side`，同一篇可能在更早的窗里再次出现。调用可各自设置筛选。

`library_counts` 的 full_text 按论文统计取得、未取得与其中已试完的数量；statuses、with_primary_pdf 按版本。它忽略 statuses、needs_manual_pdf 的当前选择，保留其它条件；has_primary_pdf 按版本筛选。全部数字来自同一只读快照。筛选计数超过一万个版本时带 `count_truncated`。用 `library_exact_count` 在长请求道计算精确聚合、分面或列表总数，响应带 `snapshot_at`。

HTTP `/mcp` 每次请求经 `workbench/machine-http.ts` 与 `workbench/access.ts` 核验 `Authorization: Bearer <Web 密钥>`（拒绝查询串返回 400 `credential-in-url`，拒绝仅 Cookie 认证，不签发 Web Cookie），与 Web 登录共用常数时间比对（`scrypt` + `timingSafeEqual`）、失败计数与 60 秒锁定。每个请求按它自己那把钥匙的档位核对（不记在会话上），最高档可调用全部 `QUERY_TOOLS`、`MAINTENANCE_TOOLS` 以及 HTTP 专属的共同视野工具 `SHARED_VIEW_TOOLS`（`look`、`show` 与不再列出的 `shared_view_query`、`shared_view_show`，由工作台传入共享的 `SharedViewService`，stdio 模式不提供），但 `tools/list` 仅返回核心工具与 `more_tools`、`call_readonly_tool`、`call_write_tool`、`call_tool`（控制上下文占用），其余工具经 `more_tools` 按 9 个类别或单工具名 `{tool}` 查询定义、经 `call_readonly_tool`（仅放行只读，含 `reading` 下的 `search_unified` 统一检索）或 `call_write_tool`/`call_tool` 调用；审计身份固定为 `mcp:web-key`（或对应账号钥匙身份），受全库 64 会话上限约束；HTTP 请求上下文在交 SDK 前移除认证与非协议头。

会话有数量与空闲上限，工作台关闭先排空 MCP，再关闭共享查询和业务服务；已提交任务仍由原 owner 管理。

## 放置边界

复用已有 Application/Entry 操作，不在工具处理函数中实现平行的检索、下载或加工链。

[上级目录](../README.md)

`processor_query` 提供纯读取；`submit_processor`、`rebuild_processor_index`、`retain_extraction` 只在 maintenance 模式暴露。共享行为在 `entry/processor-operations.ts` 和 Application，任务控制复用既有工具。

`filters_query` 只读列出或导出保存的筛选，`filters_manage` 管理与导入筛选；HTTP 远程访问统一经 HTTP MCP，不登记直接 Bearer 查询或维护路由。`folders_query` 的 `list` 不带参数时保持原样返回 `{items}`，传 `{name?, limit?, cursor?}` 时按名子串过滤与分页并返回 `{items, total, next_cursor}`；`export` 按 `{cursor, limit}` 读取树与成员，第一页带完整树，成员按文件夹和文献 ID 排序，每页最多 1,000 项。

`collect_literatures` 在 maintenance 模式接受 `{selector}`，返回 `target_count` 和 `newly_collected`。`uncollect_literatures` 接受同样的 `{selector}`，把文献移出文献库并去掉它们的文件夹成员关系，返回 `target_count`、`removed` 和 `folder_members_removed`；库还在回填时返回 `library-collection-pending`。`library_trash_manage` 在 maintenance 模式接受 `{operation, selector}`；`library_trash_query` 接受 `{operation: list|count, request}`。`search_library` 接受 `query.collection_scope: "candidates"` 只列文献池，并对其中的文献返回 `discovery_origin`；最近读过的列表未给 `collection_scope` 时包含打开过的文献池里的文献。

`marks_manage` 的 `create` 对高亮支持仅传 `quote`（可选 `prefix`/`suffix` 与 `document_version_id`）由服务端在全文中定位，多处未消歧时返回候选；Agent 平常用 `annotate`。`place` 记录同部分材料上的位置（`target`、`similarity`、`method`）；`marks_query` 的列表和 JSON 导出包含当前方法的 `places`。原锚点和 Markdown 导出保持。
