# 标签词表与文献标签

展示两层词表、变更记录、显式回溯和人工标签顺序。人工决定和锁定由服务端标签所有者保存；界面不另存文献事实。`TagEditor` 编辑名称、定义、层级和锁定；`Assignment` 编辑文献的有序标签，模型标签的依据由 `tag-evidence.ts` 按需读出；`manual-tags.tsx` 是人工增删（`add`、`remove`，不要依据与理由）、标签联想与添加框，文献库的标签格（`../library/TagsCell.tsx`）与 `Assignment` 共用；`Tags` 用快速筛选区分词表标签与未收入词表的标签，后者的“收入词表”“并入词表标签”在 `FreeTag.tsx`，词表日志在 `VocabularyChanges.tsx`；另有依赖预览与回溯任务。词表页属于文献库；`VocabularyLink.tsx` 是各处“标签词表”入口。共享控件见 [组件层](../../components/README.md)，请求在 [数据层](../../data/README.md)。
