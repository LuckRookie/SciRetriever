# 翻译

本目录有两件事：阅读页的划词翻译（ADR 0049），以及存进文献库的全文译文（ADR 0068、0089，规格见技术篇“文档与证据”第 9 节）。

- `service.ts`：内置提示词与 `TranslationService`。划词翻译用 `translationSystem`（版本 `TRANSLATION_PROMPT_VERSION`）、`normalizeTranslationText` 与 `translationKey`，每次一次结构化请求，返回 `{translation}`；模型取请求所带的、服务启动时已登记的模型，未指定时用 `analyze.model`。全文译文用 `documentTranslationSystem`（版本 `DOCUMENT_TRANSLATION_PROMPT_VERSION`，v2 起规定图、表、方案编号按合同包 `TRANSLATION_FIGURE_WORDS` 的写法，v3 起支持按批注入每篇术语表，v4 起规定不展开缩写并支持补译 `formula_feedback`，v5 起译成中文、日文时用全角标点）、`documentGlossarySystem` / `extractGlossary`（版本 `document-glossary-v2`，每篇分批前一次抽取并核对原词存在且不展开独立缩写/代号）、`mathSpansMatch` / `formulaMismatch`（按 `canonicalMathSpan` 规范化后只比公式集合、不比出现次数，容忍行内公式边界未配对解析粘连括号与纯 LaTeX 间距，保留缺失/改写/编造公式校验）、`normalizeUnitText` 与 `documentUnitKey`（键带术语表摘要），由 `translateUnits` 一批一次请求。
- `TranslationService.structured`：用全文译文的模型选择（默认模型、角色 `translation`）发一次结构化请求，不读写缓存；模型不可用在请求前抛 `translation-model-unavailable`，取消抛 `translation-cancelled`，其余失败作为 `truncated` 或 `failed` 返回，调用计一次、token 未知。阅读层一步（`layers/`）用它，不另设模型配置。
- `cache.ts`：`TranslationCache`，一个独立的 SQLite 文件 `~/.sciretriever/cache/translations.sqlite`，最多 `TRANSLATION_CACHE_LIMIT`（20,000）条，满了删除最久没有用到的一条。键为“提示词版本、目标语言、规范化原文”的 SHA-256，不含模型；每条记录所用模型。划词与全文共用这一个文件，提示词版本不同，键互不相交。
- `document.ts`：译一篇的一个固定文本（`DocumentTranslationService`：初稿用 `translateText`，建档的 `translate` 一步用 `build`，校订稿发布时用 `carryOver`）与译文/对齐的登记和文件（`DocumentTranslationStore`）。它用到：
  - `unit-source.ts`：初稿与校订稿的可译单元、内容身份（初稿见规格 9.11 的“身份”），以及读一个单元的一部分译文；
  - `unit-batches.ts`：分批、按文中顺序同时发出、截断对半拆、补译；
  - `glossary.ts`：整篇的术语表，初稿没有阅读层时只用标题、摘要与各级标题；
  - `progress.ts`：进行中的译文。译好的单元立即可读，`DocumentTranslationStore` 的读取把它盖在已存的之上；只在进程内，同一篇同一语言同时只译一次。
    这一步先译全文，再交给 `layers/` 的 `DocumentLayersService.translate` 写阅读层的译文部分。
- `alignment.ts`：建档的 `align` 一步（`DocumentAlignmentService`），把已存全文译文与校订稿 Markdown 按小块对齐，产出每对原文与译文的 UTF-8 字节范围。
- `fulltext.ts`、`source.ts`：PDF 视图的对照翻译，读库里的译文与块级对齐，不请求模型。
- `translated-page-mupdf.ts`、`translated-page-layout.ts`、`translated-page.ts`：译文页的净底 PDF 与排版数据（`translated-page-v9`；只有不可见 OCR 文字的扫描页记 `no-text-layer`，判断见 `translated-page-ocr.ts`）。经内置 MuPDF（复用 `proofread/mupdf.ts`）按请求的页（一次最多 4 页提取与编校；同一篇的输入留 10 秒，供接连的请求共用）提取文字层与横线/图片，只合横排的字、按宽空白拆分绕排表格/跨栏行，按通栏内容纵向分段后各段找栏间空白，复用 `proofread/page-review.ts` 的规范化将已译叶块对上连续视觉行并延伸纳入段末短行，以 0.25pt 间隙收窄删除框并校验删除框归属（含非本叶块词时跳过该叶块进 `unplaced`）后只删文字并核对残留与误删；产出每页流式分组（含组内绕排避让区 `obstacles`）、行距、对齐、字重、衬线（`serif`）、主色与异色片段（`color_runs`）、悬挂列表符号/编号（`marker`、`marker_color`、`marker_ink`）及同页续接（`continues`），按页对（`page-<n>.json` + `page-<n>.pdf`）缓存至 `~/.sciretriever/cache/translated-page/<key>/`（LRU 上限 50 篇，同页并发只生成一次），经 `workbench/http.ts` 提供 `GET /api/translation/fulltext/layout`（支持 `pages=a-b`）与 `GET /api/translation/fulltext/clean-pdf`（支持 `page=n`）。图片的位置由 `translated-page-images.ts` 按裁切后露出来的部分取。

## 划词翻译

规范化为 Unicode NFKC、连续空白合为一个空格、去掉首尾空白，命中只看规范化后的原文完全相同。翻译运行时按模型分别建立，不带 Agent 追踪，原文与译文不写进文献库，也不进入操作记录。“重新翻译”跳过缓存，新结果覆盖旧条目。

HTTP 由 `workbench/http.ts` 提供：`GET /api/translation` 返回可选模型、默认模型、语言列表与单次字数上限（4000 个字符）；`POST /api/translation` 接收 `{text, target_language, model, force}`。所选模型不可用返回 409 `translation-model-unavailable`，模型调用失败返回 502 `translation-failed`，输入不合法按工作台通用的 `invalid-command` 返回。

## 全文的译文

下面以建档的 `translate` 一步为主；译初稿用同样的沿用、术语表、分批、校验与补译，不同之处见规格 9.11。

- **位置**：建档的最后一步，排在 `tags` 之后（ADR 0074 第 5 节）。先译全文（下面各条），再在库的默认语言里写阅读层的译文部分（规格 10.5，`layers/README.md`）；这篇没有当前的阅读层、全文已是译文语言，或当场翻译成别的语言时，只有全文。全文缺译时，译文部分仍按已译的单元写，这一步的问题是 `translation-incomplete`；只有译文部分什么也没写成时是 `layers-translation-incomplete`。
- **单元**（`documentUnits`）：校订稿按 `arrangeSourceLayout` 排出的一段，合并段是一个单元，原文是各叶块校订后的文字按渲染 joiner 接起来；`unit_id` 是第一个叶块的编号，`segment_ids` 是全部叶块。只译首叶块类型为 `text`、`title`、`caption`、`list`、`footnote` 的段；章节角色为作者或参考文献的、以及首页文章信息（`layout.article_info`：单位、通讯作者与作者注释、收稿与发表日期）不译；其余文末信息（end-matter，含致谢、资助、文末的作者信息）照常翻译。每个单元的原文必须与固定 Markdown 中从首叶块到末叶块的字节一致（标题段允许前面的 `#` 标记），对不上的不译，计入 `stats.unmatched_units`。`source_sha256` 对未规范化的原文计算。
- **同语言**（`alreadyInLanguage`）：书目语言字段能认出时只比主语言（`zh`、`zh-CN`、`zh-Hans`、`zh-Hant` 同为 `zh`，也认 `English`、`eng` 一类写法）；认不出或为空时，按可译单元的文字（公式除外）统计占多数的文字系统：拉丁、西里尔、谚文、汉字与假名（假名不少于汉字加假名的一成算日文，否则算中文）。与译文语言的文字相同就不译，结果为 `same-language`。
- **原样保留**：这一内容版本这种语言已有 `complete` 或 `same-language` 的译文、且不是 `from_step: translate` 时，不请求模型、不重新发布，回执照这份文件写（`requested` 为 0）。这一步只因阅读层变了或 `from_step: layers` 而执行时就是这样。
- **沿用**：取这篇文献这种语言最近一份译文，原文摘要相同的已译单元直接沿用，并沿用其 `glossary` 术语表不重抽；`from_step: translate` 不沿用、不读缓存，重抽术语表并全部重译。更早的 `from_step` 照常沿用。
- **术语表**：有未译单元且无沿用术语表时，在分批前调用一次 `extractGlossary`（输入题名、摘要、各级标题、作者关键词，存在当前原文阅读层时附带 `key_terms` 与 `quantities`）抽取 20–40 对 `{source, translation}`，核对原词在全文中存在后存入译文文件的 `glossary` 并写入翻译缓存（中断重跑复原同一份）。抽取失败不中断，按无术语表照常翻译。每批仅注入本批出现的条目；翻译完成后回执记入 `glossary: {terms, used_layers, failed, missed_units}`（原词出现而译名未出现的单元数，只统计不打回）。
- **分批与请求**：剩下的单元按文中顺序分批，每批不超过 `TRANSLATION_BATCH_MAX_CODE_POINTS`（3,000 码点）与 `TRANSLATION_BATCH_MAX_UNITS`（30 个），单个超长单元单独一批。请求体为 `{title, sections, glossary?, units: [{id: "u1", text}…]}`，`title` 取书目标题，`sections` 是这批单元所在章节的标题，`glossary` 为本批出现的术语条目，均只作上下文；结构化返回 `{translations: [{id, translation}]}`。送出的文字在公式（`$…$`、`$$…$$`）之外做 NFKC、把空格与制表符合为一个，保留换行；公式内一字不改。术语表与正文翻译分别使用独立 `cache_key`。
- **校验与补译**：返回的译文里公式经规范化去重后的集合与原文不同的单元算没翻好（同一公式出现次数不同仍通过）。第一轮全部批次结束后，对仍缺失（且非单单元截断）的单元按单单元小批并发补译至多两轮，已接受的单元不再送，公式校验不变，补译轮数与补回单元数记入 `output.translation`（`repair_rounds`、`repaired`）与 `stats`（`repair_rounds`、`repaired_units`），调用次数与 token 计入同一步用量；两轮后仍缺失的记为缺译。回答因输出上限被截断（`agent-truncated`）的一批不原样重试，而是按单元对半拆成两批分别请求，拆出的批再被截断就继续对半；只剩一个单元仍被截断时，它记为缺译、不再请求，计入 `output.translation.truncated` 与 `stats.truncated_units`。截断的那次调用照常计一次，token 记为未知。每个通过的单元立刻写进翻译缓存，进程中断后重跑从缓存取回，不再请求模型。
- **并发与用量**：同时进行的批数取 `[translation].max_concurrent_requests`，模型名额与其他步骤共用。每次请求计一次调用，token 取模型回报的用量；失败的请求 token 记为未知（null），不填 0。
- **结果**：全部有译文或同语言为 `done`；有缺译为 `failed`、`translation-incomplete`，模型不可用为 `failed`、`translation-unavailable`。已翻好的单元总是先发布（全部缺译时不发布）。失败不影响就绪；恢复建档时只请求缺译的单元。回执的 `output.translation` 为 `{status, units, translated, missing, reused, requested, batches, truncated, repair_rounds, repaired, rejections, formula_mismatches, glossary, sha256}`（`rejections` 按 `formula_mismatch`、`truncated`、`unmatched_unit`、`empty_answer`、`other` 记未通过原因计数，`formula_mismatches` 为仍因公式不一致缺译的段落记 `unit_id`、截断至每段 10 个且每个 120 字的 `missing`/`unexpected` 原公式 TeX 与 `count_only`，不记正文或译文），`output.layers` 是阅读层的译文部分，`usage` 是两部分之和，`stats` 另有 `pages`（用量估算按页的分母）及同口径的 `rejections` 与 `formula_mismatches`。
- **步骤的输入键**：`archiveStepKey(…, "translate", …, language, layers)` 由主 PDF、校订稿内容版本、译文语言与当前原文语言阅读层的标识（没有时不写进键）决定，提示词与模型变化不触发重翻。`from_step: translate` 强制全文与阅读层部分，`from_step: layers` 只强制阅读层部分（`archive/input-key.ts` 的 `archiveTranslationForced`）。

**存放**：一份译文是 ArtifactStore 里的一个不可变 JSON 文件（`parsed/translations/`），内容为 `DocumentTranslationFile`：`schema_version`、`literature_id`、`asset_id`、`document_version_id`、`annotation_id`、`content_version`、`target_language`、`status` 与按文中顺序的 `units`（`unit_id`、`segment_ids`、`source_sha256`、`translation`、`model`、`prompt_version`，缺译时后三项为 null）。库表 `document_translations` 每个“文献、主 PDF、内容版本、语言”一行，只记文件的引用、sha256、大小、单元数、已译数、状态与时间；同一组合再次发布时换成新的一份，旧文件仍登记为不可变对象。

**读取**（`DocumentTranslationStore.lookup`）：正在译这一版时为 `partial`，另带 `in_progress`；否则该版本内容版本有译文时取其状态；没有而这篇文献同语言有别的译文时为 `stale`，否则 `none`。文档读取的 `describe`、`translation`、`slice` 的 `text` 选项见 `document/README.md`。

## 全文的译文对齐（建档的 `align` 一步）

- **位置**：排在 `translate` 之后，只在主 PDF 上执行，默认建档和当场翻译成别的语言（`align-<小写语言代码>`）都会运行。输入键为“主 PDF、校订稿内容版本、译文语言、当前译文文件 sha256”；相同且上次完成时跳过。译文状态为 `none`、`stale` 或 `same-language` 时不调用模型直接结束（`no-translation`、`same-language`）；`partial` 只对齐已译单元。
- **分块与请求**：原文和译文分别按合同包的 `alignChunks`（`align-chunk-v1`）切成带编号的小块；原文和译文各只有一块的单元直接配成一对、不发给模型。其余按文中顺序分批（每批最多 `ALIGNMENT_BATCH_MAX_UNITS` 60 个单元且原文加译文不超过 `ALIGNMENT_BATCH_MAX_CODE_POINTS` 16,000 码点），经 `TranslationService.structured` 用翻译角色、独立 `cache_key` 和提示词 `translation-alignment-v1` 请求模型返回每单元的 `"E|C"` 对应对；不进翻译缓存。并发取 `[translation].max_concurrent_requests`。截断时对半拆分批次，单个单元仍截断则标记未对齐。
- **校验与补对齐**：格式不对、块号超界或复用已有块的对应对丢弃（保留先出现的一对）；第一轮全部批次结束后，对未回答或全部丢弃（且非单单元截断）的单元按单单元小批并发补对齐至多两轮，已接受的单元不再送，补齐轮数与补回单元数记入 `output.alignment`（`repair_rounds`、`repaired`）与 `stats`（`repair_rounds`、`repaired_units`），调用次数与 token 计入同一步用量；两轮后仍未对齐的记 `pairs: null`。命中的同边相邻块合并为 UTF-8 字节范围；原文落到校订稿 Markdown 字节位置，合并单元里跨过叶块段缝的一对按叶块拆成多段；译文落到本单元译文字节位置。
- **复用与重跑**：同一文献同一语言最近一份对齐文件里，`source_sha256` 与 `translation_sha256` 都相同的单元直接复用 `pairs`（内容版本变了时按新旧单元的叶块位置平移原文偏移）。`from_step: align` 强制重做全部单元且不重译；换提示词、换分块规则或换模型不触发重做。
- **结果与存放**：不可变 JSON 文件（`DocumentAlignmentFile`）写入 ArtifactStore 的 `parsed/alignments/`，并在 `document_translations` 的 `alignment_sha256`、`alignment_state` 两列登记。全部已译单元对齐为 `done`（`complete`）；有未对齐单元为 `failed`、`alignment-incomplete`（`partial`，仍发布已对齐单元）；模型不可用为 `failed`、`alignment-unavailable`。失败不阻断后续步骤与 `READY`，也不阻断当场翻译的成功；产出记已对齐/未对齐单元数与原文/译文总块数、有对应块数。

## PDF 视图的对照翻译

`GET /api/translation/fulltext?literature_id&target_language` 返回 `{summary, pages}`，一次给出概况与全部有译文块的页（`FullTextTranslation.open`）；`POST /api/translation/fulltext/page` 返回其中一页，供翻译进行时补看着的页。两者都带 `state`；`fulltext/page` 每块另带 `unit_id`、`translation_start`、`translation_end`、`source_start`、`source_end`，结果另带 `alignments`（本页出现单元的 `pairs`，按 `unit_id` 索引）。两者读主 PDF 默认版本在所请求语言下的已存译文与对齐，不请求模型；`force` 照收，不再触发翻译。

- `source.ts` 经 document 模块核验并读取主 PDF 的固定默认版本，给出各叶块的类型、角色、区域与文字；默认文本是初稿时取自初稿的内容清单，没有角色。主 PDF 没有默认文本时返回 409 `translation-not-archived`。
- 有译文文件时，页上列出的块是属于译文单元的叶块（文章信息因此不再列出）；没有时照旧按类型与角色列出，译文为 null。一个单元跨几个叶块（几个页面区域）时，`splitTranslation` 按各叶块原文的字数比例切分译文，切点落在比例位置前后最近的标点或空白处，附近没有就落在比例位置；公式（`$…$`、`$$…$$`，与合同包 `formulaSpans` 共用扫描）内的空白与标点不算切点，切点不落在公式内，按比例落在公式内时移到这个公式之后。
- `translated-page-source.ts`：给译文页取材料（主 PDF、各页的块、内容版本）。正在翻译时的译文页按当时的内容排出，另放一小块缓存，不占已存译文的名额。
- `saved` 表示这一页的块都有译文；`model` 取译文中第一个有译文的单元所记的模型。
- 定位提示：叶块区域与同页任一图片区域的重叠超过该叶块面积一半，或没有区域时，`placement` 为 `text-layer`，由阅读页按 PDF 文字层定位；否则为 `region`。
- ADR 0051 的按页译文文件（`~/.sciretriever/cache/fulltext/`）不再读写，应用每次启动时删除这个目录（不存在时无事）。

[上级目录](../README.md)
