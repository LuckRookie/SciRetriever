# 07 · 版本化材料与知识存储技术设计

类型：规格
负责：不可变材料、版本依赖与 catalog 持久化
状态：现行

[设计总览](../design.md) · [模块技术导航](../technical.md)

## 现在是怎样

本模块可靠地保存其他模块已经确认的事实和文件。它不判断业务对错，也不替别的模块决定合并、接纳或删除。

- 每个账号的库有自己的一个 SQLite catalog 和一个文件目录，库之间不共用（[10 第 2 节](10-accounts.md#2-目录与文件)）。
- catalog 存关系、状态和校验值，大文件存在文件目录里（[2.3](#23-sqlite-责任)、[2.4](#24-文件责任)）。
- 文件按内容的 SHA-256 命名，已发布的不覆盖，同样的字节只存一份（[3.2](#32-不可变文件发布)）。
- 结构的基础编号是 19；之后只用“增补集”往上加，不再改编号（[4.4](#44-只加的结构变化不停服)）。
- 打开旧库不会改结构，缺增补集就拒绝打开（[4.4](#44-只加的结构变化不停服)）；门户启动某个库遇到这种情况，会补上再启动一次（[10 第 3.6 节](10-accounts.md#36-库结构升级)）。
- 同一个 catalog 一次只有一个写入者，跨进程排队，最多等 10 秒（[3.3](#33-写入准入与并发)）。
- 读请求分短、长两道，长的不挡短的（[2.5](#25-sqlite-连接策略)）。
- 普通打开只核对结构，不扫全库数据；完整核验要显式运行 `maintenance verify-catalog`（[第 5 节](#5-存储完整性验证)）。
- 被校订稿、结果或回执引用的旧版本受保护，不能因为可以重建就清掉（[4.2](#42-数据与写入所有权)）。
- 遗留的暂存文件由网页服务清理，启动时一次，之后每小时一次（[3.4](#34-对账与崩溃恢复)）。
- catalog 备份不含 PDF 等文件，文件目录要另外保全（[2.4](#24-文件责任)）。

**容易看错的**

- 文中的 Catalog v2–v18 是历史编号，现行结构以 `storage/sqlite/schema.ts` 与[第 4.4 节](#44-只加的结构变化不停服)为准。
- ADR 0011 列的长期保留结果，以 [ADR 0037](../decisions/0037-literature-archive-and-proofread-text.md) 为准：原始解析、校订稿、结构注释、字段状态与标签词表。
- ADR 0051 把全文译文存成程序目录里的文件，以 [ADR 0068](../decisions/0068-stored-full-text-translation.md) 为准：译文在文献库里。
- [第 8 节](#8-设备认证存储已停用保留结构)的设备认证表已停用，只保留结构。

本篇目录：

- [1. 模块边界与连接](#1-模块边界与连接)
- [2. Catalog 与文件组织](#2-catalog-与文件组织)
- [3. 事务、发布、并发与恢复](#3-事务发布并发与恢复)
- [4. 知识版本、依赖与回收](#4-知识版本依赖与回收)
- [5. 存储完整性验证](#5-存储完整性验证)
- [6. ADR 0037 新增存储](#6-建档与校订存储)
- [7. 运行审查存储](#7-运行审查存储)
- [8. 设备认证存储](#8-设备认证存储已停用保留结构)

## 1. 模块边界与连接

业务模块③④⑤和执行模块②提交已确认决定；本模块保存字节和关系并提供受控读取。

## 2. Catalog 与文件组织

### 2.1 知识证据生命周期的目标变化

按 [ADR 0026](../decisions/0026-agent-knowledge-and-human-collaboration.md)，统一 Catalog/ArtifactStore 承载业务 owner 已确认的文档表示、证据依赖和不同用途知识产物；索引可重建，不成为第二事实库。单篇知识已有 v6 schema，集合综合在 v7 的精确依赖、比较域及不可变发布已接通；物理回收策略仍待设计，不能据文档直接操作用户数据。

原始解析、校订稿和结果分别版本化；材料失效/删除由独立业务决定驱动，分析失败不能产生删除命令。

按 [ADR 0027](../decisions/0027-extraction-capabilities-and-caller-defined-records.md)，候选记录可按独立提取产物合同交付或托管；Extraction 只接纳通用协议，领域含义归调用方。当前 v5 仅存规范、operation、回执和输入保护 pin，不托管候选 payload；容量、保留和合成迁移见本篇 §4.1.7。不能添加任意 Literature JSON 字段来替代所有权设计，也不能将候选当权威科学事实。

### 2.2 结构与实现映射

当前活动实现位于 `apps/server/src/storage/`，跨模块合同来自 `packages/contracts`：

```text
apps/server/src/storage/
  artifact-layout.ts       # 新产物的分类路径、hash 分桶与扩展名
  locking.ts
  write-admission.ts
  sqlite/worker.ts          # typed IPC client 与 worker 装载
  sqlite/worker-runtime.ts  # strict TypeScript worker 命令、schema 与查询实现
  sqlite/schema.ts          # 核心业务 schema 与 fingerprint
  sqlite/execution-schema.ts # candidate/receipt、execution runtime 子 schema
  sqlite/repositories.ts   # 关系与业务合同映射
  execution/repository.ts  # Jobs/targets/attempts/budgets/leases
  files/store.ts           # ArtifactStore
  files/staging.ts         # 本次操作 staging
  files/publication.ts     # 不可变发布
  files/reader.ts          # 校验读取
  files/reclamation.ts     # 回收适配
  files/recovery.ts        # 发布恢复
```

上述文件是当前 TS 路径。SQL binding、最终文件创建、对账和回收必须继续留在 Storage 边界内，不得让其它业务模块直接依赖内部表。

当前 SQLite worker 业务实现位于受 strict TypeScript 检查的 `worker-runtime.ts`；源码运行通过 Node 22
`--experimental-strip-types` 装载 `.ts`，build/portable 运行装载同目录 `.js`。`worker.ts` 只保留
typed `SqliteCommand` IPC client、生命周期和入口选择，不再以 `String.raw` 内嵌一份未检查的 worker
程序。portable 包必须携带构建后的 `worker-runtime.js`，安装后 CLI smoke 会实际启动 worker 并执行
本地 `literature search --json`。

### 2.3 SQLite 责任

SQLite 使用关系 schema 保存需要约束、连接、去重和高频查询的结构化事实。`packages/contracts` 的 TypeScript 合同负责模块交换，不意味着把整个对象统一序列化成一个 JSON 列：

- 字符串、整数、布尔、时间、枚举、ID 和 hash 使用普通列；
- 有序作者、单位、标识符、关键词、资产线索、版本 key 和其它重复结构使用带 ordinal 或自然键的子表；
- 外键、唯一性、当前关系和支持关系使用明确关联表；
- PDF、原始解析、校订稿和算子结果 的完整字节进入 ArtifactStore，SQLite 只保存 artifact identity、hash、大小、媒体类型和关系；
- 只有某项业务语义本身是无需字段查询与关系约束的封闭树，并且已经单独获批时才可使用 canonical JSON。核心文献 schema 不提供通用 JSON、`extra`、`details` 或“完整合同 dump”兜底。现有 execution 子 schema 对封闭运行合同使用经过 parser 校验的 JSON，见 [已有执行持久化](#238-已有执行持久化)；这不是向业务核心开放任意 payload 字段。

Repository 负责在这些关系行和公开 TypeScript contract/read projection 之间组装；SQL row 不是第二套业务 Model。

显式 Literature/MetaLiterature selector 通过 `library_snapshot` 的 ID 参数在同一 read-only transaction
内定向读取，不先加载全库；Literature 的 authors、affiliations、identifiers 和 keywords 按本次 ID
集合批量加载。查询仍由 Literature 层完成状态、hash、版本与 integrity 校验，Storage 不因减少 IPC
或 SQL 往返而接管业务决定。普通 FTS/分页合同保持不变。

#### 2.3.1 共享表

| 表                 | 保存内容与关键约束                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `schema_identity`  | 单行 schema version、manifest fingerprint 和创建/升级时间；不保存业务对象                                  |
| `artifact_objects` | artifact identity、SHA-256、byte size、media type、规范化相对路径；`sha256 + byte_size` 与路径保持唯一一致 |
| `provenances`      | 公共 Provenance 的七个普通字段；不保存凭据、绝对路径、原始响应或异常正文                                   |

只有持久化业务合同明确拥有的稳定失败才进入对应关系行，例如失败的 Discovery source result；不建立能够与业务对象脱离的通用 failure blob，也不为普通补全、Network、Parser 或 LLM 失败建立 current failure 表。

#### 2.3.2 DiscoveryRun

外部发现使用以下表组：

| 表组                                                    | 保存内容与关键约束                                                                                                                                                                                                                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discovery_runs`                                        | run ID、`topic`/`citation` kind、status 和开始时间；创建即 `RUNNING`，终态后不可修改                                                                                                                                                                                          |
| `topic_discovery_inputs`                                | 每个 topic run 唯一的 query、year_from、year_to 普通列                                                                                                                                                                                                                        |
| `citation_discovery_inputs`、`citation_discovery_seeds` | 每个 citation run 唯一的方向、max_depth、result_limit（NULL 为不限，[ADR 0064](../decisions/0064-citation-expansion-bounded-by-depth.md)），以及按 ordinal 保存的具体 seed LiteratureId                                                                                       |
| `discovery_run_providers`                               | run 内 Provider ordinal、稳定名称、所属 Run 的 kind 和整个 Run 的 scan_limit；同一 Provider 每 run 唯一；scan_limit 只在 citation Run 上可为 NULL（不限），由 `CHECK(kind='citation' OR scan_limit IS NOT NULL)` 与到 `discovery_runs(discovery_run_id, kind)` 的复合外键保证 |
| `discovery_source_results`                              | 每个 run/provider 唯一的 `EXHAUSTED`、`SCAN_LIMIT_REACHED` 或 `FAILED`，以及仅失败时存在的稳定脱敏 failure                                                                                                                                                                    |
| `discovery_results`                                     | `(discovery_run_id, meta_literature_id)` 唯一的已接纳结果                                                                                                                                                                                                                     |
| `topic_discovery_causes`                                | 结果与实际 `MetadataObservation` 的类型化来源关联                                                                                                                                                                                                                             |
| `citation_discovery_causes`                             | 结果与本次发现时实际 source/target Literature、正 depth 的历史原因；不以 ReferenceId 为长期外键                                                                                                                                                                               |

`DiscoveryRun` 不保存 `finished_at`、`CREATED` 或 `NO_TARGET`。零结果可以 `COMPLETED`；用户提前停止或恢复时发现遗留 `RUNNING` 后转为 `INTERRUPTED`。中断时已经完成的 source result 和已接纳 result/cause 保留，未完成 Provider 不生成 source result。Topic cause 指向长期不可变 observation；citation cause 是不可变运行历史，即使以后当前 Reference 因失去全部 support 被删除也继续存在，但它本身不是 ReferenceSupport。

当前产品不建立 Collection、membership、membership cause 或 Collection selector 表。Provider cursor、请求/响应、搜索候选、相关度、原始扫描/接纳/拒绝计数、分页现场、完整 DiscoveryPath 和未接纳结果不进入上述表。一个本地只读查询也不创建 discovery row。

#### 2.3.3 Literature、MetadataObservation 与引用

主体和当前统一元数据使用：

| 表组                                                                     | 保存内容与关键约束                                                                                                                                                         |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta_literatures`                                                       | MetaLiteratureId 和必须指向自身成员的 representative LiteratureId；不保存成员列表或状态                                                                                    |
| `literatures`                                                            | LiteratureId、唯一 meta_literature_id 归属和 version_role                                                                                                                  |
| `literature_metadata`                                                    | 每个 Literature 唯一当前行、metadata revision/hash 及 title、abstract、publication date/year、document type、language、venue、publisher、volume、issue、pages 等普通标量列 |
| `literature_metadata_authors`、`literature_metadata_author_affiliations` | 当前作者与单位按 ordinal 关系化保存                                                                                                                                        |
| `literature_metadata_identifiers`、`literature_metadata_keywords`        | 当前标识符与 LLM 最终关键词；自然键去重并保持 ordinal                                                                                                                      |

来源 observations 完整长期保存，但使用同样的关系化映射。`provenances` 对 Provider observation 保存 `metadata-provider` 来源字段；旧书目文件入口保存 `user/bibliographic-import` 及空 source record/input/parameters hash；有来源库编号的入库批次保存 `user/import`、规范化的来源库/记录定位与记录内容 hash。原始书目文件字节不进入 Catalog；通用外部对应与会话见[导入会话与外部编号对应](#9-导入会话与外部编号对应)：

| 表组                                                                                  | 保存内容与关键约束                                                                                                                             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `metadata_observations`                                                               | ObservationId、provenance FK、version_role、可选 reference/cited-by counts 和 observation metadata 的标量列；Provider 与用户导入共用，行不可变 |
| `metadata_observation_authors`、`metadata_observation_author_affiliations`            | 来源作者和单位的有序结构                                                                                                                       |
| `metadata_observation_identifiers`、`metadata_observation_keywords`                   | observation 内 LiteratureMetadata 的标识符与关键词字段                                                                                         |
| `metadata_observation_declared_keywords`、`metadata_observation_reference_texts`      | Provider 声明关键词与原始参考文献文本，按 ordinal 独立保存；书目导入不以这些表复制 `metadata.keywords`                                         |
| `metadata_observation_asset_hints`                                                    | 每个 AssetHint 的 URL、kind、media/asset/version role、access status 和 license 普通列；没有线索的导入 observation 不生成子行                  |
| `metadata_observation_version_links`、`metadata_observation_version_link_identifiers` | Provider 明确版本连接中每个 ProviderLiteratureKey 的可选 record_id 与稳定 identifiers；至少一种定位                                            |
| `literature_metadata_observations`                                                    | Observation 到具体 Literature 的接纳归属；每个 observation 最多归属一个 Literature，一个 Literature 可以有多个 observation                     |

全部 identifier 子表都保存 Model 已形成的 canonical `(namespace, value)`：DOI 是小写裸值，arXiv 是不带 revision 的基础 ID，PMID/PMCID 及其它已支持 namespace 使用各自官方形式。一个父对象内以 canonical pair 去重并用 ordinal 保持首次顺序；跨 Literature 的查找使用普通索引，但 Storage 不用全局唯一约束替代 Literature 的命中、冲突和身份整理决定。OpenAlex Work ID、Web of Science UID、Semantic Scholar Paper ID、Scopus EID 等 Provider record identity 只能出现在 `provenances.source_record_id` 或相应 key/endpoint 的 `record_id` 列，不能复制到 identifier 子表或建立混用索引。

供应商结构化引用与权威引用使用：

| 表组                                                                    | 保存内容与关键约束                                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `provider_relation_observations`                                        | ObservationId 与 provenance；一行一条有向边，不保存扩展状态                                      |
| `provider_relation_endpoints`、`provider_relation_endpoint_identifiers` | 每条边固定 `citing`/`cited` 两个端点的 record_id 与 identifiers                                  |
| `literature_references`                                                 | ReferenceId、source LiteratureId、target LiteratureId；source != target，source/target pair 唯一 |
| `provider_relation_reference_supports`                                  | Reference 到 ProviderRelationObservation 的 support                                              |
| `metadata_reference_text_supports`                                      | Reference 到 `(metadata_observation_id, reference_index)` 的 support                             |
| `content_reference_text_supports`                                       | Reference 到 `(literature_content_sha256, reference_index)` 的 support                           |

每条 Reference 至少有一项有效 support；support 不复制原文、evidence、目标 metadata 或 provenance。临时 `ReferenceLookup`、供应商目标 ID 占位和未解析 Reference 不建表。权威引用默认使用 FK `RESTRICT`：在未来明确设计文献删除语义之前，不通过级联悄悄删除有效 Reference 或 support。

MetaLiterature 成员关系只由 `literatures.meta_literature_id` 保存；不建立成员关联表、Meta 状态、`LiteratureRelationObservation` 或 `LiteratureRelation`。Meta “已有一个可用版本”通过成员 current facts 查询推导。

#### 2.3.4 Asset、原始解析与校订稿

Asset 保存 hash/大小/媒体类型与规范相对引用。raw_parses 按资产/profile 保存原始解析版本，raw_parse_current 是明确的当前指针。proofread_versions 保存校订版本，manual decisions 不被自动覆盖。complete 校订稿显式发布 DocumentVersion v2；原始解析不直接成为默认全文。内容均在 FileStore，SQLite 不保存大型 BLOB。

**初稿的存储。** 按 [ADR 0060](../decisions/0060-two-level-full-text.md) 与[文档与证据 8.2、8.3](04-document-evidence.md#83-初稿的结构与核对依据)，初稿是 DocumentVersion 的一级。schema 17 这样保存它：

- **版本行。** 初稿与校订稿放在同一张 `document_versions` 表里，不另建表。现有的默认关系、资源闭包表以及加工结果、提取回执、身份核验对文档版本的外键因此直接覆盖初稿。表要重建：
  - `schema_version` 取 2 或 3；
  - `proofread_id`、`proofread_content_sha256` 改为可空，只在 2 时必填；
  - 新增可空列 `raw_parse_id`、`raw_parse_result_sha256`、`page_layer_sha256`、`draft_method_sha256`，以及初稿内容的 artifact 四列（路径、SHA-256、字节数、媒体类型），只在 3 时必填；
  - CHECK 保证两组列按 `schema_version` 恰好一组非空；`raw_parse_id` 外键指向 `raw_parses`，初稿内容外键指向 `artifact_objects`，都是 `ON DELETE RESTRICT`；
  - 依赖这张表的视图与触发器（文献状态投影、检索来源水位等）随表一起替换，覆盖范围不变。
- **当前初稿。** `draft_current(part_asset_id PK, part_sha256, document_version_id, revision)` 记录每个部分的当前初稿，形式同 `proofread_current`，按 CAS 更新。默认文本按[文档与证据 8.5](04-document-evidence.md#85-默认文本内容版本与证据)由它和校订稿共同求出。默认文本是初稿时，`archive_current_parts` 视图给出的内容版本输入为 `json_object('text_level','draft','document_version_id',…)`（字段名与顺序固定）；是校订稿时，输入仍是原来的 `{"document_version_id":…,"structure_annotation_id":…}`，逐字节不变。默认关系不由触发器推断：切换当前原始解析、登记或复用初稿、发布校订稿，三个写入口在各自的事务里调用同一个重求函数（优先完整的当前校订稿，其次当前初稿，都没有则删除默认关系）。
- **版本事实。** `draft_version_facts(document_version_id PK, differs_segments, differences, image_only_pages)`，在登记初稿版本的同一事务写入，之后不改。三个数都能从初稿内容重算；保存它们是为了文献库筛选与排序不读文件（[有意保存与有意推导](#236-有意保存与有意推导)）。
- **文件。** 初稿内容（含差异记录）、Markdown 与结构都是 create-if-absent 的不可变文件。新分类目录为 `parsed/draft/content` 与 `parsed/draft/markdown`；结构沿用 `parsed/structure`，图片沿用原始解析的资源对象，不复制。catalog 只存引用、hash、字节数与上面的计数。
- **对原始解析的保护。** 初稿行对 `raw_parse_id` 的外键就是保护，不另建 pin 表，也不往 `raw_parse_pins` 写行（该表仍只记校订稿）。原始解析退役（`retire`）的“仍在使用”判断增加一条：有文档版本引用它时返回 `raw-parse-in-use`，不能靠外键错误报出。
- **迁移。** 16 → 17 是显式离线迁移，规则同[第 8 节](#8-设备认证存储已停用保留结构)：精确输入布局与完整检查、拒绝运行中的任务和建档、事务内 DDL 与身份替换、全部旧表行数不变。现有校订稿行逐列不变，迁移不产生任何内容版本事件，不形成初稿。初稿只在迁移之后由解析或补形成操作（文档与证据 8.11）产生。

#### 2.3.5 自动 PDF 获取耗尽

Catalog 只为会改变未来自动目标选择的稳定缺失保存一张最小关系表：

| 表                                      | 保存内容与关键约束                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `automatic_pdf_acquisition_exhaustions` | `literature_id` 同时是主键和指向 `literatures` 的外键；只表示该具体 Literature 已正常耗尽当前自动 PDF 获取路径 |

该表没有 reason、Provider、candidate、configuration hash、created/updated time、attempt count 或 status。它不改变 LiteratureStatus；read model 只通过该行投影 `needs_manual_pdf = true`。只有 Acquisition 已正常遍历全部当前自动路径时才能插入，提交成功后才允许返回 `NoPrimaryPdf`。接纳任意新 MetadataObservation、自动或手动主 PDF 成功，或用户明确重试时删除。用户中断、Network/API/权限/配置错误、Storage 错误、Parser/LLM 失败和无法判断不能插入。

#### 2.3.6 有意保存与有意推导

数据库可以用空间换取高成本、稳定且可核对的读取结果：metadata/content hash、FTS 和自动 PDF 获取耗尽事实可以保存。以下低成本值不作为独立事实保存：

- LiteratureStatus 与 MetaLiterature “至少一个可用版本”；
- 当前主 PDF pointer；
- artifact reference count；
- Discovery result count 等简单聚合；
- observation 内容 hash `observation_sha256`。

这些值通过唯一关系、TypeScript 读取规则或查询聚合推导。为了性能物化的，只能是可重建投影并保持一个权威来源，不能新增可独立修改的状态；当前的物化见下文的文献库性能路径。

`LiteratureSearchItem`、`LibrarySearchPage`、`LiteratureAssetView`、`LiteratureDetail`、`LiteratureReferencePage` 和 `ReferenceDetail` 都在查询时由上述权威行、唯一关系、聚合值和稳定 artifact 引用临时组装。Catalog 不建立 search item、page、detail、asset view、missing step、引用数量、关系读取 DTO 或其它完整读取 DTO 投影表；这些对象没有独立 ID、provenance、revision 或写入操作。`LiteratureDetail` 必须在同一个 read-only SQLite snapshot 中读取 Literature/MetaLiterature、metadata binding、observations、资产关系、当前原始解析/校订稿/建档状态、其它版本与 Reference 数量，再使用已经提交的不可变 artifact 引用读取需要的结构化内容，不能把不同时间点的 current facts 拼成一个结果。

文献库性能路径：`literature_intake` 仅物化最早关联观测时间这一可重建的排序键，事务触发器维护，UTC 规范化与未物化时的 `min(julianday(observed_at))` 一致，无观测为 null；不产生独立业务身份或人工编辑入口。六态、missing_step、材料档（`material_level`：`none` / `original` / `text` / `proofread`，见[文献与材料 8.3](03-literature-materials.md#83-文献状态)）与“是否在文献库里”存在 `library_literature_states` 与 `library_collected`，有按状态、缺失步骤、材料档（`library_literature_states_material`）与加入文献库顺序的索引；六态、missing_step 与材料档仍由同一个 archiveStates/deriveCurrentState 推导（主 PDF 需可见且为 PDF，撤回主 PDF 退回 `none`）。移出文献库删除 `library_collected` 与 `library_collection_times` 的行，计数由 `library_collected` 的删除触发器记下、在同一事务里改正。`reading_history` 上把文献加入文献库的触发器仍在（去掉它是一次迁移）：本代码的 `reading-open` 在同一事务里删去它给文献池里的文献加上的行；其他写入者写入的打开记录照旧加入。本代码的写入在事实事务提交前重算当次触及的文献；其他写入者（旧版本进程、直接 SQL）留下的 `library_state_changes` 与补充触发器（含 `document_defaults`、`intake_withdrawn_objects` 与 `literature_assets` 的纯内建函数触发器）记下的文献进入 `library_state_dirty`，由后台按批改正，每批的大小与让行同 [4.4](#44-只加的结构变化不停服) 的回填。读取遇到尚未回填、已过期或待改正的文献，在同一快照里按篇推算，结果与存储一致。标签上限或建档方式改变时开启新一代后台重算，期间计数与列表带 `status_updating`。进程内不再保存整库状态。

计数器：全部文献与文献库两个范围（`scope` 为 `all`、`collected`）的总数各存一行在 `library_count_totals`，列为版本数、有主 PDF 的版本数、PDF 无法自动获取的版本数、六种状态各自的版本数、论文数、已取得全文与已试完的论文数，以及交叉计数的三档材料数（`level_original`、`level_text`、`level_proofread`，分别计至少达到该档的版本数）。每篇论文（MetaLiterature）对每个范围的贡献存在 `library_count_contributions`，在减去之前一直保留，论文删除后也一样。论文的计数输入变化时，触发器把它的 ID 记进 `library_count_dirty`；本代码的写入在同一事务里减去旧贡献、加上新贡献，其他写入者留下的由后台按批改正。`library_count_progress` 记首次回填的游标与是否完成，完成前计数带 `counts_backfill_pending`；回填未完成或仍有待改正的论文时，读取不用计数器，从同一快照精确计算。文献池的各数是两个范围之差，不另存。读取规则见[查询技术篇 2.1.8](06-retrieval-context.md#218-文献库计数与全文取得情况)。

写入路径上的三个索引：FTS 内容表 `literature_search_fts_content` 的 `c0`（即 `literature_id`，`literature_search_fts_content_owner`），以及 `topic_discovery_causes`、`citation_discovery_causes` 各自按 `actual_literature_id` 的索引。写入一篇时按文献找旧的 FTS 条目、读旧正文、删旧条目与查发现原因都走索引，耗时不随总篇数增长；任何写入者（包括旧版本）写这些表时 SQLite 都会维护这些索引，不需要映射表或回填。

状态输入触发器在原事务中推进 revision，并按文献 ID 更新变化表的最近 revision；删除保留无外键 tombstone，供不同只读连接各自按水位消费，不在读取时删掉提示。资产和任务的反向关联有专用索引，单个触发器最多定位 32 篇；找不到归属或超过此数时推进 full_revision，补充触发器仍把受影响的文献逐篇记入 `library_state_dirty`。原始解析版本/当前指针可能经 pin 影响其它校订稿，保守全量失效；身份行更新也全量失效。完整表集合及映射由 schema.ts 维护，写入不扫描全库。

已有 catalog 的转换必须显式执行，不在启动时自动迁移。

`LiteratureReferencePage` 在同一 snapshot 中读取指定端点的权威 Reference、相关 Literature current facts 和每条边的 support count；`ReferenceDetail` 在同一 snapshot 中读取 Reference 两端和全部当前 support。正向和反向列表都查询 `literature_references`，不能物化 cited-by 副本。关系页面的固定排序、total 和 cursor 位置必须来自同一读取视图；后续页面可以看到后续提交的 current facts，但单页内部不能混合提交前后状态。

#### 2.3.7 不持久化的核心查询投影与临时现场

以下约束针对核心文献事实和同步 completion 临时现场；[已有执行持久化](#238-已有执行持久化) 中明确拥有的 durable execution 合同是独立持久化边界：

- Network permit、等待队列、冷却、窗口计数、`Retry-After`、`next_allowed_at` 和 `blocked_until`；
- Provider/LLM/MinerU 凭据、凭据字段状态、readiness、`config test` 结果/时间和服务健康状态；secret 只由 Configuration 管理在唯一用户级凭据文件中，不属于逻辑文献数据库；
- HTTP/浏览器现场、Provider cursor、request/response 和 vendor SDK object；
- 搜索候选、相关度、原始扫描/接纳/拒绝计数、分页中间状态和未接纳结果；
- 自动 route 内部 `PdfCandidate`、临时 candidate key/tried set；它们不同于 [已有执行持久化](#238-已有执行持久化) 的 transfer candidate、attempt 和发布回执；
- Parser 外部 task、调试 PDF、middle/model 输出、未引用资源与未接纳结果；中性区块、原始 v2 和资源闭包由 RawParse 保存；
- LLM prompt/request/response、第一阶段 metadata proposal、第二阶段 Markdown 草稿、临时 `ReferenceLookup` 和两次调用的独立 provenance；
- 同步 completion 的 BatchRequest/selector、目标和内存 Report；显式 durable Job 持有自己的 selector、targets、attempts 与结果事件，不能套用此禁令；
- LibraryQuery/LibrarySearchRequest/LiteratureReferenceRequest 的调用现场、cursor、SearchItem/SearchPage、LiteratureAssetView、LiteratureDetail、LiteratureReferenceItem/Page 和 ReferenceDetail 查询投影；
- 每个中间请求的任意调试副本；有效文档与结果依赖不是可随意清除的缓存；
- 用户本地 PDF 的绝对路径和原文件；
- SQLite 大型 BLOB、原始书目导入文件字节、来源工具的完整私有对象和导出文件；通用外部编号、入库批次及其工作状态按各自合同保存。

其中需要向用户呈现的稳定脱敏 failure 进入本次 Report；日志可以旁路输出安全诊断，但不能替代 Report。failure 不建立 Catalog current-failure 投影，不能恢复外部现场或决定 Literature 状态。自动 PDF 获取耗尽不保存失败内容，它只是影响下次自动选择的当前事实。

#### 2.3.8 已有执行持久化

Catalog 只有 schema.ts 一份结构。execution/runtime 指纹标识其内部子集，不是可独立迁移的数据库版本。

| 表组                                              | 实际用途和写入 owner                                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `execution_candidates`、`execution_receipts`      | Intake/发布流程保存 transfer candidate、intent 与提交结果；回执用于关联实际发布，不由日志推断 |
| `execution_jobs`、`execution_targets`             | Application Jobs 保存明确请求、selector、幂等键、冻结目标与阶段                               |
| `execution_policy_snapshots`、`execution_budgets` | Job 的执行政策、预算上限与实际核销                                                            |
| `execution_attempts`、`execution_events`          | 有限执行记录、稳定失败与按 job 排序的事件                                                     |
| `execution_interventions`、`execution_leases`     | 已有人工介入记录、boot/control 绑定与运行租约                                                 |
| `execution_schema_migrations`                     | 显式迁移动作的版本与 fingerprint 回执                                                         |

这些表不能决定 PDF、元数据或知识内容是否有效。Job completed 不能替代 Asset/关系的实际提交，failed Job 也不能撤销其此前成功接纳的文献。JSON 列保留封闭运行合同并由边界解析；未知 schema、非法枚举、无界 payload 不得借此写入。

同步 DatabaseCompletion 与 durable Jobs 是两条已有入口。同步重跑重新展开选择器；新 Job 的 selector JSON 保存 `schema_version: 2` 的冻结 MetaLiterature 目标及有序版本候选，`execution_targets` 为每个操作目标保存一条可领取记录，既有 `schema_version: 1` 单篇记录仍可读取并执行。相同幂等键和请求的重复创建复用已存快照，不因后来的库内变化重新选择目标；v2 快照有 4 MiB 的有界 JSON 上限，旧 selector-only 记录继续使用 64 KiB 上限，catalog schema 未变。Job 按其持久化合同读取目标、预算和恢复状态；候选列表不成为文献事实或同步 Report。不能从“存在 Job 表”推导客户端断开后有常驻 daemon 自动继续，进程存续仍由应用入口决定。

### 2.4 文件责任

文件存储保存：

- 通过基本检查的当前主 PDF，包括自动获取字节和手动文件的内部副本；
- 补充资产，以及附件文件（[文献与材料 5.6](03-literature-materials.md#56-附件)）；
- 每个输入 Asset 的原始解析 Markdown 与实际引用资源；
- 校订区块、结构注释和算子结果的规范序列化；
- 从同一已验收 metadata/content 确定性渲染的规范 Markdown。

文件使用内容寻址和 create-if-absent 发布。已接受对象不得原地覆盖；相同目标存在相同字节时复用，存在不同字节时保留冲突证据并拒绝发布。

同一个逻辑文献库使用一个配置的 `artifact_root`；搜索、任务和文献不会各自创建资产根。
新发布文件按职责分类，类别内按 SHA-256 前两位分桶，完整 hash 保留为文件名。路径生成由
`storage/artifact-layout.ts` 统一负责，业务 owner 传入产物用途与已确认的媒体类型：

```text
artifacts/
  originals/pdf/<hh>/<sha256>.pdf
  originals/attachments/<hh>/<sha256>.<ext>   # PDF 以外的附件文件
  parsed/markdown/<hh>/<sha256>.md
  parsed/structure/<hh>/<sha256>.json
  parsed/images/<hh>/<sha256>.jpg        # 或 png、webp、svg 等实际图片类型
  parsed/resources/<hh>/<sha256>.<ext>   # 已支持的非图片 parser 资源
  knowledge/results/<hh>/<sha256>.json # 不可变算子结果
  knowledge/syntheses/<hh>/<sha256>.json
  .staging/                            # 未完成写入
  .candidates/<sha256>.bin              # 持久下载候选，尚非正式 PDF 路径
```

目录按写入需要创建。扩展名按已接纳的 `media_type` 选择；未知资源类型继续使用 `.bin`，
不从供应商文件名猜测类型。Parser Markdown 内的相对资源引用与内容 hash 保持原样，读取
通过 catalog 的资源映射解析；物理分类目录不是可直接复制发布的文献导出包。

数据库中的既有规范相对路径优先于新命名规则：已登记的同内容文件继续复用原位置，
旧 `objects/*.pdf`、`objects/*.bin` 及既有回执仍可读取、恢复和重放。路径变化不修改
文献 ID、artifact ID、字节 hash、证据定位或 catalog schema，也不在启动时搬动旧文件。
已经生成的新路径需要本版本或之后的 reader；旧版本程序不保证支持新的 PDF intent 路径。
恢复/回收同时识别新分类目录与既有对象目录，继续按精确引用、实际所有权和依赖保护执行，
目录分类不授权回收已接纳材料或下载候选。

Storage 不根据文件内容自行决定它是否属于某篇文献。消费模块先形成经过规则确认的发布请求，Storage 再执行物理保存。

**附件文件。** 附件只是 `literature_attachments` 对已有资产的引用。PDF 附件与主 PDF 同在 `originals/pdf`，设为主 PDF 只换关系，不移动文件。其余附件文件放在新分类 `originals/attachments`（`artifact-layout.ts` 增加这一类），扩展名按已接纳的 `media_type` 选择，未知类型为 `.bin`，不从文件名猜。同样的字节只存一份：`assets` 的 `(sha256, size_bytes)` 唯一，第一次登记的媒体类型与位置之后照旧复用。附件文件与其他已接纳资产一样受对账与回收保护：`literature_attachments` 对 `assets` 的外键是 `RESTRICT`，移除附件只写 `removed_at`，不使字节成为无引用对象。

**备份范围。** 附件、链接与笔记的行都在 catalog 里，随 catalog 的一致性备份保存；附件文件与主 PDF 一样在 ArtifactStore，随资产目录一起保全（catalog 备份不含资产字节，见[初始化与恢复](../../guides/upgrade.md)）。

Catalog、ArtifactStore、写锁和面向用户的输出属于普通本地数据，不以 Unix owner、mode 或 sticky bit 作为准入条件。已有目录或文件只要当前进程能实际访问即可；组可写或全局可写祖先、Catalog、资产对象和输出目标不会仅因权限位被拒绝。新建目录和文件可以使用 `0700`、`0600` 作为保守默认值，但再次打开时不要求保持这些权限。Storage 仍以 descriptor-relative、nofollow、对象类型、单硬链接、inode 身份、hash、size 和原子发布检查防止路径逃逸、对象错配与半成品。凭据文件不属于 Storage，继续由 Configuration 的独立 secret 权限合同管理。

Storage 还实现 Literature 拥有的 artifact read Port。输入只接受已经从查询投影取得的 `Asset`、`ParserArtifactRef` 或 `ArtifactRef`；实现必须在配置的 ArtifactStore 根下解析规范路径或内容地址，拒绝绝对路径、父目录跳转、符号链接逃逸和非普通文件，并在返回 context-managed 只读 binary stream 前复核 byte size、SHA-256 与 Catalog 中的 media type。读取不改变访问时间以外的文件系统实现细节，不建立数据库事实，也不把解析后的绝对路径返回调用方。

导出到用户选择的文件不把目标纳入 ArtifactStore。Entry 使用 verified reader，在目标同目录完成 owner-only staging、flush、`fsync`、size/hash 复核和原子发布；目标存在时默认拒绝，明确覆盖也只能原子替换。失败清理 staging 并保持已有目标不变；用户目标路径、导出副本和导出成功标记都不进入 Catalog、ArtifactStore、provenance 或 Report。

用户手动提供的原文件从不成为 ArtifactStore 对象。Acquisition 复制到 owner-only staging 后，Storage 只接收内部副本及其 hash；输入绝对路径不进入文件名、相对路径、provenance、Catalog、对账或清理。后续内容无效清理只能删除内部对象。

来源 observation、统一元数据与原始 PDF 优先长期保存。原始解析、校订稿、结构和算子结果按引用关系保护，不能因为可重建而丢失有效证据。

原始解析有不可变版本和按资产/profile 的当前指针。换当前指针不覆盖旧字节；旧版本仍被校订稿引用时禁止回收。

### 2.5 SQLite 连接策略

所有连接统一启用：

- `PRAGMA foreign_keys = ON`；
- WAL journal mode；
- 权威写入使用 `synchronous = FULL`；
- 有界 `busy_timeout`；
- UTC 时间；
- 对已经明确采用 canonical artifact serialization 的内容执行确定性序列化；不因此启用通用 SQLite JSON fallback；
- 查询和导出使用 read-only/query-only snapshot；一次 SearchPage、LiteratureDetail、LiteratureReferencePage 或 ReferenceDetail 的全部 current facts 来自同一 snapshot；
- 一个事务只覆盖一次明确业务提交。

网络、浏览器、parser、LLM 和文件 staging 都发生在 SQLite 事务外。

**SQLite 临时与排序溢出文件**：

- 生产库进程（Web 工作台库进程、CLI 与 MCP 库进程）启动组装时，在 Node 主线程设置进程级 `process.env.SQLITE_TMPDIR = <库目录>/tmp`（调用 C `setenv`，工作线程里的 SQLite C 代码可见）；目录不存在时以权限 `0700` 创建。如果使用者已在外部环境中设置 `SQLITE_TMPDIR`，则保持原值不覆盖。门户进程不执行文献库查询，不设置 `SQLITE_TMPDIR`。
- 因此，库进程内全部启用 `PRAGMA temp_store = FILE` 的 SQLite 连接（含主 catalog 查询的排序/聚合溢出，以及查重扫描等一次性临时 SQLite 分区的 `GROUP BY`、`CREATE INDEX` 溢出 `etilqs_*` 文件）统一落在 `<库目录>/tmp`（或使用者显式指定的 `SQLITE_TMPDIR`），随文献库容量规划一起管理，不落入 `/var/tmp`。
- 查重扫描的一次性临时分区文件同样在 `<库目录>/tmp` 下创建并在打开后立即 `unlink`，崩溃或中止后无残留；在单条同步 `CREATE INDEX` 或 `GROUP BY` 语句执行期间取消扫描时，worker 需等待该条语句执行完毕才会退出（千万篇规模下可能延后几十秒才转为“已取消”），但不会泄漏句柄或磁盘空间。

**读请求分道**：读请求分为短请求与长请求两道，短请求由主 SQLite worker 执行，长请求由按需懒启动的只读 SQLite worker 池并发执行（上限按 CPU 核数 `max(2, min(4, floor(核数 / 2)))`，不另设配置项），长请求不排在短请求前面。每个读请求属于哪一道、短请求的上限（排队加执行合计 5 s），只由 `apps/server/src/storage/sqlite/read-lanes.ts` 的分类表规定；只读 worker 拒绝表里没有的请求。短请求超过上限时记录 `sqlite-short-read-slow`，按缺陷处理，规模性能检查把它当作失败。长请求能分段的按段执行，每段一个读事务，段之间释放快照（任务详情首读每段最多 1,000 条事件，普通计数每段 512 篇）。承诺同一快照的长请求（流式导出、显式校验）在长请求道上持有一个读事务直到结束，结束后 WAL 照常收缩。服务进程每 10 s 检查 WAL，空闲 15 s 后做 PASSIVE checkpoint，帧已全部写回且 WAL 未再变化时以零等待做 TRUNCATE，不挡其他进程的写入。这项检查在自己的 SQLite worker 上执行，不排在索引 worker 上的显式校验或任何长读之后；上一次检查没结束时跳过这一次。

## 3. 事务、发布、并发与恢复

### 3.1 整体事务

以下逻辑更新分别需要在一个 SQLite 事务中整体成功：

1. DiscoveryRun 创建时的 run、类型化输入、Provider 顺序与各自在整个 Run 内的 scan_limit；
2. 已完成中性转换的 `ProviderRelationObservation` 按最多 256 条的冻结批次发布；每条仍是独立、
   幂等的不可变来源事实，一个批次在同一短事务内整体成功或回滚，先前已提交批次不被后续
   失败撤销；
3. 新的不可变 metadata observation、到 Literature 的归属、身份结果、当前统一初始元数据替换、DiscoveryResult 与直接 cause，以及对应 Literature 自动 PDF 获取耗尽事实的清除；既有 observation 不更新，旧统一元数据不插入历史；
4. 单个 Discovery source result 或最终 run status；完成后输入和已确认结果不可修改，且不写入过程 counts；
5. 来源和目标 Literature 都已接纳后的权威 Reference 与第一项 ReferenceSupport 整体幂等发布，以及既有 Reference 的后续 support 幂等追加；
6. Acquisition 正常遍历全部当前自动路径后，为具体 Literature 幂等建立自动获取耗尽事实；提交成功后才能返回 `NoPrimaryPdf`，临时或系统失败不能调用该 publication；
7. 导入记录的不可变用户 MetadataObservation、身份接纳、当前统一初始元数据更新、自动 PDF 获取耗尽事实清除及入库批次成员；新会话逐条结果/外部对应在随后短事务检查点保存，稳定 observation ID 支持中途崩溃重放。旧书目文件入口沿用完全重复 user/bibliographic-import 的语义复用；`READY` 时不拆开替换当前 metadata/content。原始导入字节留在 FileStore，不作为 SQLite BLOB；
8. 自动或手动主 Asset 文件事实、唯一 `primary-pdf` LiteratureAsset 关系与已有自动获取耗尽事实清除；手动输入绝对路径不进入行；
9. 用户明确重试自动 PDF 获取前，删除对应 Literature 的自动获取耗尽事实；
10. 新 RawParse 的不可变版本登记与对应资产/profile 当前指针切换；
11. 元数据字段裁决与 revision/hash、描述版本事件在同一事务发布；人工锁定不能被自动覆盖；
12. 原实现的 `NoUsableContent` 清理事务不再是目标授权条件。分析不适用或失败不能单独撤销已接纳资产；独立 owner 的资产失效/删除决定须说明精确目标、依据与引用处理，再由 Storage 执行。用户原文件始终不由该事务处理；
13. 身份合并或版本整理涉及的 observation 归属、DiscoveryResult/cause、自动获取耗尽归属和引用关系转移；
14. 在 Reference 默认 FK `RESTRICT` 边界内，已经由 Literature 明确形成的删除或整理决定所涉及的全部关系变化。

事务适配器只能持久化调用方传入的已确认 Model 决定，不能在 SQL 分支中形成新业务规则。内容接纳前重新检查预期 Literature、初始 metadata revision/hash 和当前主资产 ID/hash；其它提交复检各自预期输入，拒绝 stale 结果。

### 3.2 不可变文件发布

SQLite 与文件系统没有跨介质事务，因此统一采用：

1. 在 owner-only 临时目录写入产物；
2. flush、`fsync` 并验证大小、格式和 SHA-256；
3. 使用 create-if-absent 发布到内容寻址相对路径；
4. 目标已存在时验证字节完全一致；
5. `fsync` 目标目录；
6. 开启短 SQLite 写事务并复检输入 ID/hash；
7. 建立文件关系；主 PDF 唯一，原始解析按资产/profile 管理当前指针，校订文档使用独立默认版本 CAS；
8. 更新读取 view 与 FTS 后提交。

SQLite commit 前崩溃最多留下无引用孤儿，不能产生指向缺失文件的有效数据库关系。

任何文件回收须先核查所有保留引用，并与读取/写入准入协调。失败不能撤销新当前关系或删除共享字节。

### 3.3 写入准入与并发

一个主机、一个 canonical catalog path 对应一个核心写锁（写许可）：catalog 同目录 `.sciretriever-locks/catalog-<路径的 sha256>.lock` 上的 OS advisory flock，进程退出或崩溃时由操作系统释放。发现、数据库补全、手动 PDF、书目导入、身份整理、删除、文件对账、结构增补与后台回填，在形成实际写入前都取得同一个许可。查询和只读导出使用已提交 snapshot，不取写许可。

写许可跨进程排队（实现在 `storage/write-admission.ts`）：

- **排队目录**：同目录的 `catalog-<hash>.queue/`。每个等待者在里面登记一张票据，文件名带到达顺序、种类（前台写入或后台回填）、PID、进程启动时刻与截止时刻；登记本身由目录上的 flock 串行，后到的不会排到先到的前面。持有者因此能看到其他进程的等待者。
- **顺序**：同一种类按到达顺序（FIFO）交接。前台写入与回填都在等时，按回填保底的份额决定轮到哪一种（[4.4](#44-只加的结构变化不停服)）。
- **同一进程**：进程内的前台写入先在本进程里按 FIFO 候补，轮到本地队首才登记共享票据。
- **截止**：等待从登记共享票据时起算，进程内候补的时间不计入；服务、CLI 与结构增补命令都是 10 s。到截止仍未取得时返回 `write-admission-conflict`，不无限等待。HTTP、CLI 与 MCP 的写入请求都在这个截止之内等待，不因一时冲突立即失败；另一进程持续写入时，一次写入取得许可的目标见[查询技术篇 2.4](06-retrieval-context.md#24-规模与目标耗时)。
- **快速路径**：前台写入在本进程里独自等待、共享队列里也没有票据时，直接试取 flock，不登记；取得后在锁内复核队列目录、票据与本地候补，有竞争就放锁，改为登记排队。
- **失效票据**：票据的 PID 已不存在、进程启动时刻不符或已过截止时刻时，下一个读队列的进程删除它；全部进程停止后，队列目录可以删除。
- **旧版本**：只用 flock、不登记票据的旧版本与新版本共存时，数据仍然互斥，只是旧版本不参与排队，等待退化为争抢 flock。

批量写入不整段持有许可：入库按段取得与交还（[任务协调 3.1.2](02-task-coordination.md#312-引用发现)），回填按批（4.4）。SQLite 事务始终保持短小。索引 generation 锁等专用锁与写许可分开，不排队，冲突时由各自的调用方处理。

执行内部即使并行等待不同目标的外部调用，SQLite commit 仍通过一个进程内提交队列串行完成。

### 3.4 对账与崩溃恢复

对账必须在获得同一核心写锁后运行，并遵守：

- 只处理正式对象区中的无数据库引用对象；
- 不接触活动 staging；
- 缓存区不解释为数据库历史，并按独立预算回收；
- 不删除仍被其它关系引用的相同字节；
- 不把孤立文件、FTS 或执行记录当作文献状态依据；
- 发现缺失文件、hash 冲突或非法相对路径时保留证据并 fail closed。

进程崩溃后，持久化 DiscoveryRun 的遗留 `RUNNING` 收尾由 `entry` 解释；Storage 只提供 DiscoveryRun 和当前文献事实的事务一致读取与更新。同步数据库补全没有需恢复的持久化 BatchRun，重跑重新展开 selector；durable Jobs 则由 Application/Execution 解释自己的租约、attempt 和终态，不由查询入口恢复。

**遗留暂存文件的清理**：

- 清理的对象：`.staging/` 中的暂存文件，它没有登记在任何未结束的入库批次下，并且最后写入时间早于 1 小时。
- 入库的字节路由两次收到数据之间最长 60 秒（[产品接口 2.4.3](01-product-interface.md#243-传输请求时长与-content-type)），所以超过 1 小时没有写入的文件已经没有写者。
- 只由服务进程清理：启动时一次，之后每小时一次。CLI 与 stdio MCP 进程不清理。
- 每次清理记一条运行日志，写明删除的个数与字节数，不进 catalog。
- 清理不触及 `.candidates/` 中仍有记录的候选文件，也不触及正式对象区。

下一次运行和恢复以 Catalog 与 ArtifactStore 中已经完整提交的 current facts 为依据。临时 staging、外部 task、Parser/LLM 草稿和内存队列不是权威业务现场。已有 durable candidate/receipt、publication/reclamation 记录按各自合同恢复，不能由孤立文件推断接纳成功。

### 3.5 数据与生命周期

文件系统保存 PDF、原始解析、校订稿和其它大字节；SQLite/catalog 只保存规范相对引用、hash、relation、
provenance 和已确认的业务事实。FileStore 使用 bounded reader、no-follow、descriptor identity、fsync、
create-if-absent 和冲突证据。DB Worker 单独持有连接，只接受 typed command；repository 不在查询或写入
时形成身份、主资产或业务状态决定。

Candidate 的生命周期为：

```text
captured -> staged -> validated -> durable-ready -> accepted | rejected | failed
```

`durable-ready` 表示字节已经独立于页面和工作台保存；它不表示 PDF 已通过文章归属或已成为 Literature
主资产。Acquisition 完成字节门、文章/版本门和 receipt 后，才调用 Storage 发布已确认事实。文件发布
与数据库提交之间的进程退出必须可通过 hash、receipt 和现有事实对账；实现不能声称文件系统与 SQLite
具有一个跨系统原子事务。

v1 文献事实与 v2 job/attempt/event/candidate/receipt 运行事实使用显式 schema 边界。历史 v2 合成迁移门禁
保持；正式 operator 的整链入口见 §4.1.11。代理执行生产数据迁移、恢复、切换及双写仍需独立授权。

### 3.6 Candidate 与 receipt 的持久化

候选、下载回执、durable job/target/attempt/event 都位于统一 catalog。运行事实与文献事实有各自 owner，同一当前 schema 初始化；没有 upgrade-synthetic 或独立 execution 迁移入口。候选按固定 Asset/目标与执行身份接纳，原始字节先发布，再在短事务保存关系和回执。重开不伪造未完成 Agent/Browser 操作成功；恢复读取已提交结果并报告未完成工作。

## 4. 知识版本、依赖与回收

### 4.1 当前 schema 与显式转换

`storage/sqlite/schema.ts` 是唯一当前结构定义，内部标识 19 与精确指纹共同验证；16、17、18 的清单冻结保留，作为迁移的精确输入。启动不自动升级旧库。15 → 16（统一入库，`scripts/migrate-import-v16.mjs`）、16 → 17（两级文本，`scripts/migrate-draft-text-v17.mjs`）与 17 → 18（用户整理与入库登记，`scripts/migrate-user-organization-v18.mjs`：加入 `saved_filters`、`reading_mark_places`、`device_connections.kind`，并按新约束重建 `intake_batch_objects`）与 18 → 19（引用扩展上限可不填，`scripts/migrate-citation-limits-v19.mjs`：只重建 `citation_discovery_inputs` 与 `discovery_run_providers`，允许上限为 NULL，provider 行加入所属 Run 的 kind，已有数值原样保留）各有专用离线迁移：精确输入布局，拒绝运行中的任务与建档，事务内重建并核对完整布局、完整性、外键与全部旧表行数，失败时库保持原布局、可以重跑；16 → 17 原地重建 `document_versions`，校订稿行、内容版本与加工结果的过时状态不变，不形成初稿（补形成见[文档与证据 8.11](04-document-evidence.md#811-补形成初稿的维护操作)）。状态投影 12 → 13 的专用离线迁移增加失效提示及索引、替换触发器和身份，并核对完整布局、完整性、全部旧表行数及外键，不改文献资产或重建正文；已运行的任务须先停止。旧 11 → 12 建档转换仍固定到 12，再显式执行状态投影转换；历史布局只作为这些离线工具的精确输入，不被运行时接受。操作步骤归[初始化与恢复指南](../../guides/upgrade.md#状态投影-schema-13)。`initializeCatalogSchema` 仅创建空目标；未知/旧结构拒绝。转换不恢复运行时 schema-v\* 兼容或逐级自动迁移。

Owner 已授权在转换副本删除旧总结、旧知识、旧算子结果和 markdown-utf8-v1 文档；VLM Markdown 经验证登记为原始解析，共享 PDF/图片不能删除。未知事实、外部回执引用等超出删除范围的依赖必须拒绝并报告。切换仍须单独确认，并先处理备份后的源库增量。

### 4.2 数据与写入所有权

Literature 拥有元数据与引用；Parsing 拥有原始结果；Proofread 拥有矫正/人工决定；Document 拥有固定表示与结构注释；Tags 拥有词表/赋值；Archive 编排步骤和就绪；Analysis 拥有结果/集合。Storage 执行已确认的事务和引用保护，不推断业务结论。

内容与描述版本事件在同一事务发布。单篇算子只因所读部分的内容变化过时；描述变化不会让其失效。快照不可变，多篇结果依赖固定成员和版本。原始解析被校订稿引用、校订稿被文档引用、文档被结果/外部回执引用时受保护，不能凭“可重建”清理。

**两级文本的写入所有权。**

- Document 拥有初稿版本、当前初稿指针与初稿版本事实（[2.3.4](#234-asset原始解析与校订稿)）。形成初稿的写入由 Parsing 的解析操作或 Document 的补形成维护操作发起，经 Document 的发布 Port 提交；默认关系仍由 Document 按独立 CAS 更新。
- 被有效结果引用的初稿版本与校订稿一样受保护：`processor_result_documents` 等外键已覆盖。初稿版本引用的原始解析同样不能退役。
- “找不到”的引用投影：`processor_unfound_citations(result_id, record_id, pointer, document_version_id, PRIMARY KEY(result_id, record_id, pointer, document_version_id))`。每行是一个用时核对为 `not-found` 的值，以及它的来源所引用的初稿版本。
  - 写入方是 Analysis，在发布结果的同一事务内写入，结果删除时级联删除；Storage 只执行写入与约束。表已在 schema 17 建好，写入随加工读取初稿（知识加工提案）接入，在此之前为空。
  - 只为引用初稿版本（`schema_version` 3）的来源写行。schema 17 之前不存在初稿，所以没有已发布结果需要回填。
  - 它是可重建投影：内容由结果文件确定，可从结果文件重建，不是第二份事实。
  - `processor_result_documents` 在 schema 17 增加按 `document_version_id` 的索引，两项聚合（[文档与证据 8.7](04-document-evidence.md#87-选择校订范围的事实)）都按版本查索引，不扫描全部结果。
- 被引片段的投影（目标，尚未实现）：`processor_result_citations(document_version_id, segment_id, result_id, entry_ref, PRIMARY KEY(document_version_id, segment_id, result_id, entry_ref))`。每行是一份结果里的一个条目对某个文档版本的一个片段的直接引用。
  - 用途是按版本列出被引片段（[知识加工 8.12](05-knowledge-processing.md#812-视图机器读取与导出)的 `material-evidence`），不必打开结果文件。
  - 写入方是 Analysis，在发布结果的同一事务内写入，结果删除时级联删除；Storage 只执行写入与约束。
  - 只记直接引用文本位置的条目；汇总经上游条目的间接引用不记。
  - 它是可重建投影：内容由结果文件确定，可从结果文件重建，不是第二份事实。它随提供 `material-evidence` 的那次结构变更加入，已发布的结果由同一次离线迁移从结果文件回填。

### 4.3 投影与只读应用

全文和结果 FTS 是可重建投影，读取不重建、不调用模型。损坏或陈旧有明确缺口；显式维护才能更新，失败保留可用来源和此前有效投影。QueryApplication 使用独立只读连接，关闭等待在途读取，拒绝新工作。

### 4.4 只加的结构变化（不停服）

按 [ADR 0065](../decisions/0065-scale-rules.md) 第 3 节第 5 条与第 6 节第 8 条，schema 19 之后的结构变化不再改编号，以**增补集**上线：一组只加的对象（表、索引、触发器、视图、带默认值或可空的新列），连同它的回填。

- **登记。** 每个增补集有固定名称与 DDL 指纹，应用时登记在登记表 `catalog_schema_additions` 里（名称为主键，另有 DDL 指纹、应用时间、回填步骤与回填游标），同时记下回填进度。代码声明本版本需要哪些增补集；当前按顺序为 `library-scale-04-07`（文献库状态、计数、分页与索引变更的合并结构）、`archive-unresolved-issues`、`library-trash`、`document-translations`、`document-layers`、`reading-marks-continued`、`document-alignments`、`web-key-intake`、`intake-auto-confirm-folders`、`literature-attachments`、`job-source-statistics`、`library-added-at-order`、`processor-projection-dirty`、`library-material-levels`、`material-level-gating`、`literature-version-links`、`retrieval-document-fts`、`pdf-page-text`（`schema.ts` 的 `CATALOG_ADDITIONS`）；其中 `literature-attachments` 为附件与笔记（[ADR 0080](../decisions/0080-a-paper-holds-attachments-and-notes.md)，见[第 7 节](#7-运行审查存储)），`job-source-statistics` 为每个任务的来源统计汇总（[任务协调 10.1](02-task-coordination.md#101-获取来源记录与统计)），`processor-projection-dirty` 为算子投影脏标记表 `processor_projection_dirty`、`processor_collection_projection_state` 及 6 个只用内建函数的触发器（覆盖旧版本写入者，不重建表、不停服；已有结果的旧库应用时写入对账哨兵，由空闲后台或维护核验清除，见[检索技术篇 4.10](06-retrieval-context.md#410-处理器结果与混合-context)），`library-material-levels` 为材料三档纯增补（[ADR 0086](../decisions/0086-material-levels-and-delivery-order.md)：向 `library_literature_states` 追加无 CHECK 的 `material_level` 列与索引 `library_literature_states_material`，向 `library_count_contributions` 与 `library_count_totals` 追加 `level_original`、`level_text`、`level_proofread` 三列，补齐 `document_defaults`、`intake_withdrawn_objects` 与 `literature_assets` 的纯内建函数脏触发器，不重建表、不停服；已有文献的旧库应用时推进 `library_state_progress.generation+1` 并置 `ready=0`，由既有后台维护循环逐批重算状态与三档计数），`material-level-gating` 为材料档放行与第二道交付顺序的纯增补（[ADR 0086](../decisions/0086-material-levels-and-delivery-order.md)，不建新表、不重建表、不做整表回填，仅在三张既有表末尾追加三列）：
  - `processor_results.input_text_level`（`TEXT`，可空）：旧写入者按列名写入省略该列时落为 `NULL`；`NULL` 表示旧行或无文本输入结果未持久记录文本等级，读取时回退按固定的 `document_versions` 与上游结果现算（不做全表回填，避免把已有初稿输入结果误标为 `proofread`）。
  - `snapshots.min_material_level`（`TEXT NOT NULL DEFAULT 'proofread'`）：旧写入者按列名写入省略该列时由列默认值落为 `'proofread'`；该列非空，不允许 `NULL`，历史快照与旧写入者均按 `'proofread'` 解释。
  - `archive_runs.lane`（`TEXT`，可空）：旧写入者按列名写入省略该列时落为 `NULL`；`NULL` 表示未区分通道的旧运行或第一道（等价 `'lane1'`，运行中仍推导为 `ARCHIVING`），仅 `'lane2'` 计入 `lane2_running` 且不把文献标为 `ARCHIVING`。
  - `literature-version-links` 为入库疑似重复/可能另一版关系的规范有序对表 `literature_version_links`（`left_id < right_id`）、双向与排序覆盖索引及 `intake_items` 上 3 个纯内建函数触发器（插入、更新、删除，覆盖旧写入者并在删除或清空候选时按主键回收链接行；不重建表、不停服；应用时 `intake_items` 不超过 1,024 行则在 DDL 事务内一次回填，超过 1,024 行仅建结构并由 `library-state.ts` 后台 `refreshBatch` 按本节 1,024 键 / 40 ms 规则分批回填，未完成前疑似清单与文献详情均返回 `possible_duplicates_updating: true`）。
  - `retrieval-document-fts` 为默认正文单元与译文的独立 FTS5 虚拟表 `retrieval_document_fts(title, body, tokenize='unicode61')`（仅索引 `retrieval_entries.kind='document' AND is_default=1`）、待补表 `retrieval_document_fts_pending(generation_id, entry_id)` 及 `retrieval_entries` 上 4 个纯内建函数、按列名写入的触发器（`AFTER INSERT` 入待补表——因 `title`/`body` 仅在虚拟表 `retrieval_fts` 中且所有写入者先写 `retrieval_entries` 再写 `retrieval_fts`，SQLite 亦不支持在虚拟表上建触发器，故插入不能在触发器内直接写 doc FTS；`AFTER DELETE` 与 `AFTER UPDATE OF is_default` 降级同时清理 doc FTS 与待补表；`AFTER UPDATE OF generation_id` 同步迁移待补项）。发布（`publish`）与单篇提交（`commitLiterature`）在同事务内消费待补表，不保留应用层双写镜像；旧写入者留下的待补项由 `library-state.ts` 后台 `refreshBatch` 按 1,024 键 / 40 ms 规则补齐，未清零前活跃代正文检索标 `passage-index-partial` 并退回 `retrieval_fts`。应用时经 `retrieval_entries_scope` 探测默认正文条目不超过 1,024 行则在 DDL 事务内一次回填，超过 1,024 行仅建结构并后台分批回填；`verify()` 同时执行 doc FTS `integrity-check` 并核对活跃代覆盖行数与孤儿行。
  - `pdf-page-text` 为没有解析过的 PDF 的自带文字：FTS5 表 `pdf_text_fts(text, tokenize='unicode61')`（文字只存在这里）、每份 PDF 资产的结果表 `pdf_texts`、待读队列 `pdf_text_pending`，以及 `literature_assets`（插入、更新、删除）与 `document_defaults`（插入、删除）上 5 个纯内建函数触发器。应用时只建结构；已有的 PDF 由后台分批排队，再逐份读入，规则见[检索 4.14](06-retrieval-context.md#414-没有解析过的-pdf)。换回旧版本时触发器照常排队，再换上来接着读。
- **应用。** 增补集由显式命令 `storage schema-apply --catalog PATH --addition NAME` 应用，每次一项，可以在服务运行时执行：按 [3.3](#33-写入准入与并发) 排队取写许可（最多等 10 s），在一个事务里执行 DDL 并登记，读请求不停；DDL 期间写入等待，等待时间随建索引的行数增长，须实测并写进操作步骤。已登记的一项再应用返回 `catalog-addition-already-applied`。启动不自动应用。操作步骤见[初始化与恢复指南](../../guides/upgrade.md#结构追加)。
- **回填。** 应用之后由服务在后台按批回填，每批一个短事务，进度与这一批的写入同事务记在登记表里，中断后从进度继续。回填完成前，依赖它的读取返回明确的“正在更新”标记或沿用旧路径，不返回不完整的结果当作完整结果。回填这样让行给前台写入：
  - 每批最多处理 1,024 个键；每处理 32 个键检查一次，满 40 ms 就提交这一批并留下游标。
  - 回填与前台写入共用 [3.3](#33-写入准入与并发) 的写许可队列：每批结束交还许可，再登记下一批。
  - 有前台写入在等时，回填不取下一批，除非保底份额不足：前台与回填同时在等的期间，以 2 s 为一个结算窗口，回填已占的持许可时间不到（窗口内总持许可时间 + 200 ms）的五分之一时，先让回填做一批。200 ms 是为下一段前台写入预留的时间。
  - 没有回填在等时，前台写入不计入份额，也不给以后的回填留下欠账。
- **新版本打开。** 缺少本版本需要的增补集时以 `catalog-addition-required` 拒绝打开，并写出缺的那一项的名字；增补集已应用、回填未完成时照常打开。`storage schema-inspect` 列出已登记的增补集、各自的回填进度与不认识的对象。
- **旧版本打开。** 基础布局与本版本认识的增补集照旧精确核对；不认识的对象与已知表末尾新加的列不拒绝，在 `storage schema-inspect` 里列出。
- **旧写入者。** 旧版本的写入不知道新增的表。凡由增补集维护的派生数据，或由触发器直接维护，或由触发器把受影响的行记成待补，再由新版本补上，不依赖应用代码在同一事务里写入。这只覆盖留下持久事实的写入；旧版本不留记录的动作（例如对已有 PDF 的文献同步请求全文，只返回报告）无从补记。
- **触发器与新列。** 增补集的触发器只用 SQLite 内建函数，因为旧版本的连接没有注册新函数。新列必须可空或带默认值，所有写入（包括触发器里的写入）按列名写。schema 19 的存量触发器有按列位置写入的，在第一个例外中重建为按列名写入，只重建触发器，不改数据。
- **回退。** 回退到认识基础布局的旧版本时不需要改库；旧版本运行期间，变更与待补记录照常积累，新版本回来后按记录补齐。其中对于 `library-material-levels`，旧版本的后台状态维护会清空 `library_state_dirty` 但只更新 `status`/`missing_step` 而不写 `material_level`（且计数维护会重算 `library_count_totals` 旧列而保留新列）；若回退到不认识 `library-material-levels` 的旧版本并发生写入，再次升级回新版本后须手工推进 `library_state_progress` 的 `generation+1` 并置 `after_id=''`、`ready=0` 重新后台全库回填一次。
- **例外。** 不能这样做的变化（改列含义、重建表、收紧约束）登记为例外，写明停服时间的估计，并经 Owner 同意。第一个增补集上线时，正在运行的 `56d843ab` 不认识增补集、会拒绝打开，所以这一次仍要停服，是第一个例外。第二个例外是增补集 `document-translations`（[文档与证据 9.4](04-document-evidence.md#94-译文的存放)）：它重建 `archive_steps`，把步骤名的取值列表换成格式检查。耗时取决于已建档的篇数，合成库上每 1 万篇约 2.5 秒，另需约两倍于这张表的空余磁盘；执行之后旧版本精确核对基础布局时会拒绝打开，换回旧版本要先恢复执行前的备份。第三个例外是增补集 `web-key-intake`（[ADR 0075](../decisions/0075-mcp-with-the-web-key.md) 第 3 节）：它只重建 `intake_batches`、`intake_open_batches`、`intake_page_requests` 三张入库小表，为 `initiated_by` 放行 `web-key`、为 `opener` 放行 `web-key` 与 `supplement:web-key`，并去掉 `intake_page_requests` 指向 `device_connections` 的外键，保留全部既有列与旧行，不触碰 `device_*` 表与其他大表。执行前须短暂停服并先做一致性备份，执行时在同一事务内重建并在提交前跑 `PRAGMA foreign_key_check`；因为三张表体量极小（正式库合计十几行），重建本身在毫秒级完成。执行之后旧版本精确核对基础布局时会拒绝打开，回退须先恢复执行前的备份。第四个例外是增补集 `intake-auto-confirm-folders`（[ADR 0063](../decisions/0063-unified-intake.md) 2026-12-05 修订、[文献与材料 6.4.2](03-literature-materials.md#642-过程与状态)）：它只重建 `intake_batches` 一张小表，为 `confirmation` 的 CHECK 放行 `after-recognition`；同时对 `import_sessions` 追加四列普通列：`folder_ids_json`（入库目标文件夹列表，默认 `'[]'`）、`recognition_started`（认篇是否已启动标记，默认 `0`，供服务重启续跑）、`file_items_count`（交来的只有文件的条目数，旧行为空按需回退）与 `recognition_summary_json`（确认前文件条目的认篇计数与状态摘要，避免批次列表逐批扫条目），并为批次列表筛选新增两个小索引 `intake_batches_state_order`（`(state, created_at DESC, batch_id DESC)`）与 `import_record_results_pending_decision`（部分索引 `(batch_id) WHERE disposition='pending-decision'`）。执行前须短暂停服并先做一致性备份，执行时在同一事务内重建并在提交前跑 `PRAGMA foreign_key_check`；不触碰任何文献大表，重建与建索引在毫秒级完成，整库外键检查耗时与 `web-key-intake` 相当（温缓存数秒级、冷盘数十秒级）。执行之后旧版本精确核对基础布局时会拒绝打开，回退须先恢复执行前的备份。

## 5. 存储完整性验证

普通打开只核对当前 schema identity/fingerprint、两个执行层 identity，以及一次 `sqlite_master` 清单中的必需表、索引、触发器和精确 DDL；本版本需要的增补集须已登记且对象精确一致，不认识的增补对象按 [4.4](#44-只加的结构变化不停服) 放行，其他不支持的布局拒绝。只读源读取保留可重建检索投影的隔离口径。检查不读取业务表数据，不执行逐表或全库 integrity_check/foreign_key_check，不随文献条数增长。布局证明按 SQLite schema_version 与文件 inode 复用，普通外部提交后的重连不升级为健康扫描。`ready` 只证明布局可读，不是全库健康证明。

生产与合成 Web 启动先用 `catalogNeedsInitialization` 探测目标：只校验路径/普通文件，并用一次 `sqlite_master ... LIMIT 1` 区分空库与非空库，不检查业务数据。非空库直接进入上述 Application 布局检查，不在启动门调用显式 inspection；合成启动另外保留位置授权。文件缺失或真正空库的初始化判据不放宽，已有目标不得覆盖。

`maintenance verify-catalog` 显式核验 SQLite 数据、外键、当前布局及 active 检索代的计数/哈希证书；HTTP 为 `POST /api/v1/maintenance/verify-catalog`，使用 protocol_version=1 封套和 request `{kind:"verify"}`。两者使用同一维护口径，不要求已建立全文索引，不修复、不读模型或 Provider。耗时检查在独立检索 worker 的固定读取快照中执行，不占用普通库查询 worker 或 catalog 写入 admission。`storage schema-inspect` 与 `storage retrieval-inspect` 也保留显式完整检查。退役代的回收与逻辑校验范围、来源正文与索引文字的逐条核验由[检索技术篇](06-retrieval-context.md#49-材料-context-的实现边界)定义。

源库实际读取/写入时报告 SQLITE_CORRUPT 或 SQLITE_NOTADB，边界返回 `catalog-corrupt`，附 `maintenance_hint="verify-catalog"` 和技术详情 sqlite_code；不转成 not-initialized 或吞为通用 unavailable。可重建检索投影继续使用检索合同的 index-corrupt 与重建提示。布局正确而数据页已损坏的库可以先通过轻量打开，在访问损坏页或显式核验时失败。只有文件不存在或真正空库属于未初始化。备份 `backupExecution`、恢复 `restoreCheck` 及显式 schema 转换继续保留完整检查；普通打开不会代替它们。

自动回归覆盖：

- 轻量打开的指纹、执行层身份和缺失 DDL 拒绝，不认识的增补对象放行；显式完整性与外键检查；
- 来源 observation、稳定身份、原始 PDF 与资源闭包在失败和重开后保留；
- 不可变字节发布与 SQL CAS，取消、并发和索引失败不会丢失有效事实；
- 字段/区块/标签锁定，版本事件和快照过时的事务一致性；
- 校订未完成不能发布默认文档；疑点处置中的“无法确定”不单独阻断 complete，就绪只由正文要求决定。片段不再保存存疑字段，无法转写的图像区块保留为空文字；
- 外部候选回执与结果的证据版本保护；
- 一次性副本转换的明确删除范围、保守身份索引、源库不变与目标覆盖拒绝。

## 6. 建档与校订存储

以下为唯一当前 schema 中的主要表，普通打开不执行转换。

| 子系统   | 主要表                                                                                                                              | 不可变产物                                  | 保护规则                               |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------- |
| 原始解析 | `raw_parses`、`raw_parse_resources`、`raw_parse_current`                                                                            | 区块列表 JSON、原始 v2 字节、Markdown、图片 | 被校订版本引用时不能回收               |
| 校订     | `proofread_versions`、`proofread_current`、`proofread_correction_cache`、`proofread_manual_decisions`                               | 区块列表、Markdown、资源闭包                | 被文档版本引用时不能回收；人工决定锁定 |
| 结构     | `structure_annotations`                                                                                                             | 结构注释 JSON                               | 被内容版本引用时不能回收               |
| 元数据   | `literature_metadata` 列变更、`literature_metadata_field_states`                                                                    | —                                           | 锁定字段不被自动流程改写               |
| 标签     | `tags`、`tag_aliases`、`vocabulary_state`、`vocabulary_changes`、`literature_tag_assignments`、`literature_tag_items`、`tag_search` | 词表导出                                    | 词表写入串行；变更带撤销数据           |
| 建档     | 建档状态与失败项、版本事件                                                                                                          | —                                           | 事件幂等消费                           |
| 算子     | `snapshots`、`snapshot_members`、`processor_result_freshness`                                                                       | 结果沿用现有不可变发布                      | 快照不可变                             |

真实库转换按[切换指南](../../guides/cutover.md)独立授权并在副本核对；不从本文推出数据删除或模型重建许可。

## 7. 运行审查存储

Application 拥有操作审计与过程投影。`operation_records` 保存入口会话、操作名及允许的 ID/revision，不存凭据或全文；`job_origins` 固定发起身份。`agent_sessions`/`agent_session_events` 保存脱敏摘要、工具参数/结果、页码区域、提交理由及用量；每事件有界，每会话最多 2 MiB（含计量开销），超限标注并继续累计用量。catalog 不保存图片字节、完整上下文或隐藏推理。普通关闭结算会话；进程异常退出的未结束会话不会被当作已完成。

服务启动及每小时清理结束满 7 天的会话和事件。`task_model_usage` 独立保存已结算用量，`task_steps` 固定本次 job 的步骤，不被后来建档覆盖。清理过程不删除结果、来源或任务用量。`agent_view_revision` 与触发器供事件推送读取有界版本号，不通过轮询全量历史判断变化。

**Agent 在浏览器里的步骤与截图**（[ADR 0090](../decisions/0090-task-process-and-screenshots.md)）：

- **步骤**是会话事件里的 `browser-step`，不加表：内容是[浏览器会话 2.1](08-browser-control.md#21-人类协作与共享-browser-边界)的动作记录原样，另带 `frame`（截图编号，没有截图时不写）。浏览器会话的 `literature_id` 记下所属文献。步骤不算进会话记录的 2 MiB，另限每会话 1,000 步，超过的不记；会话读取（`session-read`）不返回它们。文章关闭在模型会话结束之后，所以会话结束后仍可追加。
- **截图**是 Agent 做这一步决定时看到的那张 JPEG，不另外截；人做的步骤与平台事件没有。文件是 `<库目录>/agent-frames/<session_id>/<frame>.jpg`（`<库目录>` 即 catalog 所在目录，每个账号的库各有一份），`frame` 是图片字节的 SHA-256，几步看的是同一张时共用一个文件；目录 `0700`、文件 `0600`，先写临时文件再改名。它不进 catalog 与 ArtifactStore，不在 catalog 备份内，算进库的磁盘占用。
- **写入**在后台进行，获取不等它；步骤攒 1 秒合成一个事务，不和 Agent 正在等的会话记录逐条争写入，所以运行中的读取最多晚 1 秒，进程异常退出最多丢这 1 秒。写不成只记一条警告。截图写不成时，步骤照记，不带 `frame`。
- **清理**跟会话一起：上面的 7 天清理之后，删掉会话已不存在的截图目录，以及进程异常退出、一直没有结束、开始已满 7 天的会话的截图目录。
- **读取**：`browser-steps` 按发生次序给出一次任务里一篇文献的步骤，运行中的也有，至多 2,000 步，超过时标 `truncated`；库里没有这个任务时为 `null`。平台失败的写法与实时画面相同。打开页面的一步记下时 Agent 还没看，读取时给它同一页上 Agent 接着看到的那张；中间有人操作过就不给。服务端由 `application/browser-steps.ts` 的 `readBrowserSteps` 提供，HTTP 见[统一产品接口 2.4](01-product-interface.md#24-当前只读-api)。
- 改动之前的会话没有这些记录，不补。

Analysis 的 `processor_result_summaries` 保存已发布结果用量/覆盖摘要；`processor_run_requests` 保存实际提交范围，供运行筛选和来源展示。表结构全部写入当前 `schema.ts`，版本号不变；精确指纹改变后仍要求显式核对已有库，普通启动不自动补表。此前正式库切换不代表本轮新增表已部署。

任务发起身份和任务、策略、固定目标同一事务发布。综合逐篇进度使用原有 execution_events 中的 processor-map-progress 事件，不新增表；每篇新算、复用、部分完成、失败和中断均固定到本次目标。task-run 的 target_id/member_offset/member_limit 按页读取，根投影不隐式装载大型快照的全部成员。task-run 当前页每篇的 `steps[]` 每步另带 `intervals: {started_at, ended_at|null}[]`，由当前页文献在 `execution_events` 中同 `attempt_id` 的步级 `archive-progress`（开始、停止、完成，忽略逐页事件）配对得出；复用不产生区间也不移动旧区间，运行中的当次区间 `ended_at` 为 null，供前端按各步起止区间并集计算跨暂停与并行的逐篇用时，不要求浏览器拉取整份事件历史。task-run 第一页（offset 为 0、不指定 target_id）另带 `active: {count, items}`：全任务正在执行的目标数（按篇计数），与按任务顺序的前 3 个 `{target_id, literature_id, title, step, started_at, pages, steps: {step, pages?}[]}`，其中 `steps` 按步骤顺序列出该篇全部进行中的步骤（保留顶层 `step`、`started_at`、`pages` 取首步以兼容），供任务详情写“正在做哪几篇”而不翻完逐篇分页；进行中的逐页步骤的页数取本次尝试最新一条 `archive-progress` 事件（2026-12-16）。共享模型生命周期在关闭时等待过程记录收尾，再释放存储。

第二轮库组织新增 `snapshot_labels`（显示名与不可变快照 hash 分离）、`folders`、`folder_members`、`reading_history`。已有 `processor_result_summaries` 增加 `method_revision`，`processor_result_currentness` 只读投影将旧方法标为过时；旧统计无法代表当前三计数时返回 null，不迁移、不当作零。所有 DDL 仍在 schema.ts。schema 13 换为按文献增量更新的文献状态投影；schema 14 新增 `reading_marks`（阅读批注，ADR 0046），由 `scripts/migrate-reading-marks-v14.mjs` 从 13 显式升级。已有正式库需要授权后在副本显式更新，启动不会自动加表。

**用户整理的两张表。** 按[用户整理](09-user-organization.md)的保存筛选与重新定位，schema 18 增加：

| 表                  | 字段与约束                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| saved_filters       | filter_id TEXT PK（随机 UUID）；name 非空、UNIQUE；query_json 合法 JSON（解析后的规范 `LibraryQuery`）；sort 非空；created_at、updated_at（TEXT NOT NULL，由服务写入 UTC ISO 8601 时间，不设 SQL 默认值，同 folders）。不保存操作人，同 folders；不进入 `LIBRARY_STATE_INPUT_TABLES`                                                                                                                                                                                                                                  |
| reading_mark_places | PK(mark_id,target_kind,target_id)；mark_id FK→reading_marks，ON DELETE CASCADE；target_kind 为 pdf 或 document；target_id 为 PDF sha256（64 字符）或 document_version_id；pdf_page、pdf_rects_json 与 document_start_utf8、document_end_utf8 两组按 target_kind 恰好一组非空；增补集 `reading-marks-continued` 追加可空 `pdf_continued_json`（合法 JSON，与 `reading_marks` 同名列）；similarity 在 0.7–1；method 非空；located_at（TEXT NOT NULL，写法同上）。是可重建的缓存，不设对文档版本的外键，同 reading_marks |

两表都只由离线迁移加入，启动不自动加表；它们不推进文献状态或检索 source revision。

**最近删除。** 按[用户整理 6.5](09-user-organization.md#65-文献的删除与恢复)，结构追加 `library-trash` 增加：

| 对象                  | 字段、约束与作用                                                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `library_trash`       | literature_id TEXT PK，FK→literatures ON DELETE CASCADE ON UPDATE CASCADE；deleted_at（TEXT NOT NULL，服务写入的 UTC ISO 8601 时间）；deleted_by（TEXT NOT NULL，发起写入的实际身份）。`STRICT, WITHOUT ROWID`。行存在即该文献在最近删除里，恢复即删除行；`visibleLiteratureSql` 据此与撤回一起排除 |
| `library_trash_order` | `(deleted_at DESC, literature_id)`，供最近删除的列表分页与计数                                                                                                                                                                                                                                      |
| 触发器（9 个）        | 增删改时：把所属论文记入 `library_count_dirty`（计数在同一事务里更新）；把文献记入 `retrieval_changes` 并推进检索 source revision（一次请求合计推进一次）；按与撤回相同的方式刷新文件夹、入库批次与发现的有序成员（`library_ordered_members`），排除已删除的文献                                    |

它不进入 `LIBRARY_STATE_INPUT_TABLES`，删除与恢复不改变存储的文献状态。追加只建空表、索引和触发器，创建时没有回填。

**附件与笔记（结构追加 `literature-attachments`）。** 按[文献与材料 5.6](03-literature-materials.md#56-附件)与[用户整理 5.9](09-user-organization.md#59-文献笔记)，照 [4.4](#44-只加的结构变化不停服) 以增补集上线，不改 schema 编号：建三张新表与索引，给 `import_files` 末尾追加三个可空列，不重建已有表，创建时没有回填。

| 对象                     | 字段、约束与作用                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `literature_attachments` | `attachment_id` TEXT PK（随机 UUID）；`literature_id` FK→literatures ON DELETE CASCADE；`asset_id` FK→assets ON DELETE RESTRICT（引用已有资产与字节，不复制）；`label` 非空；`media_type` 非空；`source_ref` 可空；`added_at` TEXT NOT NULL；`removed_at` 可空。`UNIQUE(literature_id, asset_id)`：同一篇同一 sha256 只挂一次。索引 `(literature_id, added_at)`；`(literature_id, source_ref) WHERE source_ref IS NOT NULL`；`(removed_at, attachment_id) WHERE removed_at IS NOT NULL`。`STRICT`                                                       |
| `literature_links`       | `link_id` TEXT PK（随机 UUID）；`literature_id` FK→literatures ON DELETE CASCADE；`url` 非空，不超过 2,048 个字符；`label` 非空；`source_ref` 可空；`added_at` TEXT NOT NULL；`removed_at` 可空。`UNIQUE(literature_id, url)`；`(literature_id, source_ref)` 与 `removed_at` 两个部分索引同上。`STRICT`                                                                                                                                                                                                                                                 |
| `literature_notes`       | `note_id` TEXT PK（随机 UUID）；`literature_id` FK→literatures ON DELETE CASCADE；`title` 可空；`body` TEXT NOT NULL，`length(body) <= 200000` 作兜底（字符上限的精确口径在合同 parser）；`revision` 正整数；`created_at`、`updated_at`、`created_by`、`updated_by` TEXT NOT NULL；`source_ref` 可空；`source_sha256` 可空，非空时 64 位小写十六进制，`source_ref` 非空时必有；`removed_at` 可空。索引 `(literature_id, created_at, note_id)`；唯一部分索引 `(literature_id, source_ref) WHERE source_ref IS NOT NULL`；`removed_at` 部分索引。`STRICT` |

- `import_files` 末尾追加 `file_use`（NULL、`primary` 或 `attachment`；旧行为 NULL，读作 `primary`）、`media_type`（附件的媒体类型）与 `attachment_source_ref`（附件的来源编号），都可空，取值在写入代码里校验。`status` 的取值不变：与主 PDF 不同、作为附件保存的文件存为 `status='uploaded'`、`reason='differs-from-primary'`、`file_use='attachment'`，读出时为 `attached`（[文献与材料 6.4.10](03-literature-materials.md#6410-条目文件与报告的字段)）；`source_url` 只放网址。旧的 `conflict` 行照旧可读。
- `literature_assets` 不加列，角色的取值不变；附件不写这张表。三张新表都不进入 `LIBRARY_STATE_INPUT_TABLES`，也不推进检索 source revision，挂上、移除或恢复附件不触发文献状态重算。设为主 PDF 在一个事务里改 `literature_assets` 与 `literature_attachments`，状态随 `literature_assets` 的变化照常重算。
- 文献库的“有没有子项”（[查询 2.1.2](06-retrieval-context.md#212-搜索请求与页面)）走主 PDF 关系与三张新表按 `literature_id` 的索引，不加计数列。
- 撤回与最近删除照旧按文献排除；附件、链接与笔记不进 `intake_batch_objects` 与 `intake_withdrawn_objects`，这两张表的取值不变。
- 旧版本照 4.4 打开时把这三张表与 `import_files` 末尾的三个可空列列为额外对象；旧版本不认识附件，照常工作。

## 8. 设备认证存储（已停用，保留结构）

按 [ADR 0075](../decisions/0075-mcp-with-the-web-key.md)（2026-12-04 修订），设备连接整套机制已撤掉，机器接入统一凭 Web 密钥（[产品接口 2.4.1](01-product-interface.md#241-机器接入web-密钥)）。schema 16 创建、schema 18 追加 `kind` 列的三张设备认证表**已经不再读写，但表结构保持原样保留在基础布局中**（不删除、不迁移）：

| 表                     | 保留结构（不再读写）                                                                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| device_connections     | connection_id TEXT PK；name 非空、最多 120；purposes_json 合法 JSON；kind TEXT nullable，非空时为 extension 或 agent（schema 18 加入，旧行为 null）；token_sha256 nullable UNIQUE，非空时 64 字符；created_at、nullable paired_at/last_used_at/revoked_at |
| device_pairings        | code_sha256 TEXT PK（64 字符）；connection_id UNIQUE FK→device_connections，ON DELETE CASCADE；expires_at、nullable used_at                                                                                                                               |
| device_exchange_limits | bucket TEXT PK；window_start INTEGER；attempts 正整数                                                                                                                                                                                                     |

增补集 `web-key-intake`（见 [4.4](#44-只加的结构变化不停服) 例外）已去掉 `intake_page_requests` 指向 `device_connections` 的外键，并为 `intake_batches.initiated_by` 与 `intake_open_batches.opener` 放行 `web-key` / `supplement:web-key`；历史上已写入的 `device:<connection_id>` 批次记录与页面请求行原样保留，照常可读、可续做。

`schema.ts` 冻结 `SCHEMA_MANIFEST_V15` 与 fingerprint 仅供离线工具证明输入，不增加 opener 支持的布局。`scripts/migrate-import-v16.mjs` 对显式绝对路径的离线 15 库执行 15→16：catalog admission、精确输入布局及完整检查、拒绝 queued/running 任务和运行中建档、事务内 DDL 和身份替换、全部旧表行数不变、输出布局及外键检查，成功才提交。M1 的后续导入/收藏表追加到同一个 `IMPORT_SCHEMA_V16`，回填放在同一迁移事务，不自动另起版本。已有 14→15 工具固定目标仍为 15，随后须显式执行 15→16；schema 不匹配时运行入口拒绝服务，不做隐式转换。

当前机器接入 HTTP 认证与错误说明见[产品接口 2.4.1](01-product-interface.md#241-机器接入web-密钥)。

## 9. 导入会话与外部编号对应

Entry 的 ImportSessionService 提交通用工作流状态，Literature、FolderService 与 Acquisition 分别拥有文献、文件夹与主 PDF。它们共用同一个 catalog admission 和 FileStore；不建立来源专用表。`IMPORT_SCHEMA_V16` 的 7 张导入表与[设备表](#8-设备认证存储已停用保留结构)由同一个 15→16 脚本创建：

| 表                       | 字段与约束                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| import_libraries         | library_key PK；system、external_library_id、identity_scope、name、created_at；来源身份是规范化 hash，显示名不参与匹配                                                                                                                                              |
| external_object_mappings | PK(library_key,object_kind,external_id)；internal_id、nullable content_sha256/observation_id；kind 为 record/group/file/annotation，library_key FK RESTRICT；多类目标不设单一目标 FK，保留对应供 owner 检查已删除目标                                               |
| import_sessions          | session_id PK；library_key FK、library_json、format、scope、file_name、import_user_tags、state、生命周期时间、initiated_by/origin、batch_id FK、metadata_complete、record_count、summary_json；活动状态对 library_key 的部分唯一索引；按创建时间与状态/过期时间索引 |
| import_parts             | PK(session_id,sequence)，sequence 在 0–1,023；artifact_id FK RESTRICT、record_count；session FK CASCADE                                                                                                                                                             |
| import_staged_keys       | PK(session_id,object_kind,external_id)，同一会话跨段去重；(session_id,sequence) FK→import_parts CASCADE，替换序号时相应旧键一起退役                                                                                                                                 |
| import_record_results    | PK(session_id,sequence,record_index)；external_id、disposition、nullable literature_id/meta_literature_id/reason；文献删除时置空 literature_id；报告保留接纳结果                                                                                                    |
| import_files             | file_id PK、session_id FK、UNIQUE(session_id,external_id)；record_external_id、literature_id FK CASCADE、file_name、size_bytes、expected_sha256、action、status、sha256、reason；pending 索引按会话/状态/ID                                                         |

原始分段以规范 JSON 保存为 `imports/sources/<hash-prefix>/<hash>.json`；artifact_objects 保存相对引用、媒体类型、字节数和 SHA-256，import_parts 只引用登记。替换及终态退役使用既有 write-ahead reclamation ticket；先删除引用后回收字节，仍被其它活跃引用使用的对象不能删除。启动/定时维护还会清理终态遗留引用，避免提交后崩溃永久保留原始数据。

确认与建立批次在同一事务固定状态。单条身份与批次成员按原发布事务接纳；结果、来源对应和文件清单在短事务中检查点保存。结果前崩溃时，用来源键、外部号与内容哈希派生的稳定 observation ID 重放，并恢复原批次分类；不把已接纳文献当作整场事务回滚。文件落库使用既有不可变 candidate publication；同文件的结算在 admission 内重读状态和哈希，完成/取消在本进程等待在途发布结算。跨进程来源活动唯一性由索引保证；不宣称与另一进程正在进行的文件发布有跨进程取消事务。

会话终结后保留外部对应、逐条结果、文件结算与摘要，删除原始数据。报告的记录统计逐条计数，批次成员按文献去重；生命周期与业务分类见[书目交换规则](03-literature-materials.md#61-书目交换规则)。历史书目导入不补造来源库/外部编号，迁移保存全部旧事实行数。

原来收藏用的 `capture_daily_batches` 与 `capture_items` 两张表已由下面的 `intake_open_batches` 与 `intake_page_requests` 取代，见 [9.1](#91-schema-16-的变化)。JSON 只保存有界接纳投影和单文件状态，没有原始页面、Cookie、令牌或大文件字节。

### 9.1 schema 16 的变化

下列变化都并入同一个 `IMPORT_SCHEMA_V16` 与同一个 15→16 迁移；正式库 2026-11-16 已经过 15→16→17 迁移。

| 表                                                                            | 变化                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 依据                           | 所属 Task                                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------------- |
| `intake_batches`                                                              | 删去 `status`，改为 `state`（6 个值）与 nullable `result`（4 个值），并检查 `result` 只在 `finished`、`withdrawn` 时非空。增加 nullable 的 `confirmation`（batch/per-item）与 `confirmed_at`，以及 NOT NULL 的 `initiated_by`。15 的旧行回填：`running` 对应 state running；其余对应 state finished 加同名 result；`initiated_by` 取 `local:<origin>`，origin 为 migration 的取 `migration`                                                                                                      | 查询 2.1.6                     | 14.3                                                                   |
| `import_sessions`                                                             | 主键 `session_id` 改为 `batch_id`，FK→intake_batches。删去自己的 `state`，改为 `active` 标记（0/1），与批次状态在同一事务中维护；“同一来源一个活动批次”的部分唯一索引改为 `ON import_sessions(library_key) WHERE active=1`。增加 `phase`（metadata/files/closing）与 `storage_failures`（连续存储错误次数）                                                                                                                                                                                      | 文献与材料 6.4.2               | 14.3                                                                   |
| `import_parts`、`import_staged_keys`、`import_record_results`、`import_files` | 外键列 `session_id` 改名为 `batch_id`。`import_record_results` 增加 `item_id`，`disposition` 增加 `pending-decision`、`excluded`。`import_files` 增加 nullable 的 `item_id` 与 `source_url`                                                                                                                                                                                                                                                                                                      | 文献与材料 6.4.5、6.4.10       | 14.3、14.4                                                             |
| `intake_items`（新）                                                          | 每个条目一行：item_id PK、batch_id FK CASCADE、origin（data/file/page）、nullable 的 sequence/record_index/external_id/title/file_name；只有文件的条目的暂存候选 `candidate_transfer_id`（指向 `.candidates/` 的持久候选）；`recognition_json`、`possible_duplicates_json`、`unpaired`、`needs_decision`、`decision_json`、`decided_by`、`decided_at`、`disposition`、nullable `literature_id`（FK，文献删除时置空）、`retain_until`（待决定条目的 30 天期限）。数据分段的条目在第一次预览时建行 | 文献与材料 6.4.3、6.4.6、6.4.8 | 15.1（认篇与暂存的列）、16.1（可能重复与决定的列）；表本身由 15.1 建立 |
| `capture_daily_batches`                                                       | 删除，由 `intake_open_batches` 取代                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 文献与材料 6.4.2               | 14.4                                                                   |
| `intake_open_batches`（新）                                                   | PK(opener, day)；opener 为 `device:<connection_id>` 或 `supplement:web\|cli\|mcp`；day 为服务端系统时区的日期；batch_id UNIQUE FK→intake_batches                                                                                                                                                                                                                                                                                                                                                 | 文献与材料 6.4.2               | 14.4                                                                   |
| `capture_items`                                                               | 删除，由 `intake_page_requests` 取代；单篇收藏的结果与文件状态改存在 `intake_items` 与 `import_files`                                                                                                                                                                                                                                                                                                                                                                                            | 产品接口 2.4.2                 | 14.4                                                                   |
| `intake_page_requests`（新）                                                  | PK(connection_id, request_id)；request_sha256（64 字符）、item_id FK→intake_items、batch_id FK；只用于单篇收藏的重放幂等                                                                                                                                                                                                                                                                                                                                                                         | 产品接口 2.4.2                 | 14.4                                                                   |
| `literature_needs_metadata`（新）                                             | literature_id PK FK→literatures ON DELETE CASCADE；set_at；nullable batch_id。行存在即带“书目待补”标记，清除即删除行                                                                                                                                                                                                                                                                                                                                                                             | 文献与材料 8.4                 | 15.1                                                                   |
| `device_exchange_limits`                                                      | 增加索引 `ON device_exchange_limits(window_start)`，供淘汰最早的一行                                                                                                                                                                                                                                                                                                                                                                                                                             | 第 8 节                        | 14.2                                                                   |
| `intake_batch_objects`（新）                                                  | PK(object_kind, object_id)；batch_id FK→intake_batches；object_kind 为 folder、folder-member、literature-asset、mark，schema 18 起另有 literature（本批新建的文献；16、17 的冻结定义不含它，17→18 迁移按新约束重建这张表并保留原有行）；记录哪个批次新建了这些对象，供撤回判断“本批新增”与“登记之前形成”                                                                                                                                                                                         | 文献与材料 6.4.11              | 17.2                                                                   |
| `intake_withdrawals`（新）                                                    | batch_id PK FK→intake_batches；prior_state（finished/cancelled）、withdrawn_at、withdrawn_by、nullable restored_at、report_json、nullable restoration_json；记录撤回与整批恢复                                                                                                                                                                                                                                                                                                                   | 文献与材料 6.4.11              | 17.2                                                                   |
| `intake_withdrawn_objects`（新）                                              | PK(object_kind, object_id)；batch_id FK；object_kind 为 literature、literature-asset、folder、folder-member、mark；withdrawn_at。行存在即该对象处于撤回状态，恢复即删除行；读取路径据此排除                                                                                                                                                                                                                                                                                                      | 文献与材料 6.4.11；查询 2.1.1  | 17.2                                                                   |
| `intake_batch_members`、`import_record_results`                               | `disposition` 增加 `restored`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 文献与材料 6.4.11              | 17.2                                                                   |
| `external_object_mappings`                                                    | 增加 NOT NULL 的 `state`（`pending`/`settled`，默认 `settled`）。导入建文件夹时先写 `pending` 的对应、预留 `internal_id`，文件夹建好后改为 `settled`；恢复时 `pending` 而文件夹不在，就用同一编号补建，`settled` 而文件夹不在，就报缺失。`content_sha256` 不再兼作这个标记                                                                                                                                                                                                                       |

**冻结之前要核对。**

- 撤回的三张表与 `restored` 分类已并入。读取路径的排除（列表、详情、计数、词频、全文检索、引用两端、发现原因、任务范围展开、文件夹与批注读取）属于撤回的行为，在计划 25 的 13 块实现；2026-11-15 已在合成库上演练撤回与恢复（计划 20 的 17.1），确认这些表足以支撑排除且身份匹配、sha256 对应与外部编号对应不排除，不需要再改表。
- `intake_items`、`literature_needs_metadata` 等新表不进入 `LIBRARY_STATE_INPUT_TABLES`，也不推进检索 source revision。查询读取时按需联接它们；`needs_metadata` 筛选不改变文献状态投影。
- 15 的旧行全部回填，所有旧表行数不变：`intake_batches` 的状态拆分与 `initiated_by`，以及 `import_*` 的外键改名。15 里没有会话与收藏表，这几张表的回填为空。
- 外键的级联与置空，和本节及第 9 节一致；`PRAGMA foreign_key_check` 为空。
- 所有写死 schema 编号的检查（`rg -n '\[1[5-6]\]\.includes' apps/server/src`）与 `SCHEMA_FINGERPRINT` 已更新。
- 迁移在正式库的只读副本上演练过，并记录耗时。
