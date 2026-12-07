# 从 Zotero 导入

在装了 Zotero 的那台电脑上运行 `scripts/zotero_import.py`。它只读 Zotero 的本地接口，不写 Zotero、不改它的设置，把条目、分类、附件原样交给文献库的一个批次，再把 PDF 传上去。搬运全部由程序完成；你负责启动它、回答它的问题、转告结果。文献库认完篇目就入库，不等人确认；各项怎样处理与报告见 [import.md](import.md#结果怎样处理)。

程序只用 Python 标准库，Windows、macOS、Linux 都能运行。它用 `CONFIG_DIR` 里的连接设置，密钥不出现在命令行与输出里。Zotero 的地址默认 `http://localhost:23119`，用 `--zotero` 改；不要自己去试别的地址。本地接口要 Zotero 7；使用者用的是更早的版本时，照实告诉他要先升级，不要反复让他去开设置。

## 先停下来问

- **读他的 Zotero 之前**，先问使用者是否同意，以及要导哪个库、哪些分类。整库还是几个分类不清楚时，不要替他决定。
- 程序报告连不上 Zotero 时，把它给出的打开办法原样转告使用者（Zotero 设置 → 高级 → 允许此计算机上的其他应用程序与 Zotero 通讯），等他打开后再运行。
- 数据文件夹不在默认位置（`~/Zotero`）、程序报告大量 `storage-folder-missing` 时，问使用者 Zotero 的数据文件夹在哪里（Zotero 设置 → 高级 → 文件和文件夹），用 `--data-dir` 指定。
- 链接附件使用相对路径（`attachments:...`）、程序读不到 Zotero 的链接附件根目录而报告 `linked-base-unknown` 时，问使用者 Zotero 的链接附件根目录在哪里（Zotero 设置 → 高级 → 文件和文件夹 → 链接附件根目录），用 `--linked-base` 指定。

## 步骤

1. **只在第一次或出错时探测**：`python3 "$SKILL_DIR/scripts/zotero_import.py" probe`。输出一份 JSON，只有字段名、类型、计数与枚举值，没有标题、作者、文件名或路径，可以原样交给使用者或维护者。`checks` 里每一项为 `confirmed`、`differs` 或 `unknown`，并标明 `blocking`（是否挡住导入）与 `detail`（退路或原因）；只有 `blocking_differs > 0` 时把这份输出交给使用者、先不要导入，其余非挡路差异照常导入并在给使用者的摘要里列出。
2. **列出库**：`python3 "$SKILL_DIR/scripts/zotero_import.py" libraries`，每行是库的代号（`user` 或 `group:<编号>`）、名称与条目数。要按分类导入时，再列出分类：`libraries --library <代号>`，每行是分类编号与它的完整路径。把名称给使用者选，用代号与编号运行。
3. **交数据**：`python3 "$SKILL_DIR/scripts/zotero_import.py" import --library <代号> [--collection <分类编号>]…（要几个分类就写几次 `--collection`，每次一个编号） [--data-dir <数据文件夹>] [--linked-base <链接附件根目录>]`。选了分类时包括它的子分类。程序建批次、分段交条目与分类、把独立 PDF（存储附件与链接 PDF 附件）交上去、触发预览，打印批次编号与批次页的地址。文献库随后认篇并自动入库。
4. **传文件**：`python3 "$SKILL_DIR/scripts/zotero_import.py" files [--data-dir <数据文件夹>] [--linked-base <链接附件根目录>]`。只上传文献库待交清单里的文件：先用 Zotero 接口给出的文件；接口没给出时，存储附件找数据文件夹里的 `storage/<附件编号>/`，链接附件按 `data.path` 找（绝对路径直接用，`attachments:` 开头的相对路径按 `--linked-base` 或 Zotero profile 的 `prefs.js` 里的 `extensions.zotero.baseAttachmentPath` 还原）。只接受普通 `.pdf` 文件且不跟随符号链接，找不到就计为未交并按原因汇总，不猜。
5. **报告**：把程序的摘要（成功数、未交数及原因）告诉使用者；结果以批次报告为准（[import.md](import.md)“结束与报告”）。还有未交的文件时，由使用者决定是补齐后重跑 `files`，还是在网页上结束批次。

中断后重新运行同一条命令即可：`import` 会接着用同一个批次，已交的独立 PDF 不重传；`files` 从文献库当前的待交清单继续，已接纳的文件不重传。程序在 `CONFIG_DIR` 里只记一个批次的编号、所选的库、数据文件夹位置以及显式指定的链接附件根目录（`zotero-import.json`），所以一次只导一个库：`files` 传完再导下一个库。

## 带不过来的内容

- 批注：首选 PDF（存储附件与链接 PDF 附件相同）上的高亮、下划线导成高亮（带原文），区域批注导成框选，评论导成笔记。只在这个 PDF 交上去、并与文献库里这篇的主 PDF 逐字节相同时导入，所以要等 `files` 传完文件才有。便签、文字框、手绘、其他附件或独立 PDF 上的批注、超过 20,000 字的评论不导入；以前导入过的不重复，使用者在文献库里删掉的不会回来。程序在 `import` 后打印可导入的条数，在 `files` 后打印已导入的条数和不导入的原因，以批次报告的“批注”为准。
- 笔记、网页快照等非 PDF 附件（含非 PDF 的链接文件）、网址链接（`linked_url`）、同一条目的其他 PDF、回收站里的条目只计数，在预览与报告的“不导入的内容”里。

## 只想要书目时

使用者不需要分类、批注与 PDF 时，也可以从 Zotero 导出 BibTeX 或 RIS（勾选导出文件），按 [import.md](import.md) 的“使用者给的是书目导出文件”导入；或者由他自己把导出文件连同附件文件夹拖进网页“找文献 → 文件”。分类的层级与批注这样带不过来。
