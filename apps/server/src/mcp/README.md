# MCP 入口适配

把 Agent 要办的事提供为 MCP 工具：服务器本机的 stdio，与同一工作台地址上的 Streamable HTTP。两种传输用同一套工具与处理。列出来的就是全部。

## 内容入口

- [server.ts](server.ts)：服务、列出与调用、对象生命周期。HTTP 连接借用网页服务的 Application，每次调用按它自己那把钥匙的档位核对，关闭连接不关闭共享的服务；没有 `--maintenance` 的 stdio 只能读。
- [agent-tools.ts](agent-tools.ts)：工具的登记表，和哪几个只在 HTTP 上、只在有写作的服务里有。
- [access-classification.ts](access-classification.ts)：每个工具（与它的 `do`、有没有 `confirm`）要哪一档钥匙；启动时核对与登记表一致。
- [key-tier.ts](key-tier.ts)：把请求的钥匙（档位与名字）随 SDK 的 `authInfo` 交给它带来的调用，连接时的说明，档位不够时的一句回答。
- [gone.ts](gone.ts)：以前的工具名各对应现在的什么；用旧名字调用时回答一句话。
- [status.ts](status.ts)：`status` 工具：文献库能不能用，解析服务现在有没有应答，向哪些书目来源问。
- [tags.ts](tags.ts)：`tags` 工具：有哪些标签，一篇有哪些标签；加减标签在 `organize`。
- [image-content.ts](image-content.ts)：图片内容块：超过 2 MiB 时缩到长边 2,000 像素以内，仍超过就不给图。`read` 的页面图像与 `extraction/` 的图片资源共用。
- [extraction/](extraction/README.md)：只在 stdio 上的提取交付工具。
- [read/](read/README.md)：`read` 工具：一篇文献从手上最好的材料读，没解析过的直接读 PDF 自带的文字和页面图像；返回给模型读的文字，自己校验参数并说明错误。`server.ts` 只登记和转交。
- [find/](find/README.md)：`find` 工具：找文献，说明每篇能读到什么、为什么命中。
- [quote/](quote/README.md)：`check_quote` 工具：核对一句引文是不是原话、出自哪里。
- [look/](look/README.md)：`look` 与 `show` 工具：使用者打开着的网页在看什么，和放一处给他看。
- [annotate/](annotate/README.md)：`annotate` 工具：划线、写笔记，改、去掉、放回；只有 PDF 的也能划。
- [manuscript/](manuscript/README.md)：`manuscript` 与 `suggest` 工具：读使用者的稿件、在上面写批注；只在有写作的服务里列出。
- [add.ts](add.ts)：`add` 工具：把几行标识、标题或一个书目文件交给入库批次，等几秒，再用 `jobs/` 的说法给出结果。
- [jobs/](jobs/README.md)：`jobs` 工具：入库批次与后台任务合成一种“任务”，看结果，暂停、继续、重做、取消，撤回或恢复一次导入。
- [folders.ts](folders.ts)：`folders` 工具：列出、新建、改名、移动、删除文件夹；写操作经 `executeMaintenance`。
- [organize.ts](organize.ts)：`organize` 工具：先把文献、文件夹、标签和书目全部核对，排成一串改动，再逐项经 `executeMaintenance` 写；只因某一篇而整批被拒时改为逐篇，说明哪几篇没成。
- [export.ts](export.ts)：`export` 工具：书目，或笔记与划线，按次给出；`more` 只记位置和范围的校验码。
- [work/](work/README.md)：`get`、`discover`、`process` 工具：取 PDF、解析、翻译，到外面找，运行算子。
- [papers.ts](papers.ts)：一批 id 和 DOI 认成文献，一次读完，写错的全部说出来；一个文件夹里的文献。
- [agent-arguments.ts](agent-arguments.ts)：这些工具共用的参数检查；`ReadProblem` 的文字就是给 Agent 的说明。
- [agent-tool.ts](agent-tool.ts)：`read` 以外几个工具共用的返回拼法、错误说明、截短与署名行，以及服务交给工具的写入口、打开着的网页和去写作进程的路（`AgentHost`）。
- [place.ts](place.ts)：位置串的生成、解析与核对（材料种类、页、UTF-8 范围、文字校验值前 8 位），无状态；查找、核对引文、批注与指给使用者看都用它。
- [http.ts](http.ts)：Web 密钥认证后的 HTTP 协议会话与关闭；全库最多 64 个会话，满了关掉一个没有未完成请求的（先从会话最多的钥匙里、先选没有打开流的、再选最久没用的），都在干活时才返回 429；给打开的流定时送注释，客户端走了的会话提早关闭；不保存认证原值。
- [transport.ts](transport.ts)：SDK 1.27.1 的 exact-optional 类型适配，透传会话 ID、消息和生命周期，不实现第二套协议。

## 规则

- 返回是写给模型读的文字，不给错误码、校验值和字节区间；行首的 `▌` 表示这一行是工具写的。只有 `extraction/` 返回结构化的结果。
- 复用 `entry/` 与 Application 的操作，不在工具里实现平行的检索、下载或加工链。
- 看和改设置、校对、索引维护不给 Agent；新加工具先看能不能并进已有的一个。
- 全部工具的说明有总长度上限，由 `apps/server/test/mcp-tools.test.ts` 守住；去掉或改名一个工具时，在 `gone.ts` 里写一句。
- HTTP 每次请求核对 `Authorization: Bearer`（与网页登录共用比对、失败计数与锁定），不收查询串里的密钥，也不认只带 Cookie 的请求；认证头在交给 SDK 之前去掉。工作台关闭时先等 MCP 的调用做完，再关共享的服务；已经提交的任务由原来的服务管。

[上级目录](../README.md)
