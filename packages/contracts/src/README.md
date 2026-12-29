# 共享合同源码

定义跨模块传递的身份、文档、知识、提取、操作与检索结构及其边界解析。

## 内容入口

- [index.ts](index.ts)：包公开导出与基础合同。
- [sha256.ts](sha256.ts)：`sha256` 十六进制摘要；有 SubtleCrypto 时用它，没有时（经 HTTP 的 IP 访问）用纯 JS 按 1 MB 分段计算，段间让出主线程，结果相同。
- [exact-keys.ts](exact-keys.ts)：内部精确键校验模块，提供逗号连接与空字符连接两种显式策略供各合同模块复用并保留各自错误构造。
- [library-table.ts](library-table.ts)：页面、保存筛选与有序范围共用的 `LIBRARY_SORTS` / `LibrarySort`（含 `added-desc/asc`、`author/venue/publisher-asc/desc`、`opened-asc`）、`IntakeOrigin` 与 `LiteratureChildCounts`。`parseLibrarySearchRequest(value)` 接受全部 `LibrarySort`，页面条目另带可空 `added_at`、`last_opened_at`、`intake_origin`、布尔 `software` 与（仅在 `has_children` 为真时的）`child_counts`；`collected_at` 表示首次选用时间，`intake_at` 表示最早书目观测，`library-sort-scope-limit` 表示当前命中范围需要缩小或使用支持的排序。`index.ts` 的 `SkippedCompletionReason` 同时包含 `software-item`。
- [folders.ts](folders.ts) / [filters.ts](filters.ts)：分组与保存筛选的操作、版本 1 导出格式和精确键解析；分组的机器结果按成员分页，下载文件按文件夹嵌套成员。
- [tags.ts](tags.ts)：受控与自由标签词表（`Tag.controlled`，旧数据缺省 `true`）、人工免证据赋值（`origin: "manual"` 允许空 `evidence`/`reason`）、空列表 `items: []`、可选 `suppressed_tag_ids` 以及 `promote` 词表变更。
- [shared-view.ts](shared-view.ts)：共同视野合同（`SharedView`、`SharedShow`、开关设置与 HTTP MCP 工具请求/返回解析）；限定单页选中/划线/摘录/前后文/附注/地址上限，净化或拒绝 `session` 参数、凭据与外部主机，阅读锚点与批注同形校验。
- [literature-summary.ts](literature-summary.ts)：文献公开批量读取的最小书目投影，只含稳定 ID、已有标识、题名与年份。
- [library-trash.ts](library-trash.ts)：文献与移除附件/笔记“最近删除”的写请求与回执（`delete`/`restore`，1–1,000 个不重复 ID），以及 `list`、`list-attachments` 和 `count`（含 `attachments_total`）读取的精确键解析。
- [attachments.ts](attachments.ts)：文献文件附件与链接的合同（`AttachmentOperation`、上限常量、名称与 `http`/`https` 网址校验及列表/对调结果解析）。
- [notes.ts](notes.ts)：文献 Markdown 笔记的合同（`NoteOperation`、正文与标题规范化、显示标题与摘要截取、作者种类、`sciretriever-notes` 版本 1 全库分页导出及 Markdown 渲染）。
- [accounts.ts](accounts.ts)：多账号管理员看库响应与请求的严格合同（`AccountLibraryStats`、`AccountMonthlyUsageEntry`、`AccountUsageHistory`、`AccountMeasureDiskResult`、`AccountsDataRoot`、`AccountsDataRootUpdateRequest` 及数据根三个原因码常量）。
- [writing.ts](writing.ts)：写作的合同（ADR 0088）：稿件、文件、引用与编译的请求和返回、路径规则与上限、共享文档的字段名、`sync` 的消息种类与关闭码、错误码。[writing-agent.ts](writing-agent.ts)：`agent/` 各条的请求与返回，经 `writing.ts` 导出。
- [duplicates.ts](duplicates.ts)：疑似重复扫库与合并的公开合同（`DuplicatePair`、`DuplicateSide`、`DuplicatesScanResult`、`DuplicatesQueryRequest`/`Result`（含可选 `possible_duplicates_updating?: true`）、`DuplicatesMergeRequest`/`Result`、`DuplicateScanOperationRequest`、`PossibleDuplicateCandidate` 及 `LiteratureDetail` 共用的 `possible_duplicates` / `possible_duplicates_updating` 解析器）；同时在 [operations.ts](operations.ts) 纳入单操作 `duplicate-scan` 加工任务类型。
- [abstract-fill.ts](abstract-fill.ts)：成批补摘要的请求、计数与进度。
- [task-page.ts](task-page.ts)：任务列表与任务详情的读取：任务种类、一个任务的结果（`TaskSummary`）、与任务同列的入库批次、需要人处理的（`TaskAttention`）与忽略、任务里的文献分页（`TaskPaperPage`）、一篇的过程（`TaskPaperProcess`：来源、浏览器步骤、各步的数、没成功的原因与能做的事）。只有代号和数，句子由页面写。
- [import-sessions.ts](import-sessions.ts)：供现有纯适配器使用的内部类型别名；实际模型与 parser 归 intake.ts，不提供旧 wire 字段。
- [capture.ts](capture.ts)：单篇网页入库的原始页面输入、预览（含 `matched_by: "identity" | null` 与可选 `possible_duplicates`，仅严格身份命中时 `found: true`）、请求 UUID 与文件声明、补全/接纳结果（含 `matched_by`、`library_title` 与可选 `possible_duplicates`，不接受 `duplicate_decision`）；PDF 页面在认篇之前返回 literature_id 为 null 的独立待交文件形状，有标题的网页立即保存；空条目由页面适配后的应用边界拒绝。web-capture 的用户 provenance 仍由 index 中的封闭 observation 合同校验。
- [intake-page.ts](intake-page.ts)：原始 WebPageData 的精确键、URL、meta/JSON-LD 数量与 UTF-8 字节上限；保留原始标签值，不在合同层解读页面；拥有上传文件名、相对路径校验与来源地址脱敏。`index.ts` 导出的 URL 解析复用已有来源地址校验。
- [intake-withdrawal.ts](intake-withdrawal.ts)：撤回/恢复预估与撤回/恢复报告的精确键、八种保留原因、对象计数及最多 200 条有序保留项目；registered 标记旧批次的保守范围。
- [bibliography-formats.ts](bibliography-formats.ts)：入库接受的书目格式名（含 `endnote-tagged`、`endnote-xml`、`noteexpress`），以及网页与服务端共用的认格式（扩展名优先，`.txt`、`.xml` 与认不出的扩展名看第一行）和读字节（UTF-8 去 BOM，不是合法 UTF-8 时按 GB18030；`bibliographyEncodingAccepted` 只对 CSL JSON 拒绝 GB18030）。
- [intake.ts](intake.ts)：统一批次、条目、来源、分段、纯适配器、报告、文件状态、状态/结果、进度、端点与错误码；source 可为 null，由服务形成一次性来源。`parseIntakeCreate` 接受 `folder_ids`（上限 `INTAKE_LIMITS.folder_ids = 100`）与 `path_folders?: boolean`（配合 `intake-path-folders-parent` 400 错误码及 `IntakeSummary.path_folders: {created,reused,placed} | null`），不再接受 `confirmation`；`parseIntakeBatchListFilters` 与列表查询合同支持 `states` 与 `kinds` 筛选，不再接受 `needs_decision`；端点与错误码表移除 `/confirm`、`/items/:item_id/decide`、`intake-decision-invalid`、`intake-recognition-pending` 与 `intake-decision-required`；`IntakeBatch` 与 `IntakeBatchSummary` 保留历史读取兼容字段并含 `folder_ids`、`file_items` 与 `recognition`（`IntakeBatchRecognition | null`），另有只在适用时才出现的 `first_title` 与 `lines`（`IntakeBatchLines`）。也拥有范围词频与 PDF 获取范围/预览合同，以及预览与报告的 `records.clues_unread`（六种读不出原因，逐项列出，合计校验）。`lookup` 格式另有 `INTAKE_LIMITS.lookup_lines`、错误码 `intake-lookup-too-many`、条目的 `lookup`（`IntakeLookupItem`）、报告条目的 `line` 与 `candidates`（`lookup-candidates` 候选列表）、摘要的 `lookup`（`IntakeLookupSummary`）与本机同步入口的 `IntakeLookupResult`。从参考文献单篇入库另定义了 `IntakeReferenceSource`（`{kind:"reference",literature_id,reference_id}`，挂在 `import` 批次的 `request.source` 以及条目与报告项的 `source`）、`extractDois`（与 PDF 线索和 `lookup` 行共用的规范 DOI 提取）、`AddFromReferenceRequest`（含可选 `doi` 校验与规范化）与 `AddFromReferenceResult` 及其精确键解析器。Zotero 适配器另用 `IntakeFile.md5` 与 `IntakeItem.file_only` 两个可选字段；`IntakeAdapterResult.optional_group_references` 表示条目可以引用没交来的分组（那一处归属略去）。收到时被拒绝的文件条目带可选的 `IntakeBatchItem.reason`。
- [browser-steps.ts](browser-steps.ts)：Agent 操作网页时留下的一步 `BrowserStep`（`WorkbenchActionRecord` 加 `session_id` 与可选 `frame`），以及截图地址 `browserFramePath` 与两个编号的严格校验（编号会成为目录名与文件名）。
- [literature-recognition.ts](literature-recognition.ts)：入库后重新识别的请求（1–1,000 个不重复 ID 或全部书目待补）、加工目标 `recognize-literature` 与 `read-bibliography-from-text` 的请求、逐篇结果、跳过/读不出原因与任务计数的汇总函数。
- [acquisition.ts](acquisition.ts)：当前/待生效来源与有界安全获取轨迹，供配置、任务和浏览器读取。
- [document.ts](document.ts)：文档合同。
- [document-read.ts](document-read.ts)：固定文档与证据的有界读取；可选文本等级、初稿计数与角色覆盖说明按精确键解析，片段核对依据按等级分开校验。初稿差异使用独立审计请求/结果合同，规范 JSON 分片收齐后解析；不改变普通读取请求与游标的形状。
- [sentence-split.ts](sentence-split.ts)：分句规则 `sentence-split-v2`（规格 3.5；v1 的各条，加上句点后紧跟引用号时在引用号之后断开、句点加空白后是行内公式时断开），只给显示用的句号，服务端与网页共用的唯一实现：`splitSentences(text, {whole})` 返回 JavaScript 下标的句子范围，`splitSentencesUtf8` 与 `utf8Offset` 换成 UTF-8 字节，`sentenceNumbers` 给出一个范围碰到的句号（从 1 起）；`SENTENCE_SPLIT_RULES` 是存下的文件可以记的规则（规则改变不使文件过时）。
- [alignment.ts](alignment.ts)：全文译文小块对齐合同 `DocumentAlignmentFile` 与分块规则 `align-chunk-v1`（`alignChunks`、`utf8Indexer`、`utf8RangeToIndices`），同时导出公式扫描 `formulaSpans`（沿用原 `align-chunk-v1` 的 `$…$` / `$$…$$` 扫描行为），供 `alignChunks` 与跨区译文切分共用。
- [key-terms.ts](key-terms.ts)：重点词匹配 `key-term-match-v1`（规格 10.7）：`matchKeyTerm(text, term)` 与 `markKeyTerms(text, terms)`（排好序、不重叠，先列的词优先），范围是 JavaScript 下标；拉丁等有词界的文字不分大小写、从词首匹配、词尾可多 `s` 或 `es`、不在词中间；中日韩文字逐字匹配。
- [reading-layers.ts](reading-layers.ts)：阅读层文件 `DocumentLayersFile`（`LAYERS_FILE_SCHEMA_VERSION` 4：ADR 0073 的按段写，依据按 ADR 0074 为原文摘录的位置；`sentence_rule` 取 `SENTENCE_SPLIT_RULES` 之一）与 `describe.layers` 摘要的严格解析、三个提示词版本、类别 `LAYERS_POINT_KINDS`（七种）与关系 `LAYERS_RELATION_WORDS`（六种）、长度规则 `layersTextFits`（`layersStatementFits` 40 字或 20 词、`layersReasonFits` 60 字或 30 词、`layersLabelFits` 8 字或 3 词）与 `layersLabelInStatement`，以及各项上限（每段至多一条批语、一份至多 2,000 条、主干 3–5 条、依据 1–2 处摘录、每处至多 300 码点（`LAYERS_EVIDENCE_QUOTES`、`LAYERS_EVIDENCE_QUOTE_MAX`）、`see` 至多 3 件、关系每条批语至多 3 条、`summary` 400、局限至多 5 条各 200、精读建议 300、数据至多 8 行、重点词 40 码点且每项至多 2 个、一份至多 40 段或 12,000 码点、正文少于 3,000 码点不做）。
- [reading-layers-read.ts](reading-layers-read.ts)：文档读取 `layers` 的请求与三种结果（`overview`、`outline`、`markdown`）的精确键解析（批语带 `unit_id`、`paragraph`、`reason`，节旨 `LayersReadSection`），以及 Markdown 文首的机器说明。
- [draft-document.ts](draft-document.ts)：两级文本、schema 3 初稿引用、初稿内容、差异与形成回执的严格合同；初稿用显式解析入口，原 `parseDocumentRef` 仍只接受 schema 2。片段核对依据按显式版本校验。
- [form-drafts.ts](form-drafts.ts)：显式补形成初稿的预览、任务请求、互斥范围计数与逐部分回执合同；请求解析在 `operations.ts`，保存的范围由 `intake.ts` 共用解析。
- [draft-facts.ts](draft-facts.ts)：初稿默认文本的五项计数、PDF 部分的默认版本投影与四个排序键；列表、详情与建档状态共用同一合同。`index.ts` 中的五个新筛选只在有效显式取值时进入规范化查询，省略时保留旧请求与 selector 的编码。
- [raw-parsing.ts](raw-parsing.ts)：双 profile 原始解析与中性区块合同，校验坐标、页码、资源引用和不可变清单身份。
- [archive-text.ts](archive-text.ts)：source/叶块、整理操作与快照、逐页改字与处置、停止原因及实际用量的严格合同；新服务使用，发布与传输接入另行实施。
- [processors.ts](processors.ts)：知识产物合同。
- [snapshots.ts](snapshots.ts)：综合产物合同。
- [operations.ts](operations.ts)：操作合同。
- [extraction.ts](extraction.ts)：提取合同。
- [retrieval-context.ts](retrieval-context.ts)：材料检索上下文合同。
- [index-refresh.ts](index-refresh.ts)：发布后全文索引的非秘密队列状态与严格解码；源 revision 和请求序号独立，失败只携带技术原因码。

## 放置边界

`archive-text.ts` 定义中性 source/叶块、整理操作、断段、页校订与停止合同；`archive-publication.ts` 定义 V2 文本清单、校订版本、整理查询/人工 CAS、预计消耗与进度。`archive.ts` 的新请求采用 schema 2，步骤拆分为两道 `ARCHIVE_LANE_1_STEPS`（`arrange → proofread → render → metadata → references → tags`）与 `ARCHIVE_LANE_2_STEPS`（`layers → translate → align`），合为 `ARCHIVE_STEPS`；历史步骤仅作读取。`index.ts` 的 `TaskProgress` 为建档任务增加可选 `published` 计数（完成第一道的篇数）。`structure-annotation.ts` 按 schema 分派历史注释与整理派生注释，新角色不自动映射旧角色。

修改字段需要同步生产者、消费者、序列化和持久化兼容；不要把厂商原始响应或机器绝对路径放进中性合同。

`processor-transfer.ts` 定义固定结果/导出的有界 UTF-8 传输请求和回执，区分结果 hash 与传输封套 hash，不引入网络或文件访问。

- [proofread.ts](proofread.ts)：校订区块与版本、来源、失败和方法的中性合同；耗时不进入内容或版本身份。
- [metadata-types.ts](metadata-types.ts)：出版形式与文章性质的封闭枚举及统一中文名称；主元数据与 LibraryQuery 均使用新字段；旧字段不兼容。

- [document-structure-v2.ts](document-structure-v2.ts)：校订稿片段、页码区域、来源与 UTF-8 区间的结构校验；章节角色固定留空，由后续独立结构注释提供。v5 长文档由显式 parseLongDocumentStructure 接受混合核对依据，旧解析入口仍拒绝新增取值；页状态由文本存储使用配对版本验证。片段/切片/证据的版本化读取可返回这些取值，旧的无版本位置解析与加工逐值核对仍保留三取值边界。

- 文档输入按 schema 判别旧固定版本与直接引用校订版本的新表示；`document-structure-v2.ts` 定义区块结构，`page-region-v1` 采用公开 1 起计页码。

- `section-roles.ts`：正文/补充材料的封闭章节角色；结构注释消费此合同，不改写文档表示。

`section-roles.ts` 与 `structure-annotation.ts` 定义正文/补充材料的封闭角色、独立注释、图表和引用文本；注释绑定固定 DocumentVersion，独立计算 hash，不改变全文表示与证据 ID。

- `metadata-fields.ts`：逐字段来源/冲突/锁定及人工编辑的严格合同；空值可以人工锁定，非法字段、枚举与重复编辑均拒绝。

`canonical-bounded.ts` 提供带字节、深度、节点和数组预算的规范 JSON 编码；Extraction 与完整算子结果分别使用自己的边界，不能让新增核对字段触发另一接口的更小节点上限。

`library-counts.ts`、`folders.ts` 约定库计数、目录与阅读历史；`snapshots.ts` 将显示名称与不可变快照定义分开；`actor.ts`、`agent-conversation.ts`、`reading-status.ts` 约定操作者和阅读过程的读取投影；`processor-reading.ts` 约定全文／检索范围，`processor-value-checks.ts` 与 `processor-outcomes.ts` 约定六种核对状态和按文献去重的三种结果计数。

`source-configuration.ts` 定义来源目录、单源编辑、测试回执与配置应用状态的封闭中性合同；凭据字段只有存在性与替换/清除动作。

`source-results.ts` 定义元数据任务请求、安全来源进度、最终 PDF 渠道、任务来源汇总与来源统计；比例显式带分子分母，历史无记录可区分，所有问题沿用 source-configuration 的安全诊断。`parseTaskCitationSourceCooldowns` 解析任务详情的来源冷却状态和有界待补查样本，保留字段的省略语义。

`screencast.ts` 定义人类观看的认证握手、订阅、二进制 JPEG 封套、直接输入及控制/连接状态，包含严格边界解析；它与 Agent 的 WorkbenchObservation 分离。
\n`document-layout.ts` 定义普通 Markdown 的文章信息、图表分组（表的分组可带表注区间）和逐条页脚注 UTF-8 区间；新文档通过 describe 返回，outline 的无原标题项以 null 表示。\n
`intake.ts` 定义统一入库批次、文件与报告、显式路由清单，以及获取 PDF/解析任务的范围计数。`library-counts.ts` 提供共用的 `FullTextCounts`、`MaterialLevel` / `MinMaterialLevel`、`resolveQueryMaterialLevels`、`LibraryCounts.material_levels`（交叉计数，仅校验单调性 `proofread <= text <= original <= total`）与关系校验；批次及文献库的 `full_text` 按论文，批次 estimates 与文献库状态、`with_primary_pdf`、`material_levels` 按版本。`LibraryQuery.min_material_level` 与兼容字段 `has_primary_pdf`、`text_levels` 按版本筛选；省略或 null 不增加规范化字段。

`LibraryQuery.needs_metadata` 与文献摘要/详情的同名可选字段用于书目待补；文献摘要/详情另带可选布尔字段 `bibliography_from_original_text`，表示书目仅来自 PDF 原文、尚无文献信息来源记录；省略时不增加查询序列化字段。`post-parse-recognition`、`file-recognition` 与 `original-text-recognition` 是封闭的用户来源类型，要求来源记录引用和输入 hash；`source_kind = "analysis"`、`source_name = "original-text"` 另要求 `parameters_sha256`（字段状态复用 `source = "authority"` 并在裁决中排到最低优先级），不接受任意自定义来源。
