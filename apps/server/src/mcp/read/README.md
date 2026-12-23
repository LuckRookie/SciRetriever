# `read` 工具

Agent 给一篇文献，就能读到它：系统选手上最好的材料，写明是哪一种，读不了时说明下一步。不解析、不调模型、不联网、不写库。

- [voice.ts](voice.ts)：区分工具的话与文献的内容：行首的 `▌`、固定的提醒、下一步参数的写法。
- [arguments.ts](arguments.ts)：工具定义与每个参数的长度上限，参数的取舍，续读串 `more`；逐项检查用上级的 `agent-arguments.ts`。
- [reader.ts](reader.ts)：入口 `readPaper`；按参数读正文、译文、图像、位置与附件，控制篇幅；返回只在 `answer` 一处拼成。
- [find.ts](find.ts)：按 id、DOI 等标识找到文献，包括最近删除的；认标识的规则 `find` 工具也用它。
- [images.ts](images.ts)：PDF 页面与图片附件变成图像块。
- [card.ts](card.ts)：只写 `paper` 时的概况。
- [material.ts](material.ts)：打开解析过的全文或 PDF 自带的文字，找小节、书签与图表。
- [passages.ts](passages.ts)：段落的合并与切分、一页 PDF 文字的整理、图题与标题的辨认，都是纯函数。
- [portion.ts](portion.ts)：一次给哪些段落：整页为单位，一页太长才在页内断开，纯函数。
- [parts.ts](parts.ts)：概览、参考文献、笔记与划线（带 id）、加工结果、附件清单。

正文与图像来自 [PDF 文字读取](../../proofread/pdf-text.ts)、[页面图像](../../proofread/pdf-pages.ts)和[文档读取服务](../../document/read.ts)，这里不另做一套。位置见 [place.ts](../place.ts)。

[上级目录](../README.md)
