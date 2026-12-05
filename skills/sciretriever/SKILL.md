---
name: sciretriever
description: 代使用者入库、使用文献库。用户要求连接自己的 SciRetriever、把指定范围的书目和 PDF 入库，或经 HTTP 版 MCP 检索与阅读文献、搜索主题与扩展引用、整理文献库（加入、移出、删除）、获取 PDF 与解析全文时使用。
---

# SciRetriever 文献库

你与使用者的浏览器连接同一个 SciRetriever 地址。HTTP 版 MCP（`/mcp`）与入库接口都凭文献库的 Web 密钥：服务启动时写入 `~/.sciretriever/web-key`，Agent 只引用密钥文件路径、不读出内容；在另一台电脑经 SSH 端口转发访问时，经 SSH 拷到本机 `~/.config/sciretriever/web-key`（见安装说明（`<地址>/agent/install.md`，与 GitHub 上 `docs/agent/install.md` 同一份））。按使用者给出的地址连接，不猜服务器地址或端口。

## 先读哪篇

| 要做的事                                  | 读                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| 第一次连接、装好 skill 与 MCP，或密钥失效 | 安装说明（`<地址>/agent/install.md`，与 GitHub 上 `docs/agent/install.md` 同一份） |
| 代使用者把书目与 PDF 入库                 | [import.md](import.md)                                                             |
| 只有 PDF，没有书目文件                    | [import.md](import.md#只有-pdf没有书目文件)                                        |
| 数据在 Zotero 里                          | [source-zotero.md](source-zotero.md)                                               |
| 检索、阅读                                | [use.md](use.md)                                                                   |
| 看使用者正在看的页面、把对象指给人看      | [use.md](use.md#共同视野)                                                          |
| 主题搜索、引用扩展                        | [use.md](use.md#搜索与扩展)                                                        |
| 加入、移出、删除、识别书目                | [use.md](use.md#整理文献库)                                                        |
| 读写批注（划线、笔记）                    | [use.md](use.md#批注)                                                              |
| 获取 PDF、解析全文                        | [use.md](use.md#获取-pdf-与解析全文)                                               |
| 请求失败、中断后继续                      | [recovery.md](recovery.md)                                                         |

接口的请求、结果、格式、上限与错误码以连接后的 `GET <地址>/api/v1/intake/instructions` 为准。这里讲执行顺序与判断。单篇网页收藏使用浏览器扩展，不由 Agent 模拟扩展操作。从 Zotero 导入用固定的导入程序，见 [source-zotero.md](source-zotero.md)。

## 始终遵守

- **密钥只通过私有文件传入请求头**，不打印、不写进对话、网址查询串、命令行参数或日志；HTTP 明文传输只在可信网络或 SSH 端口转发中使用。
- **只做用户要求的范围。** 范围不明确（整库还是某个分组、要不要 PDF）先问。用户说要先看再导时，预览后停下，等用户确认。
- **以服务端的当前状态为准。** 中断或出错后先读批次状态和待交文件清单，再继续。确认返回只表示后台入库已启动，不能当作完成。
- 入库可以命中已有文献、补全未填写的字段；不替换已有主 PDF。只处理使用者指定的范围，冲突报告给使用者。
- 不读、不传用户的浏览器 Cookie 或其他外部服务的凭据。
