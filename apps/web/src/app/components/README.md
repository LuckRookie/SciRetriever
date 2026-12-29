# 共享控件

React Aria 提供按下、键盘、焦点和弹层行为；`index.tsx` 是页面唯一组件入口。动作、字段、导航、内容和结果表分别实现，样式统一消费上级 `styles/` 的变量。业务请求、URL 与偏好属于 `data/`，不在此保存事实。

加工按钮通过 `confirm` 给出范围和服务后才调用 `onPress`；取消没有回调。`disabledReason` 同时禁用动作并提供键盘可读原因。`DataTable` 采用 TanStack Table v9，排序仅针对传入行，不声称重新查询全部结果。`SplitPane` 的受控宽度由外壳保存为本机偏好。

标题上方的返回用 `BackButton`（左箭头加去处）。

`OutcomeRow`（`outcomes.tsx`、`outcomes.css`）是做过与正在做的事的一行：名称、结果、发起方、时间、动作，宽屏五列对齐，窄屏两三行；任务列表与“最近添加”共用，它不认识任务或批次。

“复制诊断信息”（设计内核规则 8）：对象有菜单时用 `useCopyDiagnostics()` 作菜单项，没有菜单时用文字按钮 `CopyDiagnostics`，复制后提示“已复制诊断信息”。界面上不设“技术详情”折叠块。

共享控件的交互、焦点与主题由测试专用宿主 `apps/web/test/component-harness.tsx` 在生产 CSP 下验证。[应用源码](../README.md)

“可输入也可选”的字段有两种：`SuggestField`（`fields.tsx`）把输入的文字和选中的项分开，用于筛选；`ComboField`（`combo.tsx`）只有一个值，选中一项即把它的值填进输入框，用于模型名这类名称。

普通 Button 在等待超过1秒后给出“正在提交…”；原标签继续提供稳定的可访问名称和宽度，pending覆盖层不挤动布局。提交中的React Aria状态保留焦点且阻止重复执行。Disclosure折叠不卸载子组件；短内容采用共同collapse/position FLIP，超过480px的内容及减少动效直接展开，不逐帧改变高度。

证据 Popover 以触发点所在阅读区域限制尺寸与定位，最大高度交给 React Aria 的定位器计算；保留关闭预览按钮和 Escape 关闭，异步内容、缩放或视口变化后也能恢复页面操作。文内悬停预览保留独立非模态行为。

浮动的小球（阅读页的读、译，文献库的“找”）都是 `Ball.tsx` 这一个组件，样式在 `ball.css`（由 `main.tsx` 按层的顺序引入，不随某个页面的代码块先到）：纸面受光的材质取主题的 `--ball-*`，悬停抬起并向指针靠拢（指针移动一帧最多处理一次），按下压扁后用 `--spring` 回弹，换时墨从按下处晕开（键盘从球心），字滚动切换，给两个字时一分为二，一组依次弹出，另有进度弧、角上的数字和拖入文件时的胀大与涟漪；球旁小签用 `.ball-tag`，放在 `.ball-row` 里。只动 `transform`、`opacity`、`clip-path`；减少动效时全部即时，只留颜色变化。球上的规则（单击、双击、何时停用）属于各页面。

`outcomes.tsx`（样式 `outcomes.css`）是一件事一行的列表：名称、结果与细线、发起方、时间、文字按钮，窗口宽 1300 px 起五列，更窄时两三行。它不认识批次或任务，写什么由各页给；“添加文献”的几张列表用它。

状态到颜色的映射只在 `status.ts`（设计内核规则 5）：页面给状态标签或状态图的填充写上 `data-tone`（done、pdf、problem、other、running），颜色由 `components.css` 按令牌给出。
