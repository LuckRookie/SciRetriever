# 写作

稿件列表与稿件页（页面规格“写作”，技术正文 11）。请求在 `app/data/writing.ts`，直接问写作进程，不等文献库，也不带它的授权；文献库没打开时，`shell/Application.tsx` 凭登录就能打开这一页。

- `Writing.tsx` 是列表、新建与导入；`Manuscript.tsx` 是稿件页，第一次打开稿件时才下载，编辑器与 Yjs 都在这一包里。`Notices.tsx` 是稿件上方的说明（不能再写、登录过期、离线写进了已删的文件），`ManuscriptTools.tsx` 是顶栏右端，`manuscript-actions.tsx` 是两处共用的改名、导出、删除与恢复，`layout.ts` 分栏，`travel.ts` 管源码、成稿与错误之间的来回。
- `session.ts` 是一份打开的稿件：共享文档与到服务器的连接。它比页面活得久，由 `open-sessions.ts` 按签保管，签关了才结束（外壳重建也认得，见 `shell/paper-tabs.ts` 的 `tabClosed`），所以切走再回来光标与撤销都在。“已保存”只看这条连接上落盘的条数（合同 `WRITING_SYNC.saved`）；没落盘的改动由 `unsent.ts` 存在 IndexedDB，按账号与稿件分开；有一次没写进去或被清掉，就改存整篇，仍不行时 `session.ts` 拦住关页与去登录页（`data/login.ts`）。每次重连前再读一遍，另一个标签页关掉时留下的改动由这里送出。
- `editor.ts` 是 CodeMirror，装在 shadow root 里：产品的 CSP 不许它往页面加 `<style>`，在那里它改用 `adoptedStyleSheets`。错误画在下一行之前而不是本行之后，原因写在 `placeNotes`。`editor-theme.ts` 是样子，`tex-look.ts` 认出哪些是作者的话、哪些是说给 LaTeX 的，`latex.ts` 从文字里读大纲、引用与书目。
- `SourcePane.tsx` 接起编辑器、大纲、右键菜单与 `CiteList.tsx`（引用列表；焦点留在编辑器，它把上下、回车与 Esc 借给列表）。
- 一起写：`presence.ts` 报出自己的光标、收下别人的（谁是谁只听服务器的 `present`），`use-people.ts` 把它变成页面上的人，`others.ts` 把别人的光标画在编辑器上面一层（不用 `y-codemirror.next` 自带的，原因写在文件里），`persons.ts` 定颜色与身份的叫法，`People.tsx` 是头像，`ShareDialog.tsx` 是分享与“让 Agent 参与”的开关。`written.ts` 记下哪些字还没落盘，由此知道离线写的字进了已删的文件。
- 历史：`history.ts` 是全部规则（并条、摘要、行号、收起），纯函数；`use-history.ts` 读取与恢复，只在打开时读，因为读一次就留一版；`HistoryList.tsx` 与 `HistoryText.tsx` 盖在成稿与源码上，下面的两栏原样留着；`changes-view.ts` 是只读的编辑器，删掉的字留在文字里，才能查找和复制。
- 批注：`notes.ts` 是一份稿件的全部批注与没发出去的话，归 `session.ts` 管，切走再回来还在；连上并收到整份文档后读一次，之后按服务器告诉的整条替换。`note-marks.ts` 把它们画在源码上：位置只在批注变了时从 Yjs 换算，打字时随编辑器的改动移动。`NoteHere.tsx` 放展开的那一条：卡片是编辑器外壳的子元素，经 `<slot>` 显示在那一行下面，所以由页面画、用页面的样式，编辑器重画那一行时它不动，焦点与输入法不断。`NoteCard.tsx` 是一条批注、署名（人，或 Agent 和它是谁的）与能做的事，`NoteMenu.tsx` 是它的“⋯”：修改与删除自己写的，收回 Agent 写的（收回一批时哪些算数由 `notes.ts` 的 `withdrawable` 定，与写作进程同一条规则），`NoteWriter.tsx` 是写与修改，`words-view.ts` 是“原文，可以直接改”的小编辑器。`word-changes.ts` 比较原字与改成的字，得出哪些词留着、划掉、加上，正文、卡片、列表与写的时候都照它显示；纯函数，已发表的批注每条只算一次，打字时不重算。`NotesList.tsx` 盖在成稿上，`use-notes.ts` 管右边看哪一样、怎样走到一条批注。`change-look.ts` 是加的字与删的字的样子，与历史共用。
- `DeletedFiles.tsx` 是删除的文件与恢复，位置被占时问新名字。
- `OutputPane.tsx` 是成稿栏与编译记录，`pdf-view.ts` 用阅读页的 `reading/pdf.ts` 画 PDF：新的一版先在看不见处画好，再换上。
- `FilePane.tsx` 是文件与大纲，`AssetPane.tsx` 显示图与其他附件。

`marks.ts` 与 `place-memory.ts` 用 Yjs 的相对位置记光标与滚动，别处改了字也不会错位。

[功能页面](../README.md)
