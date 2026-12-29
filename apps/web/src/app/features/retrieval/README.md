# 搜索的证据与命中位置

文献库的搜索结果用到的部件（页面规格“搜索结果”）；列表、计数与选择在 `../library/`，查哪里只由两处决定：网页自己发起的搜索经 `app/data/library.ts` 的 `withWords`，总是写明“不限”；没写位置的地址经 `app/data/url.ts` 的 `namePlace`，按合同写成“书目与摘要”。列出查询条件的地方用 `matchPlaceLabel` 说位置。

- `MatchLocation.tsx`：标题行右端的“命中位置”，篇数来自计数的 `match_in_counts`，选择写进地址的 `query.match_in`。
- `EvidenceLine.tsx`：行下的一行证据，以及打开那一处的链接 `EvidenceLink`。`PaperHits.tsx`：右栏里当前这一篇的全部命中。读取在 `app/data/search-evidence.ts`，按篇保留；`EvidenceLine.tsx` 与右栏用 `onDrawn` 报告哪几篇在屏上，先读这些，再读周围的（`readNext`）。材料更新时随 `invalidateMaterials` 重读（至少隔 5 秒），移出、删除与恢复不重读（`invalidateMembership`）；每一条带着它所属的检索词。
- `excerpt-pieces.ts` 把服务给的片段与高亮切成文字、公式与命中；什么算公式用合同的 `EXCERPT_FORMULA`，与服务同一条。`Excerpt.tsx` 用阅读页的 KaTeX 排公式。右栏的摘要全文由 `PaperHits.tsx` 的 `useMarkedAbstract` 取：与这一篇的正文命中是同一次读取，正文没有命中而摘要有时才为它读一次；读到之前用 `unmarked` 按服务的写法画出没有标记的摘要。
- `IndexLine.tsx`：索引不是最新时标题行下面的一行，读 `rule_current`、`rule_reason` 与 `library_search_rule_current`，重建与重写都只在使用者点了之后执行。设置页的“重建全文索引”用同一个操作。

[功能页面](../README.md)
