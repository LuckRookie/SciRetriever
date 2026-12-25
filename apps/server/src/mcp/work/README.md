# `get`、`discover`、`process` 工具

联网或花钱的三件事。都是建一个后台任务，任务由原来的服务运行，这里不另存状态。

- [begin.ts](begin.ts)：三个工具共用的一条路 `begin`：说明要做什么，核对确认码、档位、模型与额度，保存并启动任务。任务的键由确认码算出，所以一个码只会有一个任务；要花钱的事只能从这里开始。估算所依据的版本、页数、已有结果由 `usageEstimate` 记进 `EstimateBasis`，与模型一起算进确认码：估算里新写一项会影响花费的内容时，也要记进去。正在别的任务里做的由 `unfinished` 查出。
- [get.ts](get.ts)：把篇目分成要做的、已经有的、正在做的、做不了的，再按 `what` 建任务；取 PDF 的任务也给旧工具 `acquire_pdf` 用。
- [abstracts.ts](abstracts.ts)：`get` 的补摘要：点名的直接开始，整个文献池先说明再确认。
- [discover.ts](discover.ts)：按主题或引用关系找，几秒内做完就给出结果和没成的来源。
- [process.ts](process.ts)：算子的说明与 `inputs` 的逐项检查。算子自己的规则在 `analysis/`；新增算子要在 `GUIDE` 里补一条。

[上级目录](../README.md)
