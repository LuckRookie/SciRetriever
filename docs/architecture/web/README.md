# Web 设计

类型：导航
负责：Web 设计文档的入口与设计原型的维护方式
状态：现行

Web 的定位（为人设计）与设计依据的决定见 [ADR 0038](../decisions/0038-web-design-basis.md)。

## 文档

| 文档                              | 负责                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------- |
| [设计内核](design-core.md)        | 全站视觉与组织规则：字体、字号、颜色、间距、组件、页面形态、动效                               |
| [页面规格](page-specs.md)         | 信息架构、侧栏、页面模板与逐页排布                                                             |
| [阅读体验](reading-experience.md) | 阅读页的版面构件、排版与标记、视图、阅读位置、连续性、过渡与加载                               |
| [排版](layout.md)                 | 排版由哪几样东西组成、各写在哪里；还没有写进规格的排版事实                                     |
| [风格](styles/README.md)          | 什么是一套风格、现有哪几套；每一套的元素、字体与各主题的配色取值（现有[书本](styles/book.md)） |
| [改动记录](changelog.md)          | 设计每一次改动的时间、内容、原因、由谁决定、对应的提交                                         |

当前已经实现的操作见 [Web 指南](../../guides/web-workbench.md)；前端技术栈见 [ADR 0036](../decisions/0036-react-web-frontend.md)。

## 改设计时

1. 先查有没有定过：在本目录、[决定](../decisions/README.md)与[改动记录](changelog.md)里找这件事以前的规定。
2. 规定改在它所在的那一份文档里；随风格变的取值同时改[风格](styles/README.md)里那一套的记录。
3. 在同一次提交里给[改动记录](changelog.md)加一行，写明原因和由谁决定。由 commit-msg 钩子检查（[Git 钩子](../../../scripts/hooks/README.md)）：暂存了网页样式或状态配色表而没有暂存改动记录时拒绝提交；仅恢复既定行为或不影响外观的改动，在提交信息里单独写一行 `Design-Change: none` 放行。
4. 一次大改动会顺带改掉以前定过的规定时，那一条单独列出来请 Owner 定，在改动记录里也单独占一行。

## 设计原型

不维护独立的 HTML 原型。设计在三层中进行，全部与生产代码同源：

1. **规则**：设计内核与页面规格，只写规则和意图。
2. **组件**：共享组件的变体与状态由测试专用宿主 `apps/web/test/component-harness.tsx` 在生产 CSP 下验证。组件画廊（`?view=gallery`）与交互实验台（`?view=lab`）是开发者本机的工具，放在 Git 忽略的 `apps/web/src/app/dev/`，不属于产品，也不进仓库。
3. **页面**：设计样例库。用真实服务端加合成样例文献库启动正式应用，样例覆盖每一种状态；截图脚本按固定页面清单在 1440×900、1024×768 与 390 宽度下截图。这组截图就是每一轮设计的“原型”，交 Owner 审阅，也作为视觉回归的对照。启动样例库：`node scripts/design-samples.mjs serve`（只监听 127.0.0.1:4175）；另开终端截图：`node scripts/design-samples.mjs capture --label <名称>`，可加 `--themes light,dark`。页面清单在 `apps/web/test/design-samples-pages.ts`，`design-samples.test.ts` 保证每页都能打开，`design-rules.test.ts` 在每页上检查设计内核的规则。样例库由计划 14（本地留存：`docs/archive/2026-10-23-web-design-overhaul/02-design-samples.md`）建立。

尚不存在的新页面、或需要比较几个方向时，可在 `sandbox/` 下做临时静态样稿，只用于当次决定，定下后删除或归档。

样例库中的文献、数值和会话都是合成内容，截图只说明界面，不代表真实数据、科学结论或已实现的能力。

## 历史

2026-10-15 至 10-22 的原型及各次确认记录见归档（本地留存：`docs/archive/2026-10-15-web-prototype/README.md`）。

[上级架构目录](../README.md)
