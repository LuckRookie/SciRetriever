# 命令行入口

将运维与批量操作命令行参数转换成统一应用操作，并呈现结果、退出码与配置交互。业务查询与编辑由相邻的 `mcp/` 入口提供。

## 内容入口

- [main.ts](main.ts)：命令树、参数解析和按职责拆分的入口分派。仅保留启动与连接（`web`、`mcp`、`browser session`、`jobs runtime`、`doctor`）、账号运维（`accounts reset-password`）、存储与维护（`storage …`、`maintenance …`、`document parse`）、配置（`config …`）、批量导入导出与建档（`import …`、`export …`、`archive build|status|resume|translate|issues|issue-count|stats|events|resolve`）以及任务运维（`jobs list|show|inspect|pause|cancel|resume|retry`）；未列出的命令返回 `invalid-command-input`（退出码 2）。`web` 在读取配置、打开或创建 catalog 之前核对 MuPDF、`flock` 与 `prlimit`（与 `doctor` 共用 `entry/doctor.ts` 的 `startupParts`），缺任何一样就以退出码 4 拒绝启动并逐项列出取得的办法。
- [fill-abstracts.ts](fill-abstracts.ts)：`maintenance fill-abstracts` 的参数与运行到底。
- [accounts.ts](accounts.ts)：账号库跨进程排他锁打开（供 `web-supervisor.ts` 与停服运维共用）以及 `accounts reset-password` 本机停服重设密码命令。
- [upgrade-libraries.ts](upgrade-libraries.ts)：多库增补集升级与 `storage upgrade-libraries` / `schema-*` 命令实现，同时供 [web-supervisor.ts](web-supervisor.ts) 在库进程因 `catalog-addition-required` 退出时自动补库并重启一次。
- [web-supervisor.ts](web-supervisor.ts)：门户前台父进程，持有对外 TCP 监听与带排他锁的账号库，按账号 ID 管理库进程 Map、处理配置换代与异常退避，并在关闭时并行收尾。
- [library-ready-wait.ts](library-ready-wait.ts)：库进程启动或重启期间的有界就绪等待辅助（默认 15 秒上限、超时返回 `library-restarting` 与 `Retry-After`，且等待时不占准入锁也不阻塞其他账号）。
- [web-worker.ts](web-worker.ts)、[web-worker-runtime.ts](web-worker-runtime.ts)：私有 IPC 库子进程入口与生产生命周期；只在私有 Unix socket 上监听并信任门户身份头，不是用户子命令。
- [writing-process.ts](writing-process.ts)：写作进程的启动与看管：第一个写作请求时启动，意外退出后由下一个请求重新启动，关闭时等它写完。
- [drain-tail.ts](drain-tail.ts)：有界地等一条 Promise 队列排空，关闭时用来写完用量记录。
- [portal-resource-ipc.ts](portal-resource-ipc.ts)：库进程侧的资源总闸 IPC 客户端与经 IPC 转发的 `PortalNetworkBudgetCoordinator`（继承 `NetworkBudgetCoordinator`），用于把名额与网络预算请求转发至门户父进程。
- [writing-ask-ipc.ts](writing-ask-ipc.ts)：库进程替 Agent 向门户问稿件的一对进程间消息（`writing-ask`、`writing-answer`）的两侧。账号由门户按“消息从哪个库进程来”认定，消息里写了也不看；等待有时限，取消或关闭时都结束。
- [web-worker-start.ts](web-worker-start.ts)：库进程收到的第一条消息的核对。
- [web-access.ts](web-access.ts)：统一 Web 启动参数与可选密码环境变量；默认对外监听，无密码时由 HTTP access owner 生成 API key，成功启动后显示。
- [browser-session.ts](browser-session.ts)：持续机器连接的有界 NDJSON 适配；按行返回结果，退出时撤销会话。
- [config-center.ts](config-center.ts)：配置中心操作。
- [config-ui.ts](config-ui.ts)：终端配置界面。

## 放置边界

命令分派复用 Application/Entry，配置规则归 `configuration/`；不要在命令分支中复制下载、解析或业务查询实现。

- `jobs runtime` 操作显式连接的 Web 执行器，`browser session` 可持续观察和控制其 Browser。
- `storage schema-inspect --catalog PATH` 列出增补集、回填进度和额外对象。缺少本版本需要的增补集时返回 `catalog-addition-required` 和 `addition`。`storage schema-apply --catalog PATH --addition NAME` 只接受本版本声明的增补集。`storage upgrade-libraries [--check]`（不接受 `--account`）只读 `config.toml` 与 `accounts.sqlite`，列出管理员与所有成员（含已停用）的库；加 `--check` 时仅以只读方式（不取 runtime 或写锁，不改库内容）检查各库是否缺增补集，全部就绪或未初始化退出码 0、有缺项或失败退出码 3；不加 `--check` 时逐库补齐缺失的声明增补集，占用时立即报 `write-admission` 错误而不等待，任一库失败退出码非 0 且其余库继续完成。
- `import metadata` 在本进程同步完成书目入库，不恢复或过期其它批次；`import bibliography --request FILE|-` 与 `import lookup --request FILE|-` 同样同步完成，输出 `{protocol_version:1,result}`；`import pdf` 与 `import supplement-pdf` 流式读取显式路径或 stdin，没有 16 MiB 上限。
- `export metadata` 导出 BibTeX/BibLaTeX/RIS/CSL JSON 或单篇元数据；`export pdf` 导出主 PDF 到显式路径或 stdout。
- `archive build|resume|resolve|translate` 提交建档任务并在本进程等待其完成；`archive status|issues|issue-count|stats|events` 通过只读 `QueryApplication` 查询。
- `jobs list|inspect --request FILE|-`、`jobs show JOB_ID` 与 `jobs pause|cancel|resume|retry JOB_ID` 用于查看与控制已有任务，不创建业务任务。

[上级目录](../README.md)
