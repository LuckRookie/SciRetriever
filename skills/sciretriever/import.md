# 代使用者入库

一次入库使用一个批次：建批次 → 交数据 → 预览 → 确认 → 读进度并交文件 → 读报告。批次在网页“找文献”的批次记录里；等确认、等决定时也出现在右下角“进行中”。单篇网页收藏交给扩展；Zotero 见 [source-zotero.md](source-zotero.md)。本篇的 `intake_batch_report` 与补交 PDF 的几个工具在按需取用的 `intake` 一类。先看下面几种常见情况有没有现成的办法，没有再走手动的批次。

手动走批次时，先取得文献库自己的接口说明，请求文件依照它生成，不要从记忆拼字段、格式或限额（命令里的脚本只引用密钥文件，不把密钥放进命令行）：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request GET /api/v1/intake/instructions -o "$WORK_DIR/instructions.json"
```

下文 `WORK_DIR` 里的 JSON 文件都是按说明生成的完整请求。

## 范围与建批次

只处理使用者指定的范围；范围不清楚时先问清楚。已有明确授权就继续，使用者要求预览后把关时才在预览后等待。

只交书目时，创建批次设置 `metadata_only = true`：条目里的附件不进待交清单，而计入“不导入的内容”，不会因为没交这些文件而部分完成。需要交 PDF 时保持默认的 `false`。需要把本批接纳的文献直接放入指定文件夹时，建批次可带 `folder_ids`（最多 100 个已有文件夹 UUID，缺失返回 `intake-folder-target-missing`）。`confirmation` 默认为 `batch`；只交 PDF 且不带来源的文件批次（`format = "file"`、`source = null`）还支持 `confirmation = "after-recognition"`（请求预览后服务端认完自动确认）。查批次列表（`/batches/list` 与 MCP `intake_batches`）支持可选筛选 `states` 与 `needs_decision: true`（同时给出时取并集）。来源身份、数据格式与分段规则查接口说明；不要承诺再次入库必定无重复。

创建批次，从返回的 `result.batch.batch_id` 读出批次编号，下文写作 `<BID>`：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches --data "$WORK_DIR/create.json" -o "$WORK_DIR/created.json"
```

## 交数据与预览

原始数据按接口说明分段提交，保留分段序号和原文。相同序号、相同内容可重发；内容不同会冲突，不能靠重发来替换。下面只展示第一段，多段时按同一方式继续：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/data --data "$WORK_DIR/data-0.json"
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/preview --data "$WORK_DIR/empty.json"
```

预览是估计，核对书目的新增、已有、补全、冲突与未接纳，待交文件，以及“不导入的内容”。预览里的待交数量不等于本机找不到的数量。使用者要求先看时，在这里停下。

## 使用者给的是书目导出文件

支持的格式：`bibtex`、`biblatex`、`ris`、`csl-json`、`endnote-tagged`（EndNote 的 `.enw`，知网、万方、维普的“EndNote”导出 `.txt`）、`endnote-xml`（EndNote 的 `.xml`）、`noteexpress`（`.net`，知网的“NoteExpress”导出 `.txt`）。按扩展名选；`.txt`、`.xml` 看第一行：`%0 ` 开头是 `endnote-tagged`，`{Reference Type}:` 开头是 `noteexpress`，去掉开头的 BOM 与 `<?xml … ?>` 声明后以 `<xml>` 开头、下面是 `<records>` 的是 `endnote-xml`；对不上的告诉使用者不支持，不要改写成别的格式。除 CSL JSON 外，文件不是 UTF-8 时按 GB18030 读成文字再交。文件里的附件路径只用来配对同时交来的 PDF，不要去读或上传路径所指的文件。

两种办法，按情况选：

- **MCP 的 `import_bibliography`**：文件不大（`content` 最多 786,432 个字符）、不带 PDF、使用者同意直接导入时用。可以不给 `format`，由文献库按文件名与内容认；它同步导入，不预览，不配 PDF。
- **批次**（上文的步骤）：要先预览、要连同 PDF 一起交、或文件更大时用。

批次里只要有被拒收的文件（不是 PDF、加密、损坏），批次的结果就是 `partial`：其余条目照常入库，被拒的文件在报告里各有原因，把原因转告使用者即可，不用重做整批。

## 使用者点名要某几篇

使用者给出的是 DOI、文献的网址或标题，而不是文件时，有两种办法：

- **直接加入**：MCP 的 `add_literatures`，`text` 或 `lines` 每行一篇，最多 200 行。认出的同步加入文献库，一个标题对上几篇或没认出的列在 `not_added` 里，带原因与候选；把这些交给使用者，不要替他选。使用者只是要把这几篇加进来时用它。
- **批次**：使用者要先看认篇结果再决定，或要连同 PDF 一起交时，用格式 `lookup` 的批次：建批次时 `format` 为 `lookup`、`source` 为 null；数据是一份文本，每行一篇，一个批次最多 200 行。不要自己去查书目再改写成条目，认出是哪一篇由文献库来做。

预览要反复读，直到认篇结束。结果分四种：

- 认出的、库里已有的：确认后在文献库里。
- 可能是这一篇：一个标题对上了几篇。把候选的标题、第一作者、年份交给使用者挑，**不要替他选**。
- 没认出的：默认不入库。告诉使用者是哪几行，请他给出 DOI 或更完整的标题；只有他明确要求时才决定入库。
- 没有导入的行：不支持的网址、太短或太长的标题、重复的行，按行号原样告诉使用者。

`add_literatures` 也支持传入 `from_reference: { literature_id, reference_id, doi? }`，一次一篇。`reference_id` 是这篇文献参考文献表里那一条的序号 `reference_index`，写成字符串；用按需取用的 `document_inspect` 的 `reference-texts` 读这篇的参考文献就能看到。多篇时逐条调用，或把它们的 DOI 一起交给逐行的 `add_literatures`。它与 `text`、`lines` 互斥，从一篇文献已解析的参考文献里同步入库单篇：优先使用该条参考文献已解析出的 DOI（此时忽略可选的 `doi`）；若参考文献本身没有解析出 DOI，可使用请求里可选的 `doi`（须为合法 DOI 写法，按规范写法比较；不合法时拒绝），两样都没有时返回 `reference-without-doi`，归属不符返回 `reference-not-found`。结果返回 `{ outcome, literature_id, batch_id, title }`：已在文献库为 `in-library`，原为候选则直接收入库为 `collected`（两者都不建批次），库内没有则建单条 `lookup` 批次同步查书目入库为 `added`（来源均无书目时以参考文献解析出的题名、作者、年份、期刊与 DOI 入库并标为书目待补）；不会自动获取 PDF 或加入文件夹。

## 只有 PDF，没有书目文件

使用者给的是一个装着 PDF 的文件夹（或几个 PDF），没有 BibTeX、RIS 之类的导出文件时，用固定的程序，不要自己逐个上传：

```bash
python3 "$SKILL_DIR/scripts/import_pdfs.py" <PDF 所在的文件夹或文件>
```

程序收集给定路径下的 `.pdf`（不跟随符号链接），建一个只有文件的批次（格式 `file`），逐个交上去，触发预览并等认篇结束（`--wait` 秒，默认 600），然后打印摘要并停下，不确认。摘要分几类：

- **认出**、**已在库**：确认后在文献库里。
- **没认出**：确认后照样入库，以文件名为暂时的标题，标为书目待补。
- **需要决定**：“可能是这一篇”（标题对上了几篇）与“可能重复”（像库里已有的某篇）。请使用者在网页右下角“进行中”里点这一批的“决定”，**不要替他选**。“可能是这一篇”不决定时按没认出入库；“可能重复”不决定时不入库。
- **被拒绝**：不是合法 PDF、加密等，按原因计数并逐个列出文件名；这些文件不会入库。

把摘要告诉使用者，请他在网页右下角“进行中”里确认这一批（网页没开着时，把程序打印的批次页地址给他）。只有使用者明确说过“直接入库”时才加 `--confirm`；有需要决定的条目时，程序即使带了 `--confirm` 也不确认，请使用者先在“进行中”里决定。超过等待时间、中断或网络出错时，重跑同一条命令：它接着用同一个未确认的批次，已交过的文件不重交。

入库后还没认出的文献，可以用 [use.md](use.md#整理文献库) 的“识别书目”再认一次。

## 给库里已有的文献补 PDF

库里已经有某篇文献（已知它的 `literature_id`），使用者要把手里的一个 PDF 补给这一篇时，不要用单文件批次去猜认篇，直接指明 `literature_id` 补交：

- **经入库 HTTP 接口（能运行程序时用这条）**：向 `POST /api/v1/intake/literatures/<literature_id>/pdf` 流式发送 PDF 字节（头带 `Content-Type: application/pdf`、`X-Sciretriever-Protocol-Version: 1`、`X-Sciretriever-File-Name` 百分号编码文件名），文件内容不经过你的上下文。
- **经 HTTP 版 MCP（只在不能运行程序时用）**：按顺序调用 `begin_pdf_upload({ literature_id, sha256, byte_size, file_name? })` → 分块调用 `append_pdf_upload({ upload_id, offset, bytes_base64 })`（每块不超过返回的 `max_chunk_bytes`，默认 192 KiB；放弃时调 `discard_pdf_upload`）→ 调用 `supplement_pdf_upload({ upload_id })`。每块 base64 都要经过你的上下文，几 MB 的文件就要几十次调用。

两条路共用同一套通道与当天的开放批次，返回 `{ batch_id, file }`：

- 原先没有主 PDF：`file.status` 为 `uploaded`，该 PDF 成为这篇文献的主 PDF；若这篇文献原先是候选，补上 PDF 后会进入文献库。
- 原先已有主 PDF：不会覆盖。逐字节相同时 `file.status` 为 `existing`；内容不同时 `file.status` 为 `conflict`（`reason: "intake-file-conflict"`），把冲突如实转告使用者。

## 确认后读进度

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/confirm --data "$WORK_DIR/empty.json"
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/status --data "$WORK_DIR/empty.json"
```

使用者说要自己确认时不要调 `confirm`，请他在“进行中”里确认；之后用 `intake_batch_status` 看到状态变了再继续。

确认立即返回，后台书目入库还在继续。按接口说明轮询状态与进度，直到完成或需要处理文件，不能因一次返回还在运行就再次确认。书目处理中，文件清单会继续增长。入库本身不触发 PDF 获取或解析任务。

## 交文件

```bash
python3 "$SKILL_DIR/scripts/upload_files.py" <BID> <附件所在的文件夹>
```

附件文件夹是使用者指定的附件根目录，可以给几个。脚本读取当前待交清单：需要字节就上传，已有主 PDF 时只交摘要；不会替换已有主 PDF。优先匹配导出中的相对路径。仅有文件名时，只有候选唯一且大小与清单一致才使用；大小未知、同名歧义或大小不同都会跳过，不能猜一个 PDF 上传。

单个文件失败会记录并继续，末尾列出失败或跳过的文件与原因。408、429 有限重试；服务要求等得更久时留待稍后重跑。密钥失效时脚本会自动重拷一次（配置了 SSH 时）；仍失败就停下，照 [recovery.md](recovery.md) 处理。中断后重跑同一命令，按服务端当前清单继续，已接纳的文件不再上传；没有接纳的文件从头传。

## 结束与报告

文件齐全时批次自动完成。还有交不了的文件时先汇总给使用者；只有使用者同意留下这些缺失文件时才主动结束。“直接入库”不等于允许丢下文件：

```bash
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/finish --data "$WORK_DIR/empty.json"
python3 "$SKILL_DIR/scripts/connection.py" request POST /api/v1/intake/batches/<BID>/report --data "$WORK_DIR/empty.json"
```

报告才是实际结果：说明书目的新增、补全、已有、冲突、未接纳，以及文件的已上传、已有、冲突与未交。列出冲突和缺失文件，交给使用者决定；过期时间与状态转换查接口说明，不凭本机旧输出判断。
