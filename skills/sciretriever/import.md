# 代使用者入库

入库按批次进行：交数据与文件，文献库认完篇目就入库，然后读报告。发起之后一路跑完，中间没有“确认”，也没有要人逐条决定的条目；使用者要先看再导，在发起之前问他。批次在网页“找文献”的批次记录里，进行中时也出现在右下角“进行中”。单篇网页收藏交给扩展；Zotero 见 [source-zotero.md](source-zotero.md)。本篇的 `intake_batch_report` 与补交 PDF 的几个工具在按需取用的 `intake` 一类。

## 使用者给的是文件

使用者给的是 PDF、书目导出文件（BibTeX、RIS 等），或装着它们的文件夹时，用固定的程序，不要自己逐个上传：

```bash
python3 "$SKILL_DIR/scripts/import_files.py" <文件或文件夹>
```

路径可以给几个。要放进某个文件夹时加 `--folder <名称或编号>`，可以写几次；名称不存在或重名时程序报错退出，不建批次，把它列出的候选交给使用者选，不要自己新建文件夹。程序与网页“找文献 → 文件”按同一规则分批：收集 PDF 与书目导出文件，单独给出的导出文件各自建批；所有导出文件里恰好有一个写到了本次交来的文件时，它作为配对导出文件（在文件夹里也会使用），带上它写到的 PDF 与附件；文件夹里其余未配对的导出文件跳过不用；两个以上导出文件都写到了本次文件时均不配对，摘要会注明“几个导出文件都写到了本次的文件，均未配对；要按导出文件配对，请分别放入”；其余 PDF 合成一个文件批次入库，其他非 PDF 文件不会让本次导入失败。各批建好后（`--folder` 对每一批都生效）等认篇与入库结束，在所给路径里把还缺的文件再找一次，然后结束批次并逐批打印报告摘要。跳过的文件不交，摘要写个数与按扩展名的计数（最多的三种，其余合为“其他”），文件名最多列 20 个，其余写“以及另外 n 个”；文件夹里未使用的导出文件另起一行列出。

文件批次里有来自文件夹的 PDF 时，程序照着其中的子文件夹建同样层级的文件夹：所给文件夹本身成为一个文件夹，每篇文献放进它的 PDF 所在的那一层；同一位置已有同名文件夹就沿用。这时 `--folder` 至多给一个，表示建在哪个文件夹下面，不给就建在顶层。随配对导出文件交来的 PDF 属于导出记录的附件，那一批不开启层级建文件夹。这是一次导入：之后原文件夹里的增删不会同步；同一个文件夹再导一次，只补新的文献与新的归属。PDF 在服务所在的机器上时，就在那台机器上运行程序。

超过等待时间、中断或网络出错时，用同样的路径和同样的 `--folder` 重跑同一条命令：程序在本地状态里记着这次运行的各个批次编号、目标文件夹与已交文件的来源路径和内容摘要（`sha256`），各批按自己的阶段继续（还在交清单的继续交，已入库的只读进度与报告），按内容摘要确认已交文件、同名不同内容不会跳过；改换 `--folder` 时不会静默续用未结束的旧批次，需用原参数继续或在网页上取消旧批次后再导。

## 结果怎样处理

批次里的每一项按固定规则处理，报告照实列出，不需要谁再决定：

- **新增**、**已在库**：已在文献库里。已在库指标识相同，或没有标识时题名、作者、年份与出版形式都相同；只补全那篇未填的字段。
- **疑似重复**（标题很像库里某篇，但没有确凿依据）：照常作为新的一篇入库，报告列出像哪一篇。要合并时用扫库（[organize.md](organize.md#疑似重复)）。
- **可能是这一篇**（一个文件的标题对上了几篇）：以文件名为暂时的标题入库，标为书目待补，以后可用 [use.md](use.md#整理文献库) 的“识别书目”再认。
- **没认出**的文件：同样按书目待补入库。入库认篇阶段用规则与已配置书目来源；入库完成后，若仍未认出且配置了分析模型，服务端会在后台运行原文补书目任务，把 PDF 前几页文字交给模型识别。
- **未配对的文件**（导出文件里没有对应条目的 PDF）：不入库，报告列出文件名。
- **被拒绝**：不是合法 PDF、加密、损坏等，按原因列出；其余照常入库，批次结果为 `partial`，不用重做整批。
- **未交的文件**：导出文件里写了附件、却没找到的文件，报告列出。
- **附件**：条目带的主 PDF 以外的文件、链接与笔记挂成这篇文献的附件（ADR 0080），报告写“已作为附件保存”“已添加链接”“已导入笔记”各几个；同样的文件已挂在这篇上就跳过。附件只保存、展示与导出，不解析，不改变文献状态。
- **与主 PDF 不同，已作为附件保存**：库里这篇已有主 PDF、交来的 PDF 内容不同时，不替换主 PDF，把它挂成这篇的附件，文件的 `file.status` 为 `attached`。要换成主 PDF 由使用者决定：他可以在阅读页附件里点“设为主 PDF”，或经你用 `attachments_manage`（见 [organize.md](organize.md#附件与笔记)），先问他。

把摘要告诉使用者：新增几篇、已在库几篇，疑似重复、书目待补、未配对与未交的文件各是哪些，附件各几个，与主 PDF 不同而作为附件保存的是哪些。

## 书目导出文件，不带 PDF

文件不大（`content` 最多 786,432 个字符）、不带 PDF 时，也可以用 MCP 的 `import_bibliography`（`intake` 一类，经 `call_write_tool` 调用）：可以不给 `format`，由文献库按文件名与内容认，同步导入。文件更大或要连同 PDF 时用上面的程序。

支持的格式：`bibtex`、`biblatex`、`ris`、`csl-json`、`endnote-tagged`（EndNote 的 `.enw`，知网、万方、维普的“EndNote”导出 `.txt`）、`endnote-xml`（EndNote 的 `.xml`）、`noteexpress`（`.net`，知网的“NoteExpress”导出 `.txt`）。对不上的告诉使用者不支持，不要改写成别的格式。文件里的附件路径只用来配对同时交来的 PDF，不要去读或上传路径所指的文件。

## 使用者点名要某几篇

使用者给出的是 DOI、文献的网址或标题，而不是文件时，用 MCP 的 `add_literatures`：`text` 或 `lines` 每行一篇，最多 200 行；需要直接放进文件夹时同时传可选的 `folder_ids`（最多 100 个已有文件夹 UUID，重复或不存在的文件夹会使整个请求返回 `intake-folder-target-missing`、不认篇也不入库）。认出的文献（含新增、已在库与恢复的）同步加入文献库并放入这些文件夹；一个标题对上几篇或没认出的不加入也不放文件夹，列在 `not_added` 里，带原因与候选。把这些交给使用者，请他给出 DOI 或更完整的标题，不要替他选。不支持的网址、太短或太长的标题、重复的行按行号原样告诉他。

`add_literatures` 也支持传入 `from_reference: { literature_id, reference_id, doi? }`，一次一篇。`reference_id` 是这篇文献参考文献表里那一条的序号 `reference_index`，写成字符串；用按需取用的 `document_inspect` 的 `reference-texts` 读这篇的参考文献就能看到。多篇时逐条调用，或把它们的 DOI 一起交给逐行的 `add_literatures`。它与 `text`、`lines` 互斥，从一篇文献已解析的参考文献里同步入库单篇：优先使用该条参考文献已解析出的 DOI（此时忽略可选的 `doi`）；若参考文献本身没有解析出 DOI，可使用请求里可选的 `doi`（须为合法 DOI 写法，按规范写法比较；不合法时拒绝），两样都没有时返回 `reference-without-doi`，归属不符返回 `reference-not-found`。结果返回 `{ outcome, literature_id, batch_id, title }`：已在文献库为 `in-library`，原为候选则直接收入库为 `collected`（两者都不建批次），库内没有则建单条 `lookup` 批次同步查书目入库为 `added`（来源均无书目时以参考文献解析出的题名、作者、年份、期刊与 DOI 入库并标为书目待补）；不会自动获取 PDF 或加入文件夹；`from_reference` 不接受 `folder_ids`（同时传会按参数错误拒绝）。

## 给库里已有的文献补 PDF

库里已经有某篇文献（已知它的 `literature_id`），使用者要把手里的一个 PDF 补给这一篇时，不要用单文件批次去猜认篇，直接指明 `literature_id` 补交：

- **经入库 HTTP 接口（能运行程序时用这条）**：向 `POST /api/v1/intake/literatures/<literature_id>/pdf` 流式发送 PDF 字节（头带 `Content-Type: application/pdf`、`X-Sciretriever-Protocol-Version: 1`、`X-Sciretriever-File-Name` 百分号编码文件名），文件内容不经过你的上下文。
- **经 HTTP 版 MCP（只在不能运行程序时用）**：按顺序调用 `begin_pdf_upload({ literature_id, sha256, byte_size, file_name? })` → 分块调用 `append_pdf_upload({ upload_id, offset, bytes_base64 })`（每块不超过返回的 `max_chunk_bytes`，默认 192 KiB；放弃时调 `discard_pdf_upload`）→ 调用 `supplement_pdf_upload({ upload_id })`。每块 base64 都要经过你的上下文，几 MB 的文件就要几十次调用。

两条路共用同一套通道与当天的开放批次，返回 `{ batch_id, file }`：

- 原先没有主 PDF：`file.status` 为 `uploaded`，该 PDF 成为这篇文献的主 PDF；若这篇文献原先是候选，补上 PDF 后会进入文献库。
- 原先已有主 PDF：不会覆盖。逐字节相同时 `file.status` 为 `existing`；内容不同时 `file.status` 为 `attached`，这个 PDF 挂成这篇的附件，这时照附件的单个文件上限。告诉使用者已作为附件保存；要换成主 PDF 时照上文“与主 PDF 不同，已作为附件保存”处理。

## 手动走批次

上面几种办法都不合适时（例如数据来自别的程序、要分很多段交），才手动走批次。先取得文献库自己的接口说明，请求文件依照它生成，不要从记忆拼字段、格式或限额（命令里的脚本只引用密钥文件，不把密钥放进命令行）：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request GET /api/v1/intake/instructions -o "$WORK_DIR/instructions.json"
```

下文 `WORK_DIR` 里的 JSON 文件都是按说明生成的完整请求。

**建批次。** 只交书目时设置 `metadata_only = true`：条目里的文件（主 PDF 与附件）不进待交清单，而计入“不导入的内容”。要把本批接纳的文献放进文件夹时带 `folder_ids`（最多 100 个已有文件夹 UUID，缺失返回 `intake-folder-target-missing`）。来源身份、数据格式与分段规则查接口说明；不要承诺再次入库必定无重复。从返回的 `result.batch.batch_id` 读出批次编号，下文写作 `<BID>`：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches --data "$WORK_DIR/create.json" -o "$WORK_DIR/created.json"
```

**交数据，开始认篇。** 原始数据按接口说明分段提交，保留分段序号和原文。相同序号、相同内容可重发；内容不同会冲突，不能靠重发来替换。数据交齐后请求预览：文献库开始认篇，认完自动入库；之后不能再往这个批次追加数据。下面只展示第一段，多段时按同一方式继续：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/data --data "$WORK_DIR/data-0.json"
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/preview --data "$WORK_DIR/empty.json"
```

**读进度。** 按接口说明轮询状态，直到入库结束或需要交文件。书目处理中，文件清单会继续增长。入库本身不触发 PDF 获取或解析任务。

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/status --data "$WORK_DIR/empty.json"
```

**交文件。** 附件文件夹是使用者指定的附件根目录，可以给几个：

```bash
python3 "$SKILL_DIR/scripts/upload_files.py" <BID> <附件所在的文件夹>
```

脚本读取当前待交清单，清单里每个文件标明用途（主 PDF 或附件），附件可以是任何格式：需要字节就上传，已有主 PDF 时只交摘要。摘要与已有主 PDF 不同时，清单改为要这份文件的字节，脚本随后上传它（没传上时重跑同一命令），这份文件挂成附件（`attached`）；不会替换已有主 PDF。优先匹配导出中的相对路径。仅有文件名时，只有候选唯一且大小与清单一致才使用；大小未知、同名歧义或大小不同都会跳过，不能猜一个 PDF 上传。单个文件失败会记录并继续，末尾列出失败或跳过的文件与原因。408、429 有限重试；服务要求等得更久时留待稍后重跑。密钥失效时脚本会自动重拷一次（配置了 SSH 时）；仍失败就停下，照 [recovery.md](recovery.md) 处理。中断后重跑同一命令，按服务端当前清单继续。

**结束与报告。** 文件齐全时批次自动完成。还有交不了的文件时先汇总给使用者；他同意留下这些缺失文件时再结束：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/finish --data "$WORK_DIR/empty.json"
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/report --data "$WORK_DIR/empty.json"
```

报告才是实际结果，按上文“结果怎样处理”转告使用者；过期时间与状态转换查接口说明，不凭本机旧输出判断。
