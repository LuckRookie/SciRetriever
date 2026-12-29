# 文献事实与身份

拥有文献身份、元数据汇聚、主 PDF 及内容关系、书目查询和已确认材料的业务接纳规则。

## 内容入口

- [identity.ts](identity.ts)：文献身份接纳，与入库批次成员在同一事务接纳；导入预览复用只读身份判定，来源对应仍须通过稳定标识符冲突检查。
- [intake.ts](intake.ts)：主题、引用及书目导入批次的生命周期与真实入口归属；中断保留已接纳的成员。
- [metadata-rules.ts](metadata-rules.ts)：来源元数据的确定性处理。
- [primary-pdf.ts](primary-pdf.ts)：主 PDF 关系。
- [software-item.ts](software-item.ts)：软件条目共享判定（现读判定：无 `publication_form`、无标识、无主 PDF 且至少有一条 `source_type = "computerProgram"` 的已挂接观测，不另存标记）及 Zotero `computerProgram` 父条目 `data.url` 转链接（`external_id` 为 `<条目编号>:url`，`label` 为空）。
- [query.ts](query.ts)：文献库查询。初稿事实的筛选、排序和范围冻结仅看主 PDF 默认文本。页游标绑定规范化查询、排序及位置。文本搜索在扫描未完时另发窗口游标，供搜索、计数和分面按各自筛选续查。整库窗绑定 FTS 检索词和原始命中的位置，工作集窗还绑定范围与所走的一侧。[library-workset-order.ts](library-workset-order.ts) 提供查询游标与存储共用的工作集时间排序，[library-sort-keys.ts](library-sort-keys.ts) 集中各列排序键的规范化与游标字段编解码。
- [article-identity.ts](article-identity.ts)：下载后的文章身份判断事实。

## 放置边界

外部响应先经 provider 转换；storage 只持久化已确认事实，不自行决定文献合并或接纳。

[上级目录](../README.md)

- [metadata-types.ts](metadata-types.ts)：带版本的来源类型映射，由 `metadata-rules.ts` 导出；未知值保守返回空，原始字符串由 observation 保留。Provider observation 保留 `source_type` 和映射版本；统一元数据、查询与后备匹配使用 `publication_form` / `article_kind`。

- `metadata-fields.ts` / `metadata-service.ts`：逐字段裁决、来源、冲突及人工编辑/解锁；与 identity 共同使用单个元数据发布事务和 revision CAS，不建立第二套元数据。
- [abstracts.ts](abstracts.ts)：只把来源给的摘要补进空着、没有被人改过的摘要字段。
- [repeated-observation.ts](repeated-observation.ts)：引用扩展再次遇到内容相同的来源记录时只算匹配，不再存一条。
- `metadata-proposals.ts` / `metadata-agent.ts` / `archive-metadata.ts`：建档内部的 DSH 元数据提议（方法版本 `archive-metadata-dsh-v5`）；普通文献读固定校订稿全部保留片段与删除叶块，长文档读前 20 页与最后 5 页，逐字段核对片段和 DOI；书目事实字段（含 ORCID/ROR）不猜测，预印本/接受稿/作者手稿按稿件体裁填写 `publication_form`（版本角色另字段记录、不留空），文章类型（`article_kind`）对所有文档统一按正文内容与结构归类并引用对应片段；回答校验不通过或合并裁决后仍缺必填字段时将逐项问题作为短工具回执退回同一会话修正一次，再不合格或仍缺必填字段才按原失败码（含 `metadata-missing:<字段>`）停下。无模型时明确失败，不回退到旧两阶段总结。建档编排由相邻的 `archive/` 模块调用。

- [import-adapters.ts](import-adapters.ts)：中性记录、书目格式和网页原始标签的纯适配器登记；decode 只转换输入，不访问时钟、随机数、网络、文件或数据库。[bibliography-attachments.ts](bibliography-attachments.ts) 读取 BibTeX/BibLaTeX file 与 RIS L1，首个有效 PDF 标为 `preferred: true`，其余有效 PDF 与非 PDF 均作为 `preferred: false` 附件引用并推断媒体类型、脱敏本机路径；CSL JSON 不推断附件。
- [lookup-adapter.ts](lookup-adapter.ts)：`lookup` 格式的纯适配器：按行切分，依次判断 DOI、arXiv 号、PMID、不支持的网址与标题，太短、太长（规范化后超过 500 个码点）与重复的行给出原因，一段超过 200 个非空行整段拒绝（批次合计的上限由入库批次检查）；每个非空行成为一条，`record_index` 为行号减一，`external_id` 为整理后的原文，条目只带给出的一个标识或标题。
- [zotero-adapter.ts](zotero-adapter.ts)：`zotero-api` 格式的纯适配器：一段是 Zotero 接口原样返回的条目与分类。书目先经现有 CSL JSON 规则读条目自带的 `csljson`，规则不接受或没有时，按 Zotero 字段组成 CSL 记录再经同一规则；Extra 的 `DOI:`、`arXiv:`、`PMID:` 行补标识。分类成为分组，自动标签成为作者关键词，手动标签成为用户标签；首选 PDF 取 `links.attachment`，否则取最早加入的 PDF，其余 PDF 与非 PDF 文件均作为 `preferred: false` 附件引用（超过 200 MiB 计 `attachment-too-large`），`linked_url` 生成外部链接，`computerProgram` 父条目自身的 `data.url` 也经 [software-item.ts](software-item.ts) 生成 `label` 为空、`external_id` 为 `<条目编号>:url` 的外部链接，条目下的笔记经 [zotero-html-markdown.ts](zotero-html-markdown.ts) 转为 Markdown（超 200,000 字符计 `note-too-long`），独立笔记计 `note-without-parent`，独立的存储/链接 PDF 成为 `file_only` 条目。批注（`itemType = annotation`）跟随其所在的 PDF（主 PDF、其他 PDF 附件或独立 PDF）进入条目的 `annotations`。读取链接、大小、批注与编号的位置集中在 `ZoteroShape`，本地接口与网络 API 共用。
- [zotero-html-markdown.ts](zotero-html-markdown.ts)：纯确定性 HTML 到 Markdown 转换器，将 Zotero 笔记 HTML 转为规范化 Markdown（支持标题、段落、行内格式、http/https 链接、嵌套列表、引用、代码块、GFM 表格及合并/不规则表格退化、`<img>` 占位、Zotero citation/highlight、行内/块级 `.math` 公式、移除 script/style），并检查 200,000 字符上限。
- [endnote-import.ts](endnote-import.ts)：EndNote 带标记文本（`endnote-tagged`）、NoteExpress（`noteexpress`）与 EndNote XML（`endnote-xml`）的记录读成书目字段，交给 `bibliography-import.ts` 的同一套规则：续行接到上一个字段，作者与关键词按分号拆开，DOI 按线索规则规范化（网址里能认出的也取），类型经 `metadata-types.ts` 归到 RIS 的同一组取值；`endnote-tagged`（`%>`）与 `endnote-xml`（`urls/pdf-urls/url`）的多个附件复用与书目格式一致的规则（首个有效 PDF 为 `preferred: true`，其余为 `preferred: false`），`internal-pdf://<目录>/<文件名>` 以目录为编号配对，不读路径所指的文件；NoteExpress 不读附件。
- [small-xml.ts](small-xml.ts)：只够读记录式导出的 XML 读取器：一次线性扫描，元素、属性、文字与 CDATA；只认五个预定义实体和数字字符引用，拒绝 DOCTYPE（不展开任何实体）；输入长度、层数与元素数都有上限，超出即报错。
- [zotero-annotations.ts](zotero-annotations.ts)：Zotero 批注转成批注写入请求的纯函数：入库前就能判定的原因（种类、评论长度、原文、位置的形状），颜色就近归到五种，按页面框（裁切框与 `/Rotate`）把左下原点的矩形换成阅读器的左上原点矩形；落在页外、页码超出的不导入，不猜位置。
- [pdf-page-frames.ts](pdf-page-frames.ts)：在独立的 MuPDF 进程里读出指定页的页面框与变换（与 pdf.js 按 1 倍渲染的页面一致），供批注坐标换算。
- [web-page-adapter.ts](web-page-adapter.ts)：按标签与 JSON-LD 优先序产生中性书目、PDF 地址和无效 JSON 计数；单篇收藏接收原始 `WebPageData`，PDF 页面由文件流程处理，不据页面地址猜书目。
- [file-clues.ts](file-clues.ts)：单个受控 PDF 的只读线索端口，由适配器入口导出；复用基本验收，再用受限 MuPDF 读取文档信息、XMP（分块拼接，大包也不超内存上限）、首页/必要的第二页和醒目标题；首页有叫不出名字的字符时，按字体编码表里“字母加字符码”的字形名还原，只在这时多读两遍，全部操作受 10 秒总时限约束，不查库、不联网、不调用模型。读不出文字时 `unread` 给出六种原因之一（工具不可用、超时、运行失败、加密、非法 PDF、扫描件），`cluesUnreadReason` 也为没有这一字段的已存读取给出原因。文件条目上传与确认的组装不在此端口中。[import-clues.ts](import-clues.ts) 共用字符串及标识规范化。

书目适配器只收原始文本；bibliography-import 的 bibliographyText 共用 UTF-8/带 BOM UTF-16 的严格字节解码，供本地入口转换文本。只导书目的文件策略由 Entry 的批次选项处理，纯适配器仍返回同样的文件引用与排除计数。

- `bibliography-import.ts`：共享的 BibTeX/RIS/CSL 解码和元数据导入；从 Entry 移入同一 Literature 所有者，CLI、MCP 与引用关联复用一份实现。`reference-matching.ts` 优先 DOI 精确身份；只有可确定完整书目字段的结构化引用才使用现有严格后备键，普通非结构化文本不做模糊猜测。

- `reference-matching.ts` / `archive-references.ts`：固定校订稿参考文献的保守库内匹配与原子关系支持；不依靠模糊题名猜测。`bibliography-import.ts` 是书目解码与导入的共享实现，Entry 不再持有重复副本。
- [reference-citation.ts](reference-citation.ts)：离线纯函数 `parseReferenceCitationMetadata`，在从参考文献入库单篇且外部书目来源均未命中时，从参考文献原文解析题名、作者、年份、期刊并保留规范 DOI，供标为书目待补的降级入库使用。

- [folders.ts](folders.ts)：文献文件夹、批量成员与显式阅读历史的操作边界；目录与阅读历史不改变文献事实、资产或就绪状态。只读导出提供成员分页和单一快照的文件流，书目通过 `query.ts` 的有界 `bibliographies` 公开读取取得。`query.ts` 的快速筛选计数与搜索共享筛选条件，入库排序取最早关联观测时间。
- [trash.ts](trash.ts)：文献及移除附件/笔记“最近删除”的读写边界。删除与恢复各是一次写入，记录删除时间与操作人，不删任何行或文件；列表按删除/移除时间分页，游标是最后一项的位置。
- [attachments.ts](attachments.ts)：单篇文献文件附件与链接的操作服务（分段与流式上传、内容哈希复用资产、500 项与 200 MiB 上限、候选拒绝、`set-primary` PDF 校验与原子对调、只读分块与字节流读取）。
- [notes.ts](notes.ts)：单篇文献 Markdown 笔记的操作服务（列表摘要、全文读取、单篇与全库分页导出、带 `expected_revision` 与 409 冲突详情的创建/修改/移除/恢复）。
- [filters.ts](filters.ts)：保存筛选的读写合同边界；只保存规范条件与排序，导入逐项报告，全部写入经维护操作记录。只读导出一次返回全部筛选的名称、条件和排序。

`metadata-rules.ts` 将作者声明（declared_keywords）投影为作者关键词，逐字段裁决仍保留人工 > 校订证据 > 来源的优先级及锁。数据库主题词由 provider 顺序合并、忽略大小写去重并限于 8 项；不进入书目导出的作者关键词。`query.ts` 提供批次读取、整个筛选范围的词频，以及按当前排序冻结的 PDF 获取预览；分页搜索与批量范围使用同一 SQL 条件。

`query.ts` 的 parseSelection 复用获取 PDF 的范围选择器，读取有主 PDF 且没有当前部署 profile 原始解析的版本；它只读，不下载、解析或创建任务。批次与文献库计数的 full_text 共用按论文的取得情况聚合，查看命中论文的全部可见版本；文献库 statuses、with_primary_pdf 与 has_primary_pdf 筛选按版本。省略 has_primary_pdf 时规范化查询及 cursor 字节保持原样。

[intake-recognition.ts](intake-recognition.ts) 依次核对标识、标题与作者/年份，只复用配置允许的元数据查询；第 2 步按配置来源顺序查询并在首个核对通过的来源立即返回，第 3 步去重规范化标题线索并并行查询 Crossref 与 OpenAlex；过滤 Crossref 的 `component` 补充材料记录、按作品合并候选，并跳过明显不是标题的暂时标题垃圾值（PII、出版商文章号、文件名/`.pdf`/`.doc`/`.wps`、含与首页文字不符的 `?`/`\uFFFD` 及纯数字标点）；按 Unicode 码点计算标题相似度，候选不自动接纳。`recognizeNamed` 认使用者点名的一行，`recognizeByIdentifier` 供从原文读出 DOI 后按标识核对。预览不写文献事实。[post-parse-recognition.ts](post-parse-recognition.ts) 在原始解析发布后只处理书目待补文献，保留来源与人工锁；不执行解析或模型。[file-recognition.ts](file-recognition.ts) 是入库后重新识别的逐篇执行：只处理带标记、有主 PDF、未删除未撤回的文献，经受限读取重读所保存的主 PDF，以入库时同一认篇服务认；未认出且配置了元数据模型角色时接着调用 [original-text-bibliography.ts](original-text-bibliography.ts)。[original-text-bibliography.ts](original-text-bibliography.ts) 用 MuPDF 读主 PDF 前 3 页文字层（总计最多 12,000 码点，复用 [file-clues.ts](file-clues.ts) 的字形还原），以 `analysis` 角色和提示词版本 `bibliography-from-text-v1` 提取印刷书目并逐项校验；读出 DOI 时先按标识再认一次（`original-text-recognition`），否则以最低优先级的 `source_kind = "analysis"`、`source_name = "original-text"` 来源记录（字段状态 `source = "authority"`）接纳并清除书目待补。认出接纳共用 [recognition-adoption.ts](recognition-adoption.ts)。建档元数据一步从校订全文接纳题名时也会原子清除书目待补。文献查询的 `needs_metadata` 与 `bibliography_from_original_text` 标记独立于建档状态。

[phrase-match.ts](phrase-match.ts)：检索片段共用的纯函数，按 FTS5 的规则去掉变音符号，找出含检索词最多的一段。

[query-words.ts](query-words.ts)：检索词切成词，并给出每个词在索引里可能的写法（`CO2`、`CO₂`、`CO<sub>2</sub>`、`$\mathrm{CO}_2$` 互相找得到，英文词的单数和复数也是）；`wordMatches` 写成 FTS5 表达式。书目、正文、加工结果的检索与片段高亮都用它。

[content-words.ts](content-words.ts)：其中算数的词，给缺词也找的搜索用：去掉虚词，带短横的短写法（`C–H`、`CL-20`）算一个词。[partial-search.ts](partial-search.ts)：这种搜索的请求、结果与游标；入口是 `LiteratureQueryService.searchPartly`。[peer-review.ts](peer-review.ts)：按题目认出审稿意见、决定信和作者回复，`find` 缺省不列文献池里的这些。[same-paper.ts](same-paper.ts)：结果里哪几条记录是同一篇、列哪一条；只用于显示，不是身份判断，不改库里的记录。

[possible-duplicates.ts](possible-duplicates.ts) 提供可能重复的纯判断与只读服务（配合 [possible-duplicate-query.ts](possible-duplicate-query.ts) 构造安全的 FTS5 标题检索表达式与候选上限常量）：复用认篇的标题规范化和码点相似度，结合第一作者和年份给出最多三个有序候选；标识、来源库编号及严格身份命中优先。服务通过按标题查 `literature_search_fts` 与有界未入索引兜底取候选并支持写锁外预取（按版本号校验并发写入），不扫全库、不写文献事实。入库预览只比较已在库文献，确认按顺序重判；同批已接纳的前序条目也参与比较。批次与网页收藏共用本判断，候选不自行触发合并或新增。

- [duplicates.ts](duplicates.ts) 提供整库疑似重复扫描与合并应用服务（`DuplicatesReader` / `DuplicatesService`），与 [duplicate-scan-partition.ts](duplicate-scan-partition.ts)、[duplicate-scan-worker.ts](duplicate-scan-worker.ts) 及 [duplicate-scan-rules.ts](duplicate-scan-rules.ts) 协作：生产 `runScan` 经 `runChunkedDuplicateScan` 在独立 `worker_threads` worker 内执行完整分块扫描，主线程仅按现有读通道规则分页读取书目并接收分块结果，不阻塞主线程事件循环且全程不占用 catalog 写许可。worker 在 `<库目录>/tmp`（权限 `0700`）下建具名临时 SQLite 分区文件并在打开后立即 unlink（固定 8 MiB 页缓存、不改 catalog schema）；库进程启动时在主线程设置进程级 `process.env.SQLITE_TMPDIR=<库目录>/tmp`（外部已设时不覆盖，门户进程不设），使 SQLite C 侧的 `GROUP BY` / `CREATE INDEX` 排序溢出文件（`etilqs_*`）同样落在 `<库目录>/tmp` 而非 `/var/tmp`。取消通过 `SharedArrayBuffer` 标志与取消消息通知 worker（超短宽限后触发 `worker.terminate()`），但若取消恰落在单条同步 `CREATE INDEX` 或 `GROUP BY` 语句执行期间，需等当前这条 SQLite 语句返回后 worker 才会退出——千万篇规模下任务显示“已取消”可能因此延后几十秒，但已 unlink 的临时文件与句柄会自动释放、不会泄漏，并保留上次已完成结果，下次重跑从头重建。精确同名组与模糊桶共用 2,000 篇上限（`MAX_BUCKET_DF`）：超过 2,000 篇的精确同名组视为泛用题名整组跳过不配对，跳过的组数与篇数记入扫描报告（`skipped_generic_title_groups`、`skipped_generic_title_papers`）；不超过上限的组在组内使用内存 `Set` 去重，不再逐对查询 SQLite。`createDuplicatePairsScanner` / `findDuplicatePairs` / `findDuplicatePairsAsync` 仅保留作测试对照实现，不用于生产 `runScan`，与窄带编辑距离 `bandedTitleSimilarity` 共用 `duplicate-scan-rules.ts` 中的分词与判定规则；合并复制非重复来源观测并复用元数据逐字段裁决保留人工锁与编辑，再委托存储单事务提交其余关系转移与最近删除。

`marks.ts` 的 `place` 只写独立定位缓存，保留原始锚点与批注更新时间；PDF 页数经已核验资产的只读工具取得，事务内重新核对同篇、同部分与范围。读取和 JSON 导出只返回当前方法的 `places`。

[intake-withdrawal.ts](intake-withdrawal.ts) 是批次撤回、撤回记录读回、撤回/恢复只读预估与整批恢复的应用边界，由网页登录路由调用。它委托 SQLite 在一个事务中重判保护条件并标记，不物理删除文献、来源或资产。身份新建文献时，文献、created 成员与批次对象登记同事务提交；保留条目的延迟决定沿用原校验。身份再次接纳时复用原 UUID，并由批次成员事务恢复；文件夹和批注导入的内部端口携带批次归属，公开请求不接受归属字段。
