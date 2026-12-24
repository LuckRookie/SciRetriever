---
name: sciretriever
description: 代使用者使用自己的 SciRetriever 文献库（literature library, papers, PDF）。使用者要把书目或 PDF 导进文献库（Zotero 的库或分类、BibTeX/RIS 等导出文件、一个文件夹的 PDF、DOI 列表、参考文献），检索与阅读文献、问“这篇”“这段”“我正在看的”讲了什么，读写批注与划线，整理文件夹、标签与筛选，导出书目，看他在这里写的 LaTeX 稿件并提修改意见，主题搜索与引用扩展，获取 PDF、解析全文、翻译与加工，或查看任务为什么失败时使用。Use for Zotero import, citations, highlights, the user's own manuscripts and the papers the user is currently viewing.
---

# SciRetriever 文献库

你与使用者的浏览器连接同一个 SciRetriever 地址：HTTP 版 MCP（`/mcp`）与入库接口都凭使用者账号的 Agent 钥匙（`sra_` 开头，由使用者在网页上允许后经 `connection.py setup --approve` 直接写进本机文件）或管理员的原 Web 密钥（服务启动时写进服务器的 `~/.sciretriever/web-key`）；你只引用连接设置里记的密钥文件路径，不读出内容。按使用者给出的地址连接，不猜地址或端口。第一次连接、装 skill 与 MCP 见安装说明 `<地址>/agent/install.md`（与 GitHub 上 `docs/agent/install.md` 是同一份，下文简称“安装说明”）。

## 约定

- `SKILL_DIR`：本文件所在的目录。`CONFIG_DIR`：连接设置的目录。安装时指定过别的目录，就记在本 skill 的 `connection-dir` 文件里；没记时是 `~/.config/sciretriever`。脚本省略 `--config-dir` 时就用它。`WORK_DIR`：你自己选的一个私有临时目录。
- Python 命令：Linux、macOS 用 `python3`，Windows 用 `py -3` 或 `python`。
- **skill 的版本**：从文献库装的 skill，标题下面写着版本号。MCP 连接时会说文献库现在的版本；与这里不同，或这里没有版本号，就是旧了：先问使用者要不要更新，他同意后运行 `python3 "$SKILL_DIR/scripts/connection.py" update`，再重新读本文件。它只更新 skill，不动钥匙与 MCP 登记。
- **钥匙的档位**：Agent 钥匙分只读、整理与导入、联网与加工三档，后一档包含前一档；连接时会告诉你是哪一档，使用者可以随时改，以调用结果为准。回答“没有做。这把钥匙……是……档”（入库接口是 403 `agent-key-tier`）时什么都没有做：把要哪一档告诉使用者，请他在网页“设置 → Agent 与扩展”里改，改完再调用一次，不用重新连接；不要换别的工具或密钥绕过。
- **按需取用的工具**：HTTP 版 MCP 只列出常用的核心工具。文中提到的工具不在你的工具列表里时，它是按需取用的：`more_tools({})` 列出类别（阅读与全文 `reading`、整理 `organize`、入库 `intake`、任务 `tasks`、加工与翻译 `processing`、提取 `extraction`、校订 `proofread`、配置只读 `configuration`、维护 `maintenance`），`more_tools({topic})` 取那一类工具的定义，`more_tools({tool})` 单取任一核心或按需工具的完整定义；随后只读工具用 `call_readonly_tool({name, arguments})` 调用（服务端校验工具与具体操作，拒绝非只读），写入/联网/加工工具用 `call_write_tool({name, arguments})` 调用（旧名 `call_tool` 保留为 `call_write_tool` 别名）。修改配置、凭据或探测来源不在 MCP 提供，请使用者在网页或本机命令行操作。
- 调 MCP 工具时，客户端里已接上 MCP 就直接调；没接上时用 `python3 "$SKILL_DIR/scripts/connection.py" mcp <工具名> --args @<JSON 文件>`。参数写进文件再传，Windows 的 PowerShell 也不会弄坏引号；工具返回业务失败（`isError: true`）或 JSON-RPC 错误时命令以非 0 退出并把错误写到 stderr（stdout 保留原响应）。
- 入库接口的请求文件外层都是 `{"protocol_version":1,"request":…}`；`empty.json` 指 `{"protocol_version":1,"request":{}}`。

## 先读哪篇

| 要做的事                                        | 读                                      |
| ----------------------------------------------- | --------------------------------------- |
| 第一次连接、装好 skill 与 MCP                   | 安装说明                                |
| 把书目导出文件、DOI 列表、参考文献导进来        | [import.md](import.md)                  |
| 使用者给的是 PDF 或导出文件（含文件夹）         | [import.md](import.md#使用者给的是文件) |
| 数据在 Zotero 里                                | [source-zotero.md](source-zotero.md)    |
| 检索、阅读                                      | [use.md](use.md)                        |
| “这篇”“这段”“我正在看的”，或要把对象指给人看    | [use.md](use.md#共同视野)               |
| 主题搜索、引用扩展                              | [use.md](use.md#搜索与扩展)             |
| 加入、移出、删除、识别书目                      | [use.md](use.md#整理文献库)             |
| 划线与笔记                                      | [use.md](use.md#批注)                   |
| 看他写的稿件，提修改意见，核对稿件里的引用      | [writing.md](writing.md)                |
| 文件夹、标签、保存的筛选、导出书目              | [organize.md](organize.md)              |
| 附件                                            | [organize.md](organize.md#附件与笔记)   |
| 找出并合并疑似重复的文献                        | [organize.md](organize.md#疑似重复)     |
| 获取 PDF、解析全文                              | [use.md](use.md#获取-pdf-与解析全文)    |
| 任务进度与失败原因、取不到 PDF 之后、加工、翻译 | [tasks.md](tasks.md)                    |
| 请求失败、密钥失效、中断后继续                  | [recovery.md](recovery.md)              |

工具的参数、返回与错误码以 MCP 的工具定义为准；入库接口以 `GET <地址>/api/v1/intake/instructions` 为准。这里讲执行顺序与判断。单篇网页收藏由使用者用浏览器扩展完成，不由你模拟。

## 始终遵守

- **密钥只经密钥文件进请求头**：不打印、不写进对话、网址、命令行参数或日志。HTTP 是明文，只在可信网络或 SSH 端口转发中使用。
- **只做使用者要求的范围。** 范围不明确（整库还是某个分类、要不要 PDF）先问。他要先看再导时，在发起之前问清楚：入库、获取 PDF、解析全文发起之后一路跑完，中间不停下等人。
- **要他看某篇文献、某一段或某个文件夹时用 `show`**（见 [use.md](use.md#共同视野)）。只在它说没有打开着的网页时才给网页地址。
- **联网、费用与写库先问。** 访问外部书目来源、获取 PDF、解析全文、加工与翻译要使用者明确同意，同意只对他说的那批有效。删除前说清能否恢复。
- **以服务端的当前状态为准。** 中断或出错后先读批次或任务的状态，再继续。提交返回只表示后台已开始，不等于完成。
- 入库可以命中已有文献、补全未填写的字段；不替换已有主 PDF：内容不同的 PDF 挂成这篇的附件（`attached`），照实报告“与主 PDF 不同，已作为附件保存”，要换成主 PDF 由使用者决定（[import.md](import.md#结果怎样处理)）。
- 导入与上传程序遇到连接中断、5xx、`intake-unavailable` 等暂时性失败会自动按退避重传（最多 3 次，业务拒绝不重传）；所有待交文件交齐后自动等待并结束批次（`/finish`），若有本地缺件或上传失败的文件则保持批次运行并打印结束命令，由使用者决定补齐后重跑还是手动结束；日后仍可为单篇文献单独补交 PDF。
- 不读、不传使用者的浏览器 Cookie 或其他外部服务的凭据。
