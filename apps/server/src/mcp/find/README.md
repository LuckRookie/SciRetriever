# `find` 工具

Agent 用一个工具找到文献，一眼看出每篇能不能读、为什么命中。检索与网页相同：列表查询加 `search-evidence`，这里不排序、不匹配。

- [arguments.ts](arguments.ts)：工具定义，参数到列表条件的对应，续看串 `more`。
- [names.ts](names.ts)：按名字找文件夹与标签；重名时列出，没有时给相近的。
- [finder.ts](finder.ts)：入口 `findPapers`；查一页、写出每篇与命中，零条时试出能找到东西的改法。

[上级目录](../README.md)
