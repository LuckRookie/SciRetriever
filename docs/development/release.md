# 发版清单

类型：开发
负责：发出一个版本前后要做的事与顺序
状态：现行

版本号用 `主.次.修`。0.x 期间，有不兼容的变化（命令移除、库结构追加）时升次版本号，只有修复时升修订号。由合并负责人执行；第 6 步对外可见，须经 Owner 同意。

1. **记录**：`CHANGELOG.md` 把“未发布”改为 `## X.Y.Z（日期）`，按“能做什么 / 行为变化 / 已知限制 / 从上一版升级”写用户感受得到的变化。升级一节逐项列出上一版之后新增的库结构追加（`apps/server/src/storage/sqlite/schema.ts` 的 `CATALOG_ADDITIONS`），按执行顺序，写明哪些要停服；与[初始化与恢复](../guides/upgrade.md)一致。
2. **版本号**：`apps/*/package.json` 与 `packages/*/package.json` 的 `version` 一起改为 `X.Y.Z`。MCP 服务报的版本与便携包清单都从 `apps/server/package.json` 读取；`apps/server/test/release-versions.test.ts` 在版本不一致时失败。
3. **全量 CI**：这一版的工作全部做完、推送一级通过后，用 `node scripts/ci/run.mjs full` 触发一次 Full。失败按根因修复，修完用 `node scripts/ci/run.mjs rerun <run-id>` 只复跑失败与受波及的文件，不整轮重跑（[HARNESS](../../HARNESS.md) §6.1）。偶发失败要查清原因，不靠重跑凑绿；查不清的写进本次回执。
4. **便携包**：`pnpm package:portable --output <一个尚不存在的绝对路径>` 构建成功，`apps/server/test/portable-package.test.ts` 与 `installed-public-journey.test.ts` 通过（离线、临时 `HOME`）。
5. **安装与升级实测**：在沙盒里用上一版本的库副本按第 1 步的升级步骤执行一遍，确认服务能启动、文献能读、追加不改已有数据；不动真实文献库。随后按常规部署流程部署本机服务（沙盒回归通过后切换）。
6. **标记与发布**（经 Owner 同意）：在发版提交上打附注标签 `vX.Y.Z` 并推送；需要时在 GitHub 上建同名 Release，正文取 CHANGELOG 本节。
7. **收尾**：CHANGELOG 顶部新开空的“未发布”一节。

[开发文档](README.md)
