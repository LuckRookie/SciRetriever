# 阅读层

建档的 `layers` 一步：为主 PDF 的校订稿按段写出阅读层（每段一条批语、每节一句节旨、全篇的提要、作者写出的局限、主干、段与段的关系与关键数据），由程序核对后存进文献库；以及按固定版本读取它们（ADR 0073，修订 ADR 0069、0070；规格见技术篇“文档与证据”第 10 节）。批语与提要是机器写的，不是证据；它们的依据是原文里的位置。

- `prompt.ts`：六种调用的固定提示词与结构化返回的 schema：分节 `LAYERS_SECTION_SYSTEM`、节旨 `LAYERS_SECTION_LINE_SYSTEM`（版本都记 `READING_LAYERS_SECTION_PROMPT_VERSION`）、全篇 `LAYERS_DOCUMENT_SYSTEM`（`READING_LAYERS_PROMPT_VERSION`）、译文部分的分节、节旨与全篇 `layersTranslationSectionSystem(language)`、`layersTranslationSectionLineSystem(language)`、`layersTranslationDocumentSystem(language)`（`READING_LAYERS_TRANSLATION_PROMPT_VERSION`）。版本号在 contracts 的同名常量里（现为 `reading-layers-v5`、`reading-layers-section-v7`、`reading-layers-translation-v9`；版本变化不触发重做）。写法规则取自 ADR 0073 第 2 节；原文分节与节旨提示词要求一律按传入的文献主语言写出；节旨写这一节对论证的作用，不写收率、用量与条件；没有按资料类型或学科的补丁；中日韩文字与其他文字的限度都写在同一份提示词里。
- `check.ts`：纯函数。`documentMainLanguage` 按与全文翻译相同的顺序（书目语言优先，否则看可译单元占多数的文字）定出文献主语言；`layersPlan` 排出输入（段 `pN`、标题 `sN`、图表 `fN`、按节分组与分份、文献主语言），`sectionInput`、`sectionLineInput`、`sectionLineTranslationInput`、`documentInput`、`translationSectionInput`、`translationDocumentInput` 写出各次调用的输入，`checkSectionAnswer`、`checkLineAnswer`、`checkDocumentAnswer`、`checkTranslationSectionAnswer`、`checkTranslationDocumentAnswer` 核对回答，`numberedPoints` 按全文顺序编号并加上主干、关系与 `basis`。`authorKeyword` 从角色为 `keywords` 的单元或片段里取出作者的一个关键词（去掉引导、列表记号与末尾分隔号，只剩引导时为 null），写的一步（`layersPlan` 的 `author_keywords`）与读取共用。`unitSentences` 只为显示的句号分句。
- `locate.ts`：纯函数，在一段里找模型逐字摘录的依据（ADR 0074 第 4 节）。`locateQuote(text, quote, max)` 先逐字找；再把两边规范化后找（去掉空白、TeX 记号 `$`、命令、花括号、`^`、`_`、`~`，跳过只含数字、逗号与连接号的引用号 `$^{…}$`、`[…]`、`<sup>…</sup>`，统一破折号与引号，NFKC，小写），`normalizeQuote` 记下每个字回到原文的位置；再找一遍时 TeX 符号命令按显示的字符算（`SYMBOLS`：`\circ` 为 °、希腊字母、`\times`、`\pm`、`\rightarrow` 等；KaTeX 的 `∘`、`∗` 算 °、`*`），这张表代替公式渲染，服务端不依赖 KaTeX；仍找不到时接受规范化后编辑距离不超过 `QUOTE_FUZZY_EDITS`（2）、在段里唯一的一处，摘录规范化后不足 `QUOTE_FUZZY_MIN`（12）个字符时不放宽。找到两处以上为 `ambiguous`，超长为 `long`；位置落在行内公式中间时扩到整个公式。`locateQuotes` 只找前两处，余下按位置排好，重叠或之间只有空白的合成一段，并数出丢掉的摘录。
- `document.ts`：登记与文件（`DocumentLayersStore`）、这一步（`DocumentLayersService.build`）与翻译一步写的译文部分（`DocumentLayersService.translate`）。
- `read.ts`：`LayersReader` 把存下的文件对着固定文档读成概览、脉络、节旨与三种文本，`layersMarkdown*` 排出 Markdown 导出。

## 这一步

- **范围**：只在主 PDF 上执行，排在 `render` 之后、`translate` 之前，只写原文语言的版本（ADR 0074 第 5 节）。长文档记 `long-document`，正文可译单元（不含标题）合计不足 `LAYERS_MIN_CODE_POINTS`（3,000 码点）的记 `too-short`：两者都直接完成、不调用模型，登记一行 `not-applicable`，没有文件。
- **输入键**：`archiveStepKey(…, "layers", …)` 只由主 PDF、校订稿内容版本与文件版本 `LAYERS_FILE_SCHEMA_VERSION`（现为 4）决定；上次完成且相同则跳过。提示词与模型变化不触发重做。`from_step: layers` 强制全部重做。这一内容版本已有当前文件版本的完整阅读层（例如回执丢了）时照样保留，不调用模型，`output.layers.redone` 为 `none`。
- **模型**：经 `TranslationService.structured` 发请求，沿用翻译一步的模型选择，不新增配置键，不读写翻译缓存；各节并行，与其他步骤共用全进程的模型名额。不合 schema 的回答在模型层与请求失败同为 `failed`。
- **段与节**：段是 `translation/document.ts` 的 `documentUnits` 里不是标题的单元；种类按首个片段记 `paragraph`、`list item`、`caption`（属于图组时 `caption of fN`）、`footnote`。比一句批语长的段（多于 40 个中日韩字或 20 个词）是“可批的段”。段按 `section_id` 归节；一节超过 `LAYERS_PART_UNITS`（40）段或 `LAYERS_PART_CODE_POINTS`（12,000 码点）时按 `layersParts` 分成大致相等的几份。摘要取角色 `abstract` 的段，没有时取标题像摘要的那一节。 角色为 `keywords` 与 `end-matter` 的段不送（`LAYERS_SKIPPED_ROLES`），表注（`layout.figure_groups[].notes` 里的片段）也不送：它们不是段，不计入可批的段与正文码点；图注不算可批的段（它只在显示出结果时有批语）。
- **分节调用**：纯文本输入（题名、文献主语言（可识别时）、摘要、目录与 `▶`、这一节各段的原文（不分句、不编号）、这一节的图表），一律用文献主语言写；回答 `{section, units}`，每段的 `evidence` 是 1 到 2 段逐字摘录。摘录用 `locate.ts` 在它的段里定位，核对与丢弃按规格 10.2、10.3；不合格（不是结构或认得出的段不到一半）再请求一次；被截断的对半拆开、各作一份再请求，直到一段。分过份或拆开过的节，节旨另用一次节旨调用（两次）。
- **全篇调用**：只送题名、摘要、各节标题与节旨、各段的类别与批语、图表与图注；回答 `{digest: {summary, limits}, primary, relations, data}`，两次。局限只写作者自己写出的局限与未决之处，每条带作者写出它的段，没有有效段的丢掉；模型不写关键词，文件里 `digest.keywords` 恒为空列表（关键词只读作者的）；数据的量与数值相同的一行丢掉；不再请求精读建议，文件里 `digest.advice` 为 null 与空列表。各节写完后有批语的可批段不足三分之二时不做这一次。
- **结果**：有批语的可批段不少于三分之二、主干不少于 3 条、`summary` 有文字时 `done`，写出文件并登记；否则 `failed`、`layers-incomplete`，不发布。没有配置模型或各节一次合格回答也没有为 `layers-unavailable`（原始失败码在 `output.failure_code`）。失败不中断后面的步骤，问题的 `affects_readiness` 为 false；恢复建档时这一步重做。回执的字段见规格 10.3。
- **译文部分**（规格 10.5）：由 `translate` 一步在全文译完之后调用 `translate` 写（`translation/document.ts`），只在库的默认语言里写。这一内容版本有当前文件版本的完整阅读层、当前内容版本有这种语言的译文、且不是 `same-language` 时，逐节用 JSON 输入请求（库里这一节各段的译文（不分句）、类别、原文依据 `e1`…），输入里的每一段都在原文版本已有批语，均要求写出非空译文批语；分份、拆开与节旨同原文版本（译文节旨调用使用 `layersTranslationSectionLineSystem(language)`；原文版有节旨但本节没有可送段落或分段译写后无段批语留下时，仍按原文节旨与本节已有译文段单独译写节旨，不漏）；然后全篇一次（各节译文版本的节旨与批语，以及要逐项写的原文提要、局限 `L1`…、数据的量 `Q1`…，送去时字段名为 `name`，是所测之物的名称；不再译精读建议）。译文的量是这一行的数值、只有数字符号与 TeX，或带着数值里的数字时记为 null；与原文完全相同的批语、节旨、提要、局限或数据名称均按缺失算。数字、单位、公式与图表名照这一段库里的译文写。核对同原文版本；每条依据的译文摘录用 `locate.ts` 在单元译文里找到（长度上限 `LAYERS_TRANSLATION_TEXT_MAX`）才换成单元译文里的 UTF-8 字节范围，否则为 null。应有集合为“原文有批语且库里有全文译文的段、有节旨的节、提要、各条局限与各数据行”（上游全文缺译的段不计入）；第一轮后缺的项逐项补写，至多两轮（`LAYERS_TRANSLATION_REPAIR_MAX_ROUNDS = 2`）。已写的照常发布；零缺失才算 `done`，两轮后仍缺则 `output.layers.status` 为 `incomplete`（带已写与缺失数）、`translate` 一步记 `failed` / `layers-translation-incomplete` 进入需处理、不影响就绪；恢复建档或下次重做时沿用同译文文件下已写的条目，只补缺的。结果是 `translate` 回执的 `output.layers`（字段见规格 10.5）；没有可写的时为 `not-needed`。
- **什么时候重写**：译文部分所依据的译文文件与当前的相同且应有集合零缺失（`layersTranslationComplete`）时不调用模型，结果为 `done`；同译文文件下仍有缺失且未 `force` 时沿用已写条目只补缺项；译文文件不同、没有译文部分而现在有译文，或 `from_step` 为 `layers`、`translate` 时整份重写。`DocumentLayersStore.originalSha256`（文件去掉译文部分后的 sha256）是 `translate` 输入键里的阅读层，写译文部分不改变它。

## 存放

一份阅读层是 ArtifactStore 里的一个不可变 JSON 文件（`parsed/layers/`），内容为 contracts 的 `DocumentLayersFile`（版本 4，另记写成时的分句规则 `sentence_rule`，只作记录：句号读取时按现行规则算）：`digest`（`summary`、`keywords`、`limits`、`advice`；2026-11-29 之前写的版本 4 文件没有 `keywords`，按空列表读）、`sections`（留下的节旨）、`points`（每段至多一条：`unit_id`、`statement`、`reason`、`label`、`kind`、`key_terms`、`evidence`、`relations`、`primary`、`basis`、`section_id`）、`data`、`dropped` 与 `translation`（没有译文部分为 null；有则按节旨与批语的下标对齐，没有写成的为 null）。重点词只存词，不存位置。库表 `document_layers` 每个“文献、主 PDF、校订稿内容版本”一行，只记文件的引用、sha256、大小、批语数、状态、不适用的原因、译文语言与译文文件的 sha256 和时间；表结构与版本 2 相同。阅读层不进全文索引。

## 读取

`DocumentLayersStore.lookup`：初稿或没有结构注释的版本为 `none`；该内容版本有登记时取其状态；登记的文件不是当前的文件版本时为 `stale`，不迁移旧文件（版本 1 到 3 的文件因此读作 `stale`，下次建档重做）；没有而这篇文献有别的内容版本的完整阅读层时也为 `stale`，否则 `none`。读取合同见规格 10.7 与 `document/README.md`；`overview.sections` 的次序与 Markdown 的排法见规格 10.7 的“实现时定下的细节”。

[上级目录](../README.md)
