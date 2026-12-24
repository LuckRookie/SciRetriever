# `look` 与 `show` 工具

使用者打开着的网页：`look` 用人话说他在看什么，`show` 把一处放上去等他点开。只在 HTTP 上有，stdio 没有打开着的网页。

- [look.ts](look.ts)：入口 `lookAtPages`；以最近操作的网页为准，写出列表或论文，另外几个各一行。位置取自网页报来的区间，或逐字对得上时才给，给不出就说给不出。打开的是另一份 PDF 时，页码是那一份的。
- [conditions.ts](conditions.ts)：列表的范围与筛选条件，用网页上的叫法；没有收进来的条件只写有几个。
- [desk.ts](desk.ts)：开着的稿件：哪一份、光标在哪几行、选中了什么；与文献谁先说，按最后操作的时间。没有对 Agent 打开的只说开着一份。
- [ago.ts](ago.ts)：多久以前，`jobs` 与 `manuscript` 也用。
- [show.ts](show.ts)：入口 `showToPerson`；参数到 `SharedShowTarget` 的对应。PDF 自带文字指到那几行，坐标由 `annotate/stretch.ts` 算；对不上时指整页。
- [source.ts](source.ts)：位置所在的那份文字：解析过的全文，或 PDF 的一页。

视野本身、开关和“给你看”的保存都在 `workbench/shared-view.ts`，这里不另存。

[上级目录](../README.md)
