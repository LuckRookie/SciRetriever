# 文献库

声明式筛选、兼容的已保存视图、分页虚拟列表（列表与表格两种显示，同一套分页与选择；排序在表头：表格与列表的表头、选列菜单、拖动换序与改宽在 `LibraryHead.tsx`，样式 `library-table.css`；有哪些列、默认宽度、各表头的两种排序与本机记下的列设置在 `columns.ts`；表格各格的写法在 `table-cells.tsx`；标题旁的计数与搜索那一行在 `library-heading.tsx`）、选择与不带遮罩的预览。列表一个范围最多留 20 页（1,000 行）：`held-pages.tsx` 读页、放掉与读回页，记下每页的游标，给虚拟列表排出放掉的行的位置（保留行高的占位行），并处理 ↑ ↓ 移到占位行。预览的书目内容来自 [书目内容](../bibliography/README.md)，末尾的文件夹一行由这里给出；单篇文献的操作（名称、何时出现或停用、怎样执行）登记在 `row-actions.ts`，行内菜单和右键菜单都由它生成；Delete 键的选集规则、多选和最近删除的分派留在页面；“复制诊断信息”的文本由 `diagnostics.ts` 写出。选择栏的“获取 PDF”按名单还是按筛选条件提交、因此算多少篇，由 `acquire-selection.ts` 决定。操作对话框固定用户选择、显示副作用并确认；其中“解析全文”在完整处理与只形成未校对的全文之间选，选项、预估与提交在 `ArchiveChoice.tsx`，后者与批次页共用 `../intake/parse-draft.ts`；缺少输入保留为缺口，成功发布的材料不回滚。数据查询与输入证据构造属于上级 `data/`。从电脑拖进文件由外壳的 `shell/FileDrop.tsx` 处理；行只标出自己有没有 PDF（`data-no-pdf`），进行中的工作在材料列显示阶段。

右下角的“找”球在 `FindBall.tsx`（样式 `find-ball.css`）：球是共用的 `components/Ball.tsx`；逐行识别的规则在 `find-lines.ts`，与服务端 `lookup` 适配器同一套，测试用同一组样例与服务端对照；没交出的内容、逐行增删、交出时的锁定与失败在 `find-draft.ts`（模块级，面板卸载后仍能清掉或留下），计数、去重、上限与主题资格都由其中一个纯函数从已列行与输入框派生；行列表与主题确认在 `find-parts.tsx`；“加入”走 `data/intake-lookup.ts` 的指定文献建批次并在“进行中”跟到底，失败呈现与指定文献共用 `../intake/LookupFailureNotice.tsx`，“按主题发现”与检索页共用 `../intake/discovery-run.ts` 的确认与发起；进度弧与角上的新增篇数由 `find-work.ts` 从“进行中”的项与批次计数读出；拖入文件时球的反应读 `data/file-drag.ts`，放置本身仍由外壳处理。

[功能页面](../README.md)
