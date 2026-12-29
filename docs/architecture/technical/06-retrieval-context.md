# 06 · 知识查询与上下文技术设计

类型：规格
负责：文献查询、检索投影与上下文读取；technical 中早期形式化接口（查询）
状态：现行；目标接口单独成节

[设计总览](../design.md) · [模块技术导航](../technical.md)

## 现在是怎样

本模块在已有的库里找文献、正文和加工结果，并给出处。它只读：缺 PDF、缺全文或缺索引时说明缺什么，不下载、不解析、不调用模型。

- 搜索词可以查书目、正文、加工结果，或三处一起查；接口上不指明位置时只查书目（[2.1.9](#219-检索词在哪里命中match_in)）。
- 浏览列表、统一检索与 Agent 的 `find` 默认只看文献库；文献查询接口带搜索词而不写范围时，连文献池一起查（[2.1.1](#211-libraryquery)）。
- 用 SQLite 的全文索引匹配词，没有向量检索，也不用模型重排（[4.3](#43-索引设计与读取一致性)）。
- 三路结果用同一套规则合并排序（[4.11](#411-统一检索unified-search)）。
- 每条结果能说明为什么命中，并给出原文片段；只在参考文献里命中的分开计（[4.12](#412-命中证据search-evidence)）。
- 按相关度最多取前 1,000 条，截断时写明（[4.6](#46-并发取消与性能边界)）。
- 计数超过一万个版本时只给一万并标明截断，精确数另查（[2.1.8](#218-文献库计数与全文取得情况)）。
- 正文有两份索引：解析过的文字，命中写明是初稿还是校订稿（[2.1.7](#217-文本等级与选择校订范围的事实)）；没有解析过的 PDF 按它自带的文字逐页查，命中写明是 PDF 自带的文字和第几页（[4.14](#414-没有解析过的-pdf)）。
- 索引是可以重建的投影，后台自动跟上变化；落后时仍返回能核实的结果，并标明落后（[4.9](#49-材料-context-的实现边界)）。
- 给 Agent 的上下文按字节预算分页，每条带来源（[4.10](#410-处理器结果与混合-context)）。
- 入库批次、范围内的词和取 PDF 的范围预览也在这里读（[2.1.6](#216-入库批次范围词频与-pdf-获取范围)）。
- 目标耗时在一百万篇的合成库上测过，一千万篇还没有测出数（[2.4](#24-规模与目标耗时)）。

**容易看错的**

- [ADR 0065](../decisions/0065-scale-rules.md) 仍是 Proposed；各项目标以 [2.4](#24-规模与目标耗时)为准。
- ADR 0052 第 2 节“范围内的词”，以 [ADR 0053](../decisions/0053-scope-terms-led-by-tags.md) 为准。
- ADR 0028 的 completion 目标 `CONTENT_READY` 已退役，以 [ADR 0037](../decisions/0037-literature-archive-and-proofread-text.md) 为准。
- 2.1.3、2.2.1、2.3 与 4.3 里的 `LiteratureContent`、`ParserResult` 是旧结构，现在是原始解析、初稿与校订稿，以 [04](04-document-evidence.md#现在是怎样)为准。
- 第 5 节是没有实现的目标接口。

本篇目录：

- [1. 模块边界与连接](#1-模块边界与连接)
- [2. 文献查询与读取合同](#2-文献查询与读取合同)
- [3. 独立查询应用与只读生命周期](#3-独立查询应用与只读生命周期)
- [4. 知识检索与上下文组装](#4-知识检索与上下文组装)
- [5. 目标接口（尚未实现）](#5-目标接口尚未实现)

## 1. 模块边界与连接

统一接口① → 本模块 → 文献③ / 文档④ / 知识⑤的 read ports 与存储⑦；无维护 writer。

## 2. 文献查询与读取合同

### 2.1 本地文献数据库查询与详情

本节是本地文献查询输入和主要读取投影的精确合同。它们由 `packages/contracts/src/index.ts` 导出并进行边界解析，使用只读字段并拒绝未知字段，但不是数据库实体。外部 Metadata Provider 搜索继续使用 `TopicDiscoveryInput` 或 `CitationDiscoveryInput`；`LibraryQuery` 只读取已经接纳的 Catalog/ArtifactStore 当前事实，不访问网络、不创建 `DiscoveryRun`、不执行内容处理，也不修改数据库。

#### 2.1.1 LibraryQuery

```text
LibraryQuery
  text: str | None
  match_in?: "all" | "bibliography" | "passage" | "result" | None   # text 在哪里命中，见 2.1.9；省略只查书目
  title: str | None
  author: str | None
  author_orcids: tuple[str, ...]
  identifiers: tuple[Identifier, ...]

  publication_year_from: int | None
  publication_year_to: int | None
  venue: str | None
  publisher: str | None
  document_types: tuple[str, ...]
  languages: tuple[str, ...]
  keywords: tuple[str, ...]
  subject_terms: tuple[str, ...]

  version_roles: tuple[VersionRole, ...]
  statuses: tuple[LiteratureStatus, ...]
  missing_steps: tuple[LiteratureMissingStep, ...]
  needs_manual_pdf: bool | None

  discovery_run_ids: tuple[DiscoveryRunId, ...]
  intake_batch_ids: tuple[IntakeBatchId, ...]

  folder: {id: FolderId, include_descendants: bool} | None
  recently_opened: bool | None
  deleted: bool | None

  # 见 2.1.8（min_material_level 为主口径，has_primary_pdf 与 text_levels 换算到材料档保留兼容）
  min_material_level: "original" | "text" | "proofread" | None
  has_primary_pdf: bool | None

  # 见文献与材料 8.4
  needs_metadata: bool | None

LiteratureMissingStep =
    "primary-pdf" | "raw-parse" | "arrange" | "proofread" | "render"
  | "document" | "structure" | "metadata" | "references" | "tags"
```

`folder` 按使用者的文件夹筛选，`recently_opened` 只取最近阅读过的文献，`deleted` 为 true 时只取“最近删除”（`library_trash`）里的文献；三者的含义和数据归[用户整理](09-user-organization.md#24-作为筛选条件)与[6.5](09-user-organization.md#65-文献的删除与恢复)。`deleted` 缺省或为 false 时排除 `library_trash`；为 true 时不默认收窄 `collection_scope`（文献库与文献池都包含，每行按删除前状态标出 `collected`，文献池里的另带 `discovery_origin`），行投影另带 `deleted_at`，且 `QuerySelector`（任务、批量加入/移出文献库、导出与快照）永远不展开删除的文献。

全部可选单值默认为 `None`，全部多值字段默认为空 tuple；完全空的 `LibraryQuery` 表示查询全部具体 `Literature`。字符串去除边界空白后必须非空，多值字段去重并保持调用方顺序。不同字段之间使用 AND；一般多值字段内部使用 OR；`keywords` 与 `subject_terms` 内部使用 AND，即当前 metadata 必须同时具有全部给定的完整词。

`text` 是普通用户文本，只搜索当前权威视图中的：

- title；
- 当前作者 display/given/family name、ORCID、署名单位名称和 ROR；
- identifiers；
- abstract；
- venue、publisher、volume、issue 和 pages；
- 当前 `LiteratureMetadata.keywords` 与 `subject_terms`；
- 当前 `LiteratureContent.sections` 的标题和 Markdown 正文。

`text` 不搜索 `MetadataObservation`、provenance、AssetHint/URL、供应商参考文献原文、`LiteratureContent.references`、Provider 原始响应、Discovery/Report/日志/失败、Parser/LLM 型号或文件路径，也不接受裸 SQL 或 FTS5 查询语法。专门字段的语义为：

- `title`、`venue` 和 `publisher`：大小写不敏感的包含匹配；`author` 对当前作者 display/given/family name 做同样匹配，不扩展到单位；
- `author_orcids`：规范 ORCID 精确匹配，内部 OR；
- `identifiers`：复用中性 `Identifier`，按规范 namespace/value 精确匹配，内部 OR；
- 年份范围：`1..9999`、包含边界，两个边界同时存在时必须有序；
- `document_types`：开放字符串，按当前规范值精确匹配，内部 OR；
- `languages`：按当前 metadata 规范值精确匹配，内部 OR；
- `keywords`：作者关键词，按完整词忽略大小写匹配，全部给定的词必须存在；
- `subject_terms`：数据库给的学科分类（主题词），匹配规则同 `keywords`；两层词的来源划分见 [ADR 0052](../decisions/0052-intake-batches-and-explicit-scope.md)；
- `version_roles`：只接受 `published | accepted-manuscript | preprint | other`；
- `statuses`：六种整理状态，取值见[文献与材料 8.3](03-literature-materials.md#83-文献状态)。

`missing_steps` 只表达每个 Literature 当前第一个缺失事实，不把一项前置缺失展开成全部后续缺失：

```text
没有主 PDF                       -> "primary-pdf"
有主 PDF、没有可用的原始解析     -> "raw-parse"
有原始解析、建档没有做完         -> 建档第一道里第一个没完成的步骤
有未解决的建档问题               -> 出问题的那一步
READY、EXCLUDED                  -> None
```

`needs_manual_pdf = True` 只匹配当前没有主 PDF 且存在 `AutomaticPdfAcquisitionExhaustion` 的具体 Literature；`False` 匹配没有该耗尽事实的 Literature，不能解释成系统保证仍可自动获得；`None` 不筛选。

`discovery_run_ids` 查询一次或多次 DiscoveryRun 当时实际发现的具体 Literature，内部 OR。Topic cause 通过当时接纳的 `metadata_observation_id` 找到其具体 Literature；Citation cause 使用 source/target 两端中与该 `DiscoveryResult.meta_literature_id` 对应的实际具体 Literature，references 方向通常是 target，cited-by 方向通常是 source。不能把后来加入同一 MetaLiterature 的其它版本反算为该次发现对象。

`intake_batch_ids` 查询一个或多个入库批次的成员，内部 OR。成员是该次入库命中的全部具体 Literature，包括入库前已经存在的；引用扩展的种子不算成员。schema 15 之前已在库的文献都属于迁移时建立的“早期入库”批次。批次本身的读取见 [2.1.6](#216-入库批次范围词频与-pdf-获取范围)。

`LibraryQuery` 不加入 Collection、Provider 私有字段、observation 内容筛选、citation count 范围、URL/OA/license、普通失败/history、Report/log/attempt、Parser/LLM identity、文件路径、sort、pagination、cursor、include flag 或 raw SQL/FTS 字段。`QuerySelector` 只复用这个查询条件，不复用列表请求的排序、limit 或 cursor。

按文本等级和选择校订范围的事实筛选，见 [2.1.7](#217-文本等级与选择校订范围的事实)。

**被撤回的文献**：任何 `LibraryQuery` 的结果、`total_count`、计数（2.1.8）、词频、引用关系的两端、发现原因与 `QuerySelector` 的展开都排除被撤回的文献，详情按不存在处理；字段不变，调用方不能选择包含它们。撤回的规则见[文献与材料 6.4.11](03-literature-materials.md#6411-撤回)。

`collection_scope` 只接受 `collected | all | candidates`，区分文献库里的文献与文献池里的文献（[ADR 0067](../decisions/0067-library-and-candidates.md)；文献池在接口里的值是 `candidates`）；`candidates` 只匹配未撤回、不在最近删除里（除非查询同时给了 `deleted: true`）、也不在文献库里的文献，只在显式给出时生效。省略时：浏览列表（查询里没有 text、title、author、venue、publisher、identifiers、author_orcids、discovery_run_ids、intake_batch_ids，也不是 `recently_opened` 或 `deleted`）按 `collected` 处理；最近读过（`recently_opened: true`）、最近删除（`deleted: true`）与其余查询（搜索、按发现或入库批次查看）覆盖全部，最近读过因此包含打开过的文献池里的文献，最近删除包含删除前的文献库与文献池；`QuerySelector` 只按显式给出的值展开，且始终排除已删除文献。每个 `LiteratureSearchItem` 带 `collected`。一篇被导入（`kind='import'` 的批次）、浏览时收藏、手动加标签、放进文件夹或快照、提供或要求 PDF、要求解析全文或发起加工时，在同一事务里加入文献库；登记打开阅读（`reading-open`）只写阅读记录，不加入。移出文献库删去这个标记，之后再有上述任一种使用或“加入文献库”时重新加入。“加入文献库”与“移出文献库”操作见[用户组织 7](09-user-organization.md#7-三个入口)。

`candidates` 可以与其他任何条件组合，每项带 `collected: false` 与 `discovery_origin`。不带文本、批次、文件夹条件时默认 `intake-desc`，按 `literature_intake_order` 倒序扫描，用 `library_collected` 的主键跳过文献库里的行，游标翻页；这也是超过 10,000 篇时唯一的浏览排序。`collected-desc` 对它没有意义，按 `invalid-request` 拒绝。一页多出的代价是跳过的文献库行，上限为文献库的篇数，与全部文献的篇数无关；实测每跳过一行约 0.47 µs（[ADR 0065](../decisions/0065-scale-rules.md) 第 3 节第 1 条按工作集大小）。带文本搜索时在原始命中窗口里筛，带批次或文件夹条件时走那个工作集的成员投影，与其他范围相同。没有其他条件时，总数与各状态计数是计数器里全部文献减文献库的差，常数级；全文篇数按同样的差，即没有任何版本在文献库里的论文。有条件或搜索时照下面的截断规则。不另建投影。

文献池里的文献（`collected=false`）带 `discovery_origin`：发现过它的主题搜索或引用扩展的入库批次里，`created_at` 最晚的一个（相同时按批次 ID），`kind` 是该批次的发现类型，界面用 `intake_batch_id` 打开那次的发现批次。没有任何发现批次的（例如“早期入库”里缺选用证据的历史文献）为 `null`，不推测来历。文献库里的项不带这个字段。取值在同一读快照里按页批量查，耗时与本页项数和每篇被发现的次数有关，与总篇数无关；不另建投影。

`needs_metadata` 为 true 时，只匹配带“书目待补”标记的版本；为 false 时只匹配不带的；null 或省略时不筛选。省略时不进入规范化的查询，已有请求与 cursor 的字节不变。标记的含义见[文献与材料 8.4](03-literature-materials.md#84-书目待补)。

#### 2.1.2 搜索请求与页面

```text
LibrarySort =
    "intake-desc"
  | "collected-desc"
  | "opened-desc"
  | "deleted-desc"
  | "publication-year-desc"
  | "publication-year-asc"
  | "title-asc"
  | "title-desc"
  | "added-desc"            # 加入当前范围的时间，口径见下文“添加时间”
  | "added-asc"
  | "author-asc"            # 第一作者的排序键
  | "author-desc"
  | "venue-asc"
  | "venue-desc"
  | "publisher-asc"
  | "publisher-desc"
  | "opened-asc"
  | "relevance"

LibrarySearchRequest
  query: LibraryQuery
  sort?: LibrarySort        # 省略时：query.deleted 为 deleted-desc；query.recently_opened 为 opened-desc；文件夹/入库批次/发现批次为 added-desc；文献库浏览（collection_scope=collected）为 collected-desc；其余为 intake-desc；经 MCP 且有 query.text 时为 relevance
  limit: int = 50
  cursor: str | None = None
  window_cursor?: str        # 上一页的 next_window_cursor，查更早的一窗；与 cursor 互斥

LiteratureSearchItem
  literature: Literature
  metadata_revision: int
  metadata_sha256: Sha256
  missing_step: LiteratureMissingStep | None
  material_level: MaterialLevel
  needs_manual_pdf: bool
  needs_metadata?: bool
  bibliography_from_original_text?: bool      # 书目只来自原文（有 analysis/original-text 且无 metadata-provider 来源记录）
  collected: bool
  discovery_origin?: DiscoveryOrigin | None   # 只在 collected=false 时出现
  deleted_at?: UtcTimestamp | None            # 只在文献处于最近删除时出现
  has_children?: bool                         # 有没有子项（主 PDF 或任何未移除的附件），见下文“一篇文献是一个容器”
  added_at: UtcTimestamp | None               # 加入当前范围的时间（“添加时间”），口径见下文
  last_opened_at: UtcTimestamp | None         # 最近一次打开阅读
  intake_origin: IntakeOrigin | None          # 这篇最初怎样进来（最早一条入库记录）
  child_counts?: {notes: int, files: int, links: int}   # 只在 has_children 时出现；未移除的附件按种类计数
  software: bool                                     # 软件条目（文献与材料 4.5）：不找 PDF，界面写“代码”

IntakeOrigin = "page" | "file" | "import" | "citation" | "topic" | "manual" | "legacy"

DiscoveryOrigin
  kind: "topic" | "citation"
  intake_batch_id: IntakeBatchId

LibrarySearchPage
  items: tuple[LiteratureSearchItem, ...]
  total_count: int
  next_cursor: str | None
  count_truncated?: true          # 命中超过 10,000，total_count 只算到 10,000
  status_updating?: true          # 见 2.1.8
  counts_backfill_pending?: true  # 见 2.1.8
  relevance_limit?: 1000          # 按相关度只能翻到前 1,000 条
  relevance_scored_count?: int    # 工作集只给这么多篇打了分，其余按工作集顺序排在后面
  scan_incomplete?: true          # 这一窗之外还有更早的原始命中或成员没有查
  scan_side?: "hits" | "members"  # 窗口开在原始命中一侧还是成员一侧
  scan_limit?: int                # 这一窗最多查多少条原始命中或多少篇成员
  next_window_cursor?: str        # 传回 window_cursor，查同一侧更早的一窗
```

`limit >= 1`；cursor 非空时是调用方不得解释或修改的不透明字符串，并与规范化 query、sort 和稳定位置绑定。cursor 不保存查询或数据库 snapshot；后续翻页重新读取当时的 current facts，数据库在两次请求之间变化时结果和 `total_count` 可以相应变化。`relevance` 只允许在 `query.text` 非空时使用。年份或标题缺失的记录在对应排序中排在具有该值的记录之后；所有排序最后使用 `literature_id` 作为稳定 tie-breaker。`total_count >= 0`，表示忽略本节 cursor/limit 后同一 query 的命中数，口径同 2.1.8 的截断：有筛选或搜索且超过 10,000 时只算到 10,000 并带 `count_truncated`；总数在第一页算出，续页沿用游标里的值，不再重算；按 `relevance` 排序时只能翻到相关度最高的前 1,000 条，命中数超过 1,000 或扫描未完（见下文的搜索窗口）时页面带 `relevance_limit: 1000`，翻到第 1,000 条即止。处理范围的展开（`QuerySelector` 与批量选择）不受这个上限影响。`items` 不重复且数量不超过 limit，`next_cursor` 只在仍有下一页时存在。

**添加时间。** `added-desc`/`added-asc` 与行上的 `added_at` 取同一个口径，随查询的范围而定（Owner 2026-12-15）：文献库（`collection_scope` 为文献库）取 `collected_at`；文件夹取放进这个文件夹的时间（`folder_members.added_at`；含下级时取放进其中任一文件夹的最近一次）；入库批次有逐条记录时间（`intake_items.created_at`）的取最早一条，带 `discovery_run_id` 的发现批次按发现批次口径（主题发现取观测的 `observed_at`，引用发现等无逐条记录时间的取该篇的 `intake_at`，仍无则取运行时间），遗留（`legacy`）及其他无逐条记录时间的批次取该篇的 `intake_at`，仍无则取批次创建时间；其余（全库、文献池、搜索、最近读过、最近删除）取 `intake_at`；全部时间戳规范化为 UTC 毫秒格式。同时限定多个入库批次或发现批次时，多范围取最新：先确定该篇在这些范围中最新的那次添加时间作为唯一有效时间，再对这个键做排序、游标翻页与成员窗口截断。同时限定了几种范围时，按文件夹、批次、文献库、其余的先后取第一个。`author-*` 按第一作者的姓（没有时取显示名）规范化后的排序键，`venue-*` 按期刊或会议名，`publisher-*` 按出版社名，都不分大小写、忽略首尾空白与开头重复出现的冠词；缺这一项的两个方向都排最后。

`intake-desc` 按最早书目观察的时间（`intake_at`，“最近入库”）；`collected-desc` 按加入文献库的时间（`collected_at`，“最近加入”），在加入的同一事务里写入；已在文献库里的再次加入不改时间，移出文献库时删去，之后再加入时取那一次的时间；历史文献按选用证据自带的最早时间回填，没有时间的排在最后。

**受限排序。** 范围超过 10,000 篇（`count_truncated`，或未截断而 `total_count > 10000`）时只接受有索引支撑、按游标翻页的排序：任何范围的 `added-desc`（各范围的投影或索引以添加时间为键），文献库里的文献另接受 `collected-desc`，全库与文献池另接受 `intake-desc`，最近读过 `opened-desc`，最近删除 `deleted-desc`，文本搜索 `relevance`；未指定时用这些默认值。`deleted-desc` 仅在 `query.deleted` 为 true 时有效，否则按 `invalid-request` 拒绝。其他排序返回 `library-sort-scope-limit`（HTTP 400，CLI 与 MCP 同码），提示先缩小范围，不静默改用别的排序（[ADR 0065](../decisions/0065-scale-rules.md) 第 6 节第 3 条）。不超过 10,000 篇时所有排序照常。文件夹（含下级）、入库批次与发现批次的可见成员由触发器维护成带排序键的投影，排序键是添加时间（2026-12-15 起，此前是 `intake_at`，迁移时重建），翻任意一页只与页大小有关。`relevance` 的第一页在下面的搜索窗口里、或在成员一侧的打分预算之内打分，取前 1,000 条，排名在每个 SQLite worker 内按最近使用缓存（最多 16 份）；续页沿用第一页的排名与总数，只读取仍可见条目的当前事实；缓存不在时重新打分，从游标锚点接续。

**搜索窗口与成员窗口。** 带 `text` 的搜索、计数（[2.1.8](#218-文献库计数与全文取得情况)）与分面（[2.1.6](#216-入库批次范围词频与-pdf-获取范围)）不扫完全部命中，而是在一个窗口里筛选、计数与排序（[ADR 0065](../decisions/0065-scale-rules.md) 第 6 节第 4 条）：

- **原始命中窗口**：按 FTS5 rowid 倒序（最近写入索引的在前）取至多 C = 75,000 条原始命中，再在其中应用其他条件、计数、分面、打分与排序；另做一次 rowid 查找，看窗口之外是否还有更早的原始命中，有就带 `scan_incomplete`。在全部文献或文献池里搜索总是走这一侧。
- **成员窗口**：文件夹（含下级）、入库批次、发现批次（任务的产出）、最近读过、最近删除与文献库里的文献这些工作集，也可以从成员一侧查：按工作集自身的顺序逐篇查 FTS。文件夹、批次与任务的产出按添加时间（`added_at`），文献库按加入时间，最近读过按打开时间，最近删除按删除时间（`library_trash_order`），都是倒序。其中最近删除（`deleted: true`）的计数、分页与文本搜索始终从 `library_trash` 一侧走，不探查全库 FTS 命中，耗时只随删除篇数增长。
- **选边**：工作集按估算的工作量选较便宜的一侧，每条原始命中约 10 µs，每篇成员约 77 µs；检索词有几种写法时（单数和复数、化学式，英文查询大多如此）每篇按 200 µs 计，因为 FTS5 即使只问一个 rowid，也要为每种写法一直找到下一处命中，少见的写法相隔很远。从成员一侧查时有两种做法，取较便宜的：逐篇查，或一次取出全部命中的 rowid（每条约 1 µs）再看成员在不在其中，成员多时用后者。全库命中数由选边时的探查按到达的 rowid 推算，不另外数完。所以小文件夹的耗时只随篇数增长，几千篇的工作集至多再加一遍命中；最近删除始终逐篇查。不超过 10,000 篇的工作集在较便宜的一侧扫完，结果、计数与分面都精确，不带 `scan_incomplete`。超过 10,000 篇的在较便宜的一侧开窗：原始命中取 C 条，或按工作集顺序取最近的 C_m = 8,000 篇成员。
- **续查**：扫描未完时页面带 `scan_incomplete`、`scan_side`、`scan_limit` 与 `next_window_cursor`，扫描完成时这四项都不出现。把 `next_window_cursor` 作为 `window_cursor` 传给搜索、计数或分面，就在同一侧查更早的一窗。窗口游标只绑定 FTS 查询的指纹与窗口边界（工作集另绑定范围与所走的一侧），所以同一检索词下不同筛选的搜索、计数与分面读的是同一窗；`window_cursor` 与翻页的 `cursor` 不能同时给出。
- **排序**：扫描未完时只接受 `relevance`，成员窗口另接受该工作集自身的时间排序；其他排序返回 `library-sort-scope-limit`。
- **成员一侧的打分预算**：成员一侧先精确找出全部命中，再按工作集顺序取预算之内能打分的最长前缀做 BM25。预算是 6,000,000 个工作量单位，每篇扣（这篇的索引词数 + 256）×（检索词数；一个词有几种写法仍算一个）。已打分的按相关度排在前面，其余按工作集顺序排在后面；只给一部分打了分时，页面带 `relevance_scored_count`。匹配、计数与分面不受预算影响，仍然精确。
- **分数**：每个词只有一种写法时，两侧给出的分数都与 SQLite FTS5 原生的 `bm25()` 相同；化学式的几种写法也是；有单数和复数时按 4.9“检索词的写法”里的规则计分，两侧仍然相同（末位舍入除外）。成员一侧使用全库的 FTS5 统计，高频词照常计词频并计入预算。

界面上的写法见[页面规格](../web/page-specs.md#文献库)的搜索结果一节。

每个 `LiteratureSearchItem` 表示一篇具体 `Literature`，不按 `MetaLiterature` 折叠。不同 Provider 的重复记录已经作为同一 Literature 的多个 observations 收敛，不制造多个列表项；同一 MetaLiterature 下的不同明确版本仍分别出现，并通过 `literature.meta_literature_id` 归组。`Literature` 已经包含当前完整 `LiteratureMetadata` 和派生 `LiteratureStatus`，因此 SearchItem 不在顶层重复 metadata/status；revision/hash、第一缺失步骤和人工 PDF 标记是当前读取上下文的补充。

列表不嵌入 MetadataObservations、资产、ParserResult、LiteratureContent、Reference/Support、Discovery cause 或 artifact 字节。`LibrarySearchPage` 是一次读取结果，不另套 Entry Report。

条目的 `text_level`、`draft_facts` 与按它们排序的键见 [2.1.7](#217-文本等级与选择校订范围的事实)。条目与 `LiteratureDetail` 另增加 `needs_metadata: bool` 与 `bibliography_from_original_text: bool`（书目只来自 PDF 原文、尚无文献信息来源记录时为 `true`，见[文献与材料 8.4](03-literature-materials.md#84-书目待补)）。

**一篇文献是一个容器。** 依据 [ADR 0080](../decisions/0080-a-paper-holds-attachments-and-notes.md) 与 Owner 2026-12-08：文献库里一篇文献像 Zotero 的条目一样可以展开，列出它装着的主 PDF 与附件（[文献与材料 5.6](03-literature-materials.md#56-附件)）。

- **有没有子项。** `LiteratureSearchItem.has_children`：这一篇有主 PDF，或有任何未移除的附件文件、链接或笔记时为 true。只为这一页返回的条目计算，在组装页面的同一只读快照里按 `literature_id` 逐篇查索引（`literature_assets` 的主 PDF 关系，以及 `literature_attachments`、`literature_links`、`literature_notes` 按 `literature_id` 的索引），找到一行即止；`literature_assets` 里已有的补充角色关系不算子项；不加计数列，不物化，不参与筛选、排序与计数，耗时只与页大小有关。
- **展开。** 展开一行时才读这一篇的子项，用附件的 `list`（[文献与材料 5.6.4](03-literature-materials.md#564-操作)）：主 PDF 在前，然后是笔记、文件、链接，每篇不超过 500 项。都用这一个读接口，不另开。
- **搜索。** 文献库的搜索不匹配附件名与笔记内容。
- 行上的显示、展开与键盘操作见[页面规格](../web/page-specs.md#文献库)。

#### 2.1.3 LiteratureDetail

```text
LiteratureAssetView
  asset: Asset
  literature_asset: LiteratureAsset

LiteratureDetail
  literature: Literature
  meta_literature: MetaLiterature

  metadata_revision: int
  metadata_sha256: Sha256

  missing_step: LiteratureMissingStep | None
  material_level: MaterialLevel
  needs_manual_pdf: bool
  needs_metadata?: bool
  bibliography_from_original_text?: bool
  deleted_at?: UtcTimestamp | None            # 只在文献处于最近删除时出现
  deleted_folder_paths?: tuple[tuple[str, ...], ...]  # 只在文献处于最近删除时出现；删除前所在文件夹的根到叶名称路径，不在文件夹里时为空 tuple

  metadata_observations: tuple[MetadataObservation, ...]

  primary_pdf: LiteratureAssetView | None
  additional_assets: tuple[LiteratureAssetView, ...]

  parser_result: ParserResult | None
  content: LiteratureContent | None

  other_versions: tuple[LiteratureSearchItem, ...]

  reference_count: int
  cited_by_count: int
```

`LiteratureDetail` 是针对一个具体 `LiteratureId`，由当前 Catalog 事实和 ArtifactStore 稳定引用在同一 read-only snapshot 中临时组装的不可变查询投影。它不获得自己的 ID、provenance、hash、revision、数据库表、artifact 或写入生命周期，不能作为更新数据库的输入；每次查询都重新读取当前事实。`LiteratureAssetView` 同样只是把既有不可变 `Asset` 文件事实和 `LiteratureAsset` 归属/来源关系组合起来，不复制成新的持久化对象。

字段语义为：

- `literature` 是当前具体版本，已经携带当前 metadata 与 status；
- `meta_literature` 必须是当前 Literature 所属聚合，并给出代表 Literature；
- `metadata_revision/metadata_sha256` 精确描述 `literature.metadata` 的当前绑定；
- `metadata_observations` 返回已归属当前 Literature 的全部不可变来源事实，按 `provenance.observed_at` 降序、`observation_id` 稳定排序；该顺序只服务展示，不表达字段 precedence；
- `primary_pdf` 只允许唯一 `role = "primary-pdf"` 的当前关系，`additional_assets` 包含其它角色并按 role、`literature_asset_id` 稳定排序；
- `parser_result` 只返回 source Asset/hash 与当前主 PDF 对齐的当前结果；
- `content` 只返回 Literature 已整体接纳、与当前 metadata revision/hash、主 PDF 和 ParserResult 对齐的唯一当前 LiteratureContent；
- `other_versions` 复用列表项表达同一 MetaLiterature 下除当前 Literature 外的具体版本，按 `published`、`accepted-manuscript`、`preprint`、`other` 和 LiteratureId 稳定排序，不递归嵌套其它 Detail；
- `reference_count` 是当前 Literature 作为 `Reference.source_literature_id` 的本地权威边数量；
- `cited_by_count` 是当前 Literature 作为 `Reference.target_literature_id` 的本地权威边数量。

两个引用数量必须非负，只统计至少具有一项有效 `ReferenceSupport` 的本地权威 Reference，不能与 `MetadataObservation` 中某个 Provider 报告的参考文献次数或被引用次数合并。PDF 中的参考文献原文已经位于 `content.references`，Provider 原文位于相应 observation；解析后的完整 references/cited-by 边列表及其 support 使用独立、可分页的关系读取，不无界嵌入 Detail。

下列一致性由 Literature 查询规则和 Storage read-model producer 保证，不由 contracts parser 重新推导身份、状态或缺失步骤：

- `literature.meta_literature_id == meta_literature.meta_literature_id`，其它版本共享该 ID 且不包含当前 Literature；
- Detail 中的全部 MetadataObservation 都已归属当前 Literature；
- `primary_pdf` 存在时其关系归属当前 Literature，AssetId/hash 与 ParserResult 输入一致；
- `content` 存在时其 metadata revision/hash 与 Detail 一致，并与当前主 PDF 和 ParserResult 对齐；
- `CONTENT_READY` 必须具有对齐的 primary PDF、ParserResult 和 content；`ASSET_READY` 必须具有 primary PDF 且没有有效当前 content；`UNREVIEWED` 不具有 primary PDF；
- `needs_manual_pdf = True` 时必须没有 primary PDF，且来源只能是当前自动获取耗尽事实；
- `missing_step` 与上述 current facts 使用同一 truth table。

Detail 可以返回 `LiteratureContent.sections/references` 等已结构化文本，但不嵌入 PDF、Parser Markdown、Parser resources 或规范 LiteratureContent Markdown 的完整 artifact 字节。调用方通过稳定 `Asset`/`ArtifactRef` 使用独立 artifact read 操作取得字节。ProviderRelationObservation 全部待扩展边、完整 Reference/Support、DiscoveryRun 历史、Report/log/failure、Network/Parser/LLM 运行现场和机器绝对路径都不进入 Detail；它们在确有读取需求时使用各自独立查询。

各部分默认文本的等级（`LiteratureAssetView.default_text`）见 [2.1.7](#217-文本等级与选择校订范围的事实)。

`LibraryQuery`、`LibrarySearchRequest`、`LiteratureSearchItem`、`LibrarySearchPage`、`LiteratureAssetView`、`LiteratureDetail`、`LiteratureReferenceRequest`、`LiteratureReferenceItem`、`LiteratureReferencePage` 和 `ReferenceDetail` 都是 query-side TypeScript contract，不是可持久化业务主体。Storage 只能从当前权威行和 artifact 引用组装它们，不能为这些投影建立第二份可修改事实。

#### 2.1.4 引用关系页面与关系详情

`LiteratureDetail` 只给出本地权威引用数量。实际 references/cited-by 使用同一条
`Reference` 的正向或反向分页读取，不建立第二套“被引关系”：

```text
ReferenceDirection = "references" | "cited-by"

LiteratureReferenceRequest
  literature_id: LiteratureId
  direction: ReferenceDirection
  limit: int = 50
  cursor: str | None = None

LiteratureReferenceItem
  reference: Reference
  related_literature: LiteratureSearchItem
  support_count: int

LiteratureReferencePage
  items: tuple[LiteratureReferenceItem, ...]
  total_count: int
  next_cursor: str | None

ReferenceDetail
  reference: Reference
  source: LiteratureSearchItem
  target: LiteratureSearchItem
  supports: tuple[ReferenceSupport, ...]
```

当 `direction = "references"` 时，请求中的 Literature 必须是
`reference.source_literature_id`，`related_literature` 是被引用的 target；当
`direction = "cited-by"` 时，请求中的 Literature 必须是 target，相关文献是引用它的
source。`LiteratureReferenceItem` 不复制 source/target、metadata 或 support；方向由请求和
`Reference` 本身共同给出。`support_count >= 1`，只统计该 Reference 当前有效的去重 support。

关系列表使用固定排序：相关文献发表年份降序、缺失年份后置，随后按规范化标题升序、缺失
标题后置，最后用相关 `literature_id` 稳定打破并列。`limit >= 1`；cursor 与
`literature_id`、direction 和最后一个稳定位置绑定，并保持不透明。`total_count` 只统计当前
至少具有一项有效 support 的本地权威 Reference。与普通搜索相同，后续页面重新读取届时的
current facts，不承诺跨请求保存数据库 snapshot。

`ReferenceDetail` 通过一个 `ReferenceId` 读取关系两端和全部当前 support。source/target
分别复用非递归的 `LiteratureSearchItem`，不能互换；support 按
`provider_relation`、`metadata_reference_text`、`content_reference_text` 的类型顺序，再按
各自 observation ID、content hash 和零基 reference index 稳定排序。Detail 不复制
support 所定位的供应商 observation、参考文献原文或 provenance；调用方需要查看原文时，
根据 support 定位到 source Literature 的 `LiteratureDetail` 中相应 observation/content。

Provider 报告的 citation count 继续属于 `MetadataObservation`，不进入
`LiteratureReferencePage.total_count`、`support_count` 或 `ReferenceDetail`。请求、页面、
列表项和关系详情都是同一 read-only snapshot 中临时组装的 query projection，不持久化、
不形成 Report，也不允许作为 Reference 写入输入；不存在的 Literature 或 Reference 返回稳定
not-found 读取错误。

#### 2.1.5 从详情取得 artifact

`LiteratureDetail` 已经给出用户可读取的稳定 artifact 引用：

- 主 PDF 使用 `primary_pdf.asset`；
- Parser Markdown 使用 `parser_result.markdown`；
- Parser 实际引用资源使用 `parser_result.resources[].artifact`；
- 规范轻结构化 Markdown 使用 `content.markdown`。

Artifact 读取直接接受既有 `Asset | ParserArtifactRef | ArtifactRef`，不再建立
`ArtifactHandle`、artifact 字节 contract、下载 token 或第二套路径对象。只读 binary
stream、用户目标路径和 context manager 是运行时 I/O 对象，不能进入 contracts、JSON、
Catalog、Report 或 `LiteratureDetail`。因此 Detail 本身不增加 `open()`、`export()` 等业务
方法；调用方从 Detail 取得引用，再交给 Entry/Literature 的独立 artifact 操作。

#### 2.1.6 入库批次、范围词频与 PDF 获取范围

决定见 [ADR 0052](../decisions/0052-intake-batches-and-explicit-scope.md) 与 [ADR 0063](../decisions/0063-unified-intake.md) 第 1、3 节。

**读模型。** 一切入库都形成入库批次：主题发现、引用扩展，以及经[入库过程](03-literature-materials.md#642-过程与状态)的各种载体。`IntakeBatch` 是入库批次唯一的读模型：入库记录的列表、批次页，以及 MCP 的 `jobs`，读的都是它。对外只有批次编号，没有另一套会话编号。

**开放批次。** 网页收藏与补 PDF 是逐条确认的，每台设备、每个发起入口每天各一个开放批次。“一天”按服务端的系统时区划分，规则见[文献与材料 6.4.2](03-literature-materials.md#642-过程与状态)。

- 成员按文献去重，分类保留 created > enriched > matched。
- 批次不能改名；以前改过的（`renamed`）保留那个名称。

精确类型与解析在 `packages/contracts/src/intake.ts`。

```text
IntakeBatch
  batch_id, kind: topic | citation | import | legacy
  confirmation: batch | per-item | after-recognition | None   # topic、citation、legacy 为 None
  folder_ids: UUID[]                           # 入库的目标文件夹（文献与材料 6.4.2），没有为 []
  origin: web | cli | mcp | migration
  initiated_by: str                            # "local:web" | "local:cli" | "local:mcp" | "device:<connection_id>"
  state                                        # collecting | awaiting-confirmation | running | finished | cancelled | withdrawn
  result                                       # completed | partial | failed | interrupted | None，只在 finished（及其后撤回）时非空
  created_at, confirmed_at, finished_at
  label, default_label, renamed
  request            # 用户输入的简要形式；多种子、双方向的完整参数留在 DiscoveryRun
  source: {system, library_id, identity: global | local | adhoc, name} | None   # 只有 import 有
  counts: hits, created, enriched, matched, rejected
          restored, conflicts, possible_duplicates, pending_decision, needs_metadata
  pdf: has_pdf, unavailable, pending   # 读取时按当前库现算，按版本
  full_text: FullTextCounts            # 定义同 2.1.8，按论文，范围是批次成员，读取时现算
  progress: IntakeProgress | None      # 只有 running 的 import 批次有
  file_items: int                      # 交来的只有文件的条目数（文献与材料 6.4.3），没有为 0
  recognition: {state, recognized, total} | None   # 只有文件的条目在确认前的认篇状态，取值同文献与材料 6.4.6 的预览；没请求过预览为 idle，没有这类条目或已确认为 None
  estimates: {acquire_pdf: int, parse: int}   # 批次页“接着做什么”的两个预估数
  source_failures
  first_title?: str                    # 名称只说明怎么来的批次（指定文献、没有文件名的导出内容）才有：第一篇的标题，还没有入库时为第一行原文
  lines?: {total, settled, unmatched}  # 只有 lookup 批次有：行数、已有结果的行数、没有认出因而未入库的行数（不含重复行）

IntakeProgress
  phase: metadata | files | closing    # 书目入库、等待文件、收尾
  processed_items: int
  total_items: int
  files: {uploaded: int, existing: int, conflicts: int, pending: int}
```

- **状态与结果**：
  - 主题发现与引用扩展的批次只用 `running`、`finished`（带结果）与 `withdrawn`。
  - 现有的 `status` 列拆为 `state` 与 `result`：原 `running` 对应 `state=running`，原 `completed`、`partial`、`failed`、`interrupted` 对应 `state=finished` 加同名的 `result`。
  - 界面的状态徽标对已结束的批次显示结果。
- **计数**：`counts` 中新增的四项来自批次条目的结算（[文献与材料 6.4.10](03-literature-materials.md#6410-条目文件与报告的字段)）；`needs_metadata` 是成员中带“书目待补”标记的篇数，读取时现算。
- **接着做什么**：两个预估数都只读、现算。
  - `estimates.acquire_pdf` 是用 `AcquirePdfSelector` 的 `query` 范围 `{intake_batch_ids:[batch_id]}` 时的 `process` 数。
  - `estimates.parse` 是同一范围内有主 PDF、还没有当前原始解析的版本数。
  - 对应的操作是现有的获取 PDF 任务与解析任务，范围都是入库批次筛选。它们是任务，不形成新的入库批次；任务的 `scope` 记下所用的 selector，从中能看出是哪个入库批次。

```text
LibraryFacets
  total
  facets_truncated?: true                     # 命中超过 10,000，覆盖与排名来自前 10,000 个版本
  scan_incomplete?: true                      # 只统计了搜索窗口里的命中（2.1.2）
  count_truncated?, status_updating?, counts_backfill_pending?   # 同 LibraryCounts（2.1.8）
  coverage: {tags, keywords, subject_terms}   # 当前结果里有这一层词的篇数
  tags: tuple[{tag_id, value, count}, ...]   # value 为标签当前名称
  keywords: tuple[{value, count, tag: {tag_id, name} | None}, ...]
  subject_terms: tuple[{value, count}, ...]

AcquirePdfSelector =
    {kind: "query", query: LibraryQuery, sort: LibrarySort, limit: int | None}
  | {kind: "literatures", literature_ids: tuple[LiteratureId, ...]}

AcquirePdfCounts
  matched, process, skipped_has_pdf, skipped_unavailable, over_limit
  count_truncated?: true                      # 预览样本超过 10,000 篇命中，各项为已扫描前缀内的下界
  scan_incomplete?: true                      # 预览仅扫过有界搜索窗口，窗口外仍有未扫描命中
```

- **批次**：每次主题发现、引用扩展各形成一个批次；入库过程的批次在建立时就存在，确认后才接纳成员。CLI 与 stdio 的书目入口同样经入库过程。设备 HTTP 的 origin 为 web，`initiated_by` 区分设备与 local:web/cli/mcp。接口见[入库 HTTP](01-product-interface.md#242-入库-http)，导入规则见[书目交换](03-literature-materials.md#61-书目交换规则)与[入库](03-literature-materials.md#64-入库)。成员与身份发布在同一事务提交；同一篇按 created > enriched > matched 计一次。`counts.hits` 是成员数；`legacy` 批次的 hits 不满足 created + enriched + matched 等式。异常或进程退出的发现批次保留已接纳的成员，结果读作 `interrupted`。列表按 `created_at` 倒序翻页，人工改名为单行 1–120 字。
- **词频**（层次与排列见 [ADR 0053](../decisions/0053-scope-terms-led-by-tags.md)）：对一个 `LibraryQuery` 的全部命中统计标签、作者关键词和主题词，同篇同词计一次，按篇数降序、词升序，每层最多 30 个。请求是 `{query, limit, window_cursor?}`；命中多于 10,000 个版本时的截断与搜索窗口见 [2.1.8](#218-文献库计数与全文取得情况)。
  - 标签只计 `active` 的标签直接标注的篇数，主次都算；`tag_id` 即标签筛选用的 ID。标签筛选包含子标签，所以父标签筛出的篇数可能多于词频。
  - 作者关键词规范化后等于某个 `active` 标签的名称或别名时，`tag` 给出该标签，否则为 `None`。
  - `coverage` 各项是当前结果里至少有一个该层词的篇数，不超过 `total`。
- **PDF 与解析范围**：预览与创建任务共用同一套 SQL 资格判定（获取 PDF 跳过已有主 PDF、软件条目与自动获取已耗尽项；解析跳过无主 PDF 与已有当前部署 profile 原始解析项），并将资格判定与 `limit` 下推到 SQL。
  - **预览有界与下界口径**：预览最多扫描 `10,000` 条匹配（带 `text` 时同时受搜索窗口约束），不装载目标列表。未截断时五项计数精确且满足 `matched = process + skipped_* + over_limit`；超出样本上限时带 `count_truncated: true`，搜索窗口未扫完时带 `scan_incomplete: true`。带任一标记时，所有计数字段都是已扫描样本内的**下界**（给出显式 `limit` 且样本内已凑满 `limit` 时，`process = limit` 同时即为上界）；`process = 0` 在截断时**不代表全范围内没有可处理论文**，服务端不会因此跳过查询或拒绝建任务，前端也不得据此提示“无可获取论文”或禁用提交。
  - **创建任务冻结与排序一致性**：
    - `query` 且 `limit` 为 `None`：有索引支撑的排序（如全库与文献池的 `intake-desc`、各范围的 `added-desc`、文献库的 `collected-desc`）仍按 `sort` 走键集分页冻结，保持“最新入库的先处理”等顺序不变；`relevance`、没有索引的排序以及带 `text` 的全量冻结改按主键（`literature_id`）或 FTS `rowid` 游标分页穷尽全部合格命中（不受 1,000 相关度上限与 10,000 预览样本上限影响，全部命中都会处理，顺序不影响结果）。单任务目标超过 `100,000` 时在写满前提前拒绝。
    - `query` 且给定有限 `limit`：按 `sort` 取前 `limit` 篇合格文献。带 `text` 且 `sort = relevance` 时，仅当 `limit > 1,000` 且实际合格命中超过相关度窗口（超过 1,000 条或 `scan_incomplete` 为真）时，由预览与冻结一致返回 `library-sort-scope-limit`（小命中集传大 `limit` 照常运行）；其余无索引排序在合格项超过 `10,000` 或搜索窗口未扫完时，同样由预览与冻结一致返回 `library-sort-scope-limit`。
    - `literatures`：调用方明确点名的文献全部保留（获取 PDF 含已有 PDF 与已耗尽项，三项跳过都为 0；解析仍跳过无 PDF 与已解析项）。
  - 成员在创建任务时按页冻结写入 `execution_targets`，任务头仅存范围引用与 `scope`（不把目标列表塞进 `selector`），之后入库的文献不加入；任务列表、详情和运行记录返回同一份 `scope`，旧任务为 `None`。
- 补形成初稿的维护操作复用 `AcquirePdfSelector`，计数与跳过规则另行规定，见[文档与证据 8.11](04-document-evidence.md#811-补形成初稿的维护操作)。

#### 2.1.7 文本等级与选择校订范围的事实

本节按 [ADR 0060](../decisions/0060-two-level-full-text.md) 规定查询读取中的文本等级，以及 [文档与证据 8.7](04-document-evidence.md#87-选择校订范围的事实) 的四项事实怎样筛选和排序。取值的含义归文档与证据第 8 节；本节只规定字段、位置与查询语义。`citing_results` 与 `unfound_citations` 在加工能读取初稿（计划 16）之前恒为 0。

**共用类型。**

```text
TextLevel = "draft" | "proofread"

DraftFacts
  differs_segments: int      # 取 text-layer-differs 的片段数
  differences: int           # 差异条数
  image_only_pages: int      # image-only 页数
  citing_results: int        # 读取了该初稿、内容未过时的加工结果数
  unfound_citations: int     # 引用该初稿片段、用时核对为“找不到”的值数
```

`DraftFacts` 只对默认文本是初稿的部分给出，其余为 null。各字段的来源与计数口径见文档与证据 8.7。

**作用于哪个部分。** 文献库条目、`LibraryQuery` 的新筛选与 `LibrarySort` 的新排序键都只看主 PDF 这一部分的默认文本，与 `long_document` 相同。补充角色的资产已有的等级与事实照旧在文献详情和建档状态里按部分给出（不再新增，[文档与证据 6.1](04-document-evidence.md#61-部分与原始解析)），不参加文献库的筛选和排序。

**文献库条目（`LiteratureSearchItem`）。** 增加两个可选字段，与 `long_document` 并列：

- `text_level: TextLevel | null`：主 PDF 默认文本的等级；没有默认文本为 null。
- `draft_facts: DraftFacts | null`。

**文献详情（`LiteratureDetail`）。** 继承上面两个字段（主 PDF）。`LiteratureAssetView` 另增加可选的 `default_text`，按部分给出：

```text
default_text: { document_version_id, text_level: TextLevel, draft_facts: DraftFacts | None } | None
```

PDF 部分没有默认文本时为 null；非 PDF 资产没有这个字段。

**建档状态（`ArchiveState`）。** `parts[]` 的每一项增加 `text_level: TextLevel | null` 与 `draft_facts: DraftFacts | null`，与该项的 `long_document`、`document_version_id` 并列，描述同一个默认版本。顶层表示主 PDF，与现有 `long_document` 的规则相同。

**`LibraryQuery` 的新筛选。** 全部可选，省略表示不筛选：

| 字段                    | 类型                    | 匹配                                                                              |
| ----------------------- | ----------------------- | --------------------------------------------------------------------------------- |
| `text_levels`           | `tuple[TextLevel, ...]` | 主 PDF 默认文本的等级在其中，内部 OR；没有默认文本的文献不匹配；空 tuple 等同省略 |
| `has_draft_differences` | `bool \| None`          | true：主 PDF 默认文本是初稿且 `differs_segments > 0`；false：是初稿且为 0         |
| `has_image_only_pages`  | `bool \| None`          | 同上，按 `image_only_pages`                                                       |
| `cited_by_results`      | `bool \| None`          | 同上，按 `citing_results`                                                         |
| `has_unfound_citations` | `bool \| None`          | 同上，按 `unfound_citations`                                                      |

- 后四项为 true 或 false 时都只匹配主 PDF 默认文本是初稿的文献；默认文本是校订稿或没有默认文本的文献两种取值都不匹配。
- 字段之间仍是 AND。省略的字段不进入规范化的查询，所以已有请求、cursor、`QuerySelector` 与任务里保存的 selector 的字节都不变。

**`LibrarySort` 的新排序键。**

| 键                       | 主排序                                             |
| ------------------------ | -------------------------------------------------- |
| `draft-differences-desc` | `differs_segments` 降序，相同时 `differences` 降序 |
| `image-only-pages-desc`  | `image_only_pages` 降序                            |
| `citing-results-desc`    | `citing_results` 降序                              |
| `unfound-citations-desc` | `unfound_citations` 降序                           |

- 主 PDF 默认文本不是初稿的文献没有这些值，排在有值的文献之后，与缺年份的规则相同。最后都用 `literature_id` 打破并列。
- cursor 与规范化 query、sort 和稳定位置绑定，规则同 2.1.2。事实在两次翻页之间可能变化，后续页按当时的事实读取。
- 凡是接受 `LibrarySort` 的地方（例如 `AcquirePdfSelector` 的 `query` 范围）都接受这些键，含义相同。

**查找命中。** 材料 Context 与混合 Context 的 `MaterialContextItem` 增加可选字段 `text_level`：`kind = "source-text"` 时为命中片段所在固定版本的等级；`kind = "metadata"` 时没有这个字段。它来自命中已核验的固定版本，不来自索引条目；索引条目与游标不变。

**一致性。** 同一次读取中，条目、详情、建档状态和命中的 `text_level` 与 `document_version_id` 来自同一个只读快照，与默认关系一致，规则同 2.1.3。

#### 2.1.8 文献库计数与全文取得情况

`LibraryCounts` 是文献库计数的读取结果。HTTP 为查询路径 `library-counts`；请求是 `{query: LibraryQuery, window_cursor?: str}`（`window_cursor` 见 [2.1.2](#212-搜索请求与页面)）。合同的边界解析在 `packages/contracts/src/library-counts.ts`。

```text
LibraryCounts
  total: int                      # 范围内的具体版本数
  statuses: {LiteratureStatus: int}   # 六种状态各多少个版本，合计等于 total
  unavailable_pdf: int            # 状态为 UNREVIEWED 且有自动 PDF 获取耗尽事实的版本数
  recently_opened: int            # 范围内最近 30 天打开过的版本数，最多计到 100
  with_primary_pdf: int           # 有主 PDF 的版本数，供兼容筛选；“仅元数据”为 total − with_primary_pdf
  material_levels: {original: int, text: int, proofread: int}  # 至少达到各材料档的版本数，交叉计数（proofread ≤ text ≤ original ≤ total，不做总和校验）
  full_text: FullTextCounts       # 见下文
  status_updating?: true          # 标签上限或建档方式改变后，状态正在后台重算；重算完后省略
  count_truncated?: true          # 有筛选或搜索且命中超过 10,000 个版本时出现，各数只算到 10,000（显示“1 万以上”）
  scan_incomplete?: true          # 带文本时只数了搜索窗口里的命中，各数是“至少 n”（2.1.2）
  counts_backfill_pending?: true  # 迁移后的计数器回填尚未完成
  collection_counts?: {collected: int, discovered_only: int}  # 全部文献中文献库与文献池的版本数

FullTextCounts
  total: int                      # 范围内的论文数
  obtained: int                   # 已取得全文的论文数
  missing: int                    # 未取得全文的论文数
  exhausted: int                  # missing 中自动途径已试完的论文数
```

**范围。** 计数的范围是请求的 `query`，但忽略其中的 `statuses`、`needs_manual_pdf` 与 `min_material_level`：它们是文献库的快速筛选，计数要给每个快速筛选显示数字，所以不受当前选中的快速筛选影响。其它条件（含兼容字段 `has_primary_pdf` 与 `text_levels`）都生效。范围为空时各数为 0。

**状态与材料档计数。** `total`、`statuses`、`unavailable_pdf`、`recently_opened`、`with_primary_pdf` 与 `material_levels` 按具体版本（`Literature`）计，与列表的单位相同（[2.2.1](#221-libraryquery-与结果单位)）。同一篇论文的预印本与正式版各计一次。`material_levels` 分别统计至少达到 `original`、`text`、`proofread` 的版本数，三项逐档包含且交叉，不要求相加等于 `total`。

**全文取得情况。** `full_text` 回答需求[收2](../requirements.md#收2-取得全文)“多少已经取得，多少还没有，其中多少已经试完了自动途径”，按论文计：

- **单位是论文，不是版本。** 一篇论文就是一个 `MetaLiterature`，它的几个版本只计一次（需求[收4](../requirements.md#收4-规模与持续积累)：一个版本达到目标即可）。论文在范围内，当且仅当它至少有一个版本命中 `query`。判断是否取得、是否试完时看这篇论文的全部当前版本，不只看命中的版本；取法同 `selectionSnapshot` 的 matches 与 members（[2.2.1](#221-libraryquery-与结果单位)）。
- **已取得（`obtained`）**：至少一个版本有主 PDF。之后处于什么状态都算：等待解析或建档、建档中、建档失败、就绪，以及 `EXCLUDED`。被排除的论文仍有它的全文。
- **未取得（`missing`）**：没有一个版本有主 PDF。
- **已试完（`exhausted`）**：`missing` 中，每个版本都有自动 PDF 获取耗尽事实的论文（耗尽事实的成立条件见[文献与材料 4.5](03-literature-materials.md#45-获取流程)）。它是 `missing` 的一部分，不是第三类。
- **关系**：`total = obtained + missing`，`exhausted ≤ missing`。“还可以再试”是 `missing − exhausted`，入口可以这样显示，合同不另设字段。
- **与状态计数的关系**：状态计数按版本，`full_text` 按论文，两者不能相加相减。例如一篇论文的预印本是 `UNREVIEWED`、正式版是 `READY`，状态计数里两个版本各计一次，`full_text` 里这篇论文只计一次，算已取得。

**计数器与截断。** 没有筛选，或只按文献库或文献池筛选时，各数来自写入时维护的计数器（文献池为全部文献减文献库），读取是常数级；计数器与文献状态在同一事务里增减，其他写入者的变更由触发器记下、后台按变化量改正，等待改正期间从同一快照精确计算。有筛选或搜索时，计数与分面取到第 10,001 个命中即停：超过时带 `count_truncated`，分面带 `facets_truncated`，表示分面的覆盖与排名来自前 10,000 个版本；全部文献与文献库的总数仍准确（[ADR 0065](../decisions/0065-scale-rules.md) 第 6 节第 2 条）。带文本时，计数与分面只数搜索窗口里的命中（[2.1.2](#212-搜索请求与页面)）；窗口之外还有更早的原始命中或成员时带 `scan_incomplete`，各数表示“至少 n”，两种标记可以同时出现。查询带 `match_in` 时的计数见 [2.1.9](#219-检索词在哪里命中match_in)。

**准确数。** `LibraryExactCountRequest {kind: "counts" | "search-total", query} | {kind: "facets", query, limit}` 在长请求道上用一个读快照算出准确数，可取消，返回 `snapshot_at` 与对应结果；每次请求重新计算，不缓存。HTTP 为 `/api/v1/query/library-exact-count`。

**一致性与只读。** 同一次读取的全部数字来自同一个只读快照。计数不联网、不调用模型、不创建任务，不写库（规1）。全部文献与文献库的各数读自写入时维护的计数器（[存储 2.3.6](07-versioned-storage.md#236-有意保存与有意推导)）；有筛选或搜索时的各数是查询时的聚合，不另存。

**材料档与兼容筛选。** `LibraryQuery.min_material_level`（`original` / `text` / `proofread`，缺省或 null 不限）按版本筛选至少达到该材料档的文献；省略时不进入规范化的查询，已有请求与 cursor 的字节不变。旧筛选 `has_primary_pdf`（true 对应 `original|text|proofread`，false 对应 `none`）与 `text_levels`（`draft` 对应 `text`，`proofread` 对应 `proofread`）统一换算到 `material_level` 取交集，作为兼容别名保留。无其他筛选且计数器就绪时，总数直接取自 `library_count_totals` 的三档列，入库倒序首页沿 `library_literature_states_material` 按档位索引合并取页。

#### 2.1.9 检索词在哪里命中（match_in）

`match_in` 决定 `text` 在哪里找，结果仍是一篇文献一行：

- `bibliography`：只查书目，找到的文献、次序与计数同省略这个字段；差别是查询带着这个字段，所以游标与排名缓存各自独立，计数多给 `match_in_counts`。省略或为 null 时不进入规范化的查询，已有请求、游标、保存的筛选与幂等键的字节不变；没有 `text` 时写了也会在解析时去掉。
- `passage`：正文里有命中的文献，口径与[统一检索](#411-统一检索unified-search)的正文路相同（只算正文文字，标题段不算），译文命中也算。没有解析过的 PDF，某一页自带的文字有命中也算（[4.14](#414-没有解析过的-pdf)）。
- `result`：单篇加工结果的记录里有命中的文献。没有记录的结果只会因处理器名或规范文字命中，不算；来自多篇的综合结果不属于其中任何一篇，也不进这个列表。统一检索仍会返回这两种。检索词的切分与另两处相同，标点不影响结果；加工结果按原文入索引，所以一串汉字要整串相同才命中。
- `all`：以上各处的并集。

**一处决定范围。** `library-page.ts` 的 `queryFilter` 先把这种查询解析成一份文献名单，再把名单交给原有的筛选语句，所有入口都读它。最近删除与被撤回的文献照常排除。读多少由用途决定，口径与书目检索一致：

- **列表、翻页、计数、分面、选择预览**：读有界的窗口，见下。
- **选中一批去做事**：快照、批量建档、用量估算、数据库补全、导出、加入与移出文献库、补初稿、不限篇数的取 PDF 与解析，以及准确数，都查全，不受窗口限制，也不算 BM25，所以没有相关度次序，按 `literature_id` 排（导出也是）。

**索引读不了或过期时。** 本次查询的位置有索引读不了时，上面这些入口和带 `limit` 的取 PDF、解析、补初稿都以 `index-unavailable` 拒绝，不返回空名单，也不退成只查书目；`match_in: "bibliography"` 不受正文索引影响。准确计数同样只看本次查询的位置，其余位置的篇数带 `match_index_unavailable`。正文索引更新期间，这些入口照常执行，只作用于已入索引的部分；其中快照、批量建档、导出、数据库补全、用量估算与补初稿不带标记，取 PDF 与解析的预览、准确数、加入与移出文献库的回执带 `match_index_stale`。

**排序。** `relevance` 按篇做 RRF：每一路先在筛选后的文献里排名（同篇取最好的一条），一篇的得分是各路 `1/(60 + 名次)` 之和，加工结果全部过时的一路乘以 `0.7`，同分按 `literature_id`。规则与统一检索共用 `rrfScore`。正文分两路排名：解析过的文字一路，PDF 自带的文字一路，因为两张表的 `bm25()` 不能相比。只由正文命中、且命中的段全在参考文献里的文献排到最后：解析过的，判断依据是结构标注，翻到哪一页就判到哪一页，一次搜索最多判 200 篇，结果记在缓存的排名里；标注缺失或读不到的保持原次序；PDF 自带的文字在入索引时已经分开，排名时就排好。“取前 N 篇”（带 `limit` 的取 PDF、解析、补初稿）按列表的这个次序，跳过不合条件的文献；两者都经过 `retrieval/references-only.ts` 的 `inListOrder`。取前 1,000 条、排名缓存与游标的规则同 [2.1.2](#212-搜索请求与页面)。其他排序沿用原有界限：命中超过 10,000 篇或扫描未完时返回 `library-sort-scope-limit`。最近读过的范围里，每个位置各取自己命中的文献中最近读的 100 篇。

**窗口。** 书目读最近写入索引的 75,000 条命中（读不完而范围是可以逐篇查的工作集时，改从成员一侧查），正文读 20,000 段，PDF 自带的文字读 20,000 页，加工结果读 4,000 条，筛选只对这些命中里的文献做。正文或结果的命中多于窗口，而范围是不超过 8,000 篇的工作集（文件夹、批次、任务产出、最近读过、最近删除、小的文献库）时，改为一次 `MATCH` 只留这些文献的条目，全部读完，所以小范围总是精确。

**读取量。** 窗口内读取的行数与库的大小无关。随命中总数增长的有三处：FTS5 的 `bm25()` 要走一遍检索词的倒排来统计词频（原有的书目搜索相同）；小工作集的那次 `MATCH` 要走完倒排，但只对成员的条目取数与打分；查全时每条命中都要读一次条目。

**续查。** 没扫完时同样给 `next_window_cursor`（[ADR 0065](../decisions/0065-scale-rules.md) 第 6 节第 4 条），用于列表、计数与分面，三者读同一窗；这种页面没有 `scan_side` 与 `scan_limit`，因为各路有自己的窗口。游标记下检索词、`match_in`、工作集和每一路的边界（正文的边界连同索引代号）：各路从自己最早读到的一条往前读，已读完的一路在下一窗没有命中。换了其中一项，或正文索引重建过，返回 `literature-query`，其他筛选可以换。加工结果的边界没有索引代号：结果重新投影时先删后插，编号会变，续查途中正好重做的结果可能在后面的窗里漏掉，不会提示；重新从第一窗查即可。计数里不在 `match_in` 之内的位置仍按最近一窗数。同一窗里一篇只有一行；一篇还有更早的段落或结果时，会在后面的窗里再次出现，各窗的计数不能相加，名次与分数也只在本窗内可比。窗内翻页的 `next_cursor` 自带这一窗的位置，两者互相绑定，拆开或换掉其中一个返回 `literature-query`；服务端缓存失效后仍读同一窗。

查全还不满足同一节第 12 条（写入让行）。复查者按实测外推，每条命中约 3 µs，耗时随命中总数增长。冻结任务目标（不限篇数的取 PDF 与解析）和数据库补全每页都重新查全一次；加入与移出文献库在写事务里查全，这段时间占着写许可。触发条件：一个检索词的正文匹配段到几十万时，冻结要改为一次查询、用游标续读，加入与移出文献库要把查找移到写事务之外。在那之前记为已知偏离。

**三种标记。** 页面、计数、分面与选择预览分开表示三件事，可以同时出现：

- `scan_incomplete`：某一路还有没读的命中，各数是“至少 n 篇”，0 也不表示全库没有。
- `match_index_stale`：正文索引建好之后又有文献变化，刚变化的可能还找不到。加入与移出文献库的回执也带它。
- `match_index_unavailable`：正文或结果索引这时读不了，那一路没有结果；其余各路完整，所以排序不受限。库里没有任何文档时不带。

**四个位置的篇数。** 查询带 `match_in` 时 `LibraryCounts` 另给 `match_in_counts: {all, bibliography, passage, result}`，每项是 `{total_count, count_truncated?}` 加上面三种标记：同一组条件换成那个取值会找到多少篇，与当前取值无关；和其他计数一样忽略快速筛选。

文献查询与计数的 HTTP 接口在 `query.match_in` 里传，Agent 用 `find` 的 `look_in`，CLI 按查询导出书目（`export metadata`）用 `--match-in`；默认都不变。

### 2.2 查询

`query.ts` 拥有本地文献查询的业务语义，Storage adapter 实现统一 read-model 边界；精确 TypeScript 合同见 [本地文献数据库查询与详情](#21-本地文献数据库查询与详情)。查询使用 Storage 的 read-only snapshot，不回放身份算法，不访问 Metadata Provider，不创建 DiscoveryRun，不执行 PDF/Parsing/Analysis，也不根据运行报告或日志推导状态。

#### 2.2.1 LibraryQuery 与结果单位

`LibraryQuery` 只表达本地数据库筛选条件。不同字段使用 AND，一般多值字段内部使用 OR，keywords 要求当前 metadata 同时具有全部给定完整关键词。普通 `text` 只搜索当前权威 metadata、作者/单位/标识符和当前 LiteratureContent 正文章节，不搜索来源 observation、参考文献原文、URL、provenance、运行记录、日志、失败或文件路径，也不接受 SQL/FTS 表达式。

搜索结果固定以具体 `Literature` 为单位，不按 MetaLiterature 折叠。多个 Provider observations 已经通过身份规则收敛到同一 Literature，不会制造重复列表项；同一 MetaLiterature 下的预印本、作者接受稿和正式发表版仍是可独立拥有元数据、PDF 和内容的具体版本，因此可以分别出现。`meta_literature_id` 只提供版本归组信息，批量补全随后是否按 MetaLiterature 去重属于 Entry 规则，不能反向改变查询读取语义。

排序、limit 和 cursor 属于 `LibrarySearchRequest`，不进入 `LibraryQuery`。因此 `QuerySelector` 只能复用稳定查询条件，在补全开始时从一致 snapshot 展开全部命中范围；它不能把某一页 UI 结果、relevance 顺序或 cursor 当成处理范围。

当前 TypeScript 为 Entry 提供内部 `selectionSnapshot(LibraryQuery)` 读取，返回不可变的
`matches`（实际命中的具体版本）与 `members`（这些版本所属 Meta 的全部当前成员）。两者由同一
SQLite read-only transaction 形成，FTS 和其它过滤条件只决定 `matches`，不把补充的兄弟版本
变成新的命中对象。此读取不接收 goal、不决定排除目标或候选优先级；这些决定仍属于 Entry。
现有 `search()` 的具体 Literature 结果、排序、分页、cursor 和书目导出选择语义不变。

#### 2.2.2 搜索列表投影

`LiteratureSearchItem` 复用完整当前 `Literature`，并补充 metadata revision/hash、第一缺失步骤、存储的材料档 `material_level`（`none` / `original` / `text` / `proofread`）和 `needs_manual_pdf`。`Literature` 已经拥有当前完整 metadata 和派生 status，列表项不得再维护一套摘要 metadata 或独立 status。`LibrarySearchPage` 返回具体 Literature 列表、完整命中总数和可选不透明 next cursor；纯查询结果本身就是输出，不包装 Entry Report。

第一缺失步骤只允许当前最早的一项：取值与规则见 [2.1.1](#211-libraryquery)。`needs_manual_pdf` 只来自最小自动获取耗尽事实；false 只表示没有该事实，不能承诺自动来源一定可用。

#### 2.2.3 LiteratureDetail 临时聚合

`LiteratureDetail` 服务“打开一篇具体 Literature”的读取操作。它在同一个一致 snapshot 中临时聚合：

- 当前 Literature、所属 MetaLiterature、当前 metadata revision/hash、第一缺失步骤、材料档 `material_level` 和人工 PDF 标记；
- 已归属该 Literature 的全部不可变 MetadataObservations；
- 唯一当前主 PDF、补充资产以及各自 Asset/LiteratureAsset 文件与来源事实；
- 与当前主 PDF 对齐的当前 ParserResult；
- 与当前 metadata/PDF/ParserResult 对齐且已整体接纳的当前 LiteratureContent；
- 同一 MetaLiterature 下其它具体版本的列表项；
- 当前 Literature 作为引用方和被引用方的本地权威 Reference 数量。

Detail、SearchItem、SearchPage 和资产组合 view 都是不可变 query projection，不是新的领域实体或持久化主体。它们没有自己的 ID、provenance、hash、revision、数据库表或写入 API，每次查询都从 current facts 重新组装。Detail 不能成为更新 Literature、资产或内容的输入。

同一个 Detail 不得拼接不同时间点的事实：status、missing step、primary PDF、ParserResult、content 和 metadata revision/hash 必须使用同一 truth table 并相互对齐。MetadataObservations 的展示顺序不表达字段 precedence；当前统一 metadata 始终以 `literature.metadata` 为准。

#### 2.2.4 引用关系页面与关系详情

Detail 的 `reference_count/cited_by_count` 只统计本地、至少具有一项有效 support 的权威 Reference。供应商报告的 reference/cited-by count 仍属于各自 MetadataObservation，可以查看来源差异，但不能与本地已解析关系数量混成一个字段。

完整关系使用 [引用关系页面与关系详情](#214-引用关系页面与关系详情) 的独立读取：

```text
LiteratureReferenceRequest(literature_id, "references")
  -> LiteratureReferencePage
       -> Reference + 被引用 LiteratureSearchItem + support_count

LiteratureReferenceRequest(literature_id, "cited-by")
  -> LiteratureReferencePage
       -> Reference + 引用方 LiteratureSearchItem + support_count

ReferenceId
  -> ReferenceDetail
       -> source LiteratureSearchItem
       -> target LiteratureSearchItem
       -> 当前全部 ReferenceSupport
```

正向和反向读取始终使用同一条 `Reference`，不能建立 cited-by 边、关系摘要表或第二套计数事实。页面只展开相关 Literature 的非递归 `LiteratureSearchItem`，具体关系打开后才返回 support；普通页面不重复返回全部 support。固定排序、cursor 和 total 均从当前受支持关系与相关 Literature 的 current facts 形成，整页必须来自同一 read-only snapshot。

`ReferenceDetail.supports` 只返回已经存在的精确 locator。它不复制供应商关系 observation、原文或 provenance；文本 support 所指向的原文通过引用方 Detail 中的 `MetadataObservation.reference_texts` 或 `LiteratureContent.references` 读取。Provider relation support 指向的 observation 继续由 Metadata 的独立读取拥有。关系不存在、端点已经不一致或没有任何有效 support 时不能伪造 Detail。

#### 2.2.5 Artifact 读取与导出

Detail 不嵌入 PDF、Parser Markdown/资源或规范 LiteratureContent Markdown 的完整字节。调用方直接从 [从详情取得 artifact](#215-从详情取得-artifact) 列出的字段取得既有 `Asset | ParserArtifactRef | ArtifactRef`，再调用 Literature 公开的 artifact read 操作；Detail 本身仍是无 I/O 的不可变 TypeScript query projection。

Artifact read Port 由 Literature 消费并由 Storage 实现。当前公开读取通过 `LiteratureArtifactService.withArtifact` 在 callback 生命周期内提供受控只读内容，不返回机器绝对路径或长期文件句柄。Storage 在交出 stream 前解析规范相对引用，并复核正式对象是普通文件、byte size、SHA-256 和预期 media type；缺失、越界、大小/hash 冲突或类型不一致时 fail closed。调用方负责在 callback 范围内消费，不能依赖 ArtifactStore 的内部目录布局。

面向用户文件的 artifact 导出由 Entry 使用同一 verified reader 完成：在目标文件同目录建立 owner-only staging，写完后 flush、`fsync` 并再次核对字节数/hash，再原子发布。目标已存在时默认拒绝；只有调用方明确要求覆盖才允许原子替换，不能静默覆盖或暴露半文件。目标路径只是本次外部 I/O 参数，不进入 Detail、contracts、Catalog、provenance 或 Report。

读取和导出 artifact 都是 query-side 操作：不创建 DiscoveryRun，不访问 Provider，不修改文献数据库，也不形成五类处理 Report。打开或导出失败返回稳定读取/文件错误；它不改变 Literature 状态、当前 artifact 关系或下一缺失步骤。

除上述主要读取外，查询 API 仍提供：MetaLiterature 全部成员和代表 Literature、各 Provider citation count observations、ProviderRelationObservation、DiscoveryRun 发现记录，以及 Entry 所需的按 MetaLiterature 聚合成员 current facts。普通运行 failure 只由本次 Report 呈现，日志只提供非权威实时诊断。

### 2.3 Library 的实际读取与导出

`Application.library.search()` 使用闭合 LibrarySearchRequest 和同一只读 snapshot 形成 LiteratureSearchItem。
状态与 missing step 复用 Literature 的纯推导函数（[文献与材料 8.3](03-literature-materials.md#83-文献状态)）。
五种排序的 cursor 保持 Python query 的 canonical JSON 语义。`library.references()` 提供正反向分页，
`library.referenceDetail()` 返回同一 snapshot 中两端与有效 support locator；查询不生成第二套关系事实。
Discovery 条件校验结果/cause 的具体 Literature 归属，不能用 MetaLiterature 的所有版本扩大命中。
`library.detail()` 在同一 catalog snapshot 中组装完整 LiteratureDetail，并按不可变引用验证 structured
content 的 canonical JSON、hash 与生成谱系；ParserResult 也重算规范 manifest hash。证据见
文献详情（本地留存：`migration/evidence/runtime/literature-detail.md`）。`Application.literatureArtifacts.withArtifact()`
提供有作用域、大小预算和取消的只读字节流；Entry `exportArtifact()` 使用同一 verified reader 原子导出，默认
拒绝已存在目标。具体边界见artifact 读取与导出（本地留存：`migration/evidence/runtime/literature-artifact.md`）。
搜索不物化全部匹配：带文本时至多读一个原始命中窗口或成员窗口，不带文本的大范围只按有索引的排序用游标翻页（[2.1.2](#212-搜索请求与页面)）；搜索证据见状态与搜索（本地留存：`migration/evidence/runtime/literature-query.md`）。

### 2.4 规模与目标耗时

规模规则、人与 Agent 的分工和各处做法见 [ADR 0065](../decisions/0065-scale-rules.md)，工作集见该 ADR 第 2 节；文献库与文献池的含义见 [ADR 0067](../decisions/0067-library-and-candidates.md)。下表是目标耗时，在一百万篇书目（其中十万篇有全文）的合成库上、同时每秒写入 100 篇时测量；一千万篇的压力检查中，各项不超过表中的 2 倍。

| 操作                                     | 目标                                        |
| ---------------------------------------- | ------------------------------------------- |
| 文献库首页第一屏                         | ≤ 1 s                                       |
| 全库的几项总数                           | ≤ 0.2 s                                     |
| 工作集内的筛选、计数与翻页               | ≤ 1 s                                       |
| 搜索（任何查询，相关度前 1,000 条）      | ≤ 1.5 s                                     |
| 运行中任务的详情（包括进程重启后的首读） | ≤ 0.5 s                                     |
| 搜索索引落后于写入                       | ≤ 2 分钟                                    |
| 另一进程持续写入时，一次写入等到写许可   | ≤ 1 s                                       |
| 持续大批入库同时有后台回填               | 入库 ≥ 每秒 80 篇；回填耗时 ≤ 空闲时的 5 倍 |
| 入库吞吐（引用扩展的结果，在本机上）     | ≥ 每秒 100 篇，一万篇与一百万篇上相近       |

超过一万篇的工作集，计数按 10,000 截断，排序只提供 ADR 0065 第 6 节第 3 条列出的几种；搜索窗口的大小与打分预算见 [2.1.2](#212-搜索请求与页面)，入库的分段写入见[任务协调 3.1.2](02-task-coordination.md#312-引用发现)。搜索的耗时按固定命中数在两种规模上对比；另有几乎全库都命中的查询、高频词加上一条都不符合的筛选（取最贵的作者筛选）、三个高频词加这种筛选，以及刚超过一万篇的工作集里搜高频词，任何筛选组合的第一屏都须达到上表的目标，不留例外。任务详情的耗时按任务大小分档测，不与库的大小对比。打开 PDF 的目标见[阅读体验](../web/reading-experience.md)的验收表。

## 3. 独立查询应用与只读生命周期

### 3.1 两种生产组装与关闭顺序

维护应用由 `createApplication(home, options)` 构造。它读取普通配置、组装已选择的 Metadata/Acquisition/Parser/Agents、写入准入及业务发布者；显式维护启动可以初始化受支持 catalog 并执行对应恢复。其资源按依赖逆序关闭，某个 release 失败不能跳过其它 release。

查询应用由 `createQueryApplication(home)` 构造，公开结果为：

```ts
interface QueryApplication {
  readonly readiness: {
    readonly status: "ready" | "not-initialized" | "unavailable";
    readonly schema_version: number | null;
    readonly schema_fingerprint: string | null;
  };
  readonly query: Pick<
    LiteratureQueryService,
    "search" | "detail" | "references" | "referenceDetail"
  > | null;
  readonly literatureArtifacts: LiteratureArtifactService | null;
  close(): Promise<void>;
}
```

此处是已实现接口摘录，类型从 server 包导出。`query` 为空时调用方必须先处理 readiness，不能转调 `createApplication` 补齐。catalog 不存在时不创建 home；未知 fingerprint 不升级；已有待恢复票据/Job/receipt 不在查询启动时被扫描执行。SQLite 以 read-only/query-only 打开，允许其 WAL/SHM 协调文件，但不产生业务写入。一次读取见已提交事实；分页之间可以看到后来显式维护的提交，不假称全旅程 snapshot。

查询关闭先停止和释放文件读者，再关闭 SQLite worker；并发、重复和重入 close 共用同一个 Promise，全部 release 被尝试后统一报告错误。CLI 对操作与清理同时失败保留两项原因，对用户只输出稳定错误码。独立 Web 先停止接收 HTTP/中断响应流，再关闭 QueryApplication。客户端断开不获得启动维护的权限。

查询与维护共同读取配置指定的同一个 catalog/artifact root，分离的是能力与副作用；既不复制库，也不引入新的同步总线。

### 3.2 独立查询操作的实际组装

#### 3.2.1 公开面与能力限制

`createQueryApplication(home)` 从 server 包导出，供 CLI、外部科研 Agent 和 Web adapter 使用。它公开 readiness、query、literatureArtifacts、close；不包含 discovery、completion、Jobs、Parser、Agents 或 Browser。普通配置只用于定位同一 catalog 和 artifact root，不加载凭据或构造外部能力。

| 入口        | 调用                                                      | 成功结果                 |
| ----------- | --------------------------------------------------------- | ------------------------ |
| 库内搜索    | `query.search(LibrarySearchRequest)`                      | LibrarySearchPage        |
| 详情        | `query.detail(literatureId)`                              | LiteratureDetail         |
| 正/反向引用 | `query.references(LiteratureReferenceRequest)`            | LiteratureReferencePage  |
| 引用证据    | `query.referenceDetail(referenceId)`                      | ReferenceDetail          |
| 已有文件    | `literatureArtifacts.withArtifact(ref, consume, options)` | 作用域内验证后的只读字节 |

`ready` 表示当前受支持布局可被读取，不是全库健康认证。缺库/真正空库返回 not-initialized，配置或未知布局返回 unavailable；SQLite 报告的真实损坏按[存储完整性验证](07-versioned-storage.md#5-存储完整性验证)返回明确错误与完整检查提示。已打开库的索引或对象错误在实际读取时失败。存在未恢复的 Job、receipt 或回收票据不自动改变它们，也不阻止其它完整已提交资料读取。

MCP 查询工具与 CLI `export metadata/pdf/content` 使用此图。缺库时返回 code=query-not-initialized（CLI 退出码 3），不再隐式建库；已初始化库上的原结果与导出格式保持。导出副本是用户明确请求的文件副作用，不是扩库。

#### 3.2.2 HTTP 与生命周期

`startQueryOnlyWorkbench({ home, port? })` 组装独立阅读页，默认加载安装包中的 query.html/query.js。GET `/api/v1/query/status` 返回 readiness；POST `/api/v1/query/search|read|references|reference|artifact` 使用 `{ protocol_version: 1, request }`。未知输入被拒绝；缺 PDF/内容返回 gap，传输或索引错误不得伪装成空结果。

独立只读 SDK 服务仅监听 loopback 并检查 Host/Origin；它不接纳 Bearer 凭据。正式 Web 上机器接入的边界由[机器接入](01-product-interface.md#241-机器接入web-密钥)统一拥有：检索的 HTTP 接口只对 Web 登录开放，Agent 经 HTTP 版 MCP 读取。详情请求只接受稳定 ID，artifact只接受ID与已定义kind，不能从远程参数读取任意本机路径。关闭先停止新HTTP请求/结束响应流，再释放QueryApplication；CLI的operation/cleanup同时失败保留两项cause，stdout不输出原始异常或secret。

### 3.3 独立阅读与共享产品服务

`startQueryOnlyWorkbench` 使用独立 `createQueryApplication`，仅打开支持的已有 Catalog 与 artifact reader；它不创建维护 Application，不恢复 Jobs，也不启动 Browser。`query.html/query.ts` 复用 Library 展示，通过 `/api/v1/query/*` 读取；缺库与损坏分别呈现，刷新、搜索和下载都不会隐式扩库。

混合 live 工作台仍持有完整 Application，不能把它的隔离程度等同于 query-only。配置页调用同一 TypeScript Configuration owner，保存 revision 与运行 snapshot 分别反馈，新的外部请求重新授权凭据。Web 不维护第二份来源默认表或业务状态。

完整连续获取的观察与自然语言指导还需把工作台接到同一生产文章流程。控制 epoch、页面观察 revision、文章 generation 分别校验，接管后旧模型结果失效；人工候选仍经过 Acquisition 的同一字节/身份/发布门。详细子协议与未决生命周期见 Human Interaction，不能从页面按钮存在推导这些旅程已验收。

## 4. 知识检索与上下文组装

明确 Literature 或 Artifact 范围的知识覆盖在固定 generation 内逐 ID 检查，并沿用用途、问题和选择过滤；部分 ID 有结果时，其余 ID 仍以 `knowledge-missing` 精确报告。已有索引但查询词零匹配不等于知识缺失。坏源扩展、缺口、候选位置和最终 Bundle 字节数作为一次分页提案核验，装不下时保持原位置供下页重试；完整项和紧凑引用也遵守同一字节及缺口数量上限。文档闭包在读取首个文件字节前，按已核验的 PDF、Markdown、结构和资源声明大小预留验证预算。材料读取与知识来源读取共享请求级累计限额，但两位读取 owner 各自验证同一资产时会保守重复计量。页面切换查询或离开时会取消在途固定范围续读请求。

### 4.1 子能力和数据所有权

| 子能力         | 职责                                 | 输出                     |
| -------------- | ------------------------------------ | ------------------------ |
| 查询规范化     | 验证词句、范围、类型、版本策略和预算 | 内部类型化 QueryRequest  |
| 候选检索       | 按允许字段访问只读索引/投影          | 带来源类别与版本的命中   |
| 版本与重复处理 | 对具体版本分组、去除重复片段         | 可说明的排序与分组       |
| 上下文组装     | 选择片段、预算分配、附邻近上下文     | ContextBundle            |
| 证据展开       | 调用 Document/Evidence 精确读取      | 原文、资源、引用解析结果 |
| 索引维护       | 显式维护生成投影、记录覆盖           | 可替换索引 generation    |

索引维护属于单独写入用例，不能注入查询对象。Q 拥有投影与检索规则，不拥有元数据、材料或知识产物；被读事实的有效性仍由原 owner 判断。索引损坏不会使源文献变成“不存在”。

应用组装只向读取服务注入 Literature、Document、Knowledge 和 artifact read ports。Metadata、Acquisition、Parser、AgentRuntime、Job-create 和 schema migration 均不属于此对象图。依赖隔离要由生产入口证明，不能只靠函数内注释。

### 4.2 查询合同

完整目标接口见[查询合同](#51-查询合同)；当前实现以源码为准。

### 4.3 索引设计与读取一致性

当前 `literature_search_fts` 只索引允许的 current metadata 和旧内容正文，具体字段见 Literature/Storage。新文档或知识索引需要明确独立投影，不能悄悄把来源 observation、日志、参考文献原文和内部路径加入既有搜索语义。

建议每条新索引记录绑定：源 owner、精确对象/版本 ID、内容 hash、分段规则版本、索引 schema/generation。正文仍从受控 artifact reader 取得，索引不成为唯一内容副本。

查询先取得索引命中，再验证源版本仍可读。遇到陈旧或缺失项可返回其缺口并继续其它命中，但 coverage 必须保留事实；不能因为过滤掉失败项就声称全部结果完整。读取不到源对象时不启动重建。

显式整代重建采用固定输入范围、构建新 generation、完整校验和原子切换指针；发布后自动刷新则在 active generation 内逐篇接纳变化。两者的写入、源变化处理和校验边界见 [4.9](#49-材料-context-的实现边界)。继续 cursor 固定查询、范围、generation 与已接纳 source revision；任一身份变化须重新查询，不偷偷换页序。

第一版优先验证 SQLite FTS 与显式投影是否满足场景。向量、混合排序、重排与单独索引服务要依据代表性数据和问题评估后选择；架构不预定向量数据库。若未来引入付费模型重排，也不能把它隐藏在目前承诺无模型副作用的查询里，必须另行定义能力与成本合同。

### 4.4 排序、去重与上下文组装

#### 4.4.1 候选检索与稳定顺序

查询语法在 Q/Literature 边界解析，用户文本不直接成为 SQL 或裸 FTS 表达式。过滤条件和搜索范围在候选生成阶段执行，不能先检索全库再在前端隐藏越界项。

排序使用明确的主排序和稳定 tie-breaker，如具体文献/产物/片段 ID。默认结果中可优先展示同一论文的一份适合用途的知识产物，但须保留展开其它版本/用途的入口；不能将“默认展示”变成删除其它结果。

#### 4.4.2 重复与相关版本

相同文本片段可在一次上下文中去重，但保留所有实际来源关联。预印本、正式版、综述转述与原始实验的关系不同；多个重复版本不能被总结成多个独立证据支持。

同一文献有多个问题分析产物时，用途不同不应只按 PDF hash 去重。依据论文 ID 去重也会吞掉一文多项实验；Q 不承担领域记录去重。

#### 4.4.3 预算分配

上下文预算先留出来源标识、证据和缺口的开销，再选择正文片段。每次加入片段后核算实际 UTF-8 字节及可用 tokenizer 的 token；不使用“约四字符一 token”伪装精确计量。

尽量按章节/段落/表格上下文边界裁切，保留否定、单位、脚注和条件。预算容不下关联上下文时，返回可展开引用和明确截断，不能只留下数值。资源字节通过单独受控读取交付，不默认把整个 PDF/base64 塞进 ContextBundle。

Context 是临时读取结果，不持久化成 KnowledgeArtifact。若用户要求新的问题回答或综合，须明确调用 Analysis 加工已有输入；该请求同样没有自动扩库权限。

### 4.5 缺口与下一步

| 情况           | 结果应说明                     | 用户另行可做的操作      |
| -------------- | ------------------------------ | ----------------------- |
| 未初始化库     | not-initialized                | 明确初始化/维护         |
| 正常零命中     | 实际搜索范围与类型             | 改查询，或明确外部发现  |
| 有元数据无 PDF | material-missing               | 明确 acquire/ingest     |
| 有 PDF 无文档  | representation-missing         | 明确 parse              |
| 无所需用途分析 | knowledge-missing              | 明确 analyze/synthesize |
| 索引缺失/陈旧  | index-unavailable/stale 与覆盖 | 明确重建索引            |
| 证据失效/损坏  | 原引用和稳定原因               | 人工核对/维护恢复       |

上述类别说明语义，不强行改名现有 CLI 错误码。Gap 可以携带展示建议，但不得包含自动运行 callback、排队 Job 或“已开始准备”假状态。查询后点击维护入口是新请求，必须重新固定目标和副作用。

“未找到某实验条件”只意味着该查询与覆盖范围没有命中，不能自动生成“原文未报告”领域记录。下游提取器应依据完整读取和自己的缺失规则判断。

### 4.6 并发、取消与性能边界

当前 QueryApplication 的库读取按[存储 2.5](07-versioned-storage.md#25-sqlite-连接策略)分为短请求与长请求两道：短请求由一个只读 SQLite worker 执行，长请求由按需懒启动的只读 SQLite worker 池（上限 `max(2, min(4, floor(核数 / 2)))`）并发执行；材料与知识检索共用另一个只读 worker；数量都不随请求增加。维护 Application 的空闲 WAL 检查另有自己的 worker（同见存储 2.5）。冷检索和 `data_version` 变化后的首次读取都只做固定大小的身份/布局检查，不运行全库健康检查；具体检查和维护边界见 [4.9](#49-材料-context-的实现边界)。应用关闭先 drain 两个 Context service，再关闭检索 worker 和材料 reader；启动失败复用同一清理路径。维护 Application 为索引构建持有一个独立 SQLite worker，避免整代完整性检查的同步工作堵住建档普通读写队列；全部 generation/repair 状态留在这个连接，共享 catalog 写入 admission，批量写入仍按同一规则串行。HTTP 取消不终止共享 worker，已发送的同步 SQLite 工作仍需结算。

一次读取内部使用已提交 snapshot 和固定 artifact 引用，不混合两个 current 版本。跨页是否固定数据库 snapshot 取决于协议；现有 Library 分页只保证单页一致，新协议若固定索引 generation也不能假称底层业务永不变化。

取消停止继续扫描和资源展开；统一检索与命中证据把取消信号传到读线程，扫描语句每条命中检查一次（`sr_query_continue()`）。MCP 的只读调用在连接断开时也取消，写入类照常做完；已交付的读取片段无需回滚。读失败与数据库不可用不能当成零结果。重复查询通常不要求 durable 幂等键；响应变化可来自新的显式维护提交，结果应带版本和覆盖以供识别。

目标耗时见 [2.4](#24-规模与目标耗时)。材料检索的相关度续页同样止于前 1,000 条，实际截断时回执带 `relevance_limit: 1000`，混合 Context 透传材料分支的这个字段。实现需有候选扫描上限、有界片段读取和可解释截断；性能评估区分 FTS 候选时间、源内容验证、资源读取与组装成本，避免每次查询读全库所有 artifact。

### 4.7 当前入口与目标映射

当前 `createQueryApplication(home)` 返回本地只读用例、artifact reader、readiness 和可重复关闭的生命周期。CLI 查询与 `startQueryOnlyWorkbench` 消费它；混合工作台仍可持有完整 Application，不能混为同一个隔离证明。

`/api/v1/query/status` 与 search/read/references/reference/artifact 服务于 Library 合同；`/api/v1/query/context` 服务于已实现的 `MaterialContextRequest`，不接受本节仍属目标的 KnowledgeQuery/manifest/knowledge 类型。旧 `LiteratureSelector.kind = "query"` 仅是明确维护任务的目标选择器，不是读取时创建任务的许可。

新增上下文能力应扩展只读对象图与版本化协议，不从 QueryApplication 取完整 Application 再“约定不用 writer”。公共包、HTTP、CLI 和人类页必须共用事实 owner，不能分别实现一套搜索结果解释。

### 4.9 材料 Context 的实现边界

`retrieval-context.ts` 定义 `MaterialContextRequest/MaterialContextBundle`，固定查询、范围、类型、版本、字节预算与续读位置。当前无 tokenizer；请求与使用方式见[读取指南](../../guides/library-query.md#上下文检索)。

材料投影使用当前 schema 的 `retrieval_*` 表，保留元数据和全部已接纳固定文档版本，默认文档与显式历史版本仍分别筛选。增补集 `document-translations` 给条目与代各加了两列并加了译文的触发器（[文档与证据 9.7](04-document-evidence.md#97-检索)），此外没有新增表、schema 版本或自动迁移。索引是可重建投影，不成为正文或元数据的事实来源。初稿进入索引、命中带 `text_level` 见 [2.1.7](#217-文本等级与选择校订范围的事实)。

**读取**：`active()` 只读单例指针和 ready generation 的标量计数；不逐项重数 entries/FTS。冷连接和外部 `data_version` 变化后的重连只核对 schema identity、固定数量的 retrieval DDL 与触发器、active 是否存在且 ready、已知损坏标记和 source revision。查询不运行 PRAGMA integrity_check/foreign_key_check、FTS integrity-check、整份哈希或来源指纹扫描。普通打开、Web 初始化探针、显式目录库核验与真实损坏错误的规则归[存储技术篇](07-versioned-storage.md#5-存储完整性验证)。显式 `storage retrieval-inspect` 仍保留完整检查，不由搜索触发。

源 revision 与 active 的 source_revision 不同时，仍检索 active，coverage=index-stale 可以携带 items、gaps 与 continuation；没有 active 才是 index-unavailable。回执 source_revision 是当前源水位，可选 indexed_revision 是实际检索代的水位，两者之差不是文献篇数。命中逐篇核对身份、元数据 revision/hash、固定文档/资产与默认选择；来源已变化的命中跳过，继续寻找下一条有效命中，以带 literature_id 的 index-stale gap 说明。gap 仍最多 32 项，超出时按原因归并为 literature_id=null，不因一篇过时材料放弃其它命中。全库材料缺口只查询存在性，不把全部文献行加载到宿主。

发生真实 SQLite/FTS 读取损坏或已经由显式维护确认损坏时，返回 index-corrupt，并带可选 `maintenance_hint="rebuild-index"`。查询不为了发现尚未触达的静默损坏而扫描全库；版本/指纹未变化但固定字节损坏的错误仍保留，不能用“索引落后”掩盖真实来源完整性失败。

**逐篇增量刷新**：影响索引的写入由库里的触发器在同一写事务里把文献 ID 追加进变更表 `retrieval_changes`（位置递增），任何写入者都会被记下，包括直接 SQL、撤回、恢复与删除。`refresh()` 固定变更表的尾位置与源 revision，只读取已处理位置 `retrieval_change_state.processed_position` 之后的变更，逐页合并重复的文献 ID，耗时与变化的篇数成正比；服务启动时不做全库比对。每篇先比对来源的标量指纹，不读正文或 FTS 倒排。指纹为 Literature/Meta 身份、metadata_revision/sha256，以及每个文档的 version、representation、源资产/hash 和 is_default。仅变化、删除或失去来源的 Literature 进入处理；它的元数据与固定文档重新核验并按原规则分块，未变化的文献不读取正文、不重写条目。每篇先借现有 building generation 暂存，每批最多 128 条或 1 MiB，沿用 catalog admission；扫描、文件读取和宿主计算不持有业务写锁。索引内容与变更表的已处理位置在同一事务里推进，中断后从已处理位置继续，不丢不重；已处理的前缀分批删除。已处理位置为空表示迁移后尚未做全量比对，此时刷新返回 `index-reconcile-required`；全库比对只用于这一步、显式重建与 `verify`。

单篇接纳事务重新比较该篇来源指纹；匹配才删除旧的该篇条目并将暂存条目归入 active，按差额更新计数，不切换其它文献。指纹改变只丢弃并重做该篇。后到的新发布导致一次新的轻量比对，已接纳且未再变化的文献保留，不因全局 revision 变化而整批作废。源消失时移除它的旧条目；关闭/取消保留已提交文献，清理未接纳暂存。generation 锁约束刷新、重建与验证，同一 catalog 一个处理者。

全部变化都追上同一 source watermark 后，短事务才将 active.source_revision 推进到该值。分批期间每篇接纳仍原子完成，查询以落后覆盖返回可验证的命中。游标 v3 固定查询、active generation、水位及 state_token；state() 在同一读取快照中仅以代头标量形成 token，不扫描条目。每篇接纳事务使无效证书中的 posting 标记变化，即使水位/条数不变也使旧 token 失效；查询结束再核对 token，变化时返回 context-cursor-invalid。单独的源写入不会作废尚未变更的 active 游标，完成刷新或显式验证改变代状态则要求重新查询。旧 v2 游标返回相同的重新查询错误；不新增 schema 列或迁移。

**显式重建与验证**：`build()` 始终完整读源、创建新 generation，保留原整代校验/CAS；不复用旧 FTS 文字。`verify()` 逐篇从源重算预期条目，与 active 的条目和文字逐项比较，再执行 SQLite/外键健康检查、FTS integrity-check 和整份内容/倒排哈希。成功返回 `IndexVerificationResult {schema_version:1,status:"verified",generation_id,source_revision,entry_count,source_count,elapsed_ms}`。完整哈希扫描在业务写入 admission 外形成有界证明，最终短事务复核数据版本并保存证书；期间有来源或索引变化返回 index-stale，不把并发变化误标为损坏。

**检索词的写法**（`literature/query-words.ts` 的 `queryWords`）：索引按原文切词，同一个词的单数与复数、同一个化学式的各种样子在索引里是不同的词，所以由检索词一侧展开，索引与库结构不变。一个词和它的各种写法是“任一”的关系，输入的写法排第一，词与词之间仍要全部命中；书目检索、统一检索、`match_in`、命中证据、材料 Context（`context`）都用这一条，片段的高亮也认同一组写法。加工结果在混合上下文（`knowledgeContext`）里的检索不经过它，按标识、作者、期刊、标签与文件夹名查找也不经过。`check_quote` 用统一检索挑候选文献时只展开化学式，不展开单复数（`asTyped`），否则单复数不同的相近文献会把有原句的那篇挤出去；逐字比对本来就不经过它。

**单数和复数算同一个词**（2026-12-23）：只管拉丁字母的词，含数字、上下标或中日韩文字的不动；输入单数或复数，得到的写法是同一组，所以结果相同。

| 变化                      | 例子                                                       | 说明                                                                                             |
| ------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 加 s                      | edge / edges、alloy / alloys、MOF / MOFs                   | 单数至少 3 个字母                                                                                |
| s、x、z、ch、sh 之后加 es | process / processes、mesh / meshes、gas / gases            | 以一个 s 结尾的单数只认 -us（5 个字母以上，-ous 除外）与小表里的 gas、lens 等                    |
| 辅音加 y 变 ies           | vacancy / vacancies                                        |                                                                                                  |
| 不规则的一张表（30 组）   | matrix / matrices、datum / data、index / indices / indexes | 表里的词只认表里的写法                                                                           |
| 不变                      | species、series、physics、kinetics、this、basis            | -ss、-us、-is 结尾的不去 s；-ics 只有学科名（一张词尾表）不变，dielectric、aromatic 等照普通名词 |

- 复数可能来自两个单数时两个都查（caches：cache、cach），不存在的那个查不到东西。两个单数都是常用词时只认按规则的那一对：bases 归 base，`basis` 只查 `basis`，不然查 base 会命中每一句 on the basis of；leaves 归 leave，`leaf` 只和 leafs 一组。另一个单数少见时取文献里常用的一对：axes 归 axis，analyses 归 analysis。
- 去掉或加上 s 会变成另一个词的，列在一张小表里不做：news、means、does、trans、Hans、Evans、Lucas、GaAs、InAs、CZTS、CMOS、SERS 等。-ies 除了 calorie、movie、die、tie 等几个只认 y 结尾的单数，所以 any 不连期刊缩写 Anie，mary 不连 Marie；theses 归 thesis，不连 these。
- **计分**（`library-search-rank.ts` 的 `evenWays`、`weighWays`）：直接把单数和复数的 `bm25()` 相加有两处不对，少见的写法会因为稀有而得高分，两种写法各出现一次也比一种写法出现两次分高，只在摘要里写了 waters 和 water 的文献会排在标题有 Water 的前面。所以每个词在一篇里只按这篇有的、全库最常见的那一种写法计词频，稀有程度也按全库最常见的写法计；两种写法的稀有程度相差不到 20% 时不校正。做法是把 `(a OR b)` 写成 `(a OR (b NOT a))`，命中的文献不变，FTS5 对不成立的 `NOT` 不计词频；少见写法多计的部分再从分数里减去，只读窗口之内的命中。书目、统一检索的三路、`match_in`、成员一侧与按相关度的选择都是这样。只有每种写法都是一个纯字母的词时才这样算；化学式与指数的几种写法仍由 `bm25()` 各自计分再相加，因为写法多，又含 `co`、`2` 这样常见的词，校正要多花几倍的时间。材料 Context 按词频计分，与稀有程度无关，没有改。
- **已知的多余命中**：表外的缩写与姓名仍会相混，例如 Williams 与 William、EELS 与 eel、goods 与 good；形容词与名词同形的也分不出来（medium 会命中 media，maximum 会命中 maxima）。不做词干还原、同义词与拼写纠正。

化学式的写法：

| 原文                                                   | 索引里的词              | 展开成                             |
| ------------------------------------------------------ | ----------------------- | ---------------------------------- |
| `CO2`、`\ce{CO2}`                                      | `co2`                   | 原词                               |
| `CO₂`                                                  | `co₂`                   | 上下标字符                         |
| `CO$_{2}$`、`$\mathrm{CO_2}$`、正文的 `CO<sub>2</sub>` | `co 2`                  | 拆开的短语                         |
| 书目与加工结果里的 `CO<sub>2</sub>`                    | `co sub 2 sub`          | 带标签名的短语                     |
| `$\mathrm{Fe}_2\mathrm{O}_3$`                          | `fe 2 mathrm o 3`       | 带 `mathrm` 的短语                 |
| `$\mathrm{Fe_2O_3}$`、`$P2_12_12_1$`                   | `fe 2o 3`、`p2 12 12 1` | 不带花括号时，后一个字符与数字相连 |

- 哪些数字是上下标：直接输入上下标字符、HTML 或 LaTeX 时照输入；否则字母后的数字当下标，只有一组数字的词也当上标（`sp3`、`Ca2+`），正负号后面不再是字母或数字时，最后一位当电荷（`SO42-`，不含 `T10-based`），空间群按螺旋轴拆（`P212121`、`P21/c`、`P63/mmc`）。`10-3` 与 `10⁻³` 这类带负号的指数互相找得到，要求底数与指数相邻。
- 带 HTML 或 LaTeX 标记输入时，照原样切出的那串词也算一种写法，所以从正文复制来的写法一定找得到。
- 普通词没有这些写法，只有单数和复数；中文、`2024`、`2,4,6-` 的查询不变。用连字符接一两位数字的（`GPT-4`、`mol-1`、`2020-21`）多出“前一个词紧跟上标数字”的短语，原来的命中都在。数字在前的词（`2H`、`13C`、`31G`）不拆成两个词，因为 `2 h`、`10 k` 是时间与温度；所以输入 `13C` 找不到正文里的 `<sup>13</sup>C`，输入 `¹³C` 或 `$^{13}$C` 找得到。100 个字符以上的词不展开。
- **已知的多余命中**：索引只有词，没有标点，拆开的下标与标点隔开的词分不出来。单字母加数字的化学式因此会多命中：`C60` 命中 `80 °C, 60 min`，`C12` 命中 `25 °C 12 h`，`H2` 命中 `2 h. 2 g`，`N2` 命中 `n = 2`；当上标读的也一样，`S1` 命中 `s⁻¹`，`M2` 命中 `m²`。要根除只能在建索引时把化学式合成一个词，那要重写正文与书目两份索引，没有做。

**索引的文字**：文档条目的正文与译文先经 `readableText`（`retrieval/readable-text.ts`）去掉 Markdown 图片、标题记号与 HTML 标签，再切词；表格单元格、题注与公式保留。尖括号里是 HTML 标准的元素名才算标签，单字母的元素（`a`、`b`、`i`、`p`、`q`、`s`、`u`）还要在同一段里成对；`<S2>`、`<sigma>`、`x<y>z` 是记号，原样保留。去掉之后没有词的段不进索引；整个版本都没有词时保留它的第一条（正文为空），用来表示这个来源已经处理。2026-12-22 之前写入的条目带着标记文字，`text_rule` 不因此改变：`index-status` 不报过时，检索照常；增量刷新只把来源有变化的文献换成新写法，不会触发全量重建；`verify-index` 逐篇接受两种写法之一，不判为损坏。旧条目在重写之前仍会被 `images`、`table`、`td` 这类标记词命中，片段照样是去掉标记的原文，只有标记的段不返回。换回 2026-12-22 之前的构建时检索照常，但旧构建的 `verify-index` 只认旧写法，会把新写法的条目判为损坏并停用索引；换回之后不要核验，需要核验时先用旧构建重建。

**只重写有全文的文献**：`maintenance refresh-index --full-text` 逐篇重新写入有固定文档版本的文献，不论来源有没有变化，然后照常增量刷新。每篇用增量刷新的同一个接纳事务替换，不建新的代，不改库结构；期间服务照常读写，某篇中途变化时只重读这一篇；中断之后可以重新执行。它持有工作者锁，后台刷新等它结束。只有 CLI 提供。

**容量**：索引没有篇数、条目数或总文字量的上限。单个来源（一篇的元数据，或一个固定文档版本）写入索引的文字最多 64 MiB，超过时这次刷新或重建以 `index-limit` 失败。暂存或写入时磁盘或配额用尽（ENOSPC、EDQUOT、EFBIG）返回 `index-storage-full`。服务启动时，如果上一次刷新以 `index-limit` 失败，自动重新排队一次；仍超过单个来源上限的会再次失败，不循环重试。

**退役代回收**：成功切换 active 后，以及下一次增量刷新比对来源前，持 generation 锁清理全部非 active 代，包括旧 ready 代与中断遗留的 building 暂存；当前结构不保存 failed 状态。每个事务通过 catalog admission 最多删除 128 个条目及对应 FTS 行，并以 1 MiB 原 FTS 文字为批次目标；单条超过目标时独立处理以继续进展。每批重读 active 并拒绝删除它，批次间释放写入 admission；只有条目清空才删除代头，不用一次外键级联删除整代。取消保留已提交回收；已经发布的 active 不撤销，剩余旧代下次刷新续清。回收不改变源 revision，也不自动 VACUUM；释放的页供 SQLite 复用。

候选读取将 active 身份核对与 FTS 查询固定在同一个 SQLite 读取快照，WAL 读者可完成已开始的快照。候选请求的 generation 已失效、或组装完成前 active 身份变化时，返回 context-cursor-invalid，要求重新查询；旧 continuation 不依赖旧代继续存在。完整检查仍覆盖全库 SQLite、外键、FTS 物理结构和孤立 FTS 行；计数与内容/倒排证书只核对 active，部分回收的退役代不再作为可读投影核验。

增量修改会使上一份整代哈希证书失效：content_sha256 的全零保留值表示证书不再对应当前投影，此时 posting_sha256 只承载每次接纳变化的非秘密失效标记，不声称是倒排哈希。完整检查回执 `hashes=not-current`，不能当作正文已经全量核实。显式完整核验通过后将两个字段写为真实证书，`hashes=verified`。维护确认损坏时在 posting hash 保存专用保留标记，供读取常数级拒绝；重建后清除。静默删行或改字并不保证在下一次 MATCH 中立即触发 SQLite 错误，必须由显式 verify 检出，不能恢复搜索前的全量扫描。现有 `storage retrieval-inspect` 保留结构/计数/已有证书检查；核对来源正文使用 verify-index。

**后台调度与状态**：拥有 IndexRefreshService 的 Application 在启动时核对源与 active 水位，运行中每 5 秒再核对；其自身的 indexRefreshStatus 读取也触发同一有界核对。这只读单例和代头，不扫描来源指纹。发现落后或有源而尚无索引时，将请求并入同一持久队列；因此入库、元数据编辑及其它受触发器覆盖的变更不依赖下一次文档发布。文档发布仍显式 schedule 并返回 index_status=scheduled，建档与 READY 不等索引。100 ms 合并窗口只保留最新目标，重复水位不重复排队；真正执行 refresh 时才比较标量指纹，内容未变则直接推进水位。5 秒是检测间隔，不是大规模刷新完成时间上限。

**批量导入时让路**（2026-12-07，导入提速）：书目导入的入库阶段进行时，后台刷新暂停，不与导入争写锁。这段时间里，搜索看不到刚入库的文献。改动照常记在 `retrieval_changes` 里，不丢；导入结束时立即唤醒刷新补齐（35 万篇库、3000 条导入后实测约 20 s）。没收到结束通知时，每秒重查一次是否仍有导入，没有就恢复刷新。显式 refresh 与 rebuild 不让路。每批改动按约 40 ms 持锁预算处理，没有旧代或可删日志时，不为清理拿写锁。

临时的 generation 写入竞争保留 scheduled 并按检测间隔重试；重试定时器在写入准入作用域外创建，不能继承已结束的准入能力。显式 rebuild 与后台刷新共用工作者锁，不互相抢占。其它相同输入的重复失败不循环执行，失败可见且保留已接受文献；新来源或显式维护可重试。关闭停止监测、保留未完成请求，下次 Application 恢复。QueryApplication、只读 CLI/MCP 查询及其 index-status 不启动或排队刷新；Web 由它持有的 Application 监测追赶，不把写入职责放进查询连接。

状态保存在 `<catalog>.index-refresh.json`，属于非秘密的可重建投影队列，不是资产、配置或业务事实。继续要求当前用户 0600 普通单链接文件，拒绝符号链接，独立短锁及 fsync/rename 保证原子替换；worker 锁和 catalog admission 分开。原状态 idle/scheduled/running/updated/failed、request_sequence、requested_revision、indexed_revision、三个时间戳与 technical_details.code 保留。可选 `pending_literatures` 是最近一次指纹比对后尚未接纳的篇数，新请求未比对时为 null；`last_refresh_ms` 是最近一次已结算刷新尝试的墙钟耗时，含失败/取消，不含队列等待。状态读取不重新比对来源，也不能把源水位差当作篇数。旧状态文件没有新增键仍可读。

index-status 另有三个可选字段。`index_state=ready|missing|corrupt` 在读取时以 active 指针、ready 状态、已知损坏标记和固定布局检查派生；ready 不表示已经追上源，也不表示已做完整校验。`operation=refresh|rebuild|null` 是当前执行或最近结算的操作，无历史为 null；仅排队时保持最近操作，执行开始才切换。`progress={done,total}|null` 只记录重建已处理/总来源数，来源为每篇 metadata 与每个固定文档版本，不是 FTS 分块数。来源处理完仍可能在写入、校验、发布或旧代回收，不能把 done=total 当成任务已完成。进度约每 250 ms 更新并在末尾结算；增量刷新 progress=null，沿用 pending_literatures。

显式增量刷新和后台重建共用持久队列与工作者锁。sidecar 的私有 rebuild_requested/rebuild_settled 记录最新重建意图与已结算序列，不进入 IndexRefreshStatus；旧 sidecar 缺这些字段仍可读。它们区分正在执行的操作和排队意图，保留重建期间的新请求，并使取消/进程关闭后的重建下次继续按重建执行。已结算的失败不会无限重建；显式新请求可重试。请求在通过认证并持久接纳后属于 Application，浏览器连接断开不取消；关闭 Application 则停止本次执行并保留未完成意图。

| 动作          | HTTP                                                               | CLI                                                         |
| ------------- | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| 读取状态      | POST /api/v1/query/index-status，request `{}`                      | maintenance index-status                                    |
| 增量刷新      | POST /api/v1/maintenance/index-refresh，request `{kind:"refresh"}` | maintenance refresh-index（`--full-text` 重写有全文的文献） |
| 完整重建/修复 | POST /api/v1/maintenance/rebuild-index，request `{kind:"rebuild"}` | maintenance rebuild-index                                   |
| 后台重建      | 同上，request `{kind:"rebuild",background:true}`                   | 使用同步重建命令                                            |
| 完整核验      | POST /api/v1/maintenance/verify-index，request `{kind:"verify"}`   | maintenance verify-index                                    |

HTTP 继续使用 protocol_version=1 封套和现有维护认证/Origin/CSRF。增量刷新和后台重建立即返回 IndexRefreshStatus，后续通过 index-status 读取进度；不带 background 的同步重建继续返回原 generation receipt，并可由请求取消。CLI refresh-index 等到队列结算后返回状态，失败输出同一状态且退出码 3。显式成功重建清除失败，验证不自动修复源或投影。其它短命进程退出时可留下已接纳请求，由长驻 Web 或下一次 Application 续跑。scheduled 只表示排队事实，不承诺固定完成时间。

### 4.10 处理器结果与混合 Context

`knowledgeContext` 将材料 Context 与已发布处理器结果合并，输出 `KnowledgeContextBundle` v4（`schema_version: 4`，`score_rule: "sources-then-current-results-v1"`；请求合同接受 `schema_version: 4` 并过渡兼容 `3`，拒绝已退役的 v2）。原始文档和生成结果明确区分；固定结果及上游依赖通过 `processorRead` 核验。每条 `generated-result` 命中都携带与详情及导出同一份投影字段：`freshness`（`"current" | "stale"`）与去重原因列表 `freshness_reasons`、`text_level`（所依据输入文档的文本等级 `"draft" | "proofread" | "mixed" | null`）、`result_coverage`（结果自身覆盖状态、单篇/快照范围与输入计数），以及保留 `null` 的结构化 `fields`（人类可读 `text` 不再对记录对象调用 `JSON.stringify`，也不露出内部 `record_id` 如 `r0`）。结果分支内 `freshness: "current"` 排在 `stale` 之前；来源缺失（`result-source-missing`）、损坏（`result-source-corrupt`）、过时（保留在 `items` 中并标 `freshness: "stale"`）与未命中分别表达。覆盖、预算及继续位置规则见本节前述合同；score 不表示科学可信度。

混合读取的材料分支落后时，`KnowledgeContextBundle.coverage=index-stale`，仍可包含材料命中、已核验的算子结果及 continuation；不降成普通 partial，也不丢弃整页。`gaps` 保留材料返回的逐文献 index-stale 缺口，并给出 `material-index-stale` 汇总；重复项去重，超过 32 项时按原因归并为 literature_id=null。合同以该汇总标记核对落后覆盖，继续严格验证固定引用、范围、真实回执字节、条数、时效排序及 truncation/continuation。材料不可用/损坏与算子结果自己的缺口仍分别保留，不把它们伪装成普通落后。材料失效命中的跳过与证据验证复用 [4.9](#49-材料-context-的实现边界)，不建立第二套来源校验。

混合游标 v3 绑定请求和 active 的同一 state_token，包裹材料续页与算子结果的固定水位及 `(freshness_rank, result_id, record_id)` 位置。材料分支读完后，后续只含算子结果的混合页仍以常数级标量探针核对 active；增量接纳或切代后返回 context-cursor-invalid。旧混合游标（v2 及更早）同样要求重新查询。请求 kinds 只有 knowledge 时不检索材料，也不受材料索引落后影响，继续使用算子结果自身的固定水位。HTTP knowledge-context 用此服务。

结果记录与全文投影由结果存储维护：目录库内由增补集 `processor-projection-dirty` 提供 `processor_projection_dirty(result_id TEXT PRIMARY KEY, kind)`、`processor_collection_projection_state` 两表及 6 个纯内建函数触发器（缺增补集时以 `catalog-addition-required` 拒绝打开，由门户 `upgrade-libraries` 或显式 `storage schema-apply --addition processor-projection-dirty` 安装；已有结果或集合的旧库安装时写入 `('__reconcile__','reconcile')` 哨兵）。触发器在 `processor_results`/`processor_collections` 插入时自动写入脏标记，在 `processor_projection_state`/`processor_collection_projection_state` 写入或更新时自动删除脏标记，覆盖旧版本写入者。短读 `index-status` 始终只做 O(1) 尾水位/存在性探针并查真实脏行（同一次 `knowledgeContext` 检索作用域内只检查一次，不随候选数重复，即使存在 `__reconcile__` 哨兵也不在短读跑全量核对）；哨兵存在且无真实脏行时照常返回结果，不报 `result-index-stale`，而是在 `gaps` 中返回 `result-index-unverified` 缺口（`coverage` 不标 `complete`）。`Application` 启动后在空闲时于长读维护通道运行一次分组连接全量核验（`GROUP BY` 聚合后 `LEFT JOIN`，O(N) 线性；可取消、退出时安全中止、下次启动重来）：核验一致时清除 `__reconcile__`，之后短读不再带 `result-index-unverified`；核验发现不一致时同样清除 `__reconcile__` 并写入真实脏标记（`__verify__` / `__verify_collection__`），使短读改报过时直至重建修复。表缺失或读取失败等任何不确定情况一律保守报 `processor-index-stale`，检索不报 `complete`。候选查询按 `(freshness_rank, result_id, record_id)` 固定游标逐条 `LIMIT 1` 读取并同快照读取 `freshness`（不混入随全表变化的 BM25，也不加每结果 2 条记录上限），保障两页之间写入时分页不重不漏且兼容既有游标；统一检索的结果路独立使用有界 BM25 批查。单条候选的 `projection` 核对只按主键读取该结果状态与记录数，不扫描无索引的 `processor_result_fts.result_id`；逐条 FTS 行数与全表一致性核验（CLI `maintenance verify-projections`）在长读维护路径执行，不由短读触发。生成成功但索引失败时保留不可变结果，全量重建收尾只清 `__reconcile__`、`__verify__`、`__verify_collection__` 及已无对应结果/集合的孤儿脏行，真实脏行由投影触发器清除；投影不是另一份知识产物事实。结果输入及递归引用见[知识加工](05-knowledge-processing.md#3-结果格式与发布)，当前单一 catalog 与投影完整性见[存储](07-versioned-storage.md#4-知识版本依赖与回收)。

### 4.11 统一检索（Unified Search）

统一检索（合同 `packages/contracts/src/unified-search.ts`，服务 `UnifiedSearchService`，HTTP `POST /api/v1/query/unified-search`；Agent 的 `find` 与 `check_quote` 也用它）用同一请求同时检索书目（`bibliography`）、正文片段（`passage`）与加工结果（`result`）三路；当 `kinds` 为真子集时只执行被选中的分支，不跑未选分支的 SQL 与水合。三路共享同一套范围谓词构造器（默认 `scope.collection_scope: "collected"`，支持 `literature_ids`、文件夹及子树、标签 `any`/`primary`、`min_material_level`、`text_levels`、`has_primary_pdf`、`statuses`、年份、语言、出版形式与文章类型；加工结果通过 `processor_result_literatures` 叠加同套文献谓词）。

- **正文独立索引（`retrieval_document_fts`）**：由增补集 `retrieval-document-fts` 提供，仅索引 `retrieval_entries.kind='document' AND is_default=1` 的正文单元与译文（与百万级 `metadata` 行解耦）。回填未完成前，正文路标 `passage-index-partial` 并退回既有 `retrieval_fts`；`/context` 在该表就绪且未指定显式非默认版本时同样复用 `retrieval_document_fts`，对外合同不变。统一检索正文路使用有界 `ORDER BY rowid DESC LIMIT 4000` + `bm25(retrieval_document_fts, 4.0, 1.0)`，只匹配正文列（`body : (...)`），章节标题带检索词而正文没有的段不算命中；单独成段的标题也不算：文字等于所在章节的标题、是有标题章节的第一个单元（标题带标记或是译文时靠这一条，构建器的 `s-` 章节以正文开头，不适用），或等于这篇论文的题名（`headingUnitSql`，新旧索引行都适用）。同一单元原文与译文折叠保留较优分，每篇文献最多留前 3 个片段。
- **正文命中的原文**（`retrieval/unified-search-passages.ts`）：`snippet` 是论文原文（译文命中是已存译文），与建索引用同一个 `readableText` 去掉标记，以命中词为中心，最长 300 字符，两端截断处另加“…”；公式整段保留或整段略去，规则见 [4.12](#412-命中证据search-evidence)。只读该单元的字节区间，并核对索引记下的 `unit_sha256`，不核验整篇闭合；同一篇另读一次结构文件并核对 sha256（章节标题的原样文字只在那里，索引里的已折叠大小写）。同时读取的文献不超过 8 篇。读不到或不符时只缺这一条，由后面的名次补上，`gaps` 记 `passage-source-unavailable` 与文献 ID，不退回索引文字。结构标注里角色为 `references`/`si-references`、或列在 `references[].segment_ids` 中的段标 `in_references: true`。每篇在排名里仍至多占 3 个名次，候选多取到 10 段；翻页第一次遇到某篇时读一次它的结构标注，正文在前、参考文献在后，依次放进这篇的名次，并记在缓存的排名里，之后各页沿用。标注读不到时按相关度次序，同样记下；没有结构标注的文档不标。
- **书目路与加工结果路**：融合模式下书目路 `literature_search_fts` 单窗扫描上限 10,000、取前 200（仅选书目一路时放宽至 75,000，支持同一窗口内按 `window_offset` 续读剩余命中及更早窗口续翻）；显式 `literature_ids`、小文件夹或已收录集合（`<= 8,000` 篇）精确查全：一次扫描全部命中，再按成员筛选，正文路与书目路相同。`bm25()` 本来就要数完全库命中，所以这样不增加量级；逐段或逐篇查询反而会把这个代价乘上段数。加工结果路独立使用有界 `4,000` 窗 BM25 + `freshness_rank ASC`，始终叠加 `visibleLiteratureSql` 可见性过滤，每结果最多留前 2 条记录，列表直接从 `processor_record_projection` 投影字段与摘要（不读磁盘文件）。两路的 `snippet` 与正文同一截法（`readableExcerpt`）：以命中词为中心，去掉标记，上下标写成 `$_{2}$`。
- **纯 RRF 融合与翻页**：采用 `score_rule: "rrf-v1"`（`k = 60`、三路等权 `1.0`、不做跨路加分、`freshness === "stale"` 的加工结果乘以 `0.7`），同分按 `(bibliography < passage < result, 稳定主键)` 破平。任一路窗口内命中数大于实际入选数时 `branch_summary` 标 `capped: true` 且 `coverage` 为 `"partial"`。多路融合上限 `FUSION_CAP = 300`（超限置 `fusion_capped: true`）；排序后的轻量主键表缓存在进程内有界 LRU（最多 64 份，TTL 5 分钟），缓存命中时 O(1) 切片并对当前页（`<= 50` 条）重新过一遍可见性后水合，缓存失效或重启后凭游标 `fingerprint` 确定性重算并校验 `snapshot_tokens`（不一致返回 `unified-search-cursor-invalid`）；`rank` 按实际返回的条目连续编号（游标 `v: 2`，旧游标按失效处理）；同一篇内换位的正文命中保留自己的 `rrf_score`，所以分数不随名次单调；单路查询超出 300 名后自动切换 `mode: "single-branch"` 继续翻页至 1,000（书目单路继续读完同窗口剩余命中并切至更早 75,000 窗口）。

### 4.12 命中证据（Search Evidence）

网页的结果列表是一篇一行，每行要说明为什么命中。两个只读接口（合同 `packages/contracts/src/search-evidence.ts`，服务 `SearchEvidenceService`，由 `UnifiedSearchService.evidence` 持有；只有 HTTP，MCP 不加工具）对给定的文献回答这件事，不改变也不重做排序：

- `POST /api/v1/query/search-evidence`，请求 `{query, literature_ids}`（1–50 篇，不重复）。按请求次序返回每篇的 `passages`（`total` 含参考文献、`references`、`truncated`、最好的一条 `best`）、`results`（只由这一篇做成的加工结果的记录数与最好的一条）与 `abstract`（摘要的片段）。没有命中就是 0 与 `null`。
- `POST /api/v1/query/search-evidence-passages`，请求 `{query, literature_id, group?, limit?, cursor?}`。`group` 为 `body`（默认）或 `references`，按正文出现次序（主 PDF 在前，再是补充材料）分页，`limit` 至多 50；`counts` 总是两组合计。`abstract` 是整段摘要（`snippet`，去标记、合成一行、不截断）与命中位置 `matches`，规则与片段相同；没有命中时 `matches` 为空，没有摘要时为 `null`。它只在这个单篇接口里，整页的接口只给片段。游标绑定检索词、文献与分组，指向上一页最后一段；换了其中一项，或那一段已不在命中里（正文换了版本）时返回 `unified-search-cursor-invalid`。

规则：

- **哪些段算命中**与 [4.11](#411-统一检索unified-search) 相同：同一份索引、同一条 `body : (…)` 查询，同一单元原文与译文都命中时算一段并给原文，只有译文命中时给译文并标 `matched: "translation"`。标题按同一条 `headingUnitSql` 去掉。文献库搜索的 `match_in` 也用这几条，所以 `passage` 列出的每一篇这里 `total` 都大于 0，没列出的都为 0，`result` 同样；`headingUnitSql` 认不出的标题（如不在章节开头的小标题）两边都算命中，这里只把它排在正文段落之后。例外：列表没查完（`scan_incomplete`）时可能漏列；一篇的结果记录超过 500 条而命中都在其后时，这里是 `total: 0` 加 `truncated: true`。
- **最好的一条**先取正文，只有参考文献命中时才取参考文献并标 `in_references`。同一组里依次比较：是不是正文段落（结构里 `kind` 为 `text` 或 `list`，且不在 `layout.figure_groups` 里；标题、图注、表格、图中文字、公式排后）、一个片段的范围内含几个检索词、相关度（词频按 BM25 的方式饱和，不含词的稀有程度，不足 150 字符的段按比例降低）、在文中的先后。
- **命中的位置** `matches` 是 `snippet` 内的 `[start, end)`，按 UTF-16 单位，已排序且互不重叠，按索引的规则比较：大小写、变音符号不计，连字符与上下标分词，连续的中日韩文字是一个短语，化学式的几种写法、单数和复数算同一个词。命中落在公式里时标整段公式。
- **公式**是 `$$…$$`，或 `$…$` 且开头的 `$` 后不是空格、结尾的 `$` 前不是空格；结尾的 `$` 后面紧跟数字时，内容里有 `_`、`^`、`\`、`{`、`}` 之一才算公式。所以 `P2$_{1}$2$_{1}$2$_{1}$` 的每个下标都是公式，两个价格之间的文字不是。网页渲染片段用同一条规则（合同里的 `EXCERPT_FORMULA`）。片段里不会出现半截公式：不长于 300 字符的整段保留或整段略去；更长的整段换成占位“（公式）”（合同常量 `SEARCH_FORMULA_PLACEHOLDER`），前后的文字照常摘取，命中在这种公式里时高亮整个占位，只有一个长公式的段片段就是这个占位。超过 300 字符而没有 `_`、`^`、`\`、`{`、`}` 的 `$…$` 是两个金额之间的正文，不当公式。整段摘要不截断，长公式照样整段给出。片段因此不超过 300 字符加两个“…”。
- **给人读的文字**：正文、摘要与加工结果的片段去掉三种确定是记号的 Markdown：行首的 `#`、带网址的链接、成对的 `**…**`（`readable-text.ts` 的 `plainText`，只用于摘取，索引里的文字不变）。原则是宁可留下记号，也不改掉内容：`**` 前后不能紧挨字母或数字，同一行里还有别的星号时整行都不动；单个星号、列表符号、`>`、下划线、`~~`、反引号、反斜杠一律保留，因为它们与显著性星号、吸附态、反键轨道、负号、不等号和命名分不开。命中先在带记号的文字上找（与索引的分词一致），再换算到片段里。
- **摘要** `abstract`：摘要里有检索词中的任何一个词时给片段与高亮，去标记与匹配同正文；只有标题或作者命中时为 `null`。文献池里的文献同样给。取用次序由界面决定。
- **加工结果**的检索词与正文同样切分，标点不计，一串中日韩文字保持整串（`wordMatches`，与 `match_in`、统一检索共用）；片段来自记录的字段，摘取与标位置的规则同正文。
- **页码** `page` 从 1 起，取该单元第一个结构段的页；结构里没有页时为 `null`。没有解析过的 PDF 的命中另有一种写法，见 [4.14](#414-没有解析过的-pdf)。字节区间、文档版本与 `representation_sha256` 用来在阅读页打开那一段。
- **代价**只与所给文献有关。一份文档的索引条目是连续写入的，原文在译文之前；先由 `retrieval_entries_scope` 取得每份文档的 rowid 区间（FTS5 会越过区间上界找到下一处命中，短语由常见词组成时每个区间多花 1–8 ms，所以只用于至多 50 篇），主 PDF 在前，再在每个区间内做 `MATCH … AND rowid BETWEEN`；不调用 `bm25()`，它要数全库的命中。每篇至多看 1,000 段命中与 500 条结果记录，已在原文命中的译文不占名额；超出时 `truncated: true`，计数为“至少”。目录库每次只查 5 篇，已取消的请求在两次之间停下。一次请求内每份结构只读一次，最近 250 份结构与标注留在内存里（版本不变，标注按 ID 取），原文每次按区间读取并核对。`processor_result_fts` 不能按结果读取，所以每篇的记录各在一张临时内存表里用同一个分词器匹配，最好的一条因此不随同页其他文献变化。没有记录的结果（空结果）不算命中。
- **缺口**：库里没有、已删除或撤回的文献不在 `items` 里，记 `literature-not-found`；正文或标注读不到时只缺这一篇，`passages`（或 `best`）为 `null`，记 `passage-source-unavailable`。索引的状态与 `match_in` 的标记一一对应，文献 ID 为 `null`：`passage-index-stale` 即 `match_index_stale`，照常给出命中；`passage-index-unavailable` 与 `result-index-unavailable` 即 `match_index_unavailable`，没有读，`passages` 或 `results` 为 `null`。库里还没有任何文档时两边都不标。`passage-index-partial` 只说明改查了较慢的旧表，命中不缺。没有结构标注的文档（初稿）不区分参考文献。

### 4.13 缺词也找（Partial Search）

只给 MCP 的 `find` 用（按相关度排、检索词多于一个时）：`LiteratureQueryService.searchPartly`，存储一侧是 `library-partial-matches.ts` 与 `library-word-shares.ts`。网页的搜索、计数、分面、导出与按条件选中一批，仍要词全部出现；这种查询只能经 `searchPartly` 发起，不进 `LibraryQuery`。书目、正文、加工结果三路，`match_in`，以及文件夹、标签、年份等条件都与 [2.1.9](#219-检索词在哪里命中match_in) 相同；最近删除只查书目。

**哪些词算数**（`literature/content-words.ts`）：在 4.9“检索词的写法”之上去掉虚词（how、does、the、of、的、如何……；`吗`、`呢` 只在句末、标点或空格前去掉），整句都是虚词时全留。全大写的缩写（NO、IT），和不在句首、首字母大写的元素符号 He、As、In、Be，不当虚词。连字符两边有一边不超过两个字符的算一个词，按紧挨着找（`C–H`、`N–N`、`CL-20`、`co-crystal`），连写够 4 个字符时也找连写的 `cl20`，写法最多取 40 种；`first-principles` 仍是两个词，表示取代位置的数字也各是各的词（`2,4,6-trinitrotoluene` 是 2、4、6 和 trinitrotoluene）。一种说法最多取前 31 个词。

**占到的分量。** 一个词的分量是 `ln(1 + N/n)`，N 是书目索引的条数，n 是有这个词的条数，三路都用这一个数。所查的几路都没有的词不算分量，返回里另外写明。一篇至少要有一处（书目、一段正文或一条加工结果）自己占到全部的 0.3 才列；几处合起来才够的不列。列出的一篇有哪些词，看它的书目、最合的一段正文和最合的一条加工结果合起来有哪些；正文或加工结果里找到的，排序之前先到书目里把每个词查一遍。没有解析过的 PDF 以一页算一段正文，它的参考文献部分不和那一页的正文合起来算。

**次序。** 依次比较：词是不是全的；分量，标题之外的词打六折（摘要和整段正文长，词多半是顺带提到）；各路名次的 RRF（每一路按分量、再按 BM25 排）；`literature_id`。只有参考文献那几段把分量补够 0.3 的，排在这种说法的最后；段落是不是参考文献，对前 200 篇一次判完，次序就此定下。

**几种说法。** 每种说法各排各的，再按篇合并：一篇的得分是各说法的 `1/(60 + 名次)` 之和，每项乘以这篇在那种说法里的分量。每篇记下哪几种说法找到它，“没有哪些词”按它占得最多的那一种说。

**怎样取候选。** 从最少见的词数起，直到剩下的词加起来也够不到 0.3：一条命中若一个少见词都没有，就不可能够格，所以只读有少见词的条目，常见词只在这些条目里查有没有。一次搜索在每种索引里合计最多读一个搜索窗口（75,000 条）：各说法分着用，用得少的把余下的让给别的。轮到的不够时，不超过 8,000 篇的工作集改为逐条读全，其余的少用几个词去找；只剩最少见的一个词仍不够时，读最近入库的那些，另加至多同样多的、最近入库的词全的那些。没有读全就标 `incomplete`，这时词全的篇数只是“至少”。标题里有哪些词、BM25 都只在读到的条目所在的 rowid 区间里算，BM25 用的是去找的那几个少见词。

**翻页与计数。** 按相关度最多列 1,000 篇。次序留在 worker 的排名缓存里，只存要列出的这些篇、词全的篇数和哪些词没有；游标记排名编号和上一页最后一篇；缓存不在了就重新排一次，从那一篇之后接着给。只报词全的篇数（`full_count`），缺词的有多少篇不报：那个数随 0.3 这条界线变，说明不了什么。

**审稿记录不列。** 有些出版社给每份审稿意见、决定信和作者回复单独登记 DOI，外部检索会把它们带进文献池。它们没有类型可认，只能看题目开头：`Review for "`、`Decision letter for "`、`Author response for "`、`Peer Review #1 of "`（直引号、弯引号都算），以及 `Decision letter: `、`Author response: `、`eLife Assessment: `、`Peer Review Report For: `。认法只在 `literature/peer-review.ts`。`find` 写了检索词时，不论按什么次序排、用几种说法，都不列文献池里的这类记录，也不算进篇数，返回里写略过了几条；算法是先用书目索引按题目开头找出文献池里全部这类记录（真实库 107 条，约 10 毫秒），再从找到的里面去掉。下面几种照旧列出：已收进文献库的；检索词里写明要找这类的（peer review、decision letter、author response、审稿意见等），或检索词就是它的题目、DOI；最近删除；不写检索词的列出。网页的搜索与计数不去掉它们。

**同一篇只列一次。** 库里一篇论文常有几条记录（补充材料各有一个 DOI、《Angew. Chem.》英文版和德文版、有 DOI 的和只有 PMID 的）。只在 `find` 的结果里合并，不改记录；规则在 `literature/same-paper.ts`，`storage/sqlite/library-same-paper.ts` 在排名之后、分页之前用它。

- _算同一篇_：题目规范后相同（规范用查重的那一套，再去掉空格），另有依据，并且没有反证。依据是下面之一：
  - DOI 指明：去掉 `.sNNN`、预印本与 Springer 参考书的版本号，把 `ange` 换成 `anie` 之后相同。这时不看作者、年份和题目长短。
  - 第一作者相同，年份差不超过 1 年（有预印本时 3 年），其中至多一条是正式出版的 DOI；另一条是没有 DOI 的书目、预印本、ChemInform 摘要，或 Angew. 的另一版。
  - 卷和起始页相同，年份差不超过 1 年，至少一条没有 DOI；作者可以不知道。
  - 两个 DOI，但第一作者和整段页码都相同（同一章收进两本书）；从第 1 页起的和单个文章号不算。
  - 没有作者、也没有卷页的书目对有 DOI 的，题目要有 8 个词。
- _不算_：第几部分不同，或一条是更正（`isExplicitNonDuplicateTitles`）；第一作者、年份、卷或起始页对不上；体裁不同（学位论文和期刊论文）；Supporting Information、Editorial、公报、年报这类题目；题目不足 4 个词或 25 个字符（中文 10 个字）又没有 DOI 或同卷同页为证；同时像两篇的那一条。拿不准就不合。
- _列哪一条_：文献库里的，材料最好的，论文本身（先于德文版、预印本、ChemInform 摘要、补充材料），有摘要的，有 DOI 的，最后按 `literature_id`。它占这一篇排得最前的那条的位置，“没有哪些词”说的是它自己。文献库里有几条就都列。其余的在条目里写一行：几条、是什么、至多三个 DOI 或 id。
- _计数_：先读排在前面的 1,100 条，合并后不满 1,000 篇再往后读，所以每页是满的，`total_count` 与 `full_count` 数的是论文。词全的多到读不完时，读过的按篇数、其余按条数，返回带 `full_records`，`find` 写成“条记录”。“另有几条”只说读过的。
- _不走 `searchPartly` 的列表_（一个词、按年份等排序、不写检索词）：`find` 只在取回的一页之内合并。页里会少几篇，总数是记录数，有合并时写明“共几条记录，合成一条后是几篇”；同一篇的记录落在不同页时仍会各列一次。
- 按标识找时给的就是那一条，不合并。文献池的篇数不减去文献库里已有的同一篇。网页的列表不合并。

真实库（2026-12-29，356,248 条）里题目相同的 12,474 组中合出 11,151 篇，少列 11,437 条，其中 8,579 篇只差德文版。1,000 篇的排名多用 10–30 毫秒，看机器忙不忙。

**这些数是怎么来的。** 0.3、六折、连字符的算法和合并时乘分量，都是 2026-12-24 用同一组 25 个问题在真实库上比出来的，没有另一组题验证过；六折换成四折到八折，结果相差不大。

### 4.14 没有解析过的 PDF

手上有 PDF 而没有解析全文的文献，按 PDF 自带的文字查。增补集 `pdf-page-text`（[存储 4.4](07-versioned-storage.md#44-只加的结构变化不停服)）提供索引 `pdf_text_fts`；不用模型，不联网。

**收哪些。** 主 PDF 与补充 PDF，并且没有以它为来源的默认解析文字。一有解析文字，自带的文字立刻不再命中（查询时判断），随后在后台删去；解析文字撤下后再读回来。

**怎样存。** 按 PDF 资产记，不按文献记：两篇文献用同一份 PDF 只存一份，文献合并、移动时不用改。一页一条；页里的参考文献部分单成一条，因为一条里的词要一起命中，正文与参考文献混在一起会凑出并不存在的一段。条目的 rowid 写着哪份 PDF、第几页、是不是参考文献，所以不另存任何东西。文字与 `read` 读到的同出一处（`proofread/pdf-page-text.ts`），行末断开的词另外连写一次。

**哪里是参考文献**（`retrieval/pdf-references.ts`）：从 References、Bibliography、Literature cited、参考文献这类自成一行、后面跟着许多年份的标题起，到 Methods、Acknowledgements、Supporting Information、Appendix 这类标题为止；下一页年份很少时不再接着算。不印这种标题的期刊（如 APS）认不出来，它们的参考文献算正文。

**后台慢慢读**（`retrieval/pdf-text-fill.ts`）：由持有 Application 的服务做，一次一份，新来的先读，约 15 秒看一次队列，读一份就歇同样长的时间；子进程优先级最低，并让人与 Agent 的阅读先走，批量导入书目时停下。队列由触发器填写，旧版本写入的也会进队。一次读 60 页、写约 6 万字符，书再厚也不长占写锁或整本留在内存里；中断的那一份从头再读。读不了的（加密、损坏、超过处理器时间上限）与没有文字的记下结果，不再重试，直到文字的写法变了（`PDF_TEXT_RULE`）。不是这份 PDF 的问题时不记：读 PDF 的程序没能运行（临时目录满了、开不了进程、等不到名额）就停下，队列不动，下次看时再试；文件不在就跳过，一小时后或重启后再找。已撤回批次的 PDF 照样读入，搜索时排除，所以恢复批次后立刻能搜到。

**命中怎样给。** 命中证据里 `document_version_id` 为 `null`，另有 `asset_id`、`asset_sha256`、`page` 与这一段在该页文字里的字节区间，没有 `text_level`：它不是初稿。索引里只有词，所以片段从 PDF 重新读那一页取得，最近 250 页留在内存里；一次要同一份 PDF 的几页时只打开一次。一页算一处命中。`find` 与 `check_quote` 由此写出的位置串可以直接交给 `read`、`annotate`、`show`；网页打开 PDF 的那一页。

**查不到的写明。** `LiteratureQueryService.unreadPdfs` 数出一组条件里，主 PDF 没有解析、自带的文字又查不到的篇数，分成还没读到与没有可读文字两种，供 `find` 与 `check_quote` 说明。

**不包括。** 统一检索（4.11）与混合上下文（4.10）只查解析过的文字；网页的搜索不用这两个。

### 4.8 示例与验证

调用方询问“库内哪些文献讨论催化剂在低温下的稳定性”，选择 metadata/document/knowledge 并给定预算。结果可以同时包含原文片段和已有概览，逐项标注类别；缺 PDF 的论文仍可作为元数据命中，但缺口明确可见。零命中时操作结束，不启动任何 Provider。

调用方进一步展开某个断言时，Q 转交 EvidenceRef 给 Document/Evidence；若旧表示被合法失效，返回该状态，不替换成新的近似段落。用户选择“分析这三篇”后才进入独立 Analysis 请求，并固定三篇实际版本。

验证分两层：行为测试证明无隐式写入/外联、范围隔离、预算准确、重复版本不夸大、截断与取消明确；检索质量评估使用版本固定的合成或获准语料、问题与相关证据标注，记录召回/排序/关键条件保留。测试通过数不能代替召回率，模型自评也不能证明检索完整。

## 5. 目标接口（尚未实现）

本节集中保留尚未整套实现的目标合同；当前实现以源码为准，设计记法不等同于已发布 API。

### 5.1 查询合同

#### 5.1.1 范围和内容种类

```ts
interface KnowledgeQuery {
  readonly query: string;
  readonly scope: QueryScope;
  readonly kinds: readonly ("metadata" | "document" | "knowledge")[];
  readonly version_policy: "default" | "explicit";
  readonly budget: ContextBudget;
  readonly continuation: string | null;
}
type QueryScope =
  | { kind: "library" }
  | { kind: "literatures"; literature_ids: readonly string[] }
  | { kind: "manifest"; manifest: InputManifest };
interface ContextBudget {
  readonly max_items: number;
  readonly max_bytes: number;
  readonly token_limit?: { tokenizer: string; max_tokens: number };
}
```

`library` 指现有逻辑文献库，绝不表示外部互联网。显式 manifest 固定版本；default 在本次读取开始时解析为具体引用后固定。空范围、无效 ID、未知内容类型、超限预算和不支持 tokenizer 分别拒绝，不将无效请求扩大为全库搜索。

源材料的身份按 LiteratureId，而不是标题模糊匹配。用户过滤到某个预印本时，不能自动返回正式版正文充数；允许相关版本展示时必须明确标记不同版本和关系。

#### 5.1.2 结果合同

```ts
interface ContextBundle {
  readonly items: readonly ContextItem[];
  readonly coverage: QueryCoverage;
  readonly gaps: readonly Gap[];
  readonly usage: {
    bytes: number;
    items: number;
    tokens: number | null;
    tokenizer: string | null;
  };
  readonly truncated: boolean;
  readonly continuation: string | null;
}
interface ContextItem {
  readonly kind: "metadata" | "source-text" | "generated-knowledge";
  readonly literature_id: string;
  readonly reference: MaterialRef | DocumentRef | KnowledgeArtifactRef;
  readonly text: string;
  readonly evidence: readonly EvidenceRef[];
  readonly rank: number;
  readonly score: number | null;
}
```

`reference` 按 kind 进一步采用判别式 parser，示意 union 不意味着任意组合都合法。元数据命中可以没有 PDF；知识命中必须能追到其输入和证据。压缩产物与原文不可共用一个含义模糊的 `content` 标签。

QueryCoverage 表达已搜索的数据类型、索引 generation、可见范围、排除/失败部分和截断；不等于穷尽了所有相关研究。score 是具体算法的相关性指标，不能标成科学置信度或跨算法通用概率。
