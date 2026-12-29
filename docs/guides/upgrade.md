# 数据库初始化与恢复

类型：指南
负责：catalog 初始化与旧库离线切换（初始化与恢复）；从 0.1.0 单用户服务升级到带账号的版本
状态：现行

SciRetriever 只维护一份当前数据库结构。正常打开与业务写入只接受当前布局，不自动迁移。专用离线脚本可校验其明确支持的旧布局，不形成运行时兼容分支或自动升级路径。结构指纹用于确认实际布局；仅修改数据库中的版本号不能完成转换。

普通打开只核对布局；需检查全部 SQLite 数据与外键时，显式运行 `sciretriever maintenance verify-catalog --json`。当前库即使没有全文索引也可检查；命令不修复或迁移，返回损坏时先保留证据，再安排恢复或索引维护。完整检查的范围、HTTP/MCP 入口及损坏提示见[存储完整性验证](../architecture/technical/07-versioned-storage.md#5-存储完整性验证)。

## 初始化和检查

```bash
sciretriever storage schema-inspect --catalog /absolute/data/catalog.sqlite --json
sciretriever storage schema-init --catalog /absolute/data/catalog.sqlite --json
```

检查不存在目标返回 `not-initialized`，不会创建文件。初始化要求父目录已存在、目标文件不存在；在临时文件中完整创建并检查后排他发布，不覆盖已有库。正常启动不会修改已有数据库布局。

`storage inspect` 查看已绑定库的运行时状态；`storage backup --path PATH` 生成一致性备份，目标必须不存在；`storage restore-check --path PATH` 检查当前格式的恢复副本。这些命令不获取文献、不运行解析或模型。

## 已有旧库

旧库采用明确的一次性转换：先确认精确 Catalog 与资产位置，保存一致性备份，在副本转换，再核对元数据、来源、稳定 ID、关系和资产引用。原始 PDF、解析原件和不可变产物的字节不被原地改写。旧格式派生结果不能被伪装成新流程的有效结果，应保留原始备份及明确的处置记录。

当前安装包不提供历史逐级升级命令。转换脚本仅针对已经确认的源库布局，不在生产中形成长期兼容分支。本机一次性操作的材料和报告不随安装包分发。

## 切换与恢复

转换副本核对通过后，停止使用旧库的服务和任务，确认没有新提交，再切换文件和程序。SQLite 一致性备份必须包含已提交 WAL 事实，不能仅复制活动主库文件。Catalog 备份不包含资产字节；资产目录和相对路径须另外保全。

切换后需要恢复时，先保存当前库及新增事实，不直接用旧备份覆盖唯一副本。旧格式备份只能在独立环境中读取或再次转换，不能交给当前程序强行写入。具体步骤见[数据库切换](cutover.md)。

历史全文版本的只读解码与 catalog 布局迁移是两件独立的事。

## 状态投影 schema 13

这一步把库迁到 13 布局，之后依次运行 `scripts/migrate-reading-marks-v14.mjs`、`scripts/migrate-intake-v15.mjs` 与下文各节的迁移，到当前的 19；当前程序只打开 19。先停止服务与 queued/running 任务、保存一致性备份，并在独立副本演练；构建服务端后，对绝对路径运行：

```sh
# 仅当输入还是精确匹配的 schema 11，先做固定的建档转换。
node scripts/migrate-archive-v12.mjs /absolute/path/to/offline-copy.sqlite
# 输入须是精确匹配的 schema 12。
node scripts/migrate-library-state-v13.mjs /absolute/path/to/offline-copy.sqlite
```

12 → 13 工具只安装按篇状态失效提示与索引，不读个人配置、不调用模型、不改文献资产。它校验精确旧布局、SQLite 完整性与外键，事务内更新结构，核对所有旧表行数不变、新提示表为空；有运行中任务、未知结构或重复执行时拒绝。核对回执后再按前述步骤安排正式切换，不能只改版本号，也不能让旧程序继续写入新库。布局定义与派生状态规则见[存储技术合同](../architecture/technical/07-versioned-storage.md#41-当前-schema-与显式转换)。

## 统一入库与两级文本 schema 16、17

schema 15 的库先依次运行两个离线迁移到 17，再按下一节迁移到 19；先停止服务与 queued/running 任务、保存一致性备份，并在独立副本演练，构建服务端后对绝对路径运行：

```sh
# 输入须是精确匹配的 schema 15。
node scripts/migrate-import-v16.mjs /absolute/path/to/offline-copy.sqlite
# 输入须是精确匹配的 schema 16。
node scripts/migrate-draft-text-v17.mjs /absolute/path/to/offline-copy.sqlite
```

两个工具都不读个人配置、不调用模型、不改文献资产。它们校验精确旧布局、SQLite 完整性与外键，事务内更新结构，核对全部旧表行数不变；有运行中任务、未知结构或重复执行时拒绝，失败时库保持原布局、可以重跑并保留原始错误。16 → 17 原地重建文档版本表，校订稿、内容版本、加工结果的过时状态与全文索引不变，新表为空，不形成初稿。

迁移后，已有原始解析的文献还没有初稿。用补形成维护操作显式形成：先用 stdio 版 MCP（`mcp --maintenance`）的 `form_drafts_preview` 预览，再用 `form_drafts` 提交，可以取消，重新发起即续做。请求的范围用文献库筛选写明（[文档与证据 8.11](../architecture/technical/04-document-evidence.md#811-补形成初稿的维护操作)）；它不解析、不调用模型。

## 用户整理与引用上限 schema 18、19

当前程序只打开精确匹配的 19 布局。schema 17 的库依次运行两个离线迁移，准备与核对同上一节：

```sh
# 输入须是精确匹配的 schema 17。
node scripts/migrate-user-organization-v18.mjs /absolute/path/to/offline-copy.sqlite
# 输入须是精确匹配的 schema 18。
node scripts/migrate-citation-limits-v19.mjs /absolute/path/to/offline-copy.sqlite
```

17 → 18 加入保存的筛选、批注的重新定位与设备连接的类型；18 → 19 让引用扩展的结果上限与扫描上限可以不填，已有上限原样保留。迁移出的 19 库还没有结构追加，接着按下一节逐项执行，之后当前程序才能打开。17 → 18 之后，旧版只存在浏览器里的保存的筛选不会自动搬进库，要由使用者在 Web 文献库的“筛选”菜单里导入（[Web 指南](web-workbench.md#文献库)）。布局见[存储技术合同](../architecture/technical/07-versioned-storage.md#41-当前-schema-与显式转换)。

## 结构追加

新版本有时只给当前结构追加索引或表，不改已有数据。这类变化不走整库转换，而是一条显式命令。库里缺少新版本需要的追加时，启动和 `storage schema-inspect` 会以 `catalog-addition-required` 拒绝，并写出缺的那一项的名字。处理办法：先保存一致性备份，然后执行（可以在服务运行时执行，读取不受影响；命令和其他写入一起排队取写许可，最多等 10 秒，等不到时以 `write-admission-conflict` 失败，稍后重试即可）

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition <名字>
```

命令只做追加，在一个事务里完成。已经追加过的一项再执行会以 `catalog-schema-refused`（原因 `catalog-addition-already-applied`）拒绝，库不受影响。追加之后旧版本仍能照常读写这个库，所以换回旧构建不需要撤销；例外是重建表的 `document-translations`、`web-key-intake` 与 `intake-auto-confirm-folders`，执行前都要先停服并做好备份，执行之后旧版本不能打开这个库，换回旧构建要先恢复执行前的备份。执行并换上新版本之后，检索结果会标“索引不是最新”，因为中文、日文、韩文改为按字检索：执行一次 `sciretriever maintenance rebuild-index` 重建全文索引，再执行一次 `sciretriever maintenance rebuild-library-search` 重写书目检索的行。两条命令都可以在服务运行时执行，重建完成之前检索照常可用，只是中文的部分词查不到。在一个 35 万篇、绝大多数只有书目的库上，前一条用了约 2 小时，后一条约 5 分钟。库越大越久：在一个 1110 万篇、绝大多数只有书目的库上，前一条用了约 49 小时；那次用的是 0.2.0 修正翻页之前的构建，修正之后翻页不再随库变大而变慢，实际会短一些。大库请安排在空闲时段执行，进度在网页右下角的“进行中”里。每个版本要追加哪一项，见[更新记录](../../CHANGELOG.md)。

`document-layers` 为概览与脉络新建一张登记表，是普通追加，不停服：先执行追加，再换上新版本（新版本在没有这张表的库上拒绝启动）。

`reading-marks-continued` 为 `reading_marks` 与 `reading_mark_places` 各追加一列可空的 `pdf_continued_json`（存放跨页 PDF 批注的下一页位置），是普通追加，不停服，也不重建表：先执行追加，再换上新版本（新版本在缺少该项的库上以 `catalog-addition-required` 拒绝启动；旧版本照常读写该库，忽略新增列）：

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition reading-marks-continued
```

`document-alignments` 为 `document_translations` 追加两列可空的 `alignment_sha256` 与 `alignment_state`（译文与原文的对应，见[文档与证据 9.9](../architecture/technical/04-document-evidence.md#99-译文与原文的对应)），同样是普通追加，不停服：

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition document-alignments
```

换上新版本之后，已有译文还没有对应；对每篇有译文的文献从 `align` 一步重新建档即可补上（会调用翻译的模型，不重翻）。

`retrieval-document-fts` 为正文段落新建一份全文索引与待补表，并在 `retrieval_entries` 上加只用内建函数的触发器（统一检索用，见[检索与上下文](../architecture/technical/06-retrieval-context.md)），是普通追加，不停服：先执行追加，再换上新版本；之后服务在后台分批回填，回填完成前统一检索的正文一路沿用旧路径。旧版本照常读写该库，期间新增的正文由触发器记成待补，换回新版本后自动补上。

`web-key-intake` 重建 `intake_batches`、`intake_open_batches` 与 `intake_page_requests` 三张入库小表（为 `initiated_by` 放行 `web-key`、为 `opener` 放行 `web-key` 与 `supplement:web-key`，并去掉 `intake_page_requests` 指向 `device_connections` 的外键，保留全部既有旧行，不触碰 `device_*` 与文献大表）。**这是存储 4.4 的例外：执行前必须先停服并保存一致性备份；执行完成后旧构建将无法打开这个库，回退须先恢复执行前的备份**：

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition web-key-intake
```

`intake-auto-confirm-folders` 重建 `intake_batches`（放行 `confirmation = 'after-recognition'`），为 `import_sessions` 追加 `folder_ids_json`、`recognition_started`、`file_items_count` 与 `recognition_summary_json`，并新增批次列表筛选所需的 `intake_batches_state_order` 与 `import_record_results_pending_decision` 两个小索引，保留全部既有旧行，不触碰文献大表。**这是存储 4.4 的例外：执行前必须先停服并保存一致性备份；执行完成后旧构建将无法打开这个库，回退须先恢复执行前的备份**：

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition intake-auto-confirm-folders
```

`literature-attachments` 为文献的附件、链接与笔记新建三张表及其索引，并给 `import_files` 末尾追加三个可空列（[ADR 0080](../architecture/decisions/0080-a-paper-holds-attachments-and-notes.md)，见[存储 7](../architecture/technical/07-versioned-storage.md#7-运行审查存储)）；`job-source-statistics` 新建一张按任务保存来源统计汇总的表与两个索引（[任务协调 10.1](../architecture/technical/02-task-coordination.md#101-获取来源记录与统计)），汇总在读取来源统计时补写。两项都是普通追加，不停服，不重建表：

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition literature-attachments
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition job-source-statistics
```

当前版本需要十一项，必须按这个顺序执行：`library-scale-04-07`、`archive-unresolved-issues`、`library-trash`、`document-translations`、`document-layers`、`reading-marks-continued`、`document-alignments`、`web-key-intake`、`intake-auto-confirm-folders`、`literature-attachments`、`job-source-statistics`（`schema.ts` 的 `CATALOG_ADDITIONS`；规则见[存储技术合同 4.4](../architecture/technical/07-versioned-storage.md#44-只加的结构变化不停服)）。顺序不对时，命令以 `catalog-addition-required` 拒绝并写出还缺的前一项。`schema-init` 新建的库已含全部十一项。`library-scale-04-07` 加入按篇保存的文献库状态、计数与分页的结构，执行后由服务在后台按批回填，回填完成之前计数带 `counts_backfill_pending`；`archive-unresolved-issues` 只加一个索引。

缺几项时，按 `catalog-addition-required` 报出的名字逐项执行，每次一项。`library-trash` 加入文献的“最近删除”（一张空表、一个索引和九个触发器，见[存储 7](../architecture/technical/07-versioned-storage.md#7-运行审查存储)）：

```bash
sciretriever storage schema-apply --catalog /absolute/data/catalog.sqlite --addition library-trash
```

旧构建不认识最近删除：换回旧构建时库照常可读写，但已删除的文献会在旧构建里照常显示，它重算过的计数也可能把它们算进去。

`storage upgrade-libraries --check --json` 用于在停服前只读检查管理员与全部成员库（含已停用）是否缺少本版本声明的结构追加：不取 runtime 或写锁，不改库内容（SQLite 读 WAL 库时可能建出空的 `-wal` 与 `-shm`，与 `schema-inspect` 相同），全部为 `up-to-date` 或 `not-initialized` 时返回 `ok: true`、`needs_upgrade: false` 且退出码 0，任一库缺项或读取失败时退出码 3 并逐库列出结果。

## 正文索引改写

2026-12-22 起，正文索引不再收录图片文件名、表格标签等标记。换上新版本之后旧索引照常可用，不报过时，但 `table`、`td` 这类词仍会命中旧条目。执行一次下面的命令改写，不必停服，也不必停止写入：

```bash
sciretriever maintenance refresh-index --full-text
```

它只逐篇重写有全文的文献，中途中断可以重新执行；期间后台的索引刷新等它结束，新入库的文献稍后才能在全文检索里查到。做完可用 `sciretriever maintenance verify-index` 核对。换回旧构建时检索照常，但不要在旧构建上执行 `verify-index`：它不认识新写法，会判为索引损坏。

全量的 `maintenance rebuild-index` 用于索引损坏或切分规则变化。它在开始时固定来源的版本，发布前来源有任何写入，整次重建作废（`index-stale`），所以要留出没有入库、建档与元数据编辑的窗口（35 万篇的库实测约 2 小时）。期间旧索引照常供检索；磁盘上要多留一份全文索引的空间，系统临时目录（`TMPDIR`）另需约等于全部索引文字的空间。

## 从 0.1.0 升级

0.1.0 只有一个使用者、一个文献库。新版本的 `web` 带账号（[Web 指南 · 账号与成员](web-workbench.md#账号与成员)）：第一次启动时，原有的库原样成为管理员 `admin` 的库，不搬文件、不改 catalog 与配置文件，只新建账号库 `~/.sciretriever/accounts.sqlite`。下面的命令写作 `sciretriever`，源码工作区里换成 `pnpm sciretriever`。

1. **停服并备份。** 正常停止 0.1.0 的 `web`（Ctrl-C，等进程退出），之前确认没有进行中或排队的任务（`echo '{"status_group":"active","limit":32}' | sciretriever jobs list --request -` 列出为空）。保存 catalog 的一致性备份（目标必须不存在）：

   ```bash
   sciretriever storage backup --path /absolute/backup/catalog.sqlite
   ```

   这份备份不含文件。文件目录（默认 `~/.sciretriever/artifacts/`，或 `config.toml` 的 `[paths]` 所指）以及 `config.toml`、`credentials.toml` 另外复制一份。

2. **换上新程序。** 在仓库目录取得新版本的代码，执行 `pnpm install --frozen-lockfile` 与 `pnpm build`。

3. **补结构追加。** 用新程序按[更新记录](../../CHANGELOG.md)“从 0.1.0 升级”所列的顺序逐项执行 `storage schema-apply`，方法与各项说明见上文[结构追加](#结构追加)；做完用 `storage schema-inspect --catalog <catalog 路径> --json` 核对没有缺项。其中重建表的几项执行之后，0.1.0 不能再打开这个库，回退要先恢复第 1 步的备份。忘了这一步就先启动了新版本也无妨：服务会拒绝启动并写出缺的追加，补完再启动即可。

4. **启动并登录。** 照原来的命令启动 `sciretriever web --port 4174`。0.1.0 没有密钥文件：启动时设了 `SCIRETRIEVER_WEB_PASSWORD` 的，这个密码写进 `~/.sciretriever/web-key`；没设的，生成一把新密钥写进去。同一次启动建好管理员账号，用户名 `admin`，密码就是密钥文件里的内容。所有浏览器都要重新登录一次。登录后在“设置 → 账号”改密码。

5. **重建检索。** 中文、日文、韩文改为按字检索，已有的索引要重建一次：执行 `sciretriever maintenance rebuild-index` 与 `sciretriever maintenance rebuild-library-search`。重建期间不能有写入，见上文[正文索引改写](#正文索引改写)；百万篇以上的库要以小时到天计，耗时见上文[结构追加](#结构追加)。

6. **重新接上 Agent 与浏览器扩展。** 0.1.0 的设备连接已经取消，原来接好的 Agent 与扩展会被拒绝。Agent 按[安装说明](../agent/install.md)重新接入；扩展从“设置 → Agent 与扩展”下载新的安装包，按“连接”后在打开的网页里允许（[浏览器扩展指南](browser-extension.md#连接)）。调用过 CLI 业务命令（如 `literature`、`folders`、`tags`）的脚本改用 MCP，见[更新记录](../../CHANGELOG.md)。

7. **预热任务详情**，见下一节。

做完之后核对：

- `storage schema-inspect` 不再报 `catalog-addition-required`；`sciretriever doctor --json` 里 MuPDF、`flock`、`prlimit` 都不是 blocked（新版本不再检查 `pdfinfo`、`pdftotext`）；没有配置受控浏览器时 `cloakbrowser` 一项与总状态是 blocked，属正常，只影响经受控浏览器取 PDF。
- 以 `admin` 登录后，文献库的总数、文件夹与最近读过与升级前一致；“设置 → 账号”的身份是管理员，“维护记录”里有一条“由单用户服务迁移而来”。
- `~/.sciretriever/accounts.sqlite` 已建立，权限 0600。
- “设置 → 成员 → 新成员的库位置”写出数据根与剩余空间。数据根不在本机磁盘上时新建成员会被拒绝，要先在这里改位置。
- CLI 与本机 stdio MCP 不加 `--account` 时照旧操作这个库。

## 部署后预热任务详情

任务详情靠一份旁路缓存在进程重启后免去整读（[任务协调 10.2](../architecture/technical/02-task-coordination.md#102-任务详情的读取)）。新版本第一次部署后，以及 catalog 文件被替换（从备份恢复、换上迁移好的副本）之后，旧旁路都不能用，大任务第一次打开要整读。新服务起来之后预热一次：

1. 用与服务同一构建的 CLI，以运行服务的同一用户执行，这样用的是同一个 home 与服务实际打开的那个 catalog。预热要在迁移与结构追加都做完之后进行：旁路核对 catalog 的身份与 schema，之前写出的会被丢弃。
2. 列出要预热的任务：先取进行中与需处理的全部任务，再取最近结束的任务，去重后合计不超过 32 个（旁路最多保留 32 份）。任务多于一页时带上回执里的 `cursor` 接着取。

   ```bash
   echo '{"status_group":"active","limit":32}' | sciretriever jobs list --request -
   echo '{"status_group":"attention","limit":32}' | sciretriever jobs list --request -
   echo '{"status_group":"ended","limit":32}' | sciretriever jobs list --request -
   ```

3. 对每个任务读一次详情，读完即写出它的旁路：

   ```bash
   echo '{"job_id":"<job_id>"}' | sciretriever jobs inspect --request -
   ```

4. catalog 之后再被替换时，重做第 2、3 步。

## Web 守护的首次切换与程序升级

“应用配置”只重建当前程序的运行时，不构建程序、不替换文件、不迁移数据库。升级程序仍需正常停止旧服务、保全一致性备份、核对副本与资源后再启动；不要运行中覆盖父子程序文件。

首次从旧版直接 `node … web` 切换时：

1. 阻止新的提交，确认 queued/running 均为零，前台工作、probe 和 Browser 传输也已完成；旧直接进程没有新的交接屏障，不能仅凭一次查询为零保证没有外部写入者。
2. 按既有备份和副本流程核对 catalog/资产及 schema；正常停止旧进程，并等 PID 真退出。不要用应用配置按钮执行程序升级或库迁移。
3. 以原来的 `web --port …`、host、密码注入方式和 Cloak 路径启动已核对的新程序。tmux 此后持有的是守护父 PID；父不会转入后台，也不需要增加 systemd。
4. 重新登录，核对生效来源/运行代次。用临时 home 和回环端口验证过的生命周期不能代替真实来源、模型和站点权限验收。

后续升级正常停止父进程并等待子进程清理；启动 schema、端口、资源或 IPC 检查失败会停止，不会自动迁移、换端口或无限拉起。回退前先保存本轮新增事实，不能拿旧格式唯一备份覆盖现有库。
