# 代码质量门禁

类型：导航
负责：棘轮门禁的实现与基线
状态：现行

规则与例外见 [HARNESS](../../HARNESS.md) §5.5。

- [ratchet-core.mjs](ratchet-core.mjs)：度量与比较，只处理传入的文本，测试用合成文件调用它（`apps/server/test/quality-ratchet.test.ts`）。
- [ratchet.mjs](ratchet.mjs)：`pnpm ratchet` 的入口，读取仓库文件并检查冲突标记；`--update` 只收紧基线，`--loosen` 接受变差项（须经 Owner 同意）。
- [clipped-text.mjs](clipped-text.mjs)：单行省略是否连上下也裁掉，由 `ratchet.mjs` 调用（测试 `apps/web/test/clipped-text.test.ts`）。
- [ratchet-baseline.json](ratchet-baseline.json)：当前基线，带算法版本。

[上级目录](../README.md)
