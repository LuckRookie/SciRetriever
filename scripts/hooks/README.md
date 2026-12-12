# Git 钩子

类型：导航
负责：随仓库维护的 Git 钩子
状态：现行

- [pre-commit](pre-commit)：提交前对暂存的代码文件做格式检查，并运行 `pnpm ratchet`。规则见 [HARNESS](../../HARNESS.md) §5.5。

本机安装：`.git/hooks/pre-commit` 只调用本文件，不改 Git 配置，钩子内容随仓库更新。

```sh
printf '#!/bin/sh\nexec "$(git rev-parse --show-toplevel)/scripts/hooks/pre-commit" "$@"\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
```

[上级目录](../README.md)
