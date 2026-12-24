# 写作

单独的写作进程：保存稿件，让几个页面同时编辑同一份，安排编译，写进引用。它不打开任何文献库，也不读账号库；请求由门户核对登录后转来，身份只看门户给的内部请求头。

## 内容入口

- [main.ts](main.ts)：子进程入口。门户经 IPC 发 `start` 与 `stop`；门户不在了，它写完也退出。
- [server.ts](server.ts)：私有 Unix socket 上的 HTTP 与 WebSocket，进程的组装与关闭。
- [http.ts](http.ts)：`/api/writing/*` 的路由、错误代码、文件与 PDF 的发送。
- [manuscripts.ts](manuscripts.ts)：稿件能做的每件事，每次都先核对这个账号的身份；[errors.ts](errors.ts) 是拒绝的代码与状态。管理员看、转交停用账号的稿件也在这里，管理员身份由门户核对。
- [rooms.ts](rooms.ts)：正在用的稿件。改动的接收、落盘、转发与“已保存”。
- [document.ts](document.ts)：Yjs 文档里的文件：读出、改动，以及页面的一次改动是否只动了文字。
- [presence.ts](presence.ts)：谁开着稿件、光标在哪里；[message.ts](message.ts)：发给页面的一条消息。
- [store.ts](store.ts)：`writing.sqlite` 的读写；[schema.ts](schema.ts)：表，以及从旧版本升级，升级前留一份副本。
- [history.ts](history.ts)：什么时候留一版、比较、恢复；[history-store.ts](history-store.ts)：历史的表。
- [notes.ts](notes.ts)：批注能做的每件事；[note-store.ts](note-store.ts)：批注的表；[places.ts](places.ts)：一段字在正文里的位置，以及删掉的字放回来时重新对上。
- [agents.ts](agents.ts)：`agent/` 各条，Agent 替主人读稿件、写批注；每次都重新核对开关、身份与稿件。写批注用 `notes.ts`，附带的引用在 [note-cites.ts](note-cites.ts) 换成引用键。
- [versions.ts](versions.ts)：逐条重放，得出一版里每个文件的改动；两版之间一个文件的改动。
- [changes.ts](changes.ts)：一段文字的改动怎样合成（相邻的先并）、撤回一处时换算位置，纯函数。
- [assets.ts](assets.ts)：附件的接收与按内容存放；[mirror.ts](mirror.ts)：`files/` 下的普通文件；[paths.ts](paths.ts)：路径是否已被占用。
- [archive.ts](archive.ts)、[zip-read.ts](zip-read.ts)：导入与导出。
- [bibtex.ts](bibtex.ts)、[citations.ts](citations.ts)、[surnames.ts](surnames.ts)：书目条目、认同一篇、起引用键。[bibliography.ts](bibliography.ts)：几篇一起写进哪个 `.bib`、怎么写。
- [latex.ts](latex.ts)：主文件、书目文件与引用数。
- [compiling.ts](compiling.ts)：什么时候编译、排队与取消、记录结果；[lines.ts](lines.ts)：行号随后来的改动换算。
- [compile/](compile/README.md)：编译一次：隔离环境、引擎、日志与位置对应。

## 不能破坏的规则

- **先落盘，再告诉别人**：改动提交到 `writing.sqlite` 之后，才转给其他页面、才回报条数。提交失败的稿件整份移出内存，页面断开，重连时补发。
- 页面只能改文件里的文字；增删改名只由本进程做。不合规的改动不留在内存里。
- 逐条的改动只在留成一版的同一个事务里并掉；历史失败不影响保存。
- 身份能做什么只在 `manuscripts.ts` 判断；身份一变，那个人的页面立刻断开。
- 批注不进文档；采用时换字、写书目与记下“已采用”在一个事务里。
- 带 Agent 名字的请求只能走 `agent/`，没有名字的走不了；`agent/` 里没有哪一条改动正文、文件或批注的处理状态。
- 附件先写好、同步到磁盘，再写引用它的那条记录。
- `files/` 不作为读取来源，写它失败不影响保存。

zip 的读取自己写：是否加密、是不是链接只有目录区说得清，`fflate` 不报告这两样，解析模块里的读取又要把整包放进内存。导出用 `fflate`。

[服务端源码地图](../README.md)
