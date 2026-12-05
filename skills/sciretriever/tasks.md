# 任务、加工与翻译

获取 PDF、解析全文、加工、翻译、识别书目都在后台以任务运行。提交只返回任务编号，不代表完成。按编号跟进，不因等待而重复提交。请求与返回的完整字段以工具定义为准。`list_tasks`、`inspect_task` 是核心工具；`read_task`、`task_run`、`control_task`、`resolve_intervention`、`usage_estimate` 在按需取用的 `tasks` 一类，加工与翻译的工具在 `processing` 一类（见 [SKILL.md](SKILL.md) 的约定）。

## 看任务

- **列出**：`list_tasks {status_group?, limit?, cursor?}`。`status_group` 取 `active`（排队、运行中）、`attention`（暂停、中断、失败）或 `ended`（完成、取消、失败）。每项带进度 `{total, done}`，`done` 把完成、失败、跳过的都算在内，所以要说清完成了几篇、失败几篇、跳过几篇，不要只报 `done`。
- **跟进一个任务**：`task_run {job_id}` 给按步骤排好的进度、每篇的文献标题、发起人、用量和结果链接，是给人看的视图；篇目多时用 `member_offset` / `member_limit` 翻页。列表看不出是哪类任务、涉及哪些文献时，也用它读出来再告诉使用者。
- **查原因**：`inspect_task {job_id}` 给每个目标、结果、失败、事件、获取记录（`acquisition_traces`）、等人处理的项（`interventions`）、策略与预算。`read_task` 读任务状态、失败与获取记录，跟进进度时用它也可以。
- **读失败**：每条失败有 `code`、`reason`、`action`、`retryable`。顶层的失败只写了笼统的代码时，往下找同一篇更具体的停止原因，以具体的为准；两处的 `retryable` 不一致时不要自行重试，照实告诉使用者。
- **向人说明**：用文献标题，不用编号；每篇说清卡在哪一步、为什么、建议怎么办（取自 `action`）。不要把代码原样转给他。
- **给人看**：`shared_view_show({target: {kind: "address", address: "/?view=task&task=<job_id>"}, note})` 打开网页的任务页。

## 控制任务

- `control_task {job_id, action}`，`action` 取 `run`、`pause`、`cancel`、`resume`、`retry`。
- `resume` 接着做中断的部分；`retry` 重做失败的篇目，已完成的保留。两者都会再次联网或调用模型，先问使用者。已经试完所有自动来源、仍没有 PDF 的篇目，`retry` 不会再试。
- `cancel` 之后不能再继续或重试。取消前先问，并说明这一点。
- **等人处理的项**：`inspect_task` 的 `interventions` 里 `status` 为 `open` 的项在等使用者决定，它的 `failure` 说明原因。告诉他“网页右下角‘进行中’里有这一项”，点“打开任务”去处理。他在对话里决定了，就用 `resolve_intervention {job_id, intervention_id, resolution}`，`resolution` 取 `continue`、`skip` 或 `cancel`。它不会自动让任务接着跑：之后读任务状态，需要时再用 `control_task`。
- 解析全文停在“需处理”是另一回事，按 [use.md](use.md#获取-pdf-与解析全文) 用 `archive_manage` 的 `resolve`。

## 取不到 PDF 之后

获取 PDF 的任务结束后有篇目没拿到时，不要反复提交，按下面几条交给使用者决定：

1. **说明原因**：`inspect_task` 的 `acquisition_traces` 按篇列出试过的来源。每次尝试有 `source` 和 `result`：`hit` 拿到，`miss` 来源那里没有，`not-enabled` / `not-applicable` 没用这个来源，`failed` / `unavailable` / `rejected` 出错或被拒，`cooldown` 来源暂时限流。带 `problem` 时看它的 `display`：`not-configured`、`credential-invalid`、`no-fulltext-permission` 要使用者到设置里配置来源、更新凭据或确认订阅。`acquisition_traces_truncated` 为 `true` 时说明记录不全。
2. **列出还缺 PDF 的篇目**：`search_library` 的 `query.has_primary_pdf: false` 列出没有主 PDF 的；`query.needs_manual_pdf: true` 只列自动来源都试过、仍没拿到的。把篇数和标题告诉使用者，需要时用 `shared_view_show` 把这组文献指给他看。
3. **使用者手里有 PDF**：按 [import.md](import.md#给库里已有的文献补-pdf) 补交。
4. **要用机构订阅或受控浏览器**：经 MCP 的 `acquire_pdf` 提交的任务按“自动处理”运行：受阻的篇目直接记为没取到，不会停下等人。需要使用者在浏览器里登录或手动通过验证时，请他在网页上发起获取 PDF，在“高级选项”里把“受阻时”选成“暂停等待人工”。任务停下时，网页右下角“进行中”里会有这一项。

## 加工

加工是在解析好全文的文献上运行一个加工器（调用模型），得到带依据的结果。

- **有哪些加工器**：`processor_query {action: "list", request: {}}` 列出每个加工器的 `id`、`version`、`scope`、`accepts`、`spec_schema`。`spec` 按 `spec_schema` 写。`scope` 为 `document` 的逐篇处理；`collection` 的把多篇合起来处理，`accepts` 为 `snapshot` 时输入用快照（`snapshot_create` 冻结一批已解析好的文献）。
- **先查已有结果**：`literature_results {literature_id}` 列出一篇文献参与过的全部结果；`processor_runs` 按加工器、快照、文献或 `stale` 筛选运行记录；`processor_query` 的 `results` 带 `stale: true` 列出过期的结果。已有可用结果就直接用，过期的告诉使用者，由他决定要不要重跑。
- **范围**：只对解析好全文的文献有效。没有全文的先按 [use.md](use.md#获取-pdf-与解析全文) 解析。
- **估算**：`usage_estimate {kind: "processor", request}`，`request` 与提交时相同。返回按历史算的用量（中位数到 P90），没有历史时是未知，照实说；它不设预算上限。
- **提交**：使用者同意后用 `submit_processor {request}`。`request` 有 `schema_version: 1`、`idempotency_key`、`name`、`processor: {id, version}`、`spec`、`inputs`；`inputs` 每项是 `{kind: "literature", literature_id}` 或 `{kind: "snapshot", snapshot_id}`。同一个 `idempotency_key` 再提交会返回原来的任务，内容不同则被拒。返回任务后按上文跟进。
- **读结果**：`processor_query` 的 `read {result_id}`；结果很大或要导出时用 `transfer`，沿 `next` 读完。向使用者转述时说明是模型生成的；引用原话用结果依据里的原文，可以用 `evidence` 核对。

## 翻译

读已有译文见 [use.md](use.md#查找与阅读)。这里讲为一篇文献发起翻译。

- 只对有校订过全文的文献有效。`target_language` 取 `zh-Hans`、`zh-Hant`、`en`、`ja`、`ko`、`de`、`fr`、`es`、`ru`。
- **估算**：先用 `usage_estimate {kind: "document-translate", request: {literature_id, target_language}}`。翻译会调用模型、产生费用，把估算告诉使用者，同意后再提交。
- **提交**：`translate_document {literature_id, target_language}`，返回 `outcome`：`queued` 已排入任务，`skipped` 表示这份全文已经有这种语言的完整译文，或原文就是这种语言。每次提交都会新建任务，排队中的不要再提交。被拒时：`translation-needs-proofread` 表示还没有校订过的全文，要先解析全文；`archive-busy` 表示这篇正在解析，等结束再提交。
- **跟进**：用返回的任务和 `task_run` 查进度。不是文献库默认语言的译文记成单独的步骤 `translate-<小写语言代码>`（如 `translate-ja`），它出问题不影响全文可用。
- 完成后告诉使用者可以读了，并说明是机器翻译；要他看时用 `shared_view_show` 指到这篇文献。
