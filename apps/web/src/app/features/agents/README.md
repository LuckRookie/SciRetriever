# Agent 过程观看

`Agents.tsx` 以只读方式列出运行中和最近结束的 DSH 会话，按需续读工具摘要、显式提交与用量。会话名按用途（`agentStepName`）写步骤名。地址带 `agentTask` 与 `agentLiterature` 时只列该任务这一篇的会话，按步骤分组，同一步多次调用收成一组。数据变化由工作台 SSE 事件使当前查询失效；不轮询整份会话列表。

`agents.css` 维护列表与详情的桌面双栏、窄屏单栏。固定 PDF 的页/区域复用 [原文区域预览](../archive/RegionPreview.tsx)，图像现场重绘，不从过程记录读截图。

[上级目录](../README.md)
