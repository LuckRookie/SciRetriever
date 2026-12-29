# `find` 工具

Agent 用一个工具找到文献，一眼看出每篇能不能读、为什么命中、缺了哪些词。这里不排序、不匹配：检索词多于一个且按相关度排时用 `LiteratureQueryService.searchPartly`（缺词的也找，可以同时用几种说法），其余用与网页相同的列表查询；命中的摘录来自 `search-evidence`。

- [arguments.ts](arguments.ts)：工具定义，参数到列表条件的对应，续看串 `more`。
- [names.ts](names.ts)：按名字找文件夹与标签；重名时列出，没有时给相近的。
- [finder.ts](finder.ts)：入口 `findPapers`；决定用哪种查询，查一页，写开头的篇数与说明（含 PDF 的正文还查不到的有几篇、为什么），零条时试出能找到东西的改法；查文献库时同时数一遍文献池；给出 `papers` 时直接取这几篇。
- [pool.ts](pool.ts)：文献池里还有没有、怎样接着查的说法，等它多久，以及两边都没有时指向哪里。
- [same-paper.ts](same-paper.ts)：同一篇的几条记录只列一条。`searchPartly` 的结果已经合并好，这里只写那一行说明；其余列表在取回的一页之内合并，篇数仍按记录数写。
- [entries.ts](entries.ts)：写出每篇：引一句命中的原文，或一行题目；直接给出的几篇写整段摘要。

[上级目录](../README.md)
