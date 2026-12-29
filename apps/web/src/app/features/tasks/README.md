# 任务

任务列表与任务详情。规定见页面规格“任务”，步骤与截图的保存见 ADR 0090。

所有读取在 `data/task-page.ts`，说法在 `data/`：`task-text.ts`（任务名、发起方、结果）、`process-text.ts`（一篇的来源、步骤结果、原因）、`intake-result.ts`（导入批次）、`failure-words.ts`（失败原因）。这里只排布与交互。

- `Tasks.tsx`：列表，地址里有 `task` 时旁边是 `TaskPanel.tsx`；另有 `wide` 时是整页的三栏 `TaskWidePage`（手机上没有）。栏宽用 `shell/side-column.tsx`，与文献库右栏同一套。
- `TaskList.tsx`：需处理（`Attention.tsx`）、进行中与已结束（各行在 `TaskRows.tsx`，行本身是共享组件 `OutcomeRow`）、整理未完成（`features/archive/Incomplete.tsx`，展开时才读）。任务与批次由服务端按同一个时间顺序给出；搜索的一页可以是空的而后面还有，页面接着读。`list-place.ts` 打开、换到与收起一行，记住它的位置：行的写法变了也不动，收起或从整页回来时焦点在它上面，它所在的一组仍展开。
- `TaskPanel.tsx`：页头（`TaskHead.tsx`）、按来源与几行合计（`TaskSources.tsx`，行由 `source-lines.ts` 从 `source_results` 排出，数字不另算）、文献（`PaperList.tsx`，在原处展开）。`TaskDetail.tsx` 是整页的三栏。两处共用 `use-task.ts`（任务）、`use-paper.tsx`（一篇的过程与画面）与 `use-walk.ts`（文献与展开的一篇：写进地址，运行中列表换了顺序也不变，不在已载入的里面时由它自己的过程得知是哪一篇）。`panel-place.ts` 管展开收起时按下的那一行不动，去整页再回来时滚动位置不变。没有逐篇文献的任务（主题发现、扫描等）用 `WholeTask.tsx`。
- 离开画面必须先把网页交还 Agent：展开收起、换任务、关闭都经 `data/url.ts` 的 `navigate`，由 `LiveBrowser` 登记的守卫交还；不要用组件状态切换画面。
- 过程：`PaperProcess.tsx` 按时间排来源与 Agent 的步骤；`CauseBlock.tsx` 是没成功的原因与能做的事；`StepTable.tsx` 是解析与加工各步，进行中的页数与还没做的步骤取自 `task-run` 的这一行（`run-steps.ts`）；`ModelRecord.tsx` 是末尾的“模型原始记录”。
- 画面：进行中用 `features/browser` 的 `LiveBrowser`，结束后 `StepPicture.tsx` 显示一步的截图。截图的地址要带页面的标识才能读，所以经 `data/task-page.ts` 取回后用对象地址显示，换下时释放。
- `page-keys.ts`：↑ ↓ ← → Esc，输入框、菜单与对话框打开时不接管。
- `RunNow.tsx` 写多篇任务此刻在做哪几篇；`RunReadable.tsx` 判断进行中的一篇能否先读，读到的等级只升不降。
- `Duplicates.tsx`（疑似重复）与 `SourceStatistics.tsx`（来源统计）各是一页，标题与返回用 `SubPage.tsx`。

任务控制只由用户按下，经 `data/task-control.ts`；页面读到之后任务又变了的，用一句话说明并重新读取。原始结果、失败与事件记录不在页面上，由页头“⋯ → 复制诊断信息”复制（设计内核规则 8）。综合任务按成员分页（`MappedPapers.tsx`），历史没有逐篇事件时写明，不从当前缓存推测。

[应用导航](../../README.md)
