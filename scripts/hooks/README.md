# Git 钩子

类型：导航
负责：随仓库维护的 Git 钩子
状态：现行

- [pre-commit](pre-commit)：提交前对暂存的代码文件做格式检查，并运行 `pnpm ratchet`。规则见 [HARNESS](../../HARNESS.md) §5.5。
- [ci-dispatch-guard.mjs](ci-dispatch-guard.mjs)：Claude Code 的 PreToolUse 钩子，由仓库的 `.claude/settings.json` 挂在 Bash 上；拒绝 Agent 直接发出的 `gh workflow run`、`gh run rerun` 及经 `gh api` 的同类调用，提示改用 `node scripts/ci/run.mjs full|rerun|status`。
- [secret-read-guard.mjs](secret-read-guard.mjs)：Claude Code 的 PreToolUse 钩子，挂在 Bash、Read、Grep 上；拒绝 Agent 读取任何 home 下的 Web 密钥、登录会话、账号库、`config.toml`、`credentials.toml` 与其他进程的环境变量（HARNESS §3.3），只允许 `ls` 与 `stat`。服务和它自己的辅助脚本作为子进程读取，不受影响。命令文本里出现这些路径就会被拒，提交信息等需要提到它们的文字改用文件写入。

本机安装：`.git/hooks/pre-commit` 只调用本文件，不改 Git 配置，钩子内容随仓库更新。

```sh
printf '#!/bin/sh\nexec "$(git rev-parse --show-toplevel)/scripts/hooks/pre-commit" "$@"\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
```

[上级目录](../README.md)
