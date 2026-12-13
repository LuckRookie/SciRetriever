# 06 书目文件的格式

类型：计划（结果块）
负责：EndNote、NoteExpress、知网等导出的书目文件的导入
状态：完成（6.1–6.5，2026-11-26）；知网的两种导出与 EndNote 程序自己的导出（XML 三份、文本一份）已用真实文件核对（2026-12-10，`cd09816b`、`c79d333d`）；NoteExpress 程序自己的导出仍只有合成样本

## Outcome

国内常用的文献管理软件与数据库导出的书目文件可以直接导入。

## 进入条件

- 现状：文件导入接受 BibTeX、BibLaTeX、RIS、CSL JSON（[导入指南](../../guides/importing.md)）。
- 要有真实的导出文件做样本：EndNote（XML 与 `.enw`）、NoteExpress、知网的各种导出。

## 责任边界

只增加解析器；批次、认篇、查重不变。

## Tasks

- [x] 6.1 取舍（总设计师，2026-11-26）：先支持 EndNote 的文本格式（`.enw`，知网的“EndNote”导出同此）、EndNote 的 XML、NoteExpress 的文本格式（`.net`，知网的“NoteExpress”导出同此）。RefWorks 与知网 E-Study 不做。**没有收集到真实的导出文件**：实现只在按格式说明合成的样本上验证，Owner 提供真实文件后再核对一遍。
- [x] 6.2 规格（2026-11-26）：[文献与材料 6.4.14](../../architecture/technical/03-literature-materials.md#6414-endnote-与-noteexpress-的导出文件)，标为目标。
- [x] 6.3 后端（2026-11-26，`845dea89`、`24835a2c`；只在合成样本上验证）：解析器与测试；同时拖入的 PDF 照现有办法按路径配对。
- [x] 6.4 前端（2026-11-26，`8de9068d`）：文件导入的说明文字列出新格式。
- [x] 6.5 MCP 与 Skill（2026-11-26，随 6.3）：`import_bibliography` 的说明与 `skills/sciretriever/import.md` 同步。

## 验证

每种格式用真实的导出文件各一条测试：条目数、题名、作者顺序、年份、DOI、附件路径。

## 退出条件

选定的格式都能导入，指南同步。

## 恢复与交接

各格式互相独立，可以一种一种做。

## 进度

- 2026-12-10：知网的真实导出（Owner 过了验证码，总设计师在导出页取文字）：检索“碳链”，期刊与报纸 8 条、博士论文 1 条、会议论文 3 条，EndNote 与 NoteExpress 各一份，放在 `apps/server/test/fixtures/cnki/`，摘要只留第一句。12 条在两种格式里题名、作者顺序、年份、DOI、类型、会议名、学位授予单位都读对，LF 与 CRLF 都读；先导入 EndNote 再导入 NoteExpress，12 条全部认作已有、不重复（`endnote-cnki.test.ts`）。查出一处缺陷并修好：知网的会议论文在 EndNote 文本里先写页数 `%P 4`、再写页码 `%P 2827-2830`，原先取了前一个。NoteExpress 文本里会议论文只有页数，照原样读。知网摘要开头的 `<正>` 表示摘的是正文开头：按 Fable 的建议（Owner 让具体设计问 Fable），这段文字不进摘要，所有书目导出格式共用这一条；已经入库的记录不回改。
- 2026-12-10：EndNote 程序自己导出的真实文件（子代理从公开仓库按提交取得，逐字节核对，未进仓库，放在 `sandbox/runs/2026-12-10-real-exports/`）：EndNote XML 三份（EndNote X9、20、21，共 30 条，含中文期刊与学位论文），EndNote 文本一份（146 条，CRLF）。全部读出，题名、作者顺序、年份、期刊齐全。查出一处缺陷并修好：EndNote 存知网来的中文作者名时结尾带逗号（“杨泽洲,”），显示名原先连逗号一起保留。NoteExpress 程序自己的导出在公开仓库里找不到，能找到的 `{Reference Type}:` 样本都是知网、万方等网站的导出。

[上级目录](README.md)
