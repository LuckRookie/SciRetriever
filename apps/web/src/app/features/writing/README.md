# 写作

稿件列表与稿件页（页面规格“写作”，技术正文 11）。请求在 `app/data/writing.ts`，直接问写作进程，不等文献库，也不带它的授权；文献库没打开时，`shell/Application.tsx` 凭登录就能打开这一页。

- `Writing.tsx` 是列表、新建与导入；`Manuscript.tsx` 是稿件页，第一次打开稿件时才下载，编辑器与 Yjs 都在这一包里。`ManuscriptTools.tsx` 是顶栏右端，`manuscript-actions.tsx` 是两处共用的改名、导出、删除与恢复，`layout.ts` 分栏，`travel.ts` 管源码、成稿与错误之间的来回。
- `session.ts` 是一份打开的稿件：共享文档与到服务器的连接。它比页面活得久，由 `open-sessions.ts` 按签保管，签关了才结束（外壳重建也认得，见 `shell/paper-tabs.ts` 的 `tabClosed`），所以切走再回来光标与撤销都在。“已保存”只看这条连接上落盘的条数（合同 `WRITING_SYNC.saved`）；没落盘的改动由 `unsent.ts` 存在 IndexedDB，按账号与稿件分开；有一次没写进去或被清掉，就改存整篇，仍不行时 `session.ts` 拦住关页与去登录页（`data/login.ts`）。每次重连前再读一遍，另一个标签页关掉时留下的改动由这里送出。
- `editor.ts` 是 CodeMirror，装在 shadow root 里：产品的 CSP 不许它往页面加 `<style>`，在那里它改用 `adoptedStyleSheets`。错误画在下一行之前而不是本行之后，原因写在 `placeNotes`。`editor-theme.ts` 是样子，`tex-look.ts` 认出哪些是作者的话、哪些是说给 LaTeX 的，`latex.ts` 从文字里读大纲、引用与书目。
- `SourcePane.tsx` 接起编辑器、大纲、右键菜单与 `CiteList.tsx`（引用列表；焦点留在编辑器，它把上下、回车与 Esc 借给列表）。
- `OutputPane.tsx` 是成稿栏与编译记录，`pdf-view.ts` 用阅读页的 `reading/pdf.ts` 画 PDF：新的一版先在看不见处画好，再换上。
- `FilePane.tsx` 是文件与大纲，`AssetPane.tsx` 显示图与其他附件。

`marks.ts` 与 `place-memory.ts` 用 Yjs 的相对位置记光标与滚动，别处改了字也不会错位。

[功能页面](../README.md)
