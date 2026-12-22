# 使用文献库：HTTP 版 MCP

同一文献库地址的 `/mcp` 提供 Streamable HTTP，凭 Web 密钥连接，读取、整理、批注、任务与只读配置状态都有对应的工具（修改配置、凭据与来源探测只在网页或本机命令行进行）。批量入库要交 PDF 或大书目文件时用 [import.md](import.md) 的入库接口与程序（交完数据调一次 `/preview` 即开始认篇并自动入库，没有单独确认步骤）；小的书目文件、DOI 列表也可以用 MCP 的 `import_bibliography`（`intake` 按需，经 `call_write_tool`）或核心工具 `add_literatures`（见 import.md）。

接 MCP 见安装说明第 3 步；实际的工具与字段以服务端返回的定义为准。客户端在会话中途接不上 MCP 时，用 skill 自带的脚本直接调用（参数写进 JSON 文件再传；配置了 SSH 时，收到 401 会自动重拷一次密钥并重试）：

```bash
python3 "$SKILL_DIR/scripts/connection.py" mcp tools/list
python3 "$SKILL_DIR/scripts/connection.py" mcp search_library --args @"$WORK_DIR/search.json"
```

本篇用到的按需取用工具在 `reading`（`search_unified`、`document_inspect`、`document_annotation`、`archive_query`、`archive_manage`）、`organize`（`uncollect_literatures`、`library_trash_manage`、`library_facets`、`library_exact_count`、`library_trash_query`、`recognize_literatures`）、`intake`（`import_bibliography`、`intake_batches`、`intake_batch_status`、`intake_batch_report`、`discover_metadata`、`discover_citations`、`acquire_pdf_preview`）与 `tasks`（`usage_estimate`；`search_context`、`library_counts`、`notes_query`、`task_run` 与 `inspect_task` 已在核心工具中，`read_task` 是 `inspect_task` 的按需别名）几类；只读按需工具用 `call_readonly_tool` 调用，写入/联网工具用 `call_write_tool`（旧名 `call_tool` 为别名）。

其中 `search.json` 例如 `{"query":{"text":"<检索词>","collection_scope":"collected"},"sort":"relevance","limit":20}`。脚本每次调用都打开会话、执行、再关闭；输出是一个 JSON-RPC 对象，工具的结果在 `result.structuredContent` 里。

## 文献库与候选

库里的文献分两边，先弄清使用者说的是哪一边：

- **文献库**：使用者要的文献。他点名导入的（书目文件、PDF、指定文献、网页收藏）直接在这里。
- **候选**：程序找来、他还没有表态的文献。主题搜索和引用扩展带回来的都是候选，数量可能是几十万篇。

两边是同一个库里的同一种记录，只差一个标记。`search_library`、`library_counts`、`library_facets` 以及按查询选择的写操作（`create_task`、`collect_literatures`、`uncollect_literatures`、`archive_manage`、`snapshot_create`、`form_drafts` 等）在不带检索条件且不写 `collection_scope` 时，默认只作用于已收录的文献（`collection_scope: "collected"`）；要包括候选须显式写 `collection_scope: "all"`（只看/只选候选写 `"candidates"`）；带文字、作者、标识、批次这类条件检索时默认两边都查（`"all"`）。计数、预览与按查询选择的写操作回执都会回显实际生效的 `collection_scope`。向使用者报数时说明是哪一边的数。

## 查找与阅读

- 先检索，再读文献详情与全文；按服务端分页读取，不一次请求整库内容。按文字检索时带 `sort: "relevance"`，否则可能按入库时间排，前几条不对题。检索词默认只在书目与摘要里找；要连正文和加工结果一起找时，在 `query` 里写明 `match_in: "all"`（只看正文写 `"passage"`）。
- **大库窗口续读与截断**：文本检索或筛选超出单窗上限时，返回会带 `scan_incomplete: true`、`scan_side`（`hits` 或 `members`）与 `next_window_cursor`；计数超过一万篇时会带 `count_truncated: true`。此时返回的是当前窗口的下界（零条也可能有更早命中）。保留同一检索词，把 `next_window_cursor` 作为 `window_cursor` 传给 `search_library`、`library_counts` 或 `library_facets` 可继续查更早一窗；需要精确总数时用按需工具 `library_exact_count`。
- 一篇文献有没有全文，可以直接看 `search_library` 每条自带的 `document_version_id`（无可读正文时为 `null`）或文献详情（`read_literature`）：主 PDF 没有默认文本、缺的步骤是解析时，就是还没有全文。`read_literature` 默认省略原始 `metadata_observations`（返回 `metadata_observations_count`），只有排查来源差异时再传 `include: ["observations"]`。读全文的工具报错时先看错误码：是请求写错（输入无效）就按提示改请求，不要说成“这篇没有全文”。
- 一个连接复用同一个 MCP 会话，用完关闭。全库最多 64 个 MCP 会话，闲置 30 分钟后释放；超了返回 `mcp-session-limit`（429），按 `Retry-After` 等一会再试。
- 打开阅读一篇候选不会让它进入文献库。
- **读全文的顺序**：`document_read` 的 `describe`、`outline`、`layers`、`slice`、`locate` 都既可直接传 `literature_id`（服务端自动解析默认可读正文并在响应 `document.document_version_id` 中回显锁定版本），也支持原有传 `document_version_id` 的用法。建议先 `describe`（看阅读层与译文的状态），再 `layers` 取概览（`part: "overview"`），需要逐段脉络时再分页取 `part: "outline"`（每页最多 50 条），最后用 `outline` 找节、用 `slice` 读原文片段，或用 `locate` 按原文片段直接反查 UTF-8 位置、前后文、所在句与可直接交给 `marks_manage` 的 `document` 锚点。要译文或对照时，`slice` 带 `text: "translation"` 或 `"bilingual"`，可选 `target_language`（默认是文献库的语言）；没有译文时返回 `translation-unavailable`。其余读法（逐段 `segments`、译文单元 `translation`、图表 `figures`、按条分页返回完整 JSON 对象的参考文献原文 `reference-texts`、依据 `evidence` 等）在按需取用的 `document_inspect` 里，读法交错工具会提示该用哪个。
- 解析过全文的文献可能带有译文（机器翻译，默认简体中文）。读全文时先看文档说明里的译文状态；使用者要中文或对照时，按接口定义用译文或对照的读法。**引用、摘录原话和给出处时一律用原文**，译文只用来帮助阅读，并向使用者说明它是机器翻译。没有译文时照实说，不要自己翻译后冒充库里的译文。
- 解析过全文的文献通常还有**概览与脉络**：概览（`layers` `part: "overview"`）只返回全篇总览（提要、作者列的关键词、主干结论、作者给出的数据、局限、阅读建议）与各节一句话节旨（不含逐段批语）；脉络（`part: "outline"`）按页返回正文逐段批语及原文依据。它们只复述原文，不含模型自己的评判。要判断一篇文献值不值得读、或要快速掌握它的内容时，先读文档说明里的阅读层状态，有就先取概览，需要逐段要点时再分页取脉络，再读全文。批语与提要是机器写的，向使用者转述时说明这一点；**引用和摘录用依据里的原文**。没有阅读层时照实说（长文档与很短的文献没有），不要自己总结后冒充库里的概览。
- 入库后核对：读取批次状态、进度与报告（`intake` 类的 `intake_batch_status`、`intake_batch_report`，及列表 `intake_batches`，均经 `call_readonly_tool`），再按使用者要求检索新入库的文献。

## 跨篇找原文证据（`search_context`）

`search_library` 按篇找文献（返回题名、作者、摘要等列表项）；当使用者要**跨多篇已解析文献直接检索正文段落、找出带依据定位的原话**，或同时检已保存的加工/知识结果时，直接调用核心工具 `search_context`，不要逐篇把整篇全文读进上下文。

- `kind: "material"` 检索库内已有的书目与已解析全文（不触发重建索引或模型调用）；`kind: "knowledge"` 另把已保存的算子/知识结果一并纳入（`schema_version` 省略时默认 `4`）。
- 只有 `request.query` 必填；其余字段均有默认值：`scope` 默认仅已收录文献库（不会暗自扩到候选，要包含候选须显式写 `scope: { "kind": "library", "collection_scope": "all" }`），`versions` 默认 `default`，`budget` 默认 20 条 / 32 KiB，`continuation` 默认 `null`。参数校验失败会在错误中指明具体字段路径。
- 命中项自带 `reference`（含 `document_version_id`、`start_utf8`、`end_utf8`）与 `evidence`，可直接用于引用或传给 `document_read` / `marks_manage`。
- 若返回 `coverage: "index-stale"`，结果仍含已校验命中，可告知使用者索引尚未跟上最新改动；翻页把返回的 `continuation` 原样带回下一次请求。
- 最小可用请求示例（默认在已收录文献库中检索）：

```json
{
  "kind": "material",
  "request": {
    "query": "retrieval augmented generation"
  }
}
```

限定在几篇文献内时，加 `"scope": { "kind": "literatures", "literature_ids": ["<UUID>"] }`；只看正文段落时加 `"kinds": ["document"]`。

需要一次按综合相关性（纯 RRF）跨**书目、正文片段与加工结果**三路快速定位、并叠加文件夹/标签/材料档筛选时，可通过 `call_readonly_tool` 调用 `reading` 类的按需工具 `search_unified`（`request: { query, kinds?, scope?, limit?, cursor? }`，默认 `scope.collection_scope: "collected"`，列表轻量返回摘要与定位锚点，确认目标后再用 `document_read` 或 `search_context` 做完整验签读取）。

## 共同视野

你与使用者打开的网页工作台共用一份内存里的“共同视野”（仅 HTTP 版 MCP 提供；stdio 不提供）：

- **什么时候读（`shared_view_query`）**：只要使用者说“这篇”“这段”“这里”“我正在看的”“我选的这些”，先调用 `shared_view_query({})`，以 `views` 中 `current: true` 的那一份为准。`enabled` 为 `false` 表示使用者在设置里关掉了共同视野，照实说明，不要猜测。每次读取会记录时间供使用者在设置里查看。
- **视野里不放整篇正文**：视野给出当前页面、选中文献编号、正在读的文献/材料/锚点、可见划线编号，以及选中未划的那段文字和它的前后文。整篇正文另取。开着几个网页时会有几份视野，先用 `current: true` 那一份（最近互动的页面）。拿到标识后，用已有读取工具读内容——文献详情用 `read_literature`，全文/概览/脉络/片段用 `document_read`，划线与笔记用 `marks_query`。
- **什么时候给人看（`shared_view_show`）**：找到文献、某一段/某一处划线、文件夹、批次、保存的筛选或本工作台的一个页面要使用者看时，调用 `shared_view_show({target, note})`，附上一句不超过 200 字的纯文本说明；不要把网址贴进对话让使用者自己找。它不会替使用者强行跳转，而是在网页“进行中”里出一项，点“打开”才去。展示一组检索条件时，`query` 原样用你检索时的那一份；连正文一起找的要写明 `match_in: "all"`，不写时网页停在“书目与摘要”。返回的 `open_pages` 为 0 时，说明此刻没有开着的网页，待下次打开网页时再出现（保留 24 小时，最多最近 10 项）。

## 批注

使用者在阅读页上划线、框选、写笔记，都是批注。它们是使用者自己的数据，不是文献事实。挂在整篇文献上的笔记不是批注，见 [organize.md](organize.md#附件与笔记)。

- **读**：`marks_query`。`{operation: "list", request: {literature_id}}` 按阅读顺序列出一篇文献的批注：颜色（黄、蓝、绿、红、紫，默认含义依次是重点、方法、结论、疑问、待查）、所划原文、笔记、在 PDF 与全文上的位置。`{operation: "export", request: {literature_id, format: "markdown"|"json"}}` 导出。向使用者转述时说清是他自己划的、写的。
- **写**：`marks_manage`，只在使用者要你划线或记笔记时用。
  - 新建高亮：`{operation: "create", request: {literature_id, kind: "highlight", color, quote, prefix?, suffix?, note?, document?: {document_version_id, start_utf8, end_utf8}, pdf?: {...}}}`。`quote` 是作者的原文，逐字从全文里取，不写你自己的话。可以直接只传 `quote`（可选 `prefix`/`suffix` 消歧），服务端会在默认正文中定位并核对 UTF-8 区间后直接创建；多处命中且未消歧时不会创建，而是返回带上下文的候选列表（可补 `prefix`/`suffix` 或直接选用候选的 `document` 锚点再创建）；零命中时报错并附最接近片段。也可以先用 `document_read` 的 `locate` 查到 `document` 锚点或直接沿用脉络依据的字节范围。
  - 框选只用于 PDF 上的一块区域（图、表），要给 `pdf: {sha256, page, rects}`。
  - 改颜色或笔记用 `update {mark_id, ...}`；删除用 `delete {mark_id}`，30 天内可以 `restore`。删除或改动使用者已有的批注前先问他。
- 同一条批注在 PDF、全文、脉络、概览上都会显示：阅读页按原文在另一份材料上找到位置并补存，找不到的标“仅 PDF”或“仅全文”。PDF 的译文页上只在那一段旁画一条色线。

## 搜索与扩展

使用者要“找某个主题的文献”或“把这几篇的参考文献、被引文献找出来”时：

1. 问清范围：主题词或起点文献、要多少、引用扩展往外几层。范围越大带回的越多，一层引用扩展就可能是几千篇。
2. 主题搜索用 `discover_metadata`，引用扩展用 `discover_citations`（均在 `intake` 一类，经 `call_write_tool` 调用；一次 1–1,000 篇起点 `seed_literature_ids`，`direction` 取参考文献、被引或两个方向 `both`，`result_limit` 省略时默认 200，显式传 `null` 表示不限）。主题搜索要写明用哪些书目来源：先读 `status`，它的 `metadata_sources.topic_search` 列出当前可用的来源名；列表为空时告诉使用者先在设置里配置书目来源，不要自己猜一个名字。两者只存书目和引用关系，不下载 PDF。它们会访问外部的书目来源，使用者没有同意联网时先问。
3. 提交后立即返回任务编号 `{job_id}` 与本次实际生效的上限（`discover_metadata` 带 `scan_limit` / `providers`，`discover_citations` 带 `result_limit` 与 `scan_limit`），按编号用核心工具 `inspect_task`（默认分页返回目标、不带全部事件，需要事件时传 `event_limit` / `event_cursor`；目标分页传 `target_limit` / `target_cursor`）或 `task_run` 查进度与结果，不因等待而重复提交。结果是一份操作报告，不保证相关。带回来的文献是**候选**，不在文献库里：告诉使用者带回了多少篇、怎样看（网页“文献库”页顶部的候选篇数，或用 `collection_scope: candidates` 检索）。
4. 不要替使用者把候选整批加入文献库。他挑出要的，再按下一节加入。

## 整理文献库

每项操作都只对使用者指定的文献做。

- **加入文献库**：`collect_literatures`。此外，对一篇候选做下列事情也会让它进入文献库：手动加标签、放进文件夹、提供或获取 PDF、解析全文、发起加工。只是检索到或打开阅读不算。
- **移出文献库**：`uncollect_literatures`（`organize` 一类，经 `call_write_tool` 调用）。文献回到候选，同时离开所有文件夹；书目、PDF、全文、批注、标签和阅读记录都保留。以后再加入时，原来的文件夹归属不恢复。使用者说“这篇不算我的”“从库里拿掉”而不是“删掉”时，用移出。
- **删除与恢复**：`library_trash_manage`（`organize` 一类，经 `call_write_tool` 调用），查看用 `library_trash_query`（`organize` 一类，经 `call_readonly_tool` 调用）。删除的文献进入“最近删除”，不再出现在检索、列表和引用关系里；恢复后回到删除前所在的一边。搜索与扩展再次找到已删除的文献时不会恢复它，使用者再次点名导入时才恢复。
- **识别书目**：只导入 PDF 而没认出是哪一篇的文献标为“书目待补”。`recognize_literatures` 用保存的 PDF 经入库规则和已配置书目来源重新认一遍；仍未认出且配置了分析模型时会把 PDF 前几页文字交给模型；不下载 PDF。它返回一个任务，按任务编号查结果。

整批操作前先用检索数一遍会影响多少篇，把数字告诉使用者；数字与他预期的不符时停下来问。

## 获取 PDF 与解析全文

这两件事要联网、可能用到使用者的机构订阅，解析全文还要调用解析服务和模型并产生费用。每一件都要使用者明确同意，同意只对他说的那批文献有效。

**获取 PDF。**

1. 先确定范围：按编号预览时，已经有 PDF 的文献也算在要处理的篇数里，所以先用检索或文献详情把还没有 PDF 的挑出来，再用 `acquire_pdf_preview`（`intake` 一类，经 `call_readonly_tool` 调用）看这一批有多少篇；软件条目（`software: true`，例如 Zotero 导入的无出版形式、无标识且无主 PDF 的代码仓库）进入任务后会在渠道之前直接跳过（`software-item`），不会找 PDF。提交只接受文献编号，一次最多 100 篇，多的分几次。
2. 把范围告诉使用者，得到同意后用 `acquire_pdf` 提交。
3. 返回的是一个任务，不代表拿到了 PDF。按任务编号用核心工具 `inspect_task` 或 `task_run`（看逐篇明细）查进度；结束后报告拿到几篇、没拿到的原因分别是什么。没拿到的不要反复重试，按 [tasks.md](tasks.md) 里“取不到 PDF 之后”给使用者几条路，由他决定。

**解析全文。** 解析全文把 PDF 变成可检索、可引用的全文，依次做解析、整理、逐页校订、分层、书目、标签、翻译和译文对齐等步骤。翻译和对齐失败不影响全文可用，会留一条“需处理”。

1. 先用 `usage_estimate`（`kind: archive`）估算这一批的用量。没有历史数据时会返回未知，照实告诉使用者。
2. 把篇数和估算交给使用者，得到同意后用 `archive_manage`（`reading` 一类，经 `call_write_tool` 调用）的 `build` 发起。只对有 PDF 的文献有效。
3. 用 `archive_query` 或任务编号查进度，不因等待而重复提交。建档不会停下等人：某一步出问题时，跳过这一步和依赖它的步骤，其余照做，跳过的记进“需处理”。结束后读出“需处理”的条目，告诉使用者哪篇、哪一步、为什么；他改好条件（例如配置好模型）后用 `archive_manage`（`reading` 一类，经 `call_write_tool` 调用）的 `resolve {issue_ids, resolution: "redo"}` 重做这几步，已做完的不重做；他不打算处理的用 `resolution: "acknowledge"` 忽略。重做会再调用模型，先问。
4. 中断的用 `resume` 接着做，不重新 `build`。

## 提交其他任务

遵守使用者对范围、联网与费用的授权；缺少必要授权时先问。提交后按任务编号查询，不因等待而重复提交。
