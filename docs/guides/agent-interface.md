# Agent 调用与加工任务

类型：指南
负责：Agent 的 MCP 调用入口、任务提交与读取边界
状态：现行

Agent 的业务操作（检索、阅读、发现、获取、加工、整理、提取与任务提交）一律经 MCP；CLI 只用于运行、维护和配置服务：启动与连接、账号运维（`accounts reset-password`）、存储与维护、配置、批量导入导出与建档、已有任务的查看与控制。决定见 [ADR 0084](../architecture/decisions/0084-mcp-is-the-agent-interface.md)。其他指南只写 MCP 工具，不再重复这一分工。

SciRetriever 提供 stdio 版和 HTTP 版 MCP，以及同语义的 TypeScript 接口。
从源码构建后启动只读 MCP：

```bash
pnpm build
node apps/server/dist/cli/main.js mcp
```

需要代用户提交明确的维护工作时，启动 `mcp --maintenance`。MCP 客户端配置中的 command 使用
`node`，args 使用安装副本中 `apps/server/dist/cli/main.js` 的绝对路径、`mcp` 和可选的
`--maintenance`。普通配置仍由唯一的 `~/.sciretriever/` owner 管理，命令不接受另一个配置路径。
stdout 专用于 MCP JSON-RPC，诊断写 stderr。查询模式不会启动维护 Application、Browser 或模型。

## 工具与流程

列出来的就是全部工具，返回是写给模型读的文字。参数与规则见[产品接口](../architecture/technical/01-product-interface.md#工具)。

| 工具                    | 做什么                                                                         |
| ----------------------- | ------------------------------------------------------------------------------ |
| `status`                | 文献库能不能用，解析服务在不在，向哪些书目来源问                               |
| `find`                  | 找文献：书目、正文和加工结果一起找，或按条件列出                               |
| `read`                  | 读一篇：概况、正文、页面图像、参考文献、笔记、加工结果、附件；没解析过的也能读 |
| `check_quote`           | 一句话是不是原话、出自哪篇哪页                                                 |
| `annotate`              | 划线、写笔记                                                                   |
| `folders`、`organize`   | 管文件夹；放文件夹、加减标签、加入或移出文献库、删除与恢复、改书目             |
| `tags`                  | 有哪些标签，一篇有哪些标签                                                     |
| `export`                | 导出书目，或笔记与划线                                                         |
| `add`                   | 加文献：标识、标题或一个书目文件                                               |
| `discover`              | 到外面找文献，新的进文献池                                                     |
| `get`                   | 补摘要、取 PDF、解析并翻译、校对、译成别的语言                                 |
| `process`               | 运行算子                                                                       |
| `jobs`                  | 看导入和任务，暂停、继续、重做、取消；撤回或恢复一次导入                       |
| `look`、`show`          | 使用者打开着的网页在看什么；放一处给他看（只在 HTTP 版）                       |
| `manuscript`、`suggest` | 读使用者的稿件、在上面写批注（只在有写作的服务的 HTTP 版）                     |

- 不带 `--maintenance` 的 stdio 版只能读，写操作会说明怎样打开。HTTP 版按钥匙的档位。
- 会花钱或影响多篇的，第一次调用只说明要做什么并给确认码，使用者同意后带上再调用。
- 获取、解析、校对、加工各自发起，不会为了补输入而暗中下载。任务开始了不等于做成了，用 `jobs` 看每篇的结果。
- 用旧名字调用已去掉的工具，会得到一句说明：现在用哪个工具，或在网页的哪里做。
- 保存的筛选、疑似重复的合并、附件的增改、框选图表、快照、标签词表、“需处理”的条目与设置都在网页上做。

stdio 版另有一组提取交付的工具，给在服务器本机、按自己的规范提取的程序用：`prepare_extraction`、`read_extraction`、`read_extraction_receipt`、`document_read`、`document_inspect` 只读；`create_extraction`、`submit_extraction`、`close_extraction`、`cancel_extraction`、`retain_extraction`、`cleanup_extractions` 要 `--maintenance`。补初稿的 `form_drafts_preview` 与 `form_drafts` 也在这里。这一组返回 `{protocol_version:1,result}`，失败为 `isError: true` 与稳定的 `code`，不回显原始异常或请求。

保留的 CLI 命令接受 JSON 请求时使用 `--request /absolute/path/request.json` 或 `--request -`（stdin），支持 `--json`；退出码 2 表示输入非法，3 表示业务失败，4 表示配置失败，130 表示取消；不以原始异常回显请求或密钥。

## 文本等级与核对依据

这一节说的是文档读取合同（HTTP 查询接口与 stdio 版的 `document_read`、`document_inspect`）。Agent 平常用 `read`，它每次写明读的是哪一种材料。

全文的译文：`describe` 的 `translation` 说明这一版全文有没有译文（`state`：`none`、`complete`、`partial`、`same-language`、`stale`）以及总单元数、已译单元数和已对齐单元数（`aligned`）；正在翻译时另有 `in_progress: true`，已译的当时就能读；`source_level` 说明译自初稿（`draft`）还是校订稿（`proofread`）；`slice` 加 `text: "translation"` 或 `"bilingual"` 读译文或原文译文对照的 Markdown，范围仍用原文的位置；`translation` 操作按段返回译文，并附 `alignment_state`（`complete`、`partial` 或 null）及每段的块级对照 `alignment`（`{ pairs }` 或 null，原文与译文的 UTF-8 字节范围）。译文是机器翻译，结果带 `machine_translation`，不能用来定位证据，引用一律回到原文。没有译文时这两种读法返回 `translation-unavailable`。

概览与脉络：`describe` 的 `layers.state` 说明这一版全文有没有阅读层（`none`、`complete`、`stale`、`not-applicable`）。`layers` 操作取它：`part: "overview"` 给题名、作者列的关键词（`keywords`，作者没有列时为空）、提要、主干批语（各带所据的原文）、数据、作者自己写出的局限，以及按章节分组的节旨与批语；`part: "outline"` 按批语分页，正文每一段一条，每条带依据（这一段原文里的摘录或图表，附证据定位，可以照常解析回原文）。先取概览，需要时取脉络，再取全文。`text` 同样可取 `translation` 或 `bilingual`；`format: "markdown"` 导出。批语与提要是机器写的（结果带 `machine_written`），只复述原文，不含模型自己的评判；引用一律用依据里的原文。旧结果里可能还有 `advice`（精读建议），已不再写，不要使用。没有阅读层时返回 `layers-unavailable`，不触发任何加工。

文档读取（describe、outline、segments、slice、resources、evidence）、文献库条目、建档状态与查找命中都带 `text_level`（`draft` 或 `proofread`），取自所读的固定版本。初稿的 describe 另有 `draft_summary`，片段位置的 `basis` 是初稿的三种取值；按章节角色读初稿时返回整篇并带 `coverage_note`。初稿与文字层的差异经 `document_inspect` 的 `draft-differences` 分段读取，收齐后再解析。字段见[文档与证据 8.4](../architecture/technical/04-document-evidence.md#84-文本等级的标注)与[查询技术篇 2.1.7](../architecture/technical/06-retrieval-context.md#217-文本等级与选择校订范围的事实)。

## 材料传输与导出

- **交 PDF**：MCP 不传文件。`add` 的 `upload: true` 给出 skill 脚本的命令；给库里已有的文献补 PDF 用 `POST /api/v1/intake/literatures/<literature_id>/pdf`，文件内容不经过模型的上下文。服务器本机可以用 CLI `import pdf ID SOURCE`。
- **补 PDF 的结果**：`{batch_id, file}`，`file.status` 为 `uploaded`、`existing` 或 `attached`（已有主 PDF 且内容不同时不覆盖，挂成附件）。接纳不等于文章身份已核验。
- **导出**：`export` 给 BibTeX、BibLaTeX、RIS、CSL-JSON 或笔记的 Markdown，分段给出；同机的大批量导出用 CLI 的 `export metadata/pdf/content`。
- **返回的大小**：文字工具一次约 32 KB，没给完时写明怎样接着取。

## 从自己的电脑连接

桌面上的 Agent（Claude Code、Codex 等）不需要装本仓库，由它按[安装说明](../agent/install.md)第二部分自己装好 skill 并接上 HTTP 版 MCP（`/mcp`，Streamable HTTP）。安装说明在 GitHub 上，文献库也在 `GET /agent/install.md` 免登录提供同一份。

认证支持两类 Bearer 钥匙（入库接口、skill 下载与 HTTP MCP 都凭其认证）：各账号自己的 **Agent 钥匙**（`sra_` 开头，可按名称单独吊销，不波及其他客户端），首选由 Agent 发起、使用者在网页上选档并允许，钥匙直接写进 Agent 本机的连接目录，不经过对话；单库或管理员本机/SSH 接入仍可使用服务首次启动时写入 `~/.sciretriever/web-key`（权限 0600，或设了固定密码时的固定密码）的 **Web 密钥**。Agent 只引用连接设置里的密钥文件路径，不读出内容；远端 SSH 端口转发使用 Web 密钥时可用同一条 SSH 拷到本机配置目录，避免密钥进对话。决定见 [ADR 0075](../architecture/decisions/0075-mcp-with-the-web-key.md)（2026-12-04 修订）、[ADR 0077](../architecture/decisions/0077-web-key-file-written-at-startup.md) 与 [账号与门户 9.4](../architecture/technical/10-accounts.md#94-agent-接入)。

- Agent 钥匙分三档，后一档包含前一档：只读（搜索、阅读、核对引文、看任务进度）；整理与导入（另可整理文件夹与标签、写批注、导入文献、移到最近删除）；联网与加工（另可到外面找文献、取 PDF、解析、翻译、运行算子）。新钥匙默认只读，由使用者在网页“设置 → Agent 与扩展”里改，下一次调用就生效，不用重新连接；原 Web 密钥固定最高档。档位不够的调用不会执行，返回里写明缺哪一档。规则见[账号与门户 9.1](../architecture/technical/10-accounts.md#91-钥匙)。
- 凭密钥/钥匙的会话只用于 MCP 与入库接口，不签发 Web 登录 Cookie。
- 重启不换密钥。网页上单独吊销某把 `sra_` Agent 钥匙后，只有该钥匙立即失效，Agent 重新运行 `connection.py setup --approve`，由使用者在网页上再允许一次；若使用管理员 Web 密钥，删掉 `~/.sciretriever/web-key` 重新生成或换了固定密码后旧密钥立即失效，经 SSH 拷贝的 Agent 收到 401 时可自动再拷一次（需输密码时请使用者运行拷贝命令）。
- skill 是装在 Agent 电脑上的一份拷贝，不会自己更新。MCP 连接时说明文献库现在的 skill 版本；与 `SKILL.md` 里写的不同时，Agent 先问使用者，同意后运行 `connection.py update`。步骤见[安装说明](../agent/install.md#只更新-skill)。
- 装好之后，导入（含 Zotero）、检索、阅读与发起任务都按 skill（源文件在 [`skills/sciretriever/`](../../skills/sciretriever/SKILL.md)）与 MCP 的工具去做。HTTP 是明文，只在可信局域网、VPN 或 SSH 端口转发中使用。下面“连接正在运行的 Web 服务”是在服务器上用 CLI 的方式，两者并存。

## 连接正在运行的 Web 服务

活 Browser 会话和后台执行属于持有它们的服务进程。机器入口显式指定服务地址：

```bash
sciretriever browser session --workbench-url http://127.0.0.1:4174 --request - --maintenance
sciretriever jobs runtime --workbench-url http://127.0.0.1:4174 --request /absolute/path/runtime-task.json --maintenance
```

地址接受显式 IPv4 HTTP origin 与明确端口（`localhost` 规范为 `127.0.0.1`）；不接受域名、HTTPS、用户信息、路径、查询串，不跟随重定向。按 [ADR 0035](../architecture/decisions/0035-authenticated-remote-web-access.md)，所有 Web 连接均须在 CLI 进程环境中设置 `SCIRETRIEVER_WEB_PASSWORD`，值为服务的 Web 密钥（`~/.sciretriever/web-key` 里的固定密码或自动密钥）；本机连接也不免除认证。客户端拒绝连接未提供统一登录协议的服务。认证材料不进入工具结果或持久化文件；退出客户端撤销自己的登录，不影响其它登录者。不会从 catalog 自动发现或接管其它进程。

连接别的服务器时把地址换成它的；先通过环境变量提供密码或启动密钥，不把密码放进参数、请求 JSON 或 URL。HTTP 不加密传输，应在可信网络使用。不带 `--workbench-url` 的 CLI 与 stdio 版 MCP 仍直接使用本机业务 owner，无需 Web 密码。

实时画面使用已认证 WebSocket 投屏；机器观察读取结构化的 `view`。协议见 [Browser 控制](../architecture/technical/08-browser-control.md#411-人类投屏协议)。

`view` 返回既有 WorkbenchView，并补充 `controlled_by_client`。先观察，再用返回的 `session_id/article_id/control.epoch` 请求 takeover；取得控制后重新读取观察，用确切的 session/page/document/observation/viewport/epoch 和唯一 `request_id` 发送动作。支持 `click-element`、`click-point`、`scroll-surface`、`go-back`、`wait-for-change`、`type-text`、`press-key`、`stop`，字段使用既有 OperatorInput 合同；旧 epoch/页面版本拒绝，不自动重放。调用 action 超时不代表动作被撤销，应重新观察再判断。

CLI `browser session` 是持续连接，输入为 NDJSON，每行 `{operation,request}`，每行输出 `{protocol_version:1,result}`。可用操作：`view/select/tabs/control/action/guidance/cancel-guidance/activate-tab/accept-candidate/abandon-candidate`；也支持 `task-list/task-read/task-create/task-control`。单行不超过 256 KiB。Agent 可以边读回复边生成下一行，无需人类交互。错误行返回稳定 failure.code，后续行可继续；有错误时最终退出码为 3。例：

```json
{ "operation": "view", "request": {} }
```

连接的观察请求维持 viewer 生命周期，但不隐式获取/恢复控制。明确结束介入时先 `release`，确认成功再关闭连接；CLI EOF 会撤销连接，仍持有控制权时遵守服务端暂停政策。异常断线最终由服务端三分钟 grant 过期撤销，不推断已经交还成功。

任务的 `create` 只保存；`control` 接收 `{job_id,action}`，action 为 `run/pause/cancel/resume/retry`。后台执行由 Web 服务持有，机器客户端退出后服务可以继续工作。CLI `jobs runtime` 使用一次性 JSON：

```json
{ "operation": "control", "request": { "job_id": "任务 ID", "action": "run" } }
```

operation 还支持 `list/read/create`。这条路径操作明确连接的服务所绑定的库，不使用另一份本地配置重新组装执行器。stdio 版 MCP 的任务在自己的进程运行，共享 catalog 不会绕过执行锁；存在活 Web 执行器时，应使用这个入口或 HTTP 版 MCP。

## 任务的提交、运行与控制

Agent 用 `get`、`discover`、`process` 发起任务，用 `jobs` 看和控制；`resume`、`retry` 会在服务进程内重新启动。程序可以直接提交下面的请求对象：HTTP 的建任务操作 `{kind:"processing",request}` 只保存，随后显式运行；TypeScript 用 `Application.processingTasks`。

服务退出后不会继续运行；重新启动后显式恢复。CLI 的 `jobs list|show|inspect` 只读，`jobs pause|cancel|resume|retry` 只改任务状态，不创建业务任务。

同一 catalog 同时由一个执行 runtime 持锁；同一 Application 的新旧任务共享该锁，
直接调用 `taskService.runJob` 或 `queue.runNext/runUntilIdle` 也会持锁，防止其它 Application 误恢复活任务。
加工调度使用 `execution.max_concurrency`（默认 4）：后台 `start()` 超额时排队；
前台 `run()/runResults()` 超额返回 `processing-capacity`，不会留下后台执行请求。已取消的调用不会启动任务。
另一个进程抢跑时返回或记录 `processing-runtime-owned`，不改变原运行任务；待原 runtime 结束后显式 run。

请求形状：

```json
{
  "schema_version": 1,
  "idempotency_key": "my-paper-parse-1",
  "operations": [
    {
      "operation": "parse-documents",
      "request": {
        "literature_id": "返回的 Literature UUID",
        "asset_id": "返回的主 PDF UUID",
        "asset_sha256": "返回的 SHA-256",
        "profiles": ["vlm-engine"],
        "force": false
      }
    }
  ]
}
```

以上占位值必须替换为真实读取结果。同一请求最多 100 项、1 MiB；固定输入解析/总结/综合不要求业务预算；Browser、发现及检索仍执行各自的范围与预算合同。
当前操作包括 `parse-documents`、`assess-article-identity`、`build-archive` 和 `run-processor`。常规算子提交优先使用[处理器请求](knowledge-processors.md#提交运行和恢复)，由服务端固定 invocation；建档见[文献建档](literature-archive.md)。
operations 是独立固定目标，不在同一请求内引用尚未产生的结果。前序结果出来后再提交后续请求。

TypeScript 使用 `Application.processingTasks.submit/run/read/control`；只读状态通过
`QueryApplication.taskRead(jobId)` 读取，不启动恢复。结果只携带 原始解析、档案、ProcessorResult
或 assessment 的稳定 ID/hash，后续通过对应读取接口展开内容。局部失败不撤销其它目标结果。
重启后只重试未完成目标；外部服务恰好调用一次不在保证范围内。

任务读取的 `skipped` 保留跳过原因和预算耗尽记录，`failures` 保留失败历史，包含因失败而跳过、
等待协助或安排重试的目标及其 code/reason/action。`completed` 表示本轮执行已结束，
应结合 targets、skipped、failures 和结果引用判断是否达成请求；成功重试后历史失败记录仍保留。
已满足目标不会被标为失败，也不会触发人工协助。
显式 `retry` 可以重新排入因失败而跳过的目标，即使任务显示 `completed`；
已经完成、已经满足、正常获取耗尽、预算耗尽或人工选择跳过的目标保留原状态，取消的任务不可重试。
旧事件没有跳过原因时，保留原始诊断，并允许对带 failure 的跳过项显式重试；不会自动重新执行。

## 解析后身份核验

Catalog v9 上使用 `Application.articleIdentity.assess(request)` 或对应加工任务：

```text
schema_version: 1
literature_id、document_version_id、representation_sha256
metadata_revision、metadata_sha256
budget: {max_input_bytes, max_output_tokens}
```

文档字段来自 DocumentRead，元数据绑定来自 Literature detail。
核验复用配置中的 analyze 模型，明确消耗一次模型调用；模型未配置、超预算或坏证据会报告失败。
完整请求序列化字节受 `max_input_bytes` 限制，不能只按原文长度估算。已存在同一当前输入的判断时复用。

返回 `match-supported`、`conflict` 或 `insufficient-evidence`，包含实际原文片段、方法和模型来源。
详情标签投影当前判断；没有判断或输入已变化时仍为 `unverified`。
这不是下载验收门槛，也不自动删除、失效或重新下载任何材料。模型提取的语义准确率需独立验收。
当前证据定位到单个文档片段；跨片段断行的字段尚不能作为一条完整字段证据提交，不能据此宣称所有排版均可识别。

旧 catalog 可以继续读取和执行其既有能力，身份结果写入要求显式升级至 v9。
升级前停写并按[升级指南](upgrade.md)提供精确目标与原始备份；普通 MCP/CLI 启动不会升级。

## 发现结果与扫描预算

主题发现、引用扩展与补全书目都保存 durable 元数据任务后立即返回任务编号，进度与结果用 `jobs` 读取。Agent 用 `discover`，参数与缺省值见[产品接口](../architecture/technical/01-product-interface.md#工具)；网页 HTTP `/api/discovery` 省略上限时不设上限。`acquire-metadata` 是 `ProcessingTaskRequest` 的封闭操作之一，不调用 PDF 或解析。

HTTP 的任务详情与 `task-run` 带 `source_results`，来源统计用 `source-statistics`（`{range:"last-30-days"}` 或 all）。比例返回分子分母，零分母为 null，历史无记录排除；精确统计口径见[任务技术篇 10.1](../architecture/technical/02-task-coordination.md#101-获取来源记录与统计)。旧发现 source_results 的 failure 由公开适配改为安全 problem；原因码仅在 technical_details。

种子查询同时携带已知稳定标识（如 DOI）与该 Provider 的来源 observation 中保存的原生记录 ID；存在 DOI 不会丢弃已有原生 ID。部分反向接口要求原生 ID，尚无该 Provider 观察时仍可能受其 key 能力限制；来源失败不会撤销其它已接纳结果。

主题发现会把年份限制交给 Provider，并在接纳前按规范 `publication_year` 核对范围。指定
年份范围时，越界或缺失年份的记录不进入该次发现结果；Provider 的原始扫描计数仍包含这些
记录，避免为了凑齐结果绕过预算。这也处理了供应商按在线发表日期命中、记录规范年份却取
纸本年份的情况。

供应商可选字段无法解释时局部置空或跳过列表项，不阻止其它有效元数据接纳。例如坏 ORCID
不会删除作者，坏摘要不会删除 DOI 与标题。完整数字字符串、文本空白和可信日期精度会规范化；
未知格式不会猜测。身份或响应协议错误仍保留失败，已取得的有效记录继续接纳。
因此发现任务标记 `FAILED` 也可能已有入库结果，应同时查看接纳数量与来源结果。
详细边界见[供应商治理](../development/provider-governance.md#元数据转换明确协议与局部舍弃)。

种子扩展逐条接纳关系中已有的目标元数据；只有缺少可接纳目标时才 lookup，lookup 和关系
扫描共同消耗该 Provider 的原始项预算。达到预算时，已经拿到的内嵌元数据仍可接纳。
同一对有向文献端点重复出现时复用引用边并追加来源支持；边与该次支持在同一事务内确认，
错误或取消保留先前已提交的有效结果。结果上限和深度只限制本次扩展，不表示供应商的全部
引用已经扫描完。

## 名称维护与 PDF 获取边界

PDF 获取与元数据名称维护可以分别启动。下载默认先消费已有 PDF 线索和稳定公开地址，再依次尝试出版社专用 API、聚合/开放获取 API、公共网站和独立准入的 Browser；同阶段以配置顺序为基础，出版社 API 可按唯一名称候选稳定优先。凭据存在与名称归类都不证明文章授权，未知名称也不会阻断其它有依据的路线。

名称维护使用显式 CLI：

```bash
sciretriever maintenance publisher-names --all --output /absolute/path/publishers.json
sciretriever maintenance publisher-names --query 'local query' --ai --max-ai-requests 20 --output /absolute/path/publisher-suggestions.json
sciretriever maintenance publisher-names-accept --report /absolute/path/publisher-suggestions.json --name 'normalized name'
```

扫描默认不调用模型，也不下载或改变来源。`--ai` 复用 Analysis Model，只产出带输入 hash/provenance 的建议；通过 `--output` 保存建议报告，再按所选名称显式接纳。接纳按所选规范名称和配置 revision 核对冲突并写入 `sources.publisher_aliases`，不会覆盖出版社/期刊原文或新增 Literature 字段。范围、分页与限制见[出版社名称维护](../development/provider-governance.md#出版社名称维护)。

Browser 复用前四层的实际响应准备有限文章入口，不增加 HEAD/GET 预检。普通 HTTP 403/404 不构成 Browser 永久拒绝；首次模型派发前，只有 Browser 实际 404/410 或明确 DNS/连接失败才自动尝试备用入口，已有在途下载优先结算，模型接管后不自动换页。每篇默认共享 300 秒活跃时间与 30 次实际模型派发预算，先到上限停止进一步探索，动作保留统计而默认不独立设限；5 秒节奏、平台准入/冷却继续执行，换入口或恢复不重置预算。最后一次合法调用可以完成动作及有界页面反馈与下载交接，时间和控制版本检查仍有效；已开始的文件传输使用独立寿命。预算耗尽不推断永久无权限或全渠道耗尽。此能力的离线验证不证明真实站点成功率或机构 entitlement。

统一处理器的请求、结果与查询见[完整合同与例子](knowledge-processors.md)。

## 校订与运行审查入口

以下读操作是网页用的 HTTP `/api/v1/query/<操作名>`，不调用模型或启动任务，不给 Agent。

| 操作                 | 请求                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `proofread-text`     | `asset_id`，可选固定 `proofread_id/start/max_bytes`                                                                       |
| `agent-sessions`     | `operation:list/read/revision` 与 `request`；read 固定 session_id，按 after/limit 续读                                    |
| `task-run`           | job_id、offset/limit；综合逐篇页另传 target_id、member_offset/member_limit                                                |
| `usage-estimate`     | kind 为 processor/archive/parse-documents/document-translate/synthesis/tags/archive-issues/processing；request 为相应范围 |
| `processor-runs`     | 算子、快照、来源文献、过时筛选及 offset/limit                                                                             |
| `literature-results` | literature_id、offset/limit                                                                                               |
| `operation-history`  | 可选 actor/operation，after/limit                                                                                         |

`proofread-save` 是显式维护操作，保存语义见[校订指南](literature-archive.md#校订全文与单步处理)。Web 使用独立登录会话身份，CLI/MCP 使用入口及系统用户身份；调用方传入的 actor 不能冒充登录身份。任务发起身份在创建时固定，后续控制另记控制者。过程记录有界且结束 7 天后清理，已发布结果和任务用量不随之删除，不应把过程记录当作永久模型会话或续接协议。

## 库组织与阅读记录

Agent 用 `find`、`folders`、`organize`、`tags`、`annotate` 与 `export`。下面是网页与程序用的 HTTP 操作（`/api/v1/query/<操作名>` 与 `/api/v1/maintenance/<操作名>`）里容易看错的几处，完整规则见[用户整理](../architecture/technical/09-user-organization.md)与[查询](../architecture/technical/06-retrieval-context.md)。

- 文献检索默认 `intake-desc`，`intake_at` 为最早关联元数据观测的 UTC 时间，缺失排末尾。`library-counts` 接收 `{query: LibraryQuery}`，忽略 `statuses` 与 `needs_manual_pdf` 两项快速筛选，其余条件都生效；`full_text` 的 `obtained`、`missing`、`exhausted` 按论文计，口径见[独立文献库阅读](library-query.md#全文取得情况)。
- `folders` 的 `list` 不带参数时返回 `{items}`，带 `name`、`limit`、`cursor` 时返回 `{items,total,next_cursor}`；`export` 第一页带完整的文件夹树，每页一批成员，按 `next_cursor` 续读到 null，格式见[用户整理 9](../architecture/technical/09-user-organization.md#9-分组与筛选的导出)。加入与移出返回 `changed_ids`，可用于精确撤销。
- `filters` 的 `list` 返回每项的 `query`、`sort` 与 `missing_folder_id`；`import` 一次 1–200 项，逐项返回 imported、renamed、skipped 或 invalid。
- `marks` 的 `create` 对高亮可以只传 `quote`，由服务端在正文里定位；有几处时不写，返回候选。`place` 记下批注在另一份材料上重新找到的位置，批注自己的锚点不改写。
- `library-trash` 有任务以其中某篇为目标时返回 `library-trash-busy`；`library-uncollect` 在库还在回填时返回 `library-collection-pending`。
- `LibraryQuery` 的 `collection_scope:"candidates"` 只列文献池；`recently_opened:true` 选最近 30 天内打开过的最近 100 篇，包含文献池里的。`reading-open` 只由网页打开一篇时写。
- `reading-status {asset_id}` 读取校订稿块来源、文字层页数及最后人工修改。Agent 会话的 read 按 events.sequence 续读；其 value 中的 sequence 是会话内部序号，不能用作数据库游标。文本保持换行、图片留占位、隐藏推理和凭据不保存。
