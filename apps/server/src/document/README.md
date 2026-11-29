# 可读文档与证据

提供初稿与校订稿固定版本的正文、片段、资源与证据读取。解析操作先提交原始解析，再独立形成初稿；complete 校订稿仍显式发布为校订文档。文本等级按固定版本的 schema 判定，不随默认关系变化；初稿形成与公开读取须一起部署。建档编排在 archive 模块。

## 内容入口

- [limits.ts](limits.ts)：发布和读取共享的正文、结构字节上限。
- [draft-builder.ts](draft-builder.ts)：独立的初稿纯构建器；从调用方给定的 raw reader、PDF 页面检查与固定资产声明形成 Markdown、结构、核对依据、差异与表示身份。只读取输入，不写库、发布或调用模型。`rebuildDraftDocument` 仅凭固定引用与初稿内容重建，不访问页面工具或原始区块文件。
- [draft-publication.ts](draft-publication.ts)：核验指定原始解析与固定 PDF，复用逐页校订的页面工具，调用纯构建器，以 create-if-absent 发布不可变内容、正文、结构并沿用原始图片。同事务登记版本、事实、当前指针及默认关系；相同身份复用。每个资产串行，取消保留已提交事实，关闭中断并等在途清理；索引请求失败只记录警告。
- [proofread-builder.ts](proofread-builder.ts)：历史 complete 校订版本到 v2 结构的确定性构建，保存区块 ID、页码与区域。
- [service.ts](service.ts)：`document parse` 的操作边界。本次部署 profile 发布或复用成功后形成初稿；其它 profile 或本次失败不回退旧原始解析。逐 profile 的回执之外返回独立 `draft`，初稿失败不改变解析结果。
- [read.ts](read.ts)：统一文档与证据读取、部分分页、校订对照和初稿保存差异的有界读取。describe 给出等级和初稿计数；初稿 outline 没有角色，按角色读 segments 时返回整篇与固定覆盖说明。
- [proofread-publication.ts](proofread-publication.ts)：完整校订版本到固定文档的显式发布与默认版本 CAS；索引刷新失败单独报告，不撤销有效文档。
- [location.ts](location.ts)：统一存储页码到公开页码的转换。
- [storage.ts](storage.ts)：文档存储协作接口。
- [verification-cache.ts](verification-cache.ts)：有界校验证明、LRU 淘汰与同版本首次核验合并。

`storage.ts` 的 `commitDraftVersion` 校验固定初稿内容与产物字节，worker 在同一事务登记版本、资源闭包、计数、当前指针与默认关系，复检原始解析仍为当前并按两个独立 CAS（初稿当前、文档默认）更新。`sqlite/document-defaults.ts` 由原始解析当前切换、初稿登记与校订发布各自在自己的事务里调用：有效完整校订稿优先，其次有效当前初稿，两者都没有则删除默认关系。重新解析会先失去旧默认，新的初稿失败时返回 `document-missing`。旧固定版本的字节与证据不变。

`application/jobs/drafts.ts` 提供显式补形成：预览只读候选元数据，创建时固定文献、PDF 部分与原始解析；执行复用本模块的初稿发布，不调用解析、模型或网络。`currentDraftMethod` 与 `currentDraftMethodHash` 为 builder 和旧方法筛选提供同一份方法定义，不为预览构建文本。HTTP 预览 `/api/v1/query/form-drafts-preview` 与创建 `/api/v1/maintenance/form-drafts` 只走 Web/维护认证；CLI 为 `form-drafts preview|start`，MCP 为 `form_drafts_preview`（read）和 `form_drafts`（operate），设备经 `/mcp`。CLI start 等待本进程内的持久任务结束；HTTP/MCP 返回已创建任务，由原运行时继续执行。任务读取返回逐部分回执，取消保留已提交版本。

显式校订稿发布先读默认关系：HTTP `POST /api/v1/query/document-default`、CLI `document default` 或 MCP `document_read/default` 返回当前 revision。发布请求的 `expected_default_revision` 填这个值，当前默认是初稿时也一样；只有没有默认关系时才用 null。HTTP `POST /api/v1/maintenance/document-publish-proofread`、CLI `document publish-proofread` 与 MCP `document_publish_proofread` 共用发布 owner；`publication-conflict`（HTTP 409）要求重读默认关系、确认当前校订输入后重试。默认 CAS 失败保留已经登记的固定版本，不把登记成功当作默认更新成功。建档自己的发布在写入范围内读当前 revision，不复用解析前的旧值。

`draft-leaves-v1` 的可读性核验使用 `rebuildDraftDocument`，只从固定初稿内容重建，不调用 PDF 页面工具；核验初稿计数、正文、结构和原始解析 ID/hash/part 绑定。初稿证明的文件指纹包含 PDF、全部图片、正文、结构和初稿内容；缓存命中仍比对 SQLite 原始解析声明与版本事实，并计入相同逻辑字节预算。缓存只略过未变化文件的字节重算，不放松单独交付资源时的实际字节核验。`draftDifferences` 再核验所交付的初稿内容字节，按合并片段中叶块的保存顺序组织差异，返回规范 JSON 的 UTF-8 字节分页；游标绑定固定版本、表示 hash、片段与位置，不重算对比。校订稿不提供初稿差异，初稿不提供 corrections。

本模块的公开 describe、outline、segments、slice、resources、resource-bytes 和 evidence 支持初稿。内部 `withVerifiedTextVersion` 为全文索引、查找、身份核验与外部提取显式开放两级固定文本，使用相同的整篇核验与预算。`withVerifiedVersion` 仍只接纳校订稿，包括同一读取范围已缓存初稿的情形；加工输入与逐值核对不会隐式取得初稿准入。结构注释对初稿返回 `document-unsupported`，不会读取正文或调用模型。

**全文的译文（ADR 0068，规格 9.6）**：`DocumentReadService` 的第四个依赖是 `translation/document.ts` 的 `DocumentTranslationStore`，HTTP、CLI、MCP 经同一 `executeQuery` 读取。

- `describe` 多 `translation: {target_language, state, units, translated}`；`target_language` 取当时的 `[translation].target_language`，`state` 为 `none|stale|complete|partial|same-language`，初稿恒为 `none`。
- `document-translation`（HTTP `POST /api/v1/query/document-translation`、CLI `document translation`、MCP `document_read` 的 `translation`）是与 `draft-differences` 一样的专门合同：请求 `{document_version_id, section_id, limit, cursor}`（`section_id` 为 null 时整篇，否则按单元首叶块所在章节），返回 `{document, text_level, machine_translation: true, target_language, state, units: [{unit_id, segment_ids, translation}], total, next_cursor}`。一页最多 `limit`（≤200）个单元，且译文合计不超过 64 KiB（至少一个）。`none`、`stale` 时 `units` 为空。
- `slice` 可带 `text: original|translation|bilingual`，不带等于 `original`，结果与原来逐字节相同。后两种：范围、`actual_range` 与续读位置仍是原文 UTF-8 字节；结构字节与不翻译的内容原样复制，可译单元整段换成译文（`bilingual` 为原文一段、译文一段；标题只保留原文那一行，译文作为紧随其后的普通段落，不带 `#`，目录不会重复），缺译单元保留原文；一个单元只在整段落在范围内时才替换。结果另有 `machine_translation`（同语言为 false，正文即原文）、`target_language`、`untranslated_units`，`evidence` 恒为空数组：译文不能用来解析证据。单个译文段放不进 `max_bytes` 时返回 `document-budget`。`none`、`stale` 时返回 `translation-unavailable`（HTTP 409），不退回原文。

**阅读层（ADR 0069，规格 10.7）**：`DocumentReadService` 的第五个依赖是 `layers/document.ts` 的 `DocumentLayersStore`；只读已存的阅读层，不触发建档或模型调用。HTTP、CLI、MCP 经同一 `executeQuery` 读取。

- `describe` 多 `layers: {state, points, target_language, reason}`；`state` 为 `none|stale|complete|not-applicable`，`reason` 在 `not-applicable` 时为 `long-document` 或 `too-short`，`target_language` 是译文部分的语言，没有译文部分时为 null；译文文件后来被替换时仍给出，只是依据的译文位置在读取时退回整段译文（`aligned: false`）。初稿恒为 `none`。
- `document-layers`（HTTP `POST /api/v1/query/document-layers`、CLI `document layers`、MCP `document_read` 的 `layers`）：请求 `{document_version_id, part, text?, format?, limit?, cursor?}`，`part` 为 `overview|outline`，`text` 为 `original|translation|bilingual`（默认 `original`），`format` 为 `json|markdown`（默认 `json`），`limit` 为 1–50（默认 20，只用于 `outline`），`overview` 的 `cursor` 只能为 null。每个结果都有 `document`、`text_level`、`part`、`text`、`format`、`state: "complete"`、`machine_written: true`、`model`、`prompt_version`；后两种文本另有 `machine_translation: true`、`target_language` 与 `untranslated`（这一页没有译文的批语、节旨与提要项数）。
  - `overview`：`title`（书目题名）、`keywords` `{source, items}`（`source` 为 `author`：结构注释里角色为 `keywords` 的片段，一段一个词，去掉引导；`machine`：作者没有列时阅读层里机器写的；都没有时为 null、`items` 为空）、`summary` `{text, key_terms, units: [{unit_id, paragraph}]}`、`primary`（3–5 条主干批语，每条另带 `basis`：它的第一条依据，字段同依据，另有 `fallback`）、`data` `[{quantity, value, source}]`（`source` 为 `{kind: "unit", unit_id, paragraph}` 或图表引用）、`limits` `[{text, units}]`（机器读完全篇后的评判）、`advice` `{text, not_given, key_terms, units, places: [{text, target}]}`（2026-11-29 起不再写，新写的阅读层里为 null 与空列表；`target` 为 `{kind: "section", segment_id, section_id, title, paragraph}` 或图表引用 `{kind: "block", segment_id, block_kind, paragraph}`）与 `sections`（有批语或节旨的每一节，`{section_id, title, statement, label, points}`，`statement` 与 `label` 是节旨与它的题，没有时为 null）。批语为 `{number, unit_id, paragraph, statement, reason, key_terms, section_id, section_title, primary, label, kind, relations: [{word, targets: [{kind: "point", number, paragraph} | 图表引用]}]}`，`paragraph` 是它所批的段的段号，不带依据，一次给全。
  - `outline`：`points` 每个另带 `evidence`：`sentence` 为 `{kind, unit_id, segment_ids, start_utf8, end_utf8, paragraph, sentences, text}`，范围是原文 UTF-8 字节，`segment_ids` 是范围碰到的片段，`paragraph` 是单元首片段在本版本里的序号（从 1 起），`sentences` 是按现行分句规则 `sentence-split-v2` 算出的显示句号（依据是模型摘录在段里的位置，可以是一句的一部分）；`block` 为 `{kind, segment_id, block_kind, caption, paragraph}`。结果的 `sections` 是这一页的批语所属各节的节旨（`{section_id, title, statement, label}`），`evidence` 是这一页依据所碰到片段的证据引用，与 `slice` 的相同，可以照常解析。按批语分页，`total` 与 `next_cursor`，一页最多 `limit` 条且不超过 64 KiB（至少一条）。
  - `translation`：批语的 `statement`、`reason`、`label`、节旨、`summary`、`limits`、`advice` 的文字与数据的 `quantity` 换成译文版本并标 `translated`；`keywords.items` 换成机器写的词的译文版本或作者的词所在片段在库里的译文（同样去掉引导），`keywords.translated` 在每个词都有译文时为 true（`value` 与 `basis` 不译）；去处只留译文里找得到的，文字换成译文的；没有译文的保持原文；`key_terms` 换成译文版本自己的重点词；`sentence` 依据的 `text` 为确认过的那几句译文（`aligned: true`），没有确认的位置时为这个单元的整段译文（`aligned: false`），单元缺译时保持原文（`translated: false`）。位置只在译文部分依据的译文文件仍是库里这一语言的当前译文时才用。`bilingual`：原文字段不变，另加 `translation`（批语 `{statement, reason, key_terms, label}`、节旨 `{statement, label}`、提要 `{text, key_terms}`、局限 `{text}`、精读建议 `{text, key_terms, places}`、数据 `{quantity}`；`keywords.translation` 是按下标的各词译文，没有的为 null）与依据的 `translation: {text, aligned}`。证据引用始终是原文的。
  - `format: "markdown"`：返回 `markdown`、`total`、`next_cursor`。首行引用块写明批语与提要是机器写的（后两种文本加“译文为机器翻译。”），然后是题名、一行关键词（`关键词：词 · 词`，机器写的为 `关键词（机器写）：…`，对照时另起一行写译文）、`## 提要`、`## 数据`（三列表）、`## 局限`（先一行 `*评判：通读全文后所写，非作者所述。*`；没有数据或局限时那一块不排），不再有精读建议，再是章节标题（`##`，章节变了才写）与一行 `*节旨：…*`、`**¶段号** ● 〔类别〕批语 理由`（● 只在主干上）、关系一行（如“（承接 ¶41；见 图 ¶20）”）与以引用块排出的依据，依据末行写 `— ¶段·句`。`outline` 按批语分页，第一页带题名与提要；`overview` 只有提要、节旨与批语，不带依据。
  - 没有阅读层（`none`、`stale`、`not-applicable`）返回 `layers-unavailable`（HTTP 409），错误体带 `state` 与 `reason`（CLI 的错误 JSON、MCP 的 `failure` 同样带）；`text` 取后两种而没有译文部分时返回 `translation-unavailable`（HTTP 409）。

`read.ts` 的内部 `withReadScope` 供知识／结果读取在一次逻辑操作内复用已核验文档；最多保留 16 份、32 MiB 的正文与序列化结构计量，结束即清空。带独立预算计量的检索不走此复用。

`storage.ts` 在同一实例与 FileStore 内跨请求缓存整篇校验证明，键绑定 document_version_id 与 representation_sha256。每次仍核对版本声明、builder、限额及表示 hash，并通过索引查询校对稿的 complete 状态、content hash、part 绑定及 manifest/blocks 描述。正常校对稿写入只追加版本，派生资源只能补登记且不能覆盖；缓存仍比较上述 SQLite 绑定，不仅依赖这一写入约定。

证明记录 PDF、全部资源、正文、结构、校对稿 manifest 与 blocks 的 bigint dev/ino/size/mtimeNs/ctimeNs。每次命中通过文件 owner 的无符号链接路径与单硬链接检查，逐个比对指纹；变化或核验失败清除旧证明，完整校验通过后才能重新写入。首次完整核验前后也比较全部指纹和校对稿绑定，拒绝核验中变化。命中不读 PDF/图片字节，也不重建结构；正文和结构从受限缓存复制交付，调用方修改返回值不会污染证明。材料字节 POST 和独立图片使用 verified artifact reader 做 hash 及读中和结束校验。材料字节 GET 复用同一固定资产绑定，由 FileStore 校验大小和读中指纹。覆盖全文的 GET 同时核对流的 SHA-256，部分字节的全文校验由读取方完成。

缓存默认最多 16 条、32 MiB，按正文、序列化结构、声明和指纹的字节计量淘汰 LRU；JavaScript 对象有额外开销，但数量和内容规模均有界，超大条目不保留。预算回调在冷读和命中时都提前计入相同的逻辑闭包与校对源字节，不因避免磁盘读取而绕过调用方预算。同版本、同声明的首次核验共享一次；取消一位等待者不会取消其他人，最后一人取消会终止并等待核验清理。FileStore 关闭后证明不能继续使用。完整核验和指纹检查都采用有界并发，并等待全部 reader/指纹操作结束。

指纹检查提供检查时点的一致性，不是跨进程文件锁。保持 dev/ino/size/mtime/ctime 全不变的篡改（例如更高权限或异常存储行为）不在此证明的检测范围内；检查完成后的并发改写由下一次请求的指纹比较发现。资源和 PDF 的字节交付使用各自的独立核验。

## 放置边界

第三方 parser 协议留在 parsing/backends；通用文件/SQLite 实现留在 storage；知识解释留在 analysis。

[上级目录](../README.md)

- `section-rules.ts`、`structure-extract.ts`：结构注释的规则识别、模型边界、继承、前置信息角色、图表与参考文献的纯提取逻辑；由 annotations.ts 接入持久化与正式命令。

新建档的结构注释由相邻 archive/render 的整理结果派生；`annotations.ts`、`section-rules.ts` 与 `section-classifier.ts` 保留历史生成/测试辅助，公开旧写请求已停用，历史 schema 1 注释仍可读。`annotation-read.ts` 提供固定注释有界续读，outline/segments 经同一注释存储返回角色和过滤结果。引用关系仍由后续 Literature 接入负责，注释不拥有文献身份或关系合并。

`storage.ts` 按 builder_version 分派 proofread-blocks-v1、arranged-leaves-v2、source-order-leaves-v3、source-order-leaves-v4 与 source-order-leaves-v5；固定文档从 V2 文本清单重新生成并核对结构/正文和实际渲染的资源闭包，不能将历史 hash 交给新 parser，也不能省略仍被正文引用的图片或声明未使用的截图。v5 长文档的等级仍为 proofread，segments、slice、evidence 可返回未校订页的三种比较依据；核验证明容纳同篇混合依据，加工用的旧三取值守卫不变。校订稿不提供 draft-differences。`read.ts` 同时提供有界 JSON 资源分页与经过整篇核验的完整图片字节流。
