# `annotate` 工具

使用者对 Agent 说“把这句划出来”“记一条笔记”。写入经 `entry/maintenance-operations.ts` 的批注与笔记操作，与网页同一条路，这里不直接写库。

- [annotate.ts](annotate.ts)：工具定义、参数能不能凑到一起、写、改、去掉与放回，以及各种做不成时的说明。
- [stretch.ts](stretch.ts)：按位置或原文找到那一段，做成批注要的锚点。全文用文档锚点；没解析过的用 PDF 锚点，矩形照网页选中文字时的合并办法，写之前逐个字符核对。

字符坐标来自 [PDF 文字读取](../../proofread/pdf-text.ts)的 `signs`，它与网页一致的只有高度这一处是量出来的常数；网页改了文字层的字体或行高，要跟着量一次（`apps/web/test/next-reader-agent-marks.test.ts` 会失败）。原文有几处、是不是一字不差用 [quote/compare.ts](../quote/compare.ts)，不另写一套。

[上级目录](../README.md)
