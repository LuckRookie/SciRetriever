# 测试目录与本地试验场

`tests/` 保存随 Git 分发的、可复用的离线测试材料。当前主要是 `fixtures/`：自动化回归依赖的合成输入，不能将整个 `tests/` 忽略或移出 Git。

| 位置                               | 用途                                                                            | Git 管理 |
| ---------------------------------- | ------------------------------------------------------------------------------- | -------- |
| `apps/*/test/`、`packages/*/test/` | 可重复执行的 TypeScript 回归测试（Vitest），使用 fake、合成输入或 loopback 服务 | 是       |
| [`tests/fixtures/`](fixtures/)     | 供回归测试共享的合成响应、兼容样本和协议输入                                    | 是       |
| `sandbox/cases/`                   | 本机真实测试场景、手工步骤和一次性脚本                                          | 否       |
| `sandbox/runs/`                    | 每轮测试的输入、原始日志、截图、下载/解析产物及隔离测试库                       | 否       |
| `sandbox/reports/`                 | 本机阶段测试、故障诊断和验收报告                                                | 否       |
| 系统临时目录 `sciretriever-*`      | 自动化回归的临时 home、合成数据库及短期工具中间文件                             | 否       |

## 本地真实测试

`sandbox/` 是仓库根目录下的本机试验场，整个目录由 `.gitignore` 忽略，不随 GitHub 仓库分发。新 checkout 可按需要创建：

```bash
mkdir -p sandbox/cases sandbox/runs sandbox/reports
```

真实供应商、Browser、MinerU、LLM 或生产数据测试，经用户明确授权后在这里组织；每轮在 `sandbox/runs/` 下使用独立目录，例如 `2026-10-12-mineru/`。这只是存放约定，不增加专用运行器；脚本仍调用项目正式 CLI/SDK，并在用例或报告中写明运行命令和实际数据位置。默认使用隔离测试库，生产库操作仍需明确授权。

`pnpm test`、`pnpm full` 和从仓库根目录直接执行的 `pnpm exec vitest` 都通过 `vitest.config.mjs` 排除 `sandbox/**`，即使文件名是 `*.test.ts` 也不会被自动收集。格式化和 lint 同样忽略该目录。真实测试脚本由操作者显式运行，不挂入 CI；安装包只收录各 workspace 声明的构建产物。

本地报告可以引用本地运行材料。公开文档只引用本说明，或将具体报告路径标注为“不随仓库分发”，不建立指向私有文件的 Markdown 链接。已有系统临时目录中的运行数据保留原位置，后续测试使用本约定；迁移报告不等于迁移运行中的服务、数据库或资产。

从真实测试发现的 bug 应提炼为可共享的合成回归，加入模块 `test/`，需要共享输入时再放入 `tests/fixtures/`。不要将真实响应、凭据、文献正文或本机测试报告直接加入公共测试目录。

测试记录不成为需求、ADR 或当前能力承诺；需要长期维护的结论提炼到所属文档。用户授权和外部访问边界见 [HARNESS](../HARNESS.md)。

## 测试分级

何时跑哪一级、全量与复跑的规则见 [HARNESS §6.1](../HARNESS.md#61-测试分级与运行时机)，本节只写命令。网页测试大多真起服务与浏览器，单个文件 10 秒到十几分钟。各文件的实测耗时记在 [`test-tiers.json`](test-tiers.json)，分级与预算都按它估算：

| 级别 | 命令                                                                    | 跑什么                                                                                                           | 本机大约耗时 |
| ---- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------ |
| 快检 | `pnpm test:fast`                                                        | `pnpm quick`（格式、lint、类型、棘轮），加上单文件实测不到 10 秒的测试与未测量的新文件                           | 几分钟       |
| 相关 | `pnpm test:related`（`--with-slow` 才带慢测试）与任务里点名的浏览器测试 | 与 HEAD 相比改过的源文件经导入关系牵到的测试；慢测试默认不跑并说明。浏览器测试读构建产物，导入关系看不出，须点名 | 视改动       |
| 慢测 | `pnpm test:slow`                                                        | 单文件实测 60 秒以上的测试（截图与设计规则、阅读流畅度、加工流程等）                                             | 约 1 小时    |
| 全量 | `pnpm test`                                                             | 全部                                                                                                             | 1 小时以上   |

- `pnpm test:tiers` 列出各级的文件数与耗时；跑过一轮后用 `node scripts/test-tiers.mjs measure` 按本机 Vitest 的结果缓存更新 `test-tiers.json`，随代码提交。`fast --measured-only` 只选实测过的快测试，CI 的推送一级用它。
- 跑浏览器测试之前先 `pnpm build`（服务端产物与网页资源），否则会因产物过时失败。

### 预算闸门

[`scripts/test-guard.mjs`](../scripts/test-guard.mjs) 经 `vitest.config.mjs` 接入，任何经本仓库配置启动的 Vitest 运行（`pnpm test`、`vitest run`、`vitest related`、上面各级命令，不论 `--reporter` 怎么设）都先经过它。它拿到 Vitest 实际选中的文件，按 `test-tiers.json` 估算挨个跑的时间（未测量的按 30 秒计），在任何测试启动前拒绝：

- 单次估计超过 20 分钟；
- 本检出最近 60 分钟内同一文件第 4 次启动；
- 本检出最近 60 分钟内累计估计超过 60 分钟。

账本在本检出的 `node_modules/.cache/sciretriever-tests/`，被拒的运行不记账；`CI=true` 时不拦也不记账。放宽方式写在拒绝消息里：`SCIRETRIEVER_TEST_BUDGET_MINUTES=<分钟>` 放宽单次与累计预算，`SCIRETRIEVER_TEST_REPEAT=1` 允许连跑。两者都要先向 Owner 说明耗时并取得同意；执行者被拒时写进回执，不自行放宽。

### 隔离清单

[`quarantine.json`](quarantine.json) 列出确认只是测试本身不稳、暂时修不好的文件，每条写明 `file`、`reason`、`since`（YYYY-MM-DD）与 `decided_by`，由合并负责人维护；写错或文件不存在时配置加载即报错。清单里的文件默认不收集，各级都不选；`SCIRETRIEVER_QUARANTINE=only` 只跑它们（CI Full 的不阻塞通道），`=include` 与其他一起跑。

### CI

推送与 PR 自动跑 Quick 与快测级。Full 与只跑指定文件的复跑由合并负责人用 `node scripts/ci/run.mjs` 触发，不直接用 `gh workflow run`；Full 的汇总列出失败文件与复跑命令。

## 测试时间限制

时间限制必须按被验证的内容区分，不能把运行器的默认超时写成产品性能要求：

- **完整处理流程的正确性**：解析、建档、总结、综合、证据交付与批量复用若没有已确认的整体耗时指标，只检查结果、调用边界、来源和生命周期。经核查的这类用例使用 Vitest `timeout: 0` 取消总时限，相关的多阶段准备/清理钩子也不能另设同义的总时限；实际耗时用于诊断。不能因它超过 5 秒、20 秒或 10 分钟就判业务失败，也不能为了通过时限改变生产语义。
- **明确的性能验收**：必须指出已确认的指标、测量起止点、数据规模与运行环境，例如阅读首屏和交互响应。只测指定操作，不把合成资料准备、启动浏览器和整个脚本执行一起计入指标；共享服务器中的普通功能回归不代替独立性能测量。
- **期限或取消本身就是行为**：网络期限、租约失效、取消、断开后的释放和迟到回执等仍按各自合同验证；能用可控时钟或事件就用它们。这些操作级限制不随流程总时限取消而移除。

总超时首先是诊断线索，不自动证明性能缺陷。应核对当前步骤、响应/事件是否到达、进程是否推进，再区分真实阻塞、错误等待条件和机器负载；不能仅不断加大数字或反复重跑 Full。取消某些已核查流程的总时限不等于全局关闭所有测试保护，也不意味着挂起测试应无人检查地持续运行。主动终止的运行必须记录为未完成，不能计通过。

万篇机制检查（`apps/server/test/scale-collection.test.ts`，规则见[任务技术篇 9.4](../docs/architecture/technical/02-task-coordination.md#94-万篇机制检查)）在 `pnpm build` 之后显式运行：`SCIRETRIEVER_SCALE_RECORDS=10000 SCIRETRIEVER_SCALE_REPORT=/absolute/path/sandbox/runs/<新目录> node --experimental-strip-types apps/server/test/scale-supervisor.ts`，没有设 `SCIRETRIEVER_SCALE_RECORDS` 时普通测试与 Full 把它报告为跳过；何时运行按 [HARNESS](../HARNESS.md#6-测试验证与语义审查) 第 6 节对耗时测试的安排。

## 子目录导航

- [fixtures/](fixtures/README.md)：共享合成测试输入。

[项目目录地图](../docs/development/repository-map.md)
