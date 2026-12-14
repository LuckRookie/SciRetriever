# Git 钩子

类型：导航
负责：随仓库维护的 Git 钩子
状态：现行

- [pre-commit](pre-commit)：提交前对暂存的代码与 Markdown 文件做格式检查，并运行 `pnpm ratchet`。规则见 [HARNESS](../../HARNESS.md) §5.5。
- [commit-msg](commit-msg)：暂存了网页样式（`apps/web/src/**/*.css`，设计变量在其中的 `tokens.css`）或状态配色表 `apps/web/src/app/components/status.ts`，却没有暂存 [Web 设计改动记录](../../docs/architecture/web/changelog.md) 时拒绝提交；仅恢复既定行为或不影响外观的改动，在提交信息里单独写一行 `Design-Change: none` 放行。判定在 [design-change.mjs](design-change.mjs)，规则见 [Web 设计“改设计时”](../../docs/architecture/web/README.md#改设计时)。
- [ci-dispatch-guard.mjs](ci-dispatch-guard.mjs)：Claude Code 的 PreToolUse 钩子，由仓库的 `.claude/settings.json` 挂在 Bash 上；拒绝 Agent 直接发出的 `gh workflow run`、`gh run rerun` 及经 `gh api` 的同类调用，提示改用 `node scripts/ci/run.mjs full|rerun|status`。
- [secret-read-guard.mjs](secret-read-guard.mjs)：Claude Code 的 PreToolUse 钩子，挂在 Bash、Read、Grep 上；拒绝 Agent 读取任何 home 下的 Web 密钥、登录会话、账号库、`config.toml`、`credentials.toml` 与其他进程的环境变量（HARNESS §3.3），只允许 `ls` 与 `stat`。服务和它自己的辅助脚本作为子进程读取，不受影响。命令文本里出现这些路径就会被拒，提交信息等需要提到它们的文字改用文件写入。

本机安装：`.git/hooks/` 里的同名文件只调用本目录的钩子，不改 Git 配置，钩子内容随仓库更新。

```sh
printf '#!/bin/sh\nexec "$(git rev-parse --show-toplevel)/scripts/hooks/pre-commit" "$@"\n' > .git/hooks/pre-commit
printf '#!/bin/sh\nexec "$(git rev-parse --show-toplevel)/scripts/hooks/commit-msg" "$@"\n' > .git/hooks/commit-msg
chmod +x .git/hooks/pre-commit .git/hooks/commit-msg
```

[上级目录](../README.md)
