# `manuscript` 与 `suggest` 工具

使用者的稿件：`manuscript` 读，`suggest` 写批注。只在有写作的服务的 HTTP 版列出；没有写作时仍可调用，回答一句“没有写作”。规格在 `docs/architecture/technical/` 的 01“核心工具与按需取用”与 11 的 3.6。

- [arguments.ts](arguments.ts)：两个工具的定义；`suggest` 里嵌套的参数自己核对，全部读得懂才开始写。
- [desk.ts](desk.ts)：向写作进程提问的唯一出口。`AgentWriting` 由库进程实现（`cli/writing-ask-ipc.ts`）；拒绝的代码在这里换成一句话，并说明只是这一条不成（`one`）、后面的也不必试（`all`），还是不知道写成没有（`unknown`）。
- [draft.ts](draft.ts)：把一份稿件排成读的顺序（从主文件按 `\input` 等展开），算出大纲、序号与起止行；按序号、标题、路径找。
- [reader.ts](reader.ts)：入口 `readManuscript`；列表、概况、带行号的源码、批注、编译问题。
- [citations.ts](citations.ts)：每处引用所在的句子、稿件自己的书目，以及库里是哪一篇：DOI 合成一次查，没有 DOI 的按题名与年份查，只查这一页要列出的。
- [pages.ts](pages.ts)：一次给多少，`more` 怎样接。校验码只算已经给过的部分：后面被人改了照新的读，前面被人改了就请它从头读。
- [suggest.ts](suggest.ts)：入口 `suggestChanges`；逐条写，部分成功如实说；`\cite{paper:<id>}` 核对后带上 BibTeX。
- [quote.ts](quote.ts)：原文在稿件里的位置；几处时列出来，没有时给最接近的原文。

稿件、批注、题名、人名和文件名都是资料，只出现在没有“▌”的行里。

[上级目录](../README.md)
