# 整理与导出

文件夹、标签、保存的筛选、附件与笔记、疑似重复和导出书目。每项操作只对使用者指定的文献或对象做。使用者明确说了“放进哪个文件夹”“改成什么名字”就照做；范围要你自己按检索结果定的，先报篇数再做。删除前先问，并说清能否恢复。请求与返回的完整字段以工具定义为准。`notes_query` 是核心工具；`tags_manage`、`filters_query`、`filters_manage`、`uncollect_literatures`、`library_trash_manage`、`export_bibliography`、`attachments_*`、`notes_manage` 与 `duplicates_*` 是按需取用的工具（`organize` 一类；只读用 `call_readonly_tool`，写入用 `call_write_tool`），见 [SKILL.md](SKILL.md) 的约定。

## 文件夹

- **看有哪些**：`folders_query` 的 `{operation: "list", request: {name?, limit?, cursor?}}` 列出文件夹（不传参数时返回 `{items}`；按名称子串过滤 `name` 或传 `limit`/`cursor` 分页时返回 `{items, total, next_cursor}`）。每个文件夹带 `own_count`（直接放在里面的篇数）和 `total_count`（连同子文件夹，同一篇只算一次）。
- **看里面有哪些文献**：`search_library` 的 `query.folder: {id, include_descendants}`；`include_descendants: true` 连子文件夹一起列。
- **新建、改名、移动**：`folders_manage` 的 `create {name, parent_id?, position?}`、`rename {folder_id, name}`、`move {folder_id, parent_id, position}`。`parent_id` 为 `null` 表示放在最上层。名字不超过 128 个字符。
- **放入、拿出**：`add` / `remove`，请求 `{folder_id, literature_ids}`，一次最多 1000 篇，多的分几次。把候选放进文件夹会让它进入文献库（见 [use.md](use.md#整理文献库)）。`remove` 只让文献离开这个文件夹，不移出文献库。
- **删除**：先用 `folders_query` 的 `delete-preview {folder_id}`，它返回 `folder_count`、`descendant_count`、`literature_count`、`membership_count`。告诉使用者会连同多少个子文件夹一起删、涉及多少篇；文献本身不删。删除不能撤销，得到同意后再用 `folders_manage` 的 `delete {folder_id}`。
- **导出分组**：`folders_query` 的 `export {cursor: null, limit}`（`limit` 1–1000）。第一页带完整的文件夹树，之后沿 `next_cursor` 读到 `null`。成员带 `folder_id`、`literature_id`、已有的 DOI/arXiv/PMID/PMCID、标题和年份。
- **给人看**：`shared_view_show({target: {kind: "scope", folder_id}, note})`。

## 标签

标签分为受控词表标签（`controlled: true`，用于模型打标、整理与回溯）和自由标签（`controlled: false`，由人工按名新增或从 Zotero 手动标签导入），每篇文献有一组按名次排列的标签，名次 1 是主标签。

- **读词表**：`tags_query` 的 `list` / `search`，请求可带 `query`、`limit`、`offset`、`status`、`parent_id`、`category`、`controlled`（布尔，按受控/自由筛选），返回 `{items, total, next_offset}`。每项带 `controlled` 和直接打在文献上的 `uses`（不含子标签）。`show {tag_id}` 读一个标签，`changes {since, limit}` 读词表的修改记录。
- **读一篇的标签**：`assignment {literature_id}`，含这组标签的 `revision`；要理由与全文依据用 `assignment-detail {literature_id}`。
- **按标签找文献**：`search_library` 的 `query.tags: {ids, mode}`，最多 64 个标签。`mode: "primary"` 只找把它当主标签的，`"any"` 找带这个标签的。
- **写操作都要带当前版本号**：改词表带 `expected_version`（取 `tags_query` 的 `state {}` 返回的 `version`）；整组改一篇的标签或锁定时带 `expected_revision`（取 `assignment` 的 `revision`，这篇还没有标签时为 0）；`add` / `remove` 可选带 `expected_revision`。返回 `tag-vocabulary-stale` 或 `tag-assignment-stale` 表示别人刚改过：重新读一遍，按新内容再确认，不要直接重发。
- **改词表**：`tags_manage` 的 `change {mutation, expected_version, reason}`。`mutation.op` 可以是新建、升格（`promote`，把自由标签收入受控词表）、合并（支持把自由标签并入受控标签）、改上级、改类别、改定义、改名、锁定或撤销；也可用快捷操作 `promote {tag_id, definition, ..., expected_version, reason}`。没有删除，合并到另一个标签是最接近的做法。撤销一次修改前，先用 `tags_query` 的 `undo-preview {change_version}` 看会影响什么，告诉使用者再做。
- **给一篇手动增删标签（不需要全文依据）**：优先用 `tags_manage` 的 `add {literature_id, tag_id | name, reason?, expected_revision?}`（按名称加时，命中已有标签则复用，否则自动建自由标签，未解析全文也能打）与 `remove {literature_id, tag_id, reason?, expected_revision?}`（允许把一篇的标签全部删空；删掉的模型标签会被记录为抑制，后续自动打标不会加回）。整组保存用 `assign`（允许 `items: []`），锁定或解锁用 `lock {literature_id, tag_id, locked, expected_revision}`；两者都会保留已有模型标签的来源与全文依据，不会改写成手动。
- **用模型生成或整理标签**：`build`（按一篇的全文生成，不覆盖人工标签）、`consolidate`（整理受控词表）、`backfill`（给已模型打标过的旧文献补打受控标签）都要调用模型、产生费用，模型标签仍强制要求证据。`backfill` 前必须先用 `tags_query` 的 `backfill-preview {tag_ids}`，它返回 `candidate_count`（涉及篇数）和 `estimated_calls`（模型调用次数）；也可以用 `usage_estimate`（`kind: tags`）估算用量。把这两项告诉使用者，同意后再执行，结束后报告检查了多少篇、改了多少篇。

## 保存的筛选

保存的筛选是一组起了名字的检索条件和排序。

- **读**：`filters_query` 的 `{operation: "list", request: {}}`。每个筛选有 `filter_id`、`name`、`query`、`sort`。`missing_folder_id` 不为空表示条件里的文件夹已被删除，照实告诉使用者。
- **用**：把它的 `query` 和 `sort` 原样交给 `search_library`。
- **新建与修改**：`filters_manage` 的 `create {name, query, sort}`（三项都要写）、`rename {filter_id, name}`、`update {filter_id, query, sort}`。名字不超过 128 个字符、不能重名，整库最多 200 个筛选。保存前先用同样的条件检索一次，把篇数告诉使用者。有检索词而要连正文一起找的，`query` 里写明 `match_in: "all"`；不写就只在书目与摘要里找。
- **删除**：`delete {filter_id}`，不能恢复。先问使用者；需要时先用 `filters_query` 的 `export {}` 留一份。
- **导出与导入**：`export {}` 导出全部筛选（格式 `sciretriever-filters` 版本 1，最多 200 个）。`filters_manage` 的 `import {items: [{name, query, sort}]}` 一次 1–200 项，逐项返回 `imported`、`renamed`、`skipped` 或 `invalid`；把改了名和没导入的项告诉使用者。
- **给人看**：`shared_view_show({target: {kind: "scope", filter_id}, note})`。

## 附件与笔记

一篇文献除主 PDF 外可以挂任意附件：文件（任何格式）、链接与笔记（ADR 0080）。主 PDF 仍是唯一用来解析全文的文件；附件只保存、展示与导出，不解析、不改变文献状态，暂不进全文检索，也不能当作这篇文献的全文来引用，读全文仍照 [use.md](use.md#查找与阅读)。笔记是 Markdown，属于使用者自己的整理，与划线批注上的笔记（[use.md](use.md#批注)）是两回事。附件与笔记只挂在文献库里的文献上：给候选加附件或笔记不会让它进入文献库，要先由使用者决定把它加入文献库（[use.md](use.md#整理文献库)）。`organize` 一类里没有下面这几个工具时，说明这个文献库的版本还不支持附件与笔记，照实告诉使用者。

- **读**：`attachments_query` 列出一篇文献的附件，按文件、链接、笔记分组，需要时连已移除的一起列出；`notes_query` 列出与读取笔记，每条带 `revision`、作者（人工或 Agent）与来源（手写，或 Zotero 笔记编号）。文件的字节按工具定义经 HTTP 取，存进 `WORK_DIR` 再读，不把整份内容贴进对话。转述笔记时说清是使用者自己写的，还是从 Zotero 导入的。
- **写**：只在使用者要你记笔记、加附件、改名、移除或设为主 PDF 时做；写之前先说清要写什么、写在哪一篇，得到同意再写。写操作的授权与其他写操作相同。
  - **笔记**：`notes_manage` 新建、修改、移除、恢复。修改带 `expected_revision`（取读到的 `revision`）；返回 `note-revision-conflict` 表示有人刚改过：重新读出，把新内容与你要改的给使用者看，按他的决定再写，不要直接重发覆盖。正文不超过 200,000 个字符（`note-too-long`）。你自己总结出来的内容写进笔记前，先让他看过；引用原文照 [use.md](use.md#查找与阅读) 的规则用原文。
  - **附件**：`attachments_manage` 加链接（只收 `http`、`https` 地址，否则 `link-invalid`）、加文件、改名、移除、恢复。同样的文件在一篇上只挂一次；一篇最多 500 个附件（`attachment-limit`）。
  - **移除**：附件或笔记离开这篇文献，进“最近删除”，保留期与文献的删除相同，可以恢复。移除前告诉使用者能恢复。
  - **设为主 PDF**：`attachments_manage` 只对 PDF 附件做。原主 PDF 变成附件；这篇文献改以新的主 PDF 为解析依据，全文、概览与脉络要重新解析全文才有（解析照 [use.md](use.md#获取-pdf-与解析全文) 另行征得同意）；划线按原文在新的主 PDF 上重新定位，画在各个 PDF 上的批注留在各自的文件上。把这些后果告诉使用者，得到同意再做。
- 网页上，附件与笔记在阅读页右侧面板的“附件”标签页；文献库右栏有一行附件的个数。

## 疑似重复

入库时确凿的重复（标识相同，或题名、作者、年份与出版形式都相同）已经挡住；标题很像、却没有确凿依据的会作为新的一篇入库。扫库把它们成对找出来，供使用者合并。

- **扫库**：`duplicates_scan {}`，返回任务编号。只读、不联网、不调用模型；同时只有一个，已有在跑的就返回那一个。每次都从头扫全库。
- **读清单**：任务结束后用 `duplicates_query {limit?, cursor?}`，返回这次扫描的时间与成对的文献（相似度、命中的几条理由、两篇的书目与有无 PDF）。`pair_id` 只在这次扫描里有效。
- **合并**：把每一对交给使用者看，由他选保留哪一篇，再用 `duplicates_merge {pair_id, keep}`。另一篇的书目来源、文件夹、手动标签与附件（文件、链接、笔记）并入保留的一篇，另一篇进入“最近删除”（30 天内可恢复，恢复后是独立的一篇）。不要替他挑，也不要整批合并。返回 `duplicate-pair-stale` 表示这一对在扫描后变了，重新扫一遍再看。
- 不是重复的一对不用处理，下次扫描还会列出。
- **给人看**：网页“任务”页的“疑似重复”标签页列着同一份清单，可以并排比较后点“保留这一篇”。

## 导出书目

- `export_bibliography {literature_ids, format}`（`organize` 一类，经 `call_readonly_tool` 调用），`format` 是 `bibtex`、`biblatex`、`ris` 或 `csl-json`。只读，不改库。
- 一次最多 100 篇。先用 `search_library`（或文件夹、保存的筛选）取得文献编号，多的分几批；返回 `response-budget` 时把每批改小。
- 返回 `{format, literature_ids, text, sha256, byte_size}`。把 `text` 写进使用者指定的文件；BibTeX、BibLaTeX、RIS 分批导出时按批次顺序首尾相接。
- 告诉使用者导出了多少篇、写到了哪个文件。请求的篇数与返回的 `literature_ids` 对不上时照实说明。
- 导出批注（划线与笔记）见 [use.md](use.md#批注)。
