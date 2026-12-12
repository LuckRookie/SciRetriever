# 09 · 用户整理技术设计

类型：规格
负责：使用者自己的分组、保存的筛选、批注与笔记（含挂在文献上的笔记），以及它们的保存、导出和机器访问
状态：现行

[设计总览](../design.md) · [九模块技术导航](../technical.md)

本模块对应设计中的 **[⑨ 用户整理](../design.md#⑨-用户整理让使用者按自己的方式组织和标注文献)**，归属依据是 [ADR 0059](../decisions/0059-general-literature-knowledge-base.md) 第 4 节。它保存使用者对文献的组织和标注，回答需求的[理1](../requirements.md#理1-分组标签与筛选)和[理3](../requirements.md#理3-批注与笔记)。

当前已经实现：文件夹、最近阅读记录、保存的筛选、批注与笔记（含材料换版本后的重新定位）、分组与筛选的导出、文献的删除与恢复，都在 catalog 里，Web、CLI、stdio MCP 和 HTTP MCP 用同一套合同读写。从外部工具导入的分组落成文件夹，从 Zotero 导入的批注写成批注（[5.8](#58-导入的批注)）。挂在文献上、可以编辑的笔记（[5.9](#59-文献笔记)，[ADR 0080](../decisions/0080-a-paper-holds-attachments-and-notes.md)）已实现（2026-12-08），只在合成数据上验证过；引文回链仍是目标。

本篇目录：

- [1. 模块边界与连接](#1-模块边界与连接)
- [2. 文件夹](#2-文件夹)
- [3. 最近阅读记录](#3-最近阅读记录)
- [4. 保存的筛选](#4-保存的筛选)
- [5. 批注与笔记](#5-批注与笔记)
- [6. 使用者数据的共同规则](#6-使用者数据的共同规则)
- [7. 三个入口](#7-三个入口)
- [8. 验证](#8-验证)
- [9. 分组与筛选的导出](#9-分组与筛选的导出)
- [10. 方向：人和 Agent 产出的知识](#10-方向人和-agent-产出的知识)

## 1. 模块边界与连接

### 1.1 本模块拥有什么

| 数据         | 含义                                                      | 代码 owner                                                        |
| ------------ | --------------------------------------------------------- | ----------------------------------------------------------------- |
| 文件夹       | 使用者建立的多级分组，一篇文献可以在多个文件夹里          | `apps/server/src/literature/folders.ts` 的 `FolderService`        |
| 最近阅读记录 | 使用者明确打开过哪篇文献、最近一次的时间、打开次数        | 同上                                                              |
| 保存的筛选   | 起了名字的一组文献库筛选条件与排序                        | `apps/web/src/app/features/library/Library.tsx`（当前只在浏览器） |
| 批注与笔记   | 一篇文献上的高亮、框选和附在批注上的笔记（ADR 0046）      | `apps/server/src/literature/marks.ts` 的 `MarkService`            |
| 最近删除     | 使用者删除的文献，可以恢复（[6.5](#65-文献的删除与恢复)） | `apps/server/src/literature/trash.ts` 的 `LiteratureTrashService` |
| 文献笔记     | 挂在一篇文献上、可以编辑的 Markdown 笔记（ADR 0080）      | 已实现（[5.9](#59-文献笔记)）                                     |

合同在 `packages/contracts/src/folders.ts`、`packages/contracts/src/marks.ts` 与 `packages/contracts/src/library-trash.ts`；SQL 只在 `apps/server/src/storage/sqlite/folder-engine.ts`、`marks-engine.ts` 与 `library-trash-engine.ts`。表结构在唯一的 `schema.ts`，持久化与迁移规则归[⑦ 存储](07-versioned-storage.md#7-运行审查存储)。

代码里用 `marks` 指批注，不用 annotation，以免与建档的结构注释混淆（ADR 0046 第 1 条）。

### 1.2 本模块不拥有什么

- **文献事实**：身份、书目、来源、版本、全文文件与引用关系归 ③，见[文献与材料](03-literature-materials.md)。本模块只引用 `LiteratureId`、PDF 的 sha256 和文档版本号。
- **标签**：受控词表与文献的标签赋值归建档，见[标签与算子输入](05-knowledge-processing.md#7-标签与算子输入)；规则按 ADR 0037 与 ADR 0053。笔记里的 `#标签` 只是笔记文字推出的词，不进入词表，也不写入标签赋值。
- **入库批次**：归文献库查询，见[入库批次](06-retrieval-context.md#216-入库批次范围词频与-pdf-获取范围)。批次记录文献从哪里来，文件夹记录使用者想怎样放。
- **快照**：文件夹可以作为算子范围，提交时冻结为快照，快照归 ⑤，见[运行流程、选取与预算](05-knowledge-processing.md#86-运行流程选取与预算)。快照不跟着文件夹变化。
- **界面状态**：阅读位置、缩放、栏宽、阅读字号和行宽属于 Web 的本机偏好（ADR 0032 第 6 节），见[产品接口](01-product-interface.md#4-人类工作台与知识阅读)。
- **附件文件与链接**：归 ③，见[文献与材料 5.6](03-literature-materials.md#56-附件)。本模块只拥有笔记；最近删除里把移除的附件与笔记列在一起（[6.5](#65-文献的删除与恢复)）。
- **页面排布**：文件夹树、批注栏、附件标签页、笔记稿纸、保存筛选菜单的样子归[页面规格](../web/page-specs.md)。

### 1.3 与其他模块的连接

- 从 ③ 取得文献是否存在、有哪些 PDF；从 ④ 取得文档版本和它的字节长度，用来校验批注锚点。
- 向 ⑥ 提供两个筛选条件：按文件夹（`LibraryQuery.folder`）和最近阅读（`LibraryQuery.recently_opened`）；向文献行和详情提供 `folder_ids` 与 `last_opened_at`。
- 入库批次的过程（实现为 Entry 的 `ImportSessionService`）通过 `FolderService` 建文件夹、加成员，不直接写表，见 [2.5](#25-导入建立的文件夹)。
- 写入经 ① 的维护入口，都记进操作记录，见 [6.4](#64-操作人与操作记录)。

## 2. 文件夹

文件夹就是需求里的“分组”（ADR 0032 第 8 节第 9 条、ADR 0058 第 5 节）。

### 2.1 表

| 表               | 字段与约束                                                                                                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folders`        | `folder_id` 主键（新建时为随机 UUID）；`parent_id` 可空，外键指向 `folders`，级联删除，不能指向自己；`name`；`position` 非负整数；`created_at`、`updated_at`。同一上级下名称唯一 |
| `folder_members` | 主键 `(folder_id, literature_id)`；`added_at`；`actor`。删除文件夹或删除文献时，成员行级联删除                                                                                   |

文件夹不保存外部编号。导入来源与文件夹的对应在通用的 `external_object_mappings` 里（对象种类 `group`），见[入库存储](07-versioned-storage.md#9-导入会话与外部编号对应)。

### 2.2 层级、多归属与命名

- **层级**：任意多级。移动时拒绝把文件夹移到自己或自己的子孙下（`folder-cycle`）。当前没有层级深度上限。
- **多归属**：一篇文献可以在任意多个文件夹里。同一文献在同一文件夹里只算一次，重复加入不报错、不重复计数。
- **命名**：
  - 不能为空，不超过 128 个字符（按 UTF-16 单位计），不能含控制字符或格式字符；
  - 保存时去掉首尾空白，做 NFC 规范化；
  - 同一上级下不能重名，按规范化后的文字逐字比较，区分大小写；冲突返回 `folder-name-conflict`。
- **顺序**：同级按 `position` 排列。新建不给位置时排在最后；新建或移动后，同级位置重新编为 0、1、2……。
- **计数**：列表返回每个文件夹的 `own_count`（直接成员数）和 `total_count`（含全部子孙文件夹的去重文献数）。

### 2.3 操作

合同为 `FolderOperation`，所有写入都在一个 SQLite 写事务内完成。

| 操作             | 输入                               | 结果与规则                                                                                                       |
| ---------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `list`           | `{}`                               | 全部文件夹及计数，只读                                                                                           |
| `delete-preview` | `{folder_id}`                      | 将删除的文件夹数、子孙数、涉及的文献数和成员数，只读                                                             |
| `create`         | `{name, parent_id?, position?}`    | 新文件夹                                                                                                         |
| `rename`         | `{folder_id, name}`                | 改名后的文件夹                                                                                                   |
| `move`           | `{folder_id, parent_id, position}` | 换上级或换位置；`parent_id` 为 null 表示移到顶层                                                                 |
| `delete`         | `{folder_id}`                      | 删除这个文件夹及全部子孙，只解除成员关系，不删除文献；返回与预览相同的计数                                       |
| `add` / `remove` | `{folder_id, literature_ids}`      | 一次 1–1,000 篇，去重后处理；任一文献不存在则整批拒绝；返回 `changed` 与实际变化的 `changed_ids`，可用来精确撤销 |

`FolderService.query` 只接受两种读操作，`manage` 只接受写操作，混用返回 `folder-read-operation-invalid` 或 `folder-write-operation-invalid`。

### 2.4 作为筛选条件

- `LibraryQuery.folder = {id, include_descendants}`：选这个文件夹的成员；`include_descendants` 为真时含全部子孙文件夹的成员。一次查询只能指定一个文件夹。
- 文件夹已被删除时，这个条件命中零篇，不放宽成全库。
- 由文件夹条件生成的快照，名称写“文件夹 某某”；文件夹已删除时写“文件夹（已删除）”（`analysis/snapshot-names.ts`）。

字段的边界解析在 `packages/contracts/src/index.ts`；文献库查询的其它条件见[LibraryQuery](06-retrieval-context.md#211-libraryquery)。

### 2.5 导入建立的文件夹

外部工具的分组按入库的规则落成文件夹，对应规则、重名加序号、128 字符截断和报告分类由[书目交换规则](03-literature-materials.md#61-书目交换规则)负责。从本模块看，结果是：

- 导入经 `FolderService.manage` 建文件夹、加成员，和使用者手动操作走同一套校验与事务。
- 建好之后，它们就是普通的文件夹：使用者可以改名、移动、删除、增减成员。再次导入只补成员，不跟着来源改名或移动，也不恢复使用者删掉的文件夹（报告为 `import-folder-target-missing`）。
- 没有来源库编号的一次性导入（`adhoc`）不建文件夹，分组只计数。
- 导入只新增成员，不移出成员。

### 2.6 网页收藏时选择文件夹

[ADR 0057](../decisions/0057-zotero-import-and-browser-capture.md) 第 5 节与 ADR 0058 第 2 节：`intake` 用途的令牌可以列出文件夹（`POST /api/v1/intake/folders`），并在收藏一页时把文献加入已有的文件夹（`/pages/save` 的 `folder_ids`）。它不能新建、改名、移动或删除文件夹，也不能读写批注。

## 3. 最近阅读记录

- 表 `reading_history`：`literature_id` 主键，`last_opened_at`，`open_count`（至少 1）。文献删除时级联删除。
- 只在明确的“打开”操作时写入：Web 在使用者打开一篇文献的阅读页时调用一次，在已打开的文献之间切换标签不记；CLI 为 `literature open ID`，MCP 为 `reading_open`。查询、读取全文和读取批注都不写它。
- 写入时 `last_opened_at` 只前进不后退，`open_count` 加一。
- 筛选 `recently_opened: true` 取最近 30 天内打开过、且满足其它条件的文献，计数最多显示 100；排序 `opened-desc` 按最近打开时间。
- 它是使用者的阅读足迹，不是文献事实，不影响文献状态和检索投影，也不把候选加入文献库；“最近读过”因此包含打开过的候选（[查询 2.1.1](06-retrieval-context.md#211-libraryquery)）。
- 它全库共用一份，不区分是谁打开的。

## 4. 保存的筛选

保存的筛选归本模块，保存在 catalog，随库备份（schema 18 起；在那之前只存在浏览器里）。

**是什么。**

- 一项保存的筛选是名称、一个 `LibraryQuery` 和一个 `LibrarySort`。保存的是条件，应用时按当前库重新查询，不保存成员名单，不成为 Collection（ADR 0032 第 6 节）。
- 条件在保存时按 `parseLibrarySearchRequest` 校验，不合格的拒绝（`filter-condition-invalid`）。服务端保存的是解析后的规范形式。
- 名称规则与文件夹相同（[2.2](#22-层级多归属与命名)）：去掉首尾空白、NFC 规范化，1–128 个字符（UTF-16 单位），不含控制字符或格式字符；在全部保存的筛选中唯一，按规范化后的文字逐字比较，区分大小写，冲突返回 `filter-name-conflict`。
- 最多 200 项。新建或导入会超过时拒绝（`filter-limit`）。
- 名称为空、超过 128 个字符或含控制字符、格式字符时，与文件夹相同，按请求校验错误拒绝；只有重名单独返回 `filter-name-conflict`。导入时的名称另按下文截短或跳过，不报错。
- 列表按规范化名称的码位顺序排列。本版不提供手动排序。

**条件引用的文件夹被删除。** 这条筛选保留，条件不自动改写。列表中这一项带 `missing_folder_id`（条件里的文件夹编号，文件夹存在时为 null）。应用它时，文献库查询按 [2.4](#24-作为筛选条件) 命中零篇；入口在结果旁说明“筛选里的文件夹已被删除”。

**操作。** 合同为 `FilterOperation`，所有写入都在一个 SQLite 写事务内完成，形式同 `FolderOperation`（[2.3](#23-操作)）：

| 操作     | 输入                       | 结果与规则                                                                                                           |
| -------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `list`   | `{}`                       | 全部保存的筛选：`filter_id`、`name`、`query`、`sort`、`missing_folder_id`、`created_at`、`updated_at`；只读          |
| `export` | `{}`                       | 导出文件，见[第 9 节](#9-分组与筛选的导出)；只读                                                                     |
| `create` | `{name, query, sort}`      | 新的筛选；`filter_id` 为随机 UUID                                                                                    |
| `rename` | `{filter_id, name}`        | 改名后的筛选                                                                                                         |
| `update` | `{filter_id, query, sort}` | 用新的条件与排序替换这一项原有的条件与排序，名称不变                                                                 |
| `delete` | `{filter_id}`              | 删除这一项；不影响任何文献与文件夹                                                                                   |
| `import` | `{items}`                  | 浏览器导入（见下文），1–200 项；逐项返回 `imported`、`renamed`、`skipped` 或 `invalid` 与原因；只有 `invalid` 不写入 |

- 编号不存在返回 `filter-not-found`。`FilterService.query` 只接受 `list` 与 `export`，`manage` 只接受写操作，混用返回 `filter-read-operation-invalid` 或 `filter-write-operation-invalid`。
- 每次写入经 `executeMaintenance` 记进操作记录（[6.4](#64-操作人与操作记录)），记 `filter_id`，不记条件全文。表本身不保存操作人，同 `folders`。
- 表结构见[存储第 7 节](07-versioned-storage.md#7-运行审查存储)的 `saved_filters`。它不进入文献状态投影的输入表（[6.1](#61-不改变文献事实)）。

**入口。** 与文件夹相同的形式：

| 能力     | Web              | CLI                                                             | MCP              | HTTP（Web 登录）                   |
| -------- | ---------------- | --------------------------------------------------------------- | ---------------- | ---------------------------------- |
| 读、导出 | 文献库“筛选”菜单 | `filters list`、`filters export`                                | `filters_query`  | `POST /api/v1/query/filters`       |
| 写       | 文献库“筛选”菜单 | `filters create\|rename\|update\|delete\|import --request FILE` | `filters_manage` | `POST /api/v1/maintenance/filters` |

**浏览器中已有筛选的导入。** schema 18 之前，保存的筛选只存在浏览器的 `localStorage`（键 `sciretriever:react:sciretriever:library-views:v1:<catalog>`，最多 50 项）。这些旧数据只由使用者在 Web 上明确导入，不自动搬迁：

- 入口在文献库的“筛选”菜单：“导入这个浏览器里保存的筛选（n 项）”，只在这个浏览器里还有未导入的项时显示，n 是未导入的项数。排布见[页面规格“文献库”](../web/page-specs.md#文献库)。
- 只有坐在这个浏览器前的人能发起；服务端与实施者都不读取使用者浏览器里的数据。Web 读出本地数据后调用 `import`。
- 逐项判断：合格的导入，不合格的列在报告里并写明原因；一项不合格不影响其余项。浏览器版“任一项不合格整份按空处理”的读法不用于导入。
- 名称超过 128 个字符的截为 128 个字符（不截断代理对）。
- 名称与已有的筛选相同、条件与排序也相同：跳过（`skipped`）。名称相同而条件或排序不同：导入的这一项加序号（`名称 (2)`、`名称 (3)`……，加序号后超长时先截短原名），结果为 `renamed`，规则同导入建立的文件夹（[2.5](#25-导入建立的文件夹)）。
- 导入后浏览器里的数据保留，每项标为已导入，入口随之消失；再次导入同一份数据不新建任何项。导入后 Web 不再向浏览器写入保存的筛选。

## 5. 批注与笔记

规则的理由见 [ADR 0046](../decisions/0046-reading-marks.md)，本节只写字段和行为。

### 5.1 表

`reading_marks`（schema 14 起）：

| 字段                                                              | 约束                                                                                   |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `mark_id`                                                         | 36 位 UUID 主键                                                                        |
| `literature_id`                                                   | 外键，文献删除时级联删除                                                               |
| `kind`                                                            | `highlight`（高亮）或 `region`（框选）                                                 |
| `color`                                                           | `yellow`、`blue`、`green`、`red`、`purple`；默认含义依次为重点、方法、结论、疑问、待查 |
| `note`                                                            | 纯文本，最多 20,000 字符                                                               |
| `quote`、`quote_prefix`、`quote_suffix`                           | 原文最多 4,000 字符，前后文各最多 200 字符                                             |
| `pdf_sha256`、`pdf_page`、`pdf_rects_json`                        | PDF 锚点，三项同时有或同时没有                                                         |
| `pdf_continued_json`                                              | 可空 JSON，由增补集 `reading-marks-continued` 加入；存高亮跨到下一页的 `{page, rects}` |
| `document_version_id`、`document_start_utf8`、`document_end_utf8` | 全文锚点，三项同时有或同时没有；结束位置大于开始位置                                   |
| `created_at`、`updated_at`、`deleted_at`、`actor`                 | `deleted_at` 非空表示已删除                                                            |

表级约束：至少有一个锚点；框选必须有 PDF 锚点。`document_version_id` 不设外键，文档出新版本时旧批注照样保留。

文字字段拒绝换行和制表符以外的控制字符，保存前做 NFC 规范化。

### 5.2 锚点

- **PDF 锚点**：PDF 的 sha256、页码（从 1 起）、1–400 个矩形。矩形为 `[x, y, 宽, 高]`，PDF 页面单位、缩放为 1、原点在左上，保留两位小数，宽高必须大于 0。高亮跨到紧接着的下一页时，可带可选字段 `continued: {page, rects}`，要求 `continued.page === page + 1`，矩形规则与主页相同；未跨页时不带此字段。框选只属于单页，不得带 `continued`。
- **全文锚点**：文档版本号，加这一版 Markdown 里的 UTF-8 字节范围。
- **只能指向自己的材料**：PDF 锚点的 sha256 必须是这篇文献的某个 PDF 资产（`literature_assets` 里的主 PDF 或补充角色的 PDF），或这篇文献的一个 PDF 附件（`literature_attachments`，[文献与材料 5.6.1](03-literature-materials.md#561-文件附件)）；新建与修改只接受未移除的附件，附件移除后已有的批注保留；全文锚点的文档版本必须属于这篇文献，范围不能超出这一版的字节长度。否则返回 `mark-anchor-invalid`。
- **高亮**必须有原文，并且至少有一个锚点；**框选**必须有单页 PDF 锚点，不能只有全文锚点，也不能带 `continued`。

### 5.3 两种材料之间对位

对位在 Web 阅读器里进行（`apps/web/src/reading/mark-locate.ts`、`marks.ts`），服务端只校验并保存结果：

- 比对前统一写法：忽略空白、连字、各种短横线和引号的差异、PDF 行尾断词连字符，以及 Markdown 标记符号；再按编辑距离找最相近的一段，用前后文辅助。
- 先缩小范围：全文锚点有效时只在它覆盖的区块里找；只有 PDF 锚点时，先找页码相差不超过 1 的区块；找不到再全篇找。
- 相似度不低于 0.85：按位置显示；0.7 到 0.85：显示为“近似位置”；低于 0.7：不显示在这份材料上，批注栏标为“仅 PDF”或“仅全文”。
- 只有全文锚点的高亮在 PDF 某页上相似度达到 0.85 时，补存 PDF 锚点；只有 PDF 锚点的高亮在当前文档版本上达到 0.85 时，补存全文锚点。补存只发生一次，之后读取已存的锚点。
- 框选只属于 PDF，不在全文上显示。

### 5.4 文本变化时

一个部分的文本发布新的文档版本（例如人工保存校订稿），已有批注的处理是：

- 旧的全文锚点原样保留，不改写，也不删除批注。
- 阅读新版本时，按原文和前后文重新查找，规则与 [5.3](#53-两种材料之间对位) 相同；对不上就标为“仅 PDF”，不放到别处。
- 在新版本上找到的位置另行记下，下次打开直接使用，规则见 [5.7](#57-材料换版本时重新定位并记录)。
- PDF 锚点只在显示的 PDF 与锚点的 sha256 相同时显示。主 PDF 已有时不会被导入或上传悄悄替换（③ 的规则），所以 PDF 锚点通常不受文本变化影响。

**初稿上的批注。** 初稿是可阅读的文本（[ADR 0060](../decisions/0060-two-level-full-text.md)）。在初稿上做的批注，全文锚点指向初稿的文档版本，与校订稿上的批注用同一张表和同一套校验。一个部分从初稿升级为校订稿时，按本节的同一规则处理：初稿锚点原样保留，在校订稿上按原文重新查找；对不上标为“仅 PDF”，不放到别处，不另设初稿与校订稿之间的专门对位规则。批注栏写明批注是在哪一级文本上做的。

### 5.5 笔记、标签与删除

- 本节的笔记附在一条批注上，是纯文本，挂在原文的某一处。挂在整篇文献上的 Markdown 笔记是另一回事，见 [5.9](#59-文献笔记)。
- 笔记里的 `#词`（字母、数字、下划线、短横线，1–40 个字符）按首次出现的顺序推出为批注的 `tags`，不另外保存，也不进入标签词表。
- 删除只写 `deleted_at`，30 天内可以 `restore`。每次写批注之前，先清除删除已满 30 天的批注；清除后再恢复返回 `mark-not-found`。已删除的批注不能 `update`（`mark-deleted`）。
- `list` 与 `export` 只返回未删除的批注。

### 5.6 读取与导出

- `list {literature_id}`：按阅读顺序返回——先按页码，再按页内从上到下，只在全文上的排在最后，最后按创建时间。
- `export {literature_id, format}`：
  - `markdown`：标题、作者等书目一行，然后按起始页分组；每条写颜色含义和原文，跨页高亮注明两页页码（`（第 n–n+1 页）`），框选写“框选区域（第 n 页）”，笔记缩进写在下面。
  - `json`：`{items}`，字段与 `list` 相同。
- 导出按单篇进行。导出不写库，不改变批注。

### 5.7 材料换版本时重新定位并记录

[ADR 0046](../decisions/0046-reading-marks.md) 第 4、5 条：材料换了版本时按原文与前后文重新定位；对位成功后记下，不在打开文献时重算。

**什么时候查找。** 一条批注在下面两种目标材料上没有自己的锚点时，在它上面查找：

- 一份 PDF，其 sha256 与批注的 PDF 锚点不同；
- 一个文档版本，与批注的全文锚点不是同一版本（包括初稿升级为校订稿，[5.4](#54-文本变化时)）。

比对规则、缩小范围的顺序和三档相似度都与 [5.3](#53-两种材料之间对位) 相同。显示沿用现有标注：不低于 0.85 按位置，0.7 到 0.85 为“近似位置”，低于 0.7 不显示在这份材料上，批注栏标为“仅 PDF”或“仅全文”。

**只在同一部分里找。** 一篇文献有多个 PDF 时，批注只在同一部分的 PDF 与文档版本上查找：主 PDF 的批注只在主 PDF 及其文档上找，某个补充材料的批注只在同一补充材料上找，PDF 附件上的批注只跟着那份文件（附件没有文本），不跨部分。批注所属的部分按它的锚点确定：全文锚点所在文档版本的来源资产，或 PDF 锚点 sha256 对应的是主 PDF、补充角色的资产还是附件。原 PDF 已不再属于这篇文献时，按主 PDF 处理。

**设为主 PDF 之后。** 一个 PDF 附件设为主 PDF（[文献与材料 5.6.6](03-literature-materials.md#566-设为主-pdf)）时，批注的锚点不改写，挂在 PDF 上的跟着各自的文件。换下的原主 PDF 上带原文的高亮，仍按主 PDF 处理：在新的主 PDF 与它的文档版本上按本节查找并记下位置；框选只跟着原来那份文件。

**框选。** 框选没有原文，不能按文字查找。PDF 不同时它不放到当前 PDF 上，在批注栏里照常列出，标明它属于原来那份文件。

**记录。**

- 批注自己的锚点从不改写。找到的位置另行保存，按“批注 × 目标材料”一条：目标是一份 PDF（sha256）或一个文档版本；PDF 目标存页码、矩形与可选的下一页 `continued`，文档目标存 UTF-8 范围，形式同 [5.2](#52-锚点)；另存相似度（0.7 至 1）与方法版本（当前为 `mark-locate-v1`）。
- 它是缓存：可以由批注的原文、前后文与目标材料重新算出；批注被清除时一起删除；方法版本改变时不再使用，按新方法重新查找后覆盖。
- 写入时机：阅读器在某个目标上定位成功（相似度不低于 0.7）后在后台写入，不移动正文（[阅读体验 5.2](../web/reading-experience.md#52-后台刷新)）。写入的校验同 [5.2](#52-锚点)：目标必须是这篇文献、同一部分的 PDF 或文档版本，页码（含 `continued.page`）与范围不超出。
- 下次打开时直接使用记下的位置，不再查找。在一个目标上没有找到的批注，同一次会话里只查找一次，不记下“没有找到”。
- 记录的写入是 `MarkOperation` 的 `place`：`{mark_id, target, similarity, method}`，`target` 为 `{pdf: {sha256, page, rects, continued?}}` 或 `{document: {document_version_id, start_utf8, end_utf8}}`；同一批注、同一目标再写入时替换。已删除的批注不能写入（`mark-deleted`），框选不能带 `continued`。它与其它写操作一样记进操作记录。
- `list` 的每条批注带 `places`：当前方法版本下记下的位置，各带目标、位置、相似度与方法版本。`export` 的 JSON 字段与 `list` 相同；Markdown 导出不变。
- 表结构见[存储第 7 节](07-versioned-storage.md#7-运行审查存储)的 `reading_mark_places`。

### 5.8 导入的批注

从 Zotero 导入批注依据 [ADR 0057](../decisions/0057-zotero-import-and-browser-capture.md) 第 3 节；导入的条件、种类、坐标、颜色与报告由[入库 6.4.13](03-literature-materials.md#6413-从-zotero-导入批注)负责。从本模块看，结果是：

- 导入经 `MarkService` 的批注写入接口创建，与使用者自己的批注用同一套校验与重新定位规则。
- 导入的批注按 `annotation` 种类写入外部编号对应；再次导入同一条只对应，不重复建立，也不覆盖或恢复使用者在本库里改过或删除的批注。
- 导入只新增批注，不删除、不修改已有批注。导入报告里的 `imported` 计实际写入的条数。

### 5.9 文献笔记

已实现（2026-12-08），只在合成数据上验证过；引文回链仍是目标。依据 [ADR 0080](../decisions/0080-a-paper-holds-attachments-and-notes.md) 第 3 节：一篇文献可以挂多条 Markdown 笔记，在阅读页查看与编辑（[页面规格“附件”](../web/page-specs.md#附件)）。笔记是使用者自己的知识，不是文献事实。它是文献的附件之一（[文献与材料 5.6](03-literature-materials.md#56-附件)），与文件、链接合计受每篇 500 个的上限。只提供够用的编辑；跨文献的文档、双向链接与出版排版不做，仍由外部工具承担（ADR 0059 第 3 节）。

**表。** `literature_notes`：

| 字段                                                   | 约束                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `note_id`                                              | 36 位 UUID 主键                                                                        |
| `literature_id`                                        | 外键，文献删除时级联删除                                                               |
| `title`                                                | 可空；不超过 500 个字符，不含换行；空串存为空                                          |
| `body`                                                 | Markdown 原文，不超过 200,000 个字符（按 UTF-16 单位计），可以为空                     |
| `revision`                                             | 正整数；新建为 1，每次修改加一                                                         |
| `created_at`、`updated_at`、`created_by`、`updated_by` | 时间由服务写入 UTC ISO 8601；操作人为发起写入的实际身份（[6.4](#64-操作人与操作记录)） |
| `source_ref`                                           | 可空；从 Zotero 导入的为 `zotero:<库编号>:<笔记编号>`，手写的为空                      |
| `source_sha256`                                        | 可空；导入时正文的 sha256，用来判断本地改过没有；有 `source_ref` 时必有                |
| `removed_at`                                           | 可空；非空表示已移除                                                                   |

表结构与索引见[存储第 7 节](07-versioned-storage.md#7-运行审查存储)。

**正文与标题。**

- 保存前换行统一为 LF，拒绝换行和制表符以外的控制字符，做 NFC 规范化；超过上限返回 `note-too-long`。服务端按原文保存，不渲染、不改写 Markdown；页面的预览与公式渲染归[页面规格](../web/page-specs.md)。
- 显示标题 `display_title`：`title` 非空时为它；否则取正文第一个非空行，去掉行首的 `#`、`>`、列表标记与首尾空白，截到 100 个字符；正文也为空时为 null。
- 正文里的 `#词` 不推出标签，也不进入标签词表（与批注上的笔记不同，[5.5](#55-笔记标签与删除)）。

**作者。** `created_by`、`updated_by` 保存实际身份；入库写入的为 `intake:<batch_id>`。读取时另给作者的种类：入库写入的为 `zotero`，HTTP MCP 与 stdio MCP 为 `agent`，Web 与 CLI 为 `human`。

**版本与并发。**

- `update` 必须带 `expected_revision`。它与当前的 `revision` 不同时返回 409 `note-revision-conflict`，什么都不改；错误另带当前的 `revision`、`updated_at` 与修改者的种类，供页面写明是人工还是 Agent 改的。
- 修改成功时 `revision` 加一，写 `updated_at`、`updated_by`。内容与当前完全相同时不算改变，`revision` 不变。
- 随 Zotero 更新正文也走同一个写入：以读到的 `revision` 作 `expected_revision`，不覆盖同时到来的修改。

**操作。** 合同为 `NoteOperation`，形式同 `MarkOperation`，所有写入都在一个 SQLite 写事务内完成：

| 操作         | 输入                                          | 结果与规则                                                                                                                                                                    |
| ------------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`       | `{literature_id, include_removed?}`           | 每条给 `note_id`、`title`、`display_title`、正文开头 200 个字符、正文长度、`revision`、时间、作者种类、`source_ref`、`removed_at`，不含正文；按创建时间、`note_id` 排列。只读 |
| `read`       | `{note_id}`                                   | 完整的一条，含正文。只读                                                                                                                                                      |
| `export`     | `{literature_id, format}`                     | 见下文“读取与导出”。只读                                                                                                                                                      |
| `export-all` | `{cursor, limit}`                             | 全库的笔记与附件清单，见[第 9 节](#9-分组与筛选的导出)。只读                                                                                                                  |
| `create`     | `{literature_id, title?, body}`               | 新笔记，`revision` 为 1；会超过每篇 500 个附件时返回 `attachment-limit`；文献是候选时返回 `attachment-requires-collected`，不把它加入文献库                                   |
| `update`     | `{note_id, expected_revision, title?, body?}` | 用给出的字段替换；见“版本与并发”                                                                                                                                              |
| `remove`     | `{note_id}`                                   | 写 `removed_at`；已移除的不算改变                                                                                                                                             |
| `restore`    | `{note_id}`                                   | 清除 `removed_at`；会超过 500 个时返回 `attachment-limit`                                                                                                                     |

- 编号不存在返回 `note-not-found`；已移除的笔记不能 `update`（`note-removed`）。文献不存在、已撤回或在最近删除里时返回 `literature-not-found`。
- `NoteService.query` 只接受 `list`、`read`、`export`、`export-all`，`manage` 只接受写操作，混用返回 `note-read-operation-invalid` 或 `note-write-operation-invalid`。
- 每次写入记进操作记录（[6.4](#64-操作人与操作记录)），记 `note_id`、`literature_id` 与 `revision`，不记标题与正文。

**移除与恢复。** 与附件相同（[文献与材料 5.6.5](03-literature-materials.md#565-移除与恢复)）：只写 `removed_at`，在“最近删除”里可以恢复，当前没有永久删除；文献整篇删除时随文献隐藏、一起恢复，不单独写 `removed_at`。已移除的笔记不出现在 `list`（除非 `include_removed`）与导出里。

**读取与导出。**

- `export {literature_id, format}` 按单篇导出：
  - `markdown`：书目一行，然后每条笔记一节：二级标题为显示标题，下一行写创建与修改时间、作者种类和来源编号（有时），空一行后原样写正文；最后一节“附件”列出文件（名称、媒体类型、sha256）与链接（名称、网址）。
  - `json`：`{literature, notes, attachments}`；`notes` 的字段同 `read`，`attachments` 同[附件的 `list`](03-literature-materials.md#564-操作) 的文件与链接。
- 全库的笔记与附件清单导出见[第 9 节](#9-分组与筛选的导出)。导出不写库。

**从 Zotero 导入的笔记。** HTML 转 Markdown 与再次导入时的对应、更新与报告，由[入库 6.4.9](03-literature-materials.md#649-从-zotero-导入)负责。从本模块看：

- 导入经本节的写入接口创建与更新，与手写的笔记用同一套校验。
- `source_ref` 与 `source_sha256` 只由导入写入；使用者的修改不改它们。
- 导入不删除笔记，也不恢复使用者移除的笔记。

**引文回链（目标，第四期）。** 从正文摘入笔记的引文（[页面规格“附件”](../web/page-specs.md#附件)）下面带一条回链。回链是正文里一条普通的 Markdown 链接：文字为“↩ 第 3 页”或“↩ ¶12”，地址是网页的阅读地址加锚点参数，锚点同批注（[5.2](#52-锚点)）：PDF 的页码与选区，或全文的文档版本与起止字节。服务端不解析、不改写它，导出原样保留；参数的确切写法在第四期定。

**不进入检索与加工。** 笔记暂不进入全文检索、文献库检索与加工（ADR 0080“后果”最后一条），也不进入文献状态投影的输入表。

## 6. 使用者数据的共同规则

### 6.1 不改变文献事实

- 文件夹、阅读记录、批注和文献笔记的写入只碰 [1.1](#11-本模块拥有什么) 列出的表，不修改文献的身份、书目、来源、资产、文本、标签或状态。
- 文献状态投影的输入表不含这些表（`schema.ts` 的 `LIBRARY_STATE_INPUT_TABLES`），所以整理和标注不会改变存储的文献状态，也不会让加工结果过时。
- 删除文件夹不删除文献。删除文献是移到最近删除（[6.5](#65-文献的删除与恢复)），它的成员关系、阅读记录、批注、附件与笔记都保留，跟着文献隐藏，恢复后照旧可见。

### 6.2 稳定保存

- 文件夹、阅读记录、保存的筛选、批注和文献笔记都在 catalog 里，随 catalog 一起备份、恢复和迁移，不在页面或浏览器里保存。
- 每次写入是一个事务；失败时整体回滚。
- 打开旧库不自动加表。`reading_marks` 由 13→14 的离线迁移脚本加入，见[⑦ 第 7 节](07-versioned-storage.md#7-运行审查存储)。
- `saved_filters` 与 `reading_mark_places` 由 17→18 的离线迁移加入。
- `reading_marks.pdf_continued_json` 与 `reading_mark_places.pdf_continued_json` 由普通结构追加 `reading-marks-continued` 加入（见[⑦ 第 4.4 节](07-versioned-storage.md#44-只加的结构变化不停服)）。
- `literature_notes` 由结构追加 `literature-attachments` 加入（见[⑦ 第 7 节](07-versioned-storage.md#7-运行审查存储)）。

### 6.3 Agent 的同等授权

Agent 与人使用同一套合同和同一份数据，没有专供 Agent 的副本。能做什么由入口和授权决定：

| 入口与授权                | 文件夹                                           | 阅读记录             | 批注与笔记                                      | 文献笔记                      |
| ------------------------- | ------------------------------------------------ | -------------------- | ----------------------------------------------- | ----------------------------- |
| Web 登录                  | 读、写                                           | 写（打开阅读页时）   | 读、写、导出 Markdown                           | 读、写、导出                  |
| 本机 CLI                  | 读、写                                           | 写                   | 读、写、导出                                    | 读、写、导出                  |
| stdio MCP 只读模式        | 读（`folders_query`）                            | —                    | 读、导出（`marks_query`）                       | 读、导出（`notes_query`）     |
| stdio MCP `--maintenance` | 读、写（另加 `folders_manage`）                  | 写（`reading_open`） | 读、写（另加 `marks_manage`）                   | 读、写（另加 `notes_manage`） |
| HTTP MCP（Web 密钥）      | 读、写                                           | 写（`reading_open`） | 读、写、导出                                    | 读、写、导出                  |
| 入库 HTTP（Web 密钥）     | 经入库新建文件夹、加入成员；收藏时加入所选文件夹 | —                    | 经入库导入 Zotero 批注（[5.8](#58-导入的批注)） | 经入库导入 Zotero 笔记        |

- HTTP 版 MCP 与 stdio MCP `--maintenance` 的工具相同，见[机器接入](01-product-interface.md#241-机器接入web-密钥)和 [HTTP 版 MCP](01-product-interface.md#http-版-mcp)。
- Web 密钥不能调用 `/api/v1/query/*` 与 `/api/v1/maintenance/*`；这些 HTTP 路径只对 Web 登录开放。
- Agent 删除文件夹或批注的效果与人相同：删除文件夹只解除成员，删除批注 30 天内可以恢复。
- 文献笔记（[5.9](#59-文献笔记)）：人和 Agent 有同样的权力，读取、新建、编辑、移除与恢复的规则与网页相同（ADR 0080 第 3 节）。写入照旧按 Agent 的写操作授权：stdio 需要 `--maintenance`，HTTP MCP 凭 Web 密钥即可。附件的读写授权相同，规则见[文献与材料 5.6](03-literature-materials.md#56-附件)。

### 6.4 操作人与操作记录

- 每次写入都经 `executeMaintenance`，在 `operation_records` 里记操作名、操作人和允许的 ID（例如 `folder_id`、`parent_id`、`literature_id`），不记笔记正文。
- `folder_members.actor`、`reading_marks.actor`、`library_trash.deleted_by` 与 `literature_notes.created_by`、`updated_by` 保存发起写入的实际身份：Web 为独立会话标识，CLI 与 stdio MCP 为各自入口，HTTP MCP 为 `mcp:device:<connection_id>`。`folders` 表本身不保存操作人。

### 6.5 文献的删除与恢复

删除一篇文献是把它移到“最近删除”，不是物理删除：书目、来源、PDF 与其他文件、全文、标签、文件夹成员关系、阅读记录、批注、链接与笔记都留在库里，只是跟着文献对所有读取隐藏；恢复后原样回来。当前没有永久删除，不删任何行，也不删任何文件。

**写。** 操作 `library-trash`，请求为 `{operation: "delete" | "restore", selector: {kind: "literatures", literature_ids}}`，结果为 `{operation, target_count, changed}`：`target_count` 是请求里的篇数，`changed` 是这次真正改变了状态的篇数。

- `literature_ids` 为 1 到 1,000 个不重复的 ID；空、超出或重复按 `invalid-request` 拒绝。一次请求是一个写入事务，要么全部生效，要么全不生效。
- `delete`：不存在、已被撤回、已在最近删除里的文献不算改变，也不报错。不因为读过、有批注或在文件夹里而拒绝，这是使用者明确的操作，由界面在确认时写明。
- 有排队中或运行中的任务以其中某篇为目标时，整个请求返回 409 `library-trash-busy`，什么都不改，要先等任务结束或取消。判断与撤回的 `intake-batch-busy` 相同（[文献与材料 6.4.11](03-literature-materials.md#6411-撤回)）。
- `restore`：只恢复在最近删除里的文献，其余不算改变。恢复不检查任务。
- 操作记录照 [6.4](#64-操作人与操作记录)：操作名 `library-trash` 与 `operation`，不记 ID 列表。

**读。** 两种读法：

- **文献库视图**（[检索与上下文 2.1.1](06-retrieval-context.md#211-libraryquery)）：在 `LibraryQuery` 里给 `deleted: true` 即只看 `library_trash` 里的文献（文献库与候选都包含，按删除前归属标出 `collected`），行的投影与文献库列表相同并带 `deleted_at`；省略排序时按 `deleted-desc`（`deleted_at` 从新到旧，同时间按 `literature_id`）。分页、计数与文本搜索都只走 `library_trash` 及其 `library_trash_order` 索引，耗时随删除篇数增长，不随全库增长。
- **专用查询 `library-trash`**：
  - `{operation: "list", request: {limit: 1..100, cursor}}` 返回 `{items, next_cursor}`，每项为 `{literature, deleted_at, deleted_by}`，`literature` 是 `LiteratureBibliographySummary`（ID、已有标识、题名与年份）。按 `deleted_at` 从新到旧，同一时间按 `literature_id`；跟随 `next_cursor` 直到 null。
  - `{operation: "count", request: {}}` 返回 `{total_count, attachments_total}`。
  - 两个读只看 `library_trash`（列表另读本页文献的书目），耗时不随全库篇数增长，都走短读道。

**删除之后。** 列表、计数（含材料状态与文件夹计数）、搜索与候选、全文检索、批注与附件的写入及全库导出、任务范围（含 `QuerySelector`，即使显式给 `deleted: true` 也不展开）与新任务目标都排除它，不能对它新建任务；排除的范围见 6.4.11 的“撤回之后”。按 ID 的单篇只读访问（详情、阅读页所需的文档/PDF/批注/附件与笔记/分层/译文/归档状态读取）对删除的文献照常返回，供用户在恢复前打开阅读与核对；详情另带 `deleted_at` 与 `deleted_folder_paths`（删除前所在文件夹的根到叶名称路径数组，不在文件夹里时为空数组）。删除的文献仍参与身份匹配、sha256 对应与外部编号对应，不进入可能重复的比较范围。与撤回不同，它的文献库检索行保留，由读取排除，所以恢复时不需重建。

**再次入库。** 在最近删除里的文献又被导入或收藏（按标识、严格后备键、sha256 或外部编号命中）时，移出最近删除，成为新批次的成员，分类为 `restored`，不新建文献，并按导入的规则在文献库里。主题搜索与引用扩展再次找到它时不恢复：它留在最近删除里，来源记录与这一批的成员关系照常写下，恢复之后能在这一批里看到它；既被撤回又被删除的同样不恢复。这与撤回的再次入库走同一处（`restoreWithdrawnLiterature`）。

**保存。** 一篇一行记在 `library_trash`（删除时间与操作人），行存在即在最近删除里，恢复即删除这一行。表、索引与维护计数的触发器由结构追加 `library-trash` 加入，见[⑦ 第 7 节](07-versioned-storage.md#7-运行审查存储)；删除与恢复后的计数在同一事务里更新。

**授权。** HTTP 只对 Web 登录。MCP 的 `library_trash_manage` 与 `folders_manage` 相同：stdio 需要 `--maintenance`，HTTP MCP 凭 Web 密钥即可；`library_trash_query` 与 `folders_query` 相同。

**移除的附件与笔记。** 单独移除的附件文件、链接（[文献与材料 5.6.5](03-literature-materials.md#565-移除与恢复)）与笔记（[5.9](#59-文献笔记)）也在“最近删除”里，保留期与文献的删除相同，当前没有永久删除。

- 读：查询 `library-trash` 增加 `{operation: "list-attachments", request: {limit: 1..100, cursor}}`，返回 `{items, next_cursor}`。每项为 `{kind: "file" | "link" | "note", id, label, literature, removed_at}`：`id` 为 `attachment_id`、`link_id` 或 `note_id`，`label` 为名称（笔记为显示标题），`literature` 同上文的 `LiteratureBibliographySummary`。按 `removed_at` 从新到旧，同一时间按 `kind`、`id`。`count` 的结果增加 `attachments_total`。
- 所属文献在最近删除里或已撤回时，它的附件与笔记跟着文献，不列在这里；恢复文献后，单独移除过的照旧列出。
- 恢复：用附件或笔记各自的 `restore`（[文献与材料 5.6.4](03-literature-materials.md#564-操作)、[5.9](#59-文献笔记)），不经 `library-trash` 的写操作。
- 读取按各表 `removed_at` 的索引分页，耗时不随全库篇数增长，走短读道。

## 7. 三个入口

| 能力                   | Web                                                    | CLI                                                                                     | MCP                                       | HTTP（Web 登录）                                                 |
| ---------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| 读文件夹               | 侧栏目录树、阅读页信息栏                               | `folders list`、`folders delete-preview --request FILE`                                 | `folders_query`                           | `POST /api/v1/query/folders`                                     |
| 写文件夹               | 新建、改名、拖动、删除（先预览）、加入与移出、撤销加入 | `folders create\|rename\|move\|delete\|add\|remove --request FILE`                      | `folders_manage`                          | `POST /api/v1/maintenance/folders`                               |
| 记录打开               | 打开阅读页时                                           | `literature open ID`                                                                    | `reading_open`                            | `POST /api/v1/maintenance/reading-open`                          |
| 加入文献库             | 候选行的“加入文献库”，选择栏“更多”的“加入文献库 n”     | `literature collect --request FILE`                                                     | `collect_literatures`                     | `POST /api/v1/maintenance/library-collect`                       |
| 移出文献库             | 文献操作菜单与选择栏“更多”的“移出文献库…”              | `literature uncollect --request FILE`                                                   | `uncollect_literatures`                   | `POST /api/v1/maintenance/library-uncollect`                     |
| 删除与恢复文献         | —                                                      | `literature trash delete\|restore --request FILE`                                       | `library_trash_manage`                    | `POST /api/v1/maintenance/library-trash`                         |
| 读最近删除             | —                                                      | `literature trash list --request FILE`、`literature trash count`                        | `library_trash_query`                     | `POST /api/v1/query/library-trash`                               |
| 按文件夹或最近阅读筛选 | 文献库                                                 | `literature search` 的 `LibraryQuery`                                                   | 文献库查询工具的 `LibraryQuery`           | 文献库查询                                                       |
| 读批注                 | 阅读器与批注栏                                         | `marks list\|export --request FILE`                                                     | `marks_query`                             | `POST /api/v1/query/marks`                                       |
| 写批注                 | 阅读器中高亮、框选、改色、写笔记、删除与撤销           | `marks create\|update\|delete\|restore --request FILE`                                  | `marks_manage`                            | `POST /api/v1/maintenance/marks`                                 |
| 保存的筛选             | 文献库“筛选”菜单                                       | `filters list\|export`；`filters create\|rename\|update\|delete\|import --request FILE` | `filters_query`、`filters_manage`         | `POST /api/v1/query/filters`、`POST /api/v1/maintenance/filters` |
| 导出分组               | 侧栏“文件夹”一组的菜单                                 | `folders export --request FILE`                                                         | `folders_query` 的 `export`               | `POST /api/v1/query/folders-export`                              |
| 读文献笔记             | 阅读页的附件标签页                                     | `notes list\|read\|export --request FILE`                                               | `notes_query`                             | `POST /api/v1/query/notes`                                       |
| 写文献笔记             | 阅读页的笔记：新建、编辑、移除；最近删除里恢复         | `notes create\|update\|remove\|restore --request FILE`                                  | `notes_manage`                            | `POST /api/v1/maintenance/notes`                                 |
| 附件                   | 阅读页的附件标签页                                     | `attachments` 子命令，见[产品接口](01-product-interface.md#附件与笔记)                  | `attachments_query`、`attachments_manage` | 见[产品接口](01-product-interface.md#附件与笔记)                 |

- CLI 与 HTTP 的 request 就是 `FolderOperation` / `MarkOperation` 的 `request`；MCP 工具参数为 `{operation, request}`。HTTP 封套与认证见[产品接口 2.4](01-product-interface.md#24-当前只读-api)。
- 删除与恢复文献：CLI 的文件只含 `{selector}`，`list` 的文件只含 `{limit, cursor}`；MCP 与 HTTP 传完整的写请求或查询（[6.5](#65-文献的删除与恢复)）。
- “加入文献库”的 request 是 `{selector}`：`selector` 为 `literatures`（一篇或多篇 ID）或 `QuerySelector`（展开全部命中）。规则与 [查询 2.1.1](06-retrieval-context.md#211-libraryquery) 的加入相同：同一事务写入标记与加入时间，已经在文献库里的不改时间。结果为 `{target_count, newly_collected}`，`target_count` 含已经在文献库里的篇数。错误码为 `invalid-request`、`literature-not-found`、`operation-cancelled`。
- “移出文献库”的 request 与“加入文献库”相同，校验、取消与按 `QuerySelector` 展开的做法也相同：任一 ID 不存在、已撤回或在最近删除里时整批返回 `literature-not-found`，`QuerySelector` 本来就不含它们。一个写入事务里删去这些文献的标记与加入时间，并删去它们的全部文件夹成员关系（文件夹计数与排序投影随之更新），快照不动；书目、来源记录、文件、全文、批注、标签、阅读记录、加工结果与批次成员关系都保留。结果为 `{target_count, removed, folder_members_removed}`：`removed` 是这次真正移出的篇数，原本就是候选的不算；`folder_members_removed` 是去掉的文件夹成员行数。移出之后它是候选，照常出现在搜索、批次与引用关系里；再次加入时取那一次的时间，原来的文件夹归属不恢复。耗时只与这一批的篇数和它们的文件夹成员数有关。“是否在文献库里”还在由历史证据回填时（`library_state_progress.collection_ready=0`），删行不会生效，请求返回 409 `library-collection-pending`，什么都不改。其余错误码同“加入文献库”。
- `marks export` 不带 `--json` 时直接打印导出的文档，可以重定向成文件。
- CLI 的读操作使用只读的 QueryApplication，写操作使用完整 Application。
- Web 的操作步骤见 [Web 指南](../../guides/web-workbench.md#批注)；Agent 的调用示例见 [Agent 接口指南](../../guides/agent-interface.md#库组织与阅读记录)。

## 8. 验证

现有的直接测试：

| 测试                                          | 覆盖                                                                                                                                                        |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/test/library-folders.test.ts`    | 嵌套文件夹与成员、最近阅读、CLI/MCP/HTTP 同一结果、不调用模型                                                                                               |
| `apps/server/test/reading-marks.test.ts`      | 批注的建立、锚点校验、改色与笔记、删除与恢复、Markdown/JSON 导出、各入口一致、外键完整                                                                      |
| `apps/server/test/import-sessions.test.ts`    | 导入的分组层级与多归属；使用者改名、移动后再次导入不被改回                                                                                                  |
| `apps/server/test/mcp-http.test.ts`           | HTTP MCP 凭 Web 密钥列出与 `--maintenance` 相同的工具                                                                                                       |
| `apps/server/test/library-trash.test.ts`      | 删除后各处读不到、恢复后原样回来（含文件夹成员与阅读记录）、列表顺序与分页、计数、拒绝与忙碌、再次入库恢复、CLI/MCP/HTTP、结构追加                          |
| `apps/server/test/library-candidates.test.ts` | 移出文献库（文件夹成员去掉、其余保留、计数、再次加入取新时间、`QuerySelector`、回填未完成时拒绝、CLI/MCP/HTTP）；打开阅读不加入；发现批次不恢复已删除的文献 |
| `apps/web/test/next-folders.test.ts`          | Web 文件夹对话框与拖动、按文件夹筛选、记录最近阅读                                                                                                          |
| `apps/web/test/next-reader-marks.test.ts`     | 阅读器里的批注交互                                                                                                                                          |

修改本模块时，直接测试必须覆盖：

- **不改变文献事实**：建、改、删文件夹和批注前后，文献的书目、来源、资产、文本、标签、状态投影和加工结果的新旧状态都不变。例外只有两处：放进文件夹会把文献加入文献库（[查询技术篇 2.1.1](06-retrieval-context.md#211-libraryquery)），移出文件夹不改变它是否在文献库里；移出文献库会删去它的全部文件夹成员关系（[7](#7-三个入口)）。
- **约束**：同级重名、移动成环、空名和超长名、超过 1,000 篇的成员批次、不存在的文献整批拒绝；锚点指向别的文献、超出字节范围、框选没有 PDF 锚点。
- **级联**：删除子树只删成员不删文献；删除文献（移到最近删除）不删除成员、阅读记录和批注，恢复后照旧可见；外键检查为空。
- **删除与恢复**：30 天内能恢复，期满后下一次写入清除，再恢复返回 `mark-not-found`。
- **文本变化**：发布新文档版本后，旧锚点不被改写；能找到的按位置显示，找不到的标为“仅 PDF”，不显示在错误位置。
- **入口一致**：同一操作在 Web、CLI、stdio MCP、HTTP MCP 上结果相同；带 Bearer 访问 `/api/v1/query/*` 返回 403 `bearer-not-allowed`。
- **导入**：再次导入不改名、不移动、不恢复使用者删除的文件夹；一次性导入不建文件夹。
- **导出**：Markdown 按页分组并写出颜色含义、原文与笔记；JSON 能被 `parseReadingMark` 逐条解析。
- **查询不写入**：只读查询、读取批注和读取全文不写 `reading_history`。
- **文献笔记**：`expected_revision` 不一致返回 `note-revision-conflict` 且什么都不改；正文超长、控制字符被拒绝；移除后不出现在列表与导出、恢复后原样回来；每篇 500 个附件的上限含笔记；再次导入时本地没改过的随 Zotero 更新、改过的保留并列入报告、移除过的不加回；人与 Agent 的写入结果相同；笔记的写入不改变文献状态与检索投影。

## 9. 分组与筛选的导出

文件夹、保存的筛选与文献笔记可以导出为 JSON，便于备份和在别的工具里对应。导出只读，不写库。批注仍按单篇导出（[5.6](#56-读取与导出)）；跨文献的批注总览不在本节（ADR 0046“不在本决定内”）。

**三个导出。** 各自独立，互不依赖：

| 导出           | 操作                            | 文件格式名                     | 内容                                                                             |
| -------------- | ------------------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| 分组           | `FolderOperation` 的 `export`   | `sciretriever-folders`，版本 1 | 文件夹树：每个文件夹的 `folder_id`、`name`、`parent_id`、`position` 与 `members` |
| 保存的筛选     | `FilterOperation` 的 `export`   | `sciretriever-filters`，版本 1 | 每项的 `name`、`query`、`sort`（[第 4 节](#4-保存的筛选)）                       |
| 笔记与附件清单 | `NoteOperation` 的 `export-all` | `sciretriever-notes`，版本 1   | 有笔记或附件的每篇文献：笔记（Markdown 正文加 JSON 元数据）与附件清单            |

- 文件的顶层是 `{format, version, exported_at, ...}`；分组为 `folders`，保存的筛选为 `filters`。
- `export` 是读操作：`FolderService.query` 在 `list`、`delete-preview` 之外接受它，`FilterService.query` 见[第 4 节](#4-保存的筛选)。
- 每个成员写 `literature_id`、`identifiers`、`title` 与 `year`。`identifiers` 只列这篇文献已有的 `doi`、`arxiv`、`pmid`、`pmcid`，没有的不写；`title` 与 `year` 取当前书目，供人看，缺失时为 null。一篇文献在几个文件夹里，就在每个文件夹下各出现一次。
- 稳定标识经③的公开读取取得（[1.2](#12-本模块不拥有什么)）。
- 笔记与附件清单（[ADR 0080](../decisions/0080-a-paper-holds-attachments-and-notes.md) 第 2 节）：顶层为 `literatures`，每篇写上面的 `literature_id`、`identifiers`、`title`、`year`，以及 `notes` 与 `attachments`。`notes` 每条为 `note_id`、`title`、`created_at`、`updated_at`、作者种类、`source_ref` 与 `body`（Markdown 原文）。`attachments` 为附件清单：文件写名称、种类、媒体类型、大小与 sha256，链接写名称与网址；不含文件字节。已移除的不导出。文件字节随备份保存（[存储 2.4](07-versioned-storage.md#24-文件责任)）。

**规模。**

- 机器入口分页：分组导出与笔记导出的请求为 `{cursor, limit}`，`limit` 为 1–1,000，首次 `cursor` 为 null；笔记导出每页给出一批文献，按 `literature_id` 排序，每篇的笔记与附件在同一页里。第一页给出完整的文件夹树（不含成员）；每页给出一批成员，每条另带 `folder_id`，按 `(folder_id, literature_id)` 排序；`next_cursor` 为 null 时结束。后续页可以看到期间提交的变化，规则同文献库分页。保存的筛选最多 200 项，一次返回。
- Web 的下载由服务端流式写成一个文件：成员嵌在各自的文件夹下。HTTP 为 `POST /api/v1/query/folders-export`，响应为 `application/json` 附件；保存的筛选用 `POST /api/v1/query/filters` 的 `export`。

**入口。**

| 导出           | Web                                | CLI                               | MCP                           |
| -------------- | ---------------------------------- | --------------------------------- | ----------------------------- |
| 分组           | 侧栏“文件夹”一组的菜单：“导出分组” | `folders export --request FILE`   | `folders_query` 的 `export`   |
| 保存的筛选     | 文献库“筛选”菜单：“导出筛选”       | `filters export`                  | `filters_query` 的 `export`   |
| 笔记与附件清单 | 见[页面规格](../web/page-specs.md) | `notes export-all --request FILE` | `notes_query` 的 `export-all` |

## 10. 方向：人和 Agent 产出的知识

人和 Agent 自己产出的知识——笔记、总结和研究过程中的产出——以后应当能进入知识库并参与加工，落脚点是本模块（需求[第 6 节](../requirements.md#6-范围边界)、ADR 0059 第 5 节）。挂在一篇文献上的笔记已经由 ADR 0080 定为本模块的数据（[5.9](#59-文献笔记)）；它是否进入检索与加工，另行决定（ADR 0080“后果”）。其余仍只是方向，当前不设计、不验收；本模块的合同和表结构不得写死“只接受文献上的批注”。
