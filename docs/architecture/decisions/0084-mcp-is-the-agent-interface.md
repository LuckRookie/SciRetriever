# ADR 0084：MCP 覆盖全部业务能力，CLI 只承担运维与批量

类型：决策（ADR）
负责：Agent 用哪个入口完成业务操作；CLI 保留哪些命令
状态：Accepted（2026-12-13，Owner 看过命令清单后：“照此执行”）

- Date: 2026-12-13
- 修订 [ADR 0033](0033-machine-interfaces-cover-web-capabilities.md)：
  - 背景与决策第 1 条“CLI 和 MCP 必须分别是 Web 业务能力的超集”，改为本 ADR 第 1 条：只要求 MCP 是超集；
  - 第 3 条“保留已支持命令、工具及请求格式”对 CLI 不再适用，改为本 ADR 第 2–3 条；
  - 其余各条不变：三端共用 Application/Entry、配置是产品能力、Browser 协作合同、大文件交付、Web 完备性、阅读服务独立验收。
- 依据：Owner 2026-12-13 在瘦身第三步同意“CLI 收窄”，看过本文命令清单后答复“照此执行”。
- Related：[ADR 0019](0019-agent-operable-application-and-sdk-model-runtime.md)、[ADR 0081](0081-accounts-each-with-own-library.md)

## 背景

ADR 0033 要求 CLI 与 MCP 各自覆盖 Web 的全部业务能力。实际使用中，Agent 通过 MCP 工作（项目 Skill 的脚本也走 MCP 与 HTTP，不调用 CLI 业务命令），CLI 主要用于启动服务、维护、配置和批量导入。每增加一项业务能力，仍要在 Web、MCP、CLI 三处各接一次，并维护三端一致的测试。

2026-12-13 测量：

- CLI 入口 `apps/server/src/cli/main.ts` 2,823 行，其中命令分派函数 `execute` 约 1,870 行，是仓库里最长的函数之一。业务命令只做参数解析和转发，业务实现与 MCP 共用 Entry。
- 测试中直接调用 `runCli` 的约 250 处，大多是配置（21 个文件）、维护（14）、存储（6）等保留命令；调用业务命令的约 40 处。三端一致性测试（`interface-*-parity`、`processor-interface-parity`）共约 2,340 行，`cli-main.test.ts` 759 行。
- 估计收益：源码减少约 1,000–1,300 行，测试净减约 1,500–2,000 行（以审查后的实际数字为准）；此后新增业务能力只需接 Web 与 MCP。

## 决策

1. **MCP 是 Agent 的业务入口。** 同一授权、配置与运行条件下，Web 业务能力包含于 MCP（ADR 0033 第 1 条的比较方法不变）。HTTP 机器接口按现状保留。
2. **CLI 只保留以下命令：**
   - 启动与连接：`web`、`mcp`、`browser session`、`jobs runtime`；
   - 存储与维护：`storage …`、`maintenance …`、`document parse`（重新解析，属维护）；
   - 配置：`config …`（含 `status`、`test`、`read`、`preview`、`publish`、`credential`、`probe`）；
   - 批量导入导出与建档：`import …`、`export …`、`archive build|status|resume|translate|issues|issue-count|stats|events|resolve`；
   - 任务运维：`jobs list|show|inspect|pause|cancel|resume|retry`（查看与控制已有任务，不创建业务任务）。
3. **以下 CLI 业务命令删除，由 MCP 提供：** `discover`、`metadata lookup`、`sources statistics`、`complete`、`literature …`、`document`（除 `parse` 外的读取与发布）、`context`、`analysis`、`extraction`、`form-drafts`、`library`、`acquire-pdf`、`jobs create|submit|run|create-request|resolve`、`tags`、`filters`、`folders`、`marks`、`attachments`、`notes`、`processors`。删除前逐条核对 MCP 已有等价工具（参数、结果、错误、授权一致）；没有等价工具的，先补 MCP 工具再删 CLI 命令。
4. **测试。** 删除的 CLI 命令，其测试改由 MCP 或 Application 入口承担同一行为，不因删除入口而失去业务覆盖；三端一致性测试改为 Web 与 MCP 两端。
5. **文档。** `docs/guides/agent-interface.md`、各指南中的 CLI 示例改为 MCP 示例；`--help` 只列保留命令。

## 影响与验证

- 依赖已删 CLI 命令的外部脚本需要改用 MCP 或 HTTP。仓库内 `skills/sciretriever/scripts` 不受影响（实施时再核对一次）。
- 验收：删除后 `pnpm full` 通过；每条删除的命令在 MCP 有对应工具的测试；`execute` 退出超长函数清单或显著缩短；棘轮无变差项。
- 不改变 MCP 的只读与写入授权模式，不新增工具权限。
