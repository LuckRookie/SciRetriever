# 原始解析校订

读取一份原始解析，以 PDF 页面为依据完成抄录矫正；不启动解析服务，也不生成总结。文字层用于找疑点，原图用于判断，存疑保留在结构记录中。

- `contract.ts`、`draft.ts`、`markdown-draft.ts`：单一初稿、稳定区块地址、固定初稿 hash；旧 Markdown 必须有唯一且顺序一致的页归属。
- `clean.ts`、`normalize.ts`、`suspects.ts`：记录规则移除内容，比较词和数字的多重集，识别缺失、多出、数值/单位差异与页归属疑点。
- `pdf-pages.ts`：核验 PDF 字节，用 [页面工具](../browser/pdf-region.ts) 做页面分类与可见文字提取（PDF.js 按块读取文件），用 [mupdf.ts](mupdf.ts) 渲染页面图和局部放大，并缓存固定图像。
- `mupdf.ts`：定位并核对随包的 MuPDF `mutool`（下载 PDF 的验收、导入时读线索、`doctor`、`sciretriever web` 的启动核对与工作区能力 `pdf_reader` 都用它判断；取得办法在 `MUPDF_REMEDY`，缺少时的后果与办法在 `MUPDF_MISSING_HINT`），在独立进程中按留边 8、最多 2 倍、200 万像素渲染 PNG；PDF 写入私有临时目录后由 MuPDF 直接读取，大小不受进程间消息上限约束。
- `mupdf-script.ts`：在受限子进程（内存、CPU、输出上限）里对一个只读打开的 PDF 运行 `mutool run` 脚本，以及认不出的字形的还原；导入线索与 `pdf-text.ts` 共用。
- `mupdf-turns.ts`：MuPDF 子进程的并发上限与排队：时限从轮到时算起，排队另有上限、可取消；`read` 先在只有一半名额的小闸里排，占不满全部位置，导入与校订不被它挤住；`backgroundTurn` 给后台读 PDF 用，别人在用或在等时不动。
- `pdf-text.ts`：按页读 PDF 自带的文字层与书签，未校对；`PdfTextReader` 从资产库取文件并核验（本进程核对过哈希、之后没有写过的文件不再算一遍），供 MCP 的 `read` 与检索（[retrieval/pdf-text-fill.ts](../retrieval/pdf-text-fill.ts)）使用。
- `pdf-page-text.ts`：把一页的文字块整理成一段可以按字节定位的文字，并分成一段一段；MCP 的 `read` 与检索用同一份，位置串因此通用。
- `correction.ts`、`engine.ts`：历史整篇校订格式的构造与回放工具；生产建档不组装旧 corrector 或调用旧 engine，旧调用上限不进入新的页会话。
- `apply.ts`、`render.ts`：验证编辑范围与冲突，确定性生成区块、Markdown、UTF-8 区间和资源闭包。表格编辑必须提供 HTML 表格结构；保留已登记的原表图以支持化学结构等非文字内容核对。格式校验不代表科学内容正确。
- `manual-document.ts`：整份 Markdown 人工保存的区块匹配、拆合历史与锁定快照；未改内容保留身份和来源，页归属显式绑定，原始输入变化拒绝覆盖。
- `service.ts`：按固定格式分派历史稿与整理后 V2 的全文、页图及阅读状态；生产写入由相邻 archive 模块的文本管线和人工编辑边界承担。
- `leaf-corrections.ts`：整理后保留叶块的页内改字与原始坐标映射；旧页的疑点计算只在人工改动 ADR 0047 之前的页时使用。
- `page-review.ts`、`sequence.ts`：ADR 0047 的差异计算、提示规则、程序防护（G1–G7）与改字展开；`sequence.ts` 是不带垃圾启发的序列匹配。
- `page-service.ts`：每页一次请求（整页图、保留叶块、差异），逐条经防护应用改字，失败自动重发一次，成功页缓存与失败页重跑；只读取整理服务的已接纳快照。整理记有写法规则时，该规则的改字与句末空格的改字作为程序改字（`source: program`）与人工改字一样先放进每页的改字，模型给出的相同改字不重复记录。
- `sentence-space.ts`：句末空格（`sentence-space-v1`）：可信页上，公式之外 `yield).MP` 这类句点后粘连处，叶块与文字层按词对齐后，文字层在同一对词之间的句点后印着空白或换行时补一个空格；文字层也粘着或对不上时不动。
- `page-concurrency.ts`：一份文献内的有界页调度和模型请求准入；限流降低页/请求额度，按服务提示等待；不共享页内容或 DSH 历史。

历史持久化适配见 [校订存储](../storage/proofread.ts)，V2 接纳清单见 [整理文本存储](../storage/archive-text.ts)。章节角色、就绪判断和文献算子不由本目录决定。不存在双解析对齐、候选 A/B 或仲裁兼容入口。

[上级目录](../README.md)

校订块的 basis 仅有 text-layer、image-only、manual，不保存 uncertainty 或片段存疑标记。无法确定保留为疑点处置及其理由；文字页保留初稿，图像页不能转写出的文字如实为空。人工替换与文档编辑仍受锁定和版本检查保护。`service.ts` 提供读取来源计数、文字层页数与最后人工修改的状态投影。

`page-service.ts`、`page-review.ts` 与 `leaf-corrections.ts` 是生产叶块校订路径；新页记录通过现有 ProofreadCache 保存成功检查点，由相邻 archive 文本管线接纳并发布 V2 清单。旧格式只用于历史读取与回放验证，旧写请求不作为新合同别名。两种记录分别解码，不混用。
