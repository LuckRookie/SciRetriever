# 独立文献库阅读

类型：指南
负责：文献搜索、详情阅读与上下文检索操作
状态：现行

本指南说明已保存材料的读取；页面布局与阅读操作见[Web 指南](web-workbench.md)。查询不启动发现、获取、解析、建档、模型或任务，缺口由调用方另行处理。

## 启动

TypeScript 的独立只读入口使用与 CLI 相同的用户配置身份：

```ts
import { homedir } from "node:os";
import { startQueryOnlyWorkbench } from "@sciretriever/server";

const reader = await startQueryOnlyWorkbench({ home: homedir() });
console.log(`SciRetriever 文献库：${reader.origin}`);

// 保持当前进程提供服务，收到 Ctrl+C 或终止信号后关闭只读资源。
await new Promise<void>((resolve) => {
  process.once("SIGINT", resolve);
  process.once("SIGTERM", resolve);
});
await reader.close();
```

独立入口监听本机 loopback，返回实际 `origin`，使用随包 React 资源与受限查询能力；它不是正式对外 Web 服务的替代启动模式。正式 Web 的启动和认证见[Web 指南](web-workbench.md)。

## 就绪与只读边界

`GET /api/v1/query/status` 返回 `ready`、`not-initialized` 或 `unavailable`。查询只读打开当前受支持的 catalog，不创建库、不升级结构、不恢复任务、不修复索引；可能存在 SQLite 的 WAL/SHM 协调文件，但业务事实不因此改变。当前布局及恢复方法见[初始化指南](upgrade.md)。

`POST /api/v1/query/search|read|references|reference|artifact` 使用 `protocol_version:1` 封套。缺 PDF 或全文返回明确 gap；索引错误不伪装为零命中。`query.discovery_run_ids` 可限定已有发现批次中的具体 Literature，普通查询不会顺便纳入同一 Meta 的其它版本。

无需 HTTP 时可调用 `createQueryApplication(home)`，先检查 readiness，再使用 `query.search/counts/detail/references/referenceDetail`、`documentRead`、`literatureArtifacts`、`context`、`knowledgeContext`、`processorRead` 及其它只读端口；结束时 `await close()`。关闭失败仍尝试关闭其余资源。实际端口与失败语义见[查询技术合同](../architecture/technical/06-retrieval-context.md)。

## 固定版本阅读与证据

`documentRead.default/describe/outline/segments/resources/slice/resource/materialEvidence/resolveEvidence` 提供固定版本的有界读取。通过 `literatureArtifacts.withArtifact` 取得校验后的原始文件。完整章节、片段或资源需要按返回的 continuation 续读，不能把第一页当作全文。

例如读取固定章节，发送至 `/api/v1/query/document-slice`：

```json
{
  "protocol_version": 1,
  "request": {
    "document_version_id": "00000000-0000-0000-0000-000000000001",
    "selector": { "kind": "section", "section_id": "s1" },
    "max_bytes": 8192,
    "continuation": null
  }
}
```

占位 ID 必须替换为库中固定版本。证据绑定文档、表示和片段 hash；资源只从已登记的资源闭包读取。校订稿可以提供页码/区域，具体材料缺少定位时返回能力缺口，不推测坐标。各字段、大小上限和校验规则见[文档读取合同](../architecture/technical/04-document-evidence.md#3-可读表示与有界读取)。校订对照与原始解析使用[文档处理指南](document-processing.md)的独立入口。

## 上下文检索

`context.search` 检索已有元数据和文档；`knowledgeContext.search` 合并材料与处理器结果。对应 HTTP 为 `/api/v1/query/context` 与 `/api/v1/query/knowledge-context`，MCP 为 `search_context`，见[Agent 接口](agent-interface.md)。请求固定 scope、kinds、versions、budget，续页原样带回 continuation；无 tokenizer 时不接受 token_limit。

材料索引缺失、过时或损坏会分别报告 `index-unavailable`、`index-stale`、`index-corrupt`。材料与混合知识上下文在索引过时时都继续返回可核实的命中和续页，混合结果也保留已核验的算子结果；部分最新内容可能暂时搜不到，来源已变化的命中在 gaps 说明后跳过。长驻工作台自动追赶，只读 MCP 本身不刷新。损坏回执给出 rebuild-index 维护提示。搜索前只做轻量身份和版本检查，不做全库健康扫描。用 `sciretriever maintenance verify-index --json` 显式核验全部索引文字、倒排和来源，或执行 `sciretriever maintenance rebuild-index --json` 完整重建材料投影；结果索引维护由[处理器入口](knowledge-processors.md)提供。查询不会调用修复。水位、游标与刷新触发见[材料合同](../architecture/technical/06-retrieval-context.md#49-材料-context-的实现边界)，混合覆盖与分页见[知识上下文](../architecture/technical/06-retrieval-context.md#410-处理器结果与混合-context)。

建档发布会将全文索引按篇增量刷新排队，元数据仍在全文检索范围内，固定全文与建档完成无需等待。`sciretriever maintenance index-status` 可查看索引是否存在/已知损坏、队列状态、当前或最近操作，以及重建的来源进度。需要手动追赶时运行 `sciretriever maintenance refresh-index --json`，它等待增量刷新结算；需要完整重建时使用上述重建命令。Web/MCP 可将重建放到后台，接纳后关闭页面仍继续；同步命令的行为保留。各字段含义、HTTP/MCP 请求与进度边界统一见[后台调度与状态](../architecture/technical/06-retrieval-context.md#49-材料-context-的实现边界)。

### 一篇为什么命中

`POST /api/v1/query/search-evidence` 对一页至多 50 篇文献各给一条证据，`POST /api/v1/query/search-evidence-passages` 列出一篇的全部命中段，封套同上：

```json
{
  "protocol_version": 1,
  "request": {
    "query": "conventional planning",
    "literature_ids": ["00000000-0000-0000-0000-000000000001"]
  }
}
```

每条证据带原文片段 `snippet`、片段里命中词的位置 `matches`（UTF-16 的 `[start, end)`，可直接用于 JavaScript 的 `slice`）、章节标题、页码与原文字节区间。每篇另有 `abstract`，摘要里有检索词时给片段，否则为 `null`；单篇接口的 `abstract` 是整段摘要，没有命中时 `matches` 为空，没有摘要时为 `null`。片段最长 300 字符加两个“…”，保留公式的 `$…$` 由界面渲染；公式不会被截断或只标一部分，放不进片段的长公式换成占位“（公式）”。片段去掉标题、网址链接与 `**粗体**` 的记号，其他符号一律当作内容保留。`truncated: true` 时计数是“至少”；`passages: null` 或 `results: null` 表示读不到，不是没有，原因在 `gaps`。参考文献里的命中用 `"group": "references"` 单独取。规则见[命中证据](../architecture/technical/06-retrieval-context.md#412-命中证据search-evidence)。

## 读取知识与准备外部提取

总结和综合通过 `processorRead` 读取固定结果、记录、证据及导出；没有单独的旧 KnowledgeArtifact 分析/默认指针接口。操作示例见[知识加工指南](knowledge-processors.md)。

`extractionPreparation.prepare({spec,inputs})` 只读准备调用方规范及输入，不创建提取任务。显式候选交付与长期保留是维护操作，规范与请求见[知识加工合同](../architecture/technical/05-knowledge-processing.md#4-调用方规范与提取交付)和[Agent 接口](agent-interface.md)。读取不能为补齐材料调用维护。

## 文本等级与校订范围

文献库条目带主 PDF 默认文本的 `text_level`；默认文本是初稿时另有 `draft_facts`（差异片段数、差异条数、扫描页数、被结果引用数、找不到的引用数）。`LibraryQuery` 可按 `text_levels`、`has_draft_differences`、`has_image_only_pages`、`cited_by_results`、`has_unfound_citations` 筛选，`LibrarySort` 增加 `draft-differences-desc`、`image-only-pages-desc`、`citing-results-desc`、`unfound-citations-desc`。没有值的文献排在最后。后两项事实在加工能读取初稿之前恒为 0。筛选结果可以作为建档或补形成初稿的范围。语义见[查询技术篇 2.1.7](../architecture/technical/06-retrieval-context.md#217-文本等级与选择校订范围的事实)。

## 查询工具与导出

MCP `search_library`、`read_literature`、`read_references` 与 CLI `export metadata/pdf/content` 使用查询组装。未初始化或不可用库返回明确错误；需要新增事实时另行导入或维护。导出按显式目标写出副本，不修改库内原件。查询结果、任务完成标志与模型科学质量是不同事实。

入库批次与范围词频：`intake_batches` 列出批次或读取单个批次，`intake_batch_rename` 改名或恢复默认名，`library_facets` 统计一组筛选结果里最常见的作者关键词和主题词。改名需要维护模式，其余在默认只读模式即可用。筛选条件 `intake_batch_ids`、`subject_terms` 与其它 `LibraryQuery` 字段一起使用，见 [technical/06 §2.1.1](../architecture/technical/06-retrieval-context.md#211-libraryquery)。

## 连正文和加工结果一起搜

检索词里的化学式、空间群与指数不必照原文的写法输入：`CO2`、`CO₂`、`CO<sub>2</sub>`、`$\mathrm{CO}_2$` 互相找得到，`Fe2O3`、`SO42-`、`P212121`、`10-3` 同样。数字在字母前面的（`13C`、`2H`）只认连写和上标字符；要找正文里的 `<sup>13</sup>C`，输入 `¹³C` 或照抄原文。单字母加数字的会多找到一些无关的段，例如 `C60` 也命中“80 °C, 60 min”，`N2` 也命中“n = 2”，因为索引不记标点；加一个别的检索词可以排除。

在文献库查询里加 `match_in`，检索词就不只在书目里找：`passage` 只看正文，`result` 只看单篇加工结果，`all` 三处都看，每篇文献只出现一行；不写时与原来一样只查书目。例如 MCP `search_library`：

```json
{ "query": { "text": "retrosynthesis", "match_in": "all" } }
```

CLI 按查询导出书目时用 `--match-in`，例如 `export metadata bibtex OUTPUT --query retrosynthesis --match-in all`。同一个 `query` 可以交给 `library_counts`（另给四处各有多少篇的 `match_in_counts`）、取 PDF、解析、建档、加入文献库和保存的筛选，它们用的是同一批文献。

列表和计数可能带三种标记：

- `scan_incomplete`：还有更早的命中没有查，篇数是“至少”，0 也不代表没有。先加筛选条件，或在一个文件夹里搜；8,000 篇以内的范围总会查全。
- `match_index_stale`：索引建好之后有文献变化，刚变化的可能还找不到；更新索引后再搜。
- `match_index_unavailable`：正文或结果索引现在读不了，这一处没有结果。

对查询结果做批量操作（取 PDF、解析、建档、导出、加入文献库等）时会查全，不受列表窗口限制；要查的那一处索引读不了时以 `index-unavailable` 拒绝。正文索引还在更新时，批量操作只作用于已入索引的部分；快照、建档、导出、补全、用量估算与补初稿不会提示这一点，刚加入或改过的文献多时先更新索引。只取前几篇时按列表的相关度次序。要看命中的原文段落，用统一检索 `search_unified`。规则见[查询技术篇 2.1.9](../architecture/technical/06-retrieval-context.md#219-检索词在哪里命中match_in)。

## 按保存的筛选查询

保存的筛选存在文献库里，是一组名称、条件（`LibraryQuery`）与排序（`LibrarySort`），不保存成员名单，每次按当前库重新查询。Web 在文献库“筛选”菜单里应用；Agent 先用 `filters_query` 的 `list`（HTTP `/api/v1/query/filters`）读出这一项，再把它的 `query` 与 `sort` 原样放进 `search_library`（`{query,sort,limit,cursor}`）或 `library_counts`（`{query}`）。条件里的文件夹已删除时，这一项带 `missing_folder_id`，按它查询命中零篇。保存、更新、导入与导出见 [Agent 接口](agent-interface.md#库组织与阅读记录)，规则见[用户整理 4](../architecture/technical/09-user-organization.md#4-保存的筛选)。

## 全文取得情况

“这个范围里多少篇已经有全文、多少还没有、其中多少自动途径已经试完”用文献库计数读：MCP `library_counts`（HTTP `/api/v1/query/library-counts`）的 `full_text` 给出 `total`、`obtained`、`missing`、`exhausted`。它按论文计，一篇论文的几个版本只算一次，有一个版本有主 PDF 即算已取得（排除的也算）；同一结果里的 statuses 与 with_primary_pdf 按版本计，与列表的条数对应。范围是请求的 `query`：空 `query` 是文献库（加 `collection_scope:"all"` 连同文献池），`{query:{intake_batch_ids:["批次 ID"]}}` 是一个批次，按某次筛选补过 PDF 就用那次的条件；其中 `statuses` 与 `needs_manual_pdf` 不起作用。“还可以再试”是 `missing − exhausted`。超过 10,000 个命中版本时带 `count_truncated`，准确数用 `library_exact_count`（`kind:"counts"`）。计数只读，不联网、不建任务。要列出还没有主 PDF 的文献，在 `search_library` 的 `query` 里加 `has_primary_pdf:false`（按版本）。Web 在批次页的报告里按同样的口径显示这一批的数（见 [Web 指南](web-workbench.md#添加文献检索与综合)）。口径见[查询技术篇 2.1.8](../architecture/technical/06-retrieval-context.md#218-文献库计数与全文取得情况)。
