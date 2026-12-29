# 应用任务控制

承接应用级任务执行、审计和只读过程投影。`jobs/` 管理持久任务；`operations.ts` 记录操作身份、允许的范围标识和固定任务目标的逐篇映射事件；`agent-traces.ts` 保存有界脱敏过程，并在会话结束满 7 天后清理。任务累计用量与结果独立保留。

## 下级目录

| 目录                    | 职责               |
| ----------------------- | ------------------ |
| [jobs/](jobs/README.md) | 持久任务与加工调度 |

`restart-admission.ts` 提供运行时的 intent/activity 共享与排他交接许可，覆盖提交、前台工作、探针和已登记任务的继续执行；准入不替代业务写锁，不以查询为空代替资源排空。

准入等待前复制普通请求数据；异步字节流、信号、函数与类实例按原对象传递，保留流协议和取消能力。

## 放置边界

生产对象图与应用生命周期组装在 bootstrap；用户操作编排在 entry；持久化执行记录在 storage/execution。

[上级目录](../README.md)

`conversation-record.ts` 约束原始可见会话记录：保留普通文本和工具 JSON 格式，排除凭据、图片字节与隐藏推理，明确标记截断；`agent-traces.ts` 仍负责持久化队列、2 MiB 会话上限和 7 天清理。

`browser-steps.ts` 保存并读取 Agent 在浏览器里的每一步与它决定时看到的截图：写入不等待、不失败，截图在库目录的 `agent-frames/`，随会话一起清理；`presentBrowserSteps` 把它们写成任务页一篇的过程里的样子。

`source-results.ts` 是任务来源汇总与来源统计共用的纯归约器；`source-statistics.ts` 从既有事件按固定水位分页读取，既不回填历史，也不探测来源。

`portal-gate.ts` 定义门户总闸在库进程侧的跨模块中性名额租约接口（`model`、`parsing`、`browser`、`lane1`、`lane2`），单库模式不注入该接口，保持进程内原有上限与调度。

`concurrency-gate.ts` 是进程内先来先得的并发上限，排队可随信号取消；建档第二道与 MuPDF 子进程共用这个实现，各有各的名额。
