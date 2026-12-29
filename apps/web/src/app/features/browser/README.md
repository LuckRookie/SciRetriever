# 浏览器画面

任务详情里正在进行的那一篇，Agent 打开的网页的实时画面与接管。规定见页面规格“观看”。

- `LiveBrowser.tsx`：网址、画面、Agent 的指针、谁在操作的一行；`BrowserTools.tsx` 是折叠的“更多操作”。
- `ScreencastStage.tsx` 与 `screencast-client.ts`：投屏的画布与连接。观看不抢控制权，第一次点击或按键才接管，滚轮在接管前滚的是本页；操作先核对画面所属的文档，旧画面不会被重放。
- `use-browser-control.ts`：接管、停手 10 秒自动交还、离开前先交还；交还没有得到确认就留在页面上并说明。页面关闭由统一 API 客户端断开，不冒充成功交还。
- `action-text.ts`：Agent 的动作写成话，实时画面与结束后的回看共用；`PictureFrame.tsx` 是两者共用的外框。

哪些任务此刻有画面由 `data/task-browser.ts` 按文献与任务的目标对上。

[应用导航](../../README.md)
