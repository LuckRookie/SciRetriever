# React 应用的数据协作

这里保存应用视图使用的 HTTP 适配、查询编排与本机偏好，不持有文献事实，也不直接访问 catalog 或原始资产文件。

`citations.ts` 通过传入的 `query` 客户端分页读取既有 `references` 合同，返回固定范围内的引用或种子文献的一跳入/出邻居。节点和边只来自本地 catalog 的已确认关系。`in_scope: false` 表示不在当前选中范围，不能显示为“库外文献”。HTTP、CLI、MCP 合同不变。

默认 40 页、160 节点、400 边是可配置的界面读取/显示界限。结果同时携带种子覆盖、每个方向的总数/游标、范围过滤数和截断原因；它不代表全库引用统计或完整关系快照。分页采用轮转，取消和失败不修改调用方范围。用户可以选中邻居后再次调用以继续展开，不自动递归遍历全库。

[上级目录](../README.md) · [Web 源码](../../README.md)

`api.ts` / `query.tsx` 管理既有 HTTP 适配和共享查询生命周期，`url.ts` 解析及同步可后退的视图状态，`preferences.ts` 访问可恢复的本机偏好，`library.ts` 提供受合同校验的文献读取。`sources.ts` 重新导出框架无关的固定来源解析。`processor-results.ts` 使用有界分页完整读取已发布处理结果，验证范围、连续性、字节数与内容 hash；它不接纳或改写结果，不将 result ID 当作知识 artifact ID。

`polling.ts` 给所有定时刷新同一个节奏：下一次刷新等该查询原来的间隔与上一次读取耗时的两倍中较长者，最多 60 s；原来的间隔为 `false` 时照旧停止。每个 `refetchInterval` 的返回值都经过 `pacedInterval`。上一次读取未返回时，React Query 让到点的刷新并入它而不另发请求，并在每次读取返回时重新计时。

Browser 的轮询读取不会覆盖请求期间已经接纳的推送或操作回执。登录过期、工作台 grant 被另一标签重登录撤销、启动 Cookie 失效时，工作台保留原 URL 进入既有认证恢复；有效登录 Cookie 可自动返回并申请新的 grant。

`wire.ts` 保存通用 JSON 读取边界，`tasks.ts` 保存任务详情投影与状态/范围标签，`candidate-status.ts` 依据真实 publication/operation terminal 形成候选状态文字；这些都不创建 DOM 或改变业务事实。

`intake.ts` 读取发现与书目导入的实际回执，将接纳/匹配/逐项处置计数和完成/部分/失败状态投影给界面；HTTP 成功不等同于业务成功，原回执保留供技术详情查看。

`imports.ts` 读取入库批次的版本化接口结果，给出批次状态、来源与发起者的界面名称；`agents.ts` 给出“Agent 与扩展”交出去的文字（存 Web 密钥的命令、交给 Agent 的一句话）；`api.call` / `api.send` 是这类 `{protocol_version, request}` 接口的 JSON 与原始字节调用。

偏好只读写当前 React 命名空间，包含主题（所选主题，以及“跟随系统”时白天与夜里各用的主题；本命名空间内的旧主题名暖白、墨绿读到时换成纸墨、豆绿并写回）、两侧栏宽、默认阅读字号/行宽与动效。保存的筛选经服务端读写（`saved-filters.ts`），浏览器里只剩尚未导入的旧筛选，按库读取供一次导入，导入后逐项标记、不删除。按 Owner 的单一界面决定，旧键读取回退和一次迁移已经删除，不扫描、搬迁或删除旧前端存储，更不复制其它应用数据或凭据。

`progress.ts` 是“进行中”的存储（开始、更新、结束、失败、收起、最多 10 条结果），`track` 跟一次请求；`progress-tasks.ts` 让一项跟着服务端任务走（`trackTask`、同步进行中的任务列表、按任务详情写阶段与结果）；`intake-progress.ts` 把文件批次的认篇、“确认入库”、入库跟到底，放进文件夹，并把服务端待确认的批次列进“进行中”；`supplement.ts` 给一篇补 PDF 并说出结果。`library.ts` 提供快速筛选计数；`imports.ts` 解析批次的条目、预览、报告与文件清单；`intake-drop.ts` 识别放入的文件并把一次放入交成一个批次（没有 PDF 也没有导出文件时不建批次）；`drop-target.ts` 决定拖进窗口的文件落到哪里、标签怎么写；`intake-lookup.ts` 把“指定文献”贴入的各行交成一个 `lookup` 批次，并按行号读出、分段这些行；`folders.ts` 管理目录树、成员与显式最近阅读记录（读取查询不隐式写历史），并取得“导出分组”的文件（服务端流式写出，网页只保存收到的字节）；`saved-filters.ts` 读写保存的筛选，并取得“导出筛选”的文件；`snapshots.ts` 解析快照名称及改名回执；`actors.ts` 提供操作者显示投影；`agent-conversation.ts` 按数据库游标读取原始会话事件；`reading-status.ts` 解析块来源和人工修改；`processor-spec.ts` 与 `processor-checks.ts` 提供处理规范、六种核对状态及按篇计数的共享合同。它们只做协议适配，组件展示由调用方负责。
