# 统一业务操作入口

组织主题/种子发现、PDF 获取、批量补全、导入导出、加工与维护操作，统一范围、结果和取消。

## 内容入口

- [query-operations.ts](query-operations.ts)：CLI/MCP/Web 共用的封闭只读操作与固定输入准备。
- [task-read.ts](task-read.ts)、[task-operations.ts](task-operations.ts)：共享任务列表、详情、创建与控制投影；只读路径不恢复任务。
- [metadata-operations.ts](metadata-operations.ts)：显式发现/引用扩展、书目导入、指定文献（`import-lookup`：`{text}`/`{lines}`（可选 `folder_ids`，重复或缺失目标文件夹整体返回 `intake-folder-target-missing`）或 `{from_reference}`（不接受 `folder_ids`）三选一）与单条参考文献入库（`add-from-reference`）的适配。
- [maintenance-operations.ts](maintenance-operations.ts)：受控维护与提取交付，复用既有业务 owner。
- [doctor.ts](doctor.ts)：只读环境检查；`startupParts` 给出 Web 启动必须具备的 MuPDF、`flock`、`prlimit` 及各自取得办法，`doctor` 的这三项用同一结果。
- [literature-recognition.ts](literature-recognition.ts)：`literature-recognize` 的提交：校验请求，缺 MuPDF 时以 `pdf-reader-missing` 拒绝，固定成员后在共用加工任务上每篇排一个 `recognize-literature` 目标并启动。
- [abstract-fill.ts](abstract-fill.ts)：成批补摘要的提交、计数与执行，规则见技术文档“任务协调”10.3。
- [configuration-operations.ts](configuration-operations.ts)：非交互配置预览、CAS 发布、凭据设置/移除和显式 probe；不初始化 catalog。

- [import-sessions.ts](import-sessions.ts)：持久入库批次、可独立组装的 ImportSessionReadService、不写文献事实的预览、逐条接纳检查点与公共文件通道。HTTP 确认先固定 running，再在后台接纳；CLI/stdio 书目包装同步完成。恢复与七天过期维护只由服务组装显式启用，存储失败间隔一分钟重试、连续三次记 failed。补 PDF 按网页/CLI/MCP 与系统时区日期归入开放批次；身份、文件夹与 PDF 发布仍分别调用既有 owner。
- [manual-pdf.ts](manual-pdf.ts)：旧 PDF 维护入口的 receipt 适配；显式字节和流都委托入库文件通道，不另做发布。旧入口保留已有主 PDF 的冲突响应，新补 PDF 接口用文件状态返回 existing/conflict。
- [capture.ts](capture.ts)、[capture-follow-up.ts](capture-follow-up.ts)、[capture-helpers.ts](capture-helpers.ts)：凭 Web 密钥接入的单篇网页入库、只读身份预览、按日开放批次、幂等接纳、已有元数据任务补全与收藏后可选自动获取 PDF / 解析全文（`follow_up`）；不接收浏览器 Cookie 或自定义 provenance，页面 URL 只作为原始数据。文件清单统一保存在批次下，[import-files.ts](import-files.ts) 拥有流式接收、哈希重放、磁盘保护、PDF 验收、metadata CAS 与不可变发布，[capture-helpers.ts](capture-helpers.ts) 另提供普通页面文件在途交付跟踪与无标识页面恢复重建。
- [intake-digest.ts](intake-digest.ts)：入库与单篇收藏共用的规范 JSON hash 和稳定编号格式，保持既有重放键不变。
- [library-transfer.ts](library-transfer.ts)：目录所有的原始材料有界读取与书目导出；调用既有文件校验和编码 owner，不接受任意服务器路径。
- [discovery.ts](discovery.ts)、[topic-discovery.ts](topic-discovery.ts)：引用扩展与主题发现操作。主题发现先在短事务中以 `RUNNING` 创建 Run 并关联入库批次，再按段在 `writeMetadataSegment` 内随书目接纳分段登记结果与原因（段间让出写许可），末尾只做一次短事务写入来源结果并切换完成状态；中途失败、取消或退出时该轮停留在未完成状态（`RUNNING` / `INTERRUPTED`）对读者隔离，重跑新起一轮。
- [pdf-acquisition.ts](pdf-acquisition.ts)：单目标 PDF 获取入口。
- [database-completion.ts](database-completion.ts)、[completion-execution.ts](completion-execution.ts)：数据库范围冻结与批次补全。处理名额（`max_concurrency`）仅用于 Browser 之前的快渠道；需转交 Browser 时立即让出名额，按冻结目标顺序经任务内队列交由 [browser-scheduler.ts](browser-scheduler.ts)，全部目标结算后才结束，取消/暂停作用于排队项。软件条目在目标冻结后、进入任何自动获取渠道前直接按 `skipped`（`software-item`）落定，不进入 Browser，也不写自动获取已穷尽。实际完成解析的 completed 条目保留单篇完整 receipt（含独立 draft 结果）；初稿失败仍按原始解析的成功结果计数。PDF 补全与旧报告没有 receipt 字段时仍合法，报告不落库。
- [browser-scheduler.ts](browser-scheduler.ts)：浏览器获取调度；单篇保留时限（`lifetime_ms`）自页面实际打开后开始计时，排队与等待打开不计入。

## 放置边界

CLI/MCP/HTTP 只适配请求；供应商协议、材料验收和事实写入仍由各自业务模块承担。

[上级目录](../README.md)

- `processor-operations.ts`：CLI/MCP 共用的处理器查询、证据展开和便携导出边界。

维护操作 `proofread-save` 经 [maintenance-operations.ts](maintenance-operations.ts) 委托 `archiveArrangement.save` 保存并重建文档、结构规则与参考文献。`query-operations.ts` 同时提供过程、任务运行、历史预估、运行列表、文献结果和操作历史的三端公共读取。

`metadata-task.ts` 在准入时冻结来源并保存/运行现有加工任务；`metadata-task-runtime.ts` 编排主题、引用与逐篇补全（逐篇 `lookup` 按 2 并发滑动窗口拉取来源并由单写者严格按原来源顺序接纳），只由身份 owner 接纳观察，来源计数不成为另一份文献事实。

`discovery.ts` 在引用扩展的首段创建 `RUNNING` 的 Run 并关联入库批次。书目、关系、发现结果和本篇检查点按段一起提交，只有末段记录本篇已查。任务恢复从原批次与 Run 继续。结算写终态和来源结果。主题搜索与引用扩展命中在最近删除里的文献时照常记下书目、原因与批次成员，不恢复它。 [检查点实现](citation-checkpoint.ts)

引用扩展在节点、Provider 回包和段边界检查停止信号，在途来源请求与冷却等待使用同一信号。中断时结算 Run 与批次，保留已提交的段和检查点。执行运行时在取得独占接管锁后，会根据遗留引用尝试的检查点结算对应的 Run 与批次。

引用扩展的来源限流由 [citation-cooldown.ts](citation-cooldown.ts) 计算下次可用时间。正常队列继续推进，延后的引用与关系目标查询随段检查点保存，恢复后按登记顺序补查。任务详情中的 `citation_source_cooldowns` 汇总最近的来源状态与待补查项，技术事件保留每次状态变化和队列增删。

入库批次读取（intake-batches）、批次改名（intake-batch-rename）、范围词频（library-facets）与 PDF 预览（acquire-pdf-preview）复用 Literature/SQLite owner。PDF 任务创建在 catalog admission 内固定成员：query 按筛选、排序排除已有/无法获取项并应用 limit；literatures 保留全部显式 ID，包括已有 PDF 和无法获取项，并在执行时允许清除无法获取标记后重试。scope 保存原选择器与 disjoint 计数；任务详情和列表读取同一 scope。

批次和报告的 full_text 按论文现算，estimates 给出获取 PDF 与解析的版本数；不写入批次事实。create_task 的 parse-documents 包装复用既有解析目标与队列，只选择有主 PDF、缺当前部署 profile 原始解析的版本（带 `translate` 时还有缺完整译文的）；创建不执行、不另建入库批次。HTTP 列文件夹调用 FolderService 的 list，不套用批次归属。

预览与确认每次只解码一遍分段；HTTP 准入与紧随其后的后台确认共用此次准备结果，进入执行后即释放缓存引用，重启与重试按持久化分段重新准备。分组校验共用当前链和已完成深度表，不逐层复制集合。

建批次的 metadata_only 默认 false，保存在既有 request_json。为 true 时不登记文件清单或外部文件键；跳过的附件记 metadata-only-attachment，映射为“附件（只导书目）”。CLI、stdio 与旧 Web 书目入口统一调用 create/putData/confirm/report 并显式开启此选项，提交原始格式文本，不再接收预解码对象；命令和回执格式保持原样。

library-facets 返回全部命中的标签、作者关键词、主题词，以及各层覆盖篇数。标签主次均计，只列 active 的直接标注；父标签不累计子标签。返回的作者关键词至多 30 个，按规范化名称精确查询 active 标签别名，并附当前标签 ID/名称；词频、覆盖和别名从同一读取快照产生。HTTP、CLI、MCP 共用此投影。

`capture.ts` 只收原始页面，调用网页适配器形成 `user/web-capture` 来源；非 PDF 页面给出的 PDF 地址记为来源记录的 `AssetHint`。仅严格身份命中（标识或严格后备键，PDF 页含同 sha256 主文件）归入已有文献（`matched_by = "identity"`）；无严格命中但命中疑似重复候选时新建一篇（`disposition = "created"`、`matched_by = null`），书目观测、文件夹与 PDF 均挂在新文献上，并将候选写入 `intake_items.possible_duplicates_json` 随预览与回执的 `possible_duplicates` 返回。当前页为 PDF 时先返回文件编号，字节交齐后认篇再接纳；实际下载地址只保留去掉查询串和 fragment 的安全地址。非 PDF 页面接纳时依据观察前标识与近期完成记录即确定是否复用补全，将匹配方式、库内标题与补全决定连同可选 `follow_up_state` 随 `op: "accepted"` 同事务写入暂定 `result_json`（未决暂定行不干扰近期查询；最终写入 `op: "result"` 清除暂定标记并保留已推进的补全与后续状态）；需补全时返回 `pending` 并在后台执行（有标识走元数据查询，无标识走认篇；服务重启恢复无标识页时从已提交的 `user/web-capture` 观测重建最小页面走认篇），若该文献 24 小时内已有成功完成的补全且本次未引入新标识则直接记 `completed` 并沿用上次任务编号。[capture-follow-up.ts](capture-follow-up.ts) 在后台等本次书目补全结束且页面 PDF 文件通道结清（包括在途的普通页面上传或哈希核对、批次关闭或无人上传超时）后，按 `literature_id` 进程内串行化检查并复用文献行同一获取 PDF（`jobService.create` + `processingTasks.start`，幂等键 `web-capture-acquire:<item_id>`）与解析全文（`archive.build` `mode: "full"`，幂等键 `web-capture-archive:<item_id>`）入口排任务：只对自身幂等键找到的自有任务补启动，挂接外部任务仅观察（排除仅创建未请求启动的手动批次以及本篇目标已结算为完成/失败/跳过的批次；建档按任务号与操作序号关联本篇目标；已有活跃获取任务时本条 `acquire_pdf` 记 `skipped` 并等其结束后再判 `archive`）；`archive` 仅在已有校订全文（`READY` / `proofread`）、正在建档或最终无主 PDF 时记 `skipped`（未校订初稿仍排解析，遇到 `interrupted` 获取任务且尚无主 PDF 时持续等待不跳过也不自动重启，可恢复错误记录警告并有界重试、保持 `pending`）；轮询采用指数退避且不重复写 `task-start-requested`。仅持有执行运行时租约且开启 `restoreRequestedTasks` 的常驻服务启动时扫描未结清的 `follow_up_state` 续跑。

[intake-lookup-items.ts](intake-lookup-items.ts) 组织 `lookup` 格式逐行条目：暂存分段的每一行（换掉的或去掉的行在确认前丢弃其工作状态），预览阶段以有上限并行（同时最多 4 条，复用 `runBoundedRecognition`）认篇，进度、取消与只有文件的条目相同；带标识的行先用导入预览的只读身份判定在库里找（最近删除与撤回的也算），找到即“已在库”、不查来源，确认时只记为批次成员，成员写入恢复删除或撤回的文献；批次各分段合计最多 200 个非空行；`candidate`、`unrecognized`、`include`、`exclude` 四种决定；确认时把认出的书目或给出的标识、标题换进条目，没认出又没决定加入的记为 excluded（`lookup-unrecognized`、`lookup-candidates`）。`lookupView` 给出条目的 `lookup` 投影，`lookupSummary` 给出预览与报告的逐行计数。`addLiteratures` 是 CLI 与 MCP 的同步包装：建批次（透传可选 `folder_ids` 复用批次校验与归入）、交文本、等认篇、确认，结果逐行列出加入与没加入的行。

文件引用是来源里的编号而不是路径时（一段、不是文件名、不含 `:`），按“编号/文件名”与交来文件的相对路径逐段比较，只有比到编号那一段才算路径匹配，其余照旧走文件名配对。适配器结果带 `optional_group_references` 时（Zotero），条目引用没交来的分组只略去那一处归属，其余格式缺分组仍是 `intake-group-missing`。收到时被拒绝的文件条目在公开投影里带 `reason`。`file_only` 的书目条目（Zotero 的独立 PDF）与预览前交来的文件照常配对；配上时文件留作只有文件的条目、默认入库并认篇，书目条目不再单独入库；没配上时记为 excluded（`standalone-file-missing`）。

`zotero-api` 批次的批注：预览按种类、评论、原文、位置形状与外部编号（`external_object_mappings` 的 `annotation`）先判定，其余等文件；确认时把等文件的批注记在条目的 `work.annotations`。文件结清、并且就是这篇文献主 PDF 的字节（sha256 相同）时，读页面框换算位置，经 `MarkService.manageForIntake` 建批注（同一事务登记 `intake_batch_objects` 的 `mark`），再写外部编号；批注编号由来源库与 Zotero 批注编号确定，重放不重复。结果记在 `work.annotation_result`，运行中的批次按它实时汇总 `summary.annotations`；批次结束时仍在等的计为 `file-missing`，进程中断时未处理的已结清文件在结束前补做。其他格式的批注计数不变。

[intake-file-items.ts](intake-file-items.ts) 组织预览前的 PDF 暂存、安全相对路径配对、有上限并行认篇（`INTAKE_RECOGNITION_MAX_CONCURRENCY = 4`，`runBoundedRecognition`）、认篇进度与取消（含进行中时的 `recognition.current: {file_name, step}`，取交来顺序最靠前的文件，非进行中时为 `null`）、条目决定及终态清理。不带来源的 `file` 批次按交来顺序由文件名为默认名称（单文件去扩展名，多文件为“第一个文件名 等 n 个文件”），改名后不再更新。书目确认后复用文件通道和 metadata CAS 接纳保留的字节；按 sha256 对应主 PDF 或补充材料，保留冲突。认篇结果存于条目，确认不再查询来源。

可能重复的候选保存在条目工作状态，预览不建文献，确认按顺序重判。merge/new 决定保留来源入口与时间；未决定的条目不入库，终态保留数据和暂存 PDF 三十天。结束后补决定仍写原批次的报告与成员，通过专用的待决定接纳入口完成，不重开批次；PDF 准备在写入准入之外进行。单篇网页预览返回候选，保存前要求决定；保存时的重判、身份与条目检查点共用短写入准入，避免并发请求自动新增近似文献；PDF 字节认篇后新发现的重复也在接纳事实之前拒绝，调用方可用新的 request_id 提交明确决定。

保存的筛选通过 `query-operations.ts` 的 `filters` 列出，通过 `maintenance-operations.ts` 的 `filters` 新建、改名、替换条件、删除或导入。
