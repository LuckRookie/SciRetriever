# 安全日志

提供统一的诊断日志接口和敏感信息处理。

## 内容入口

- [activity.ts](activity.ts)：异步调用范围内的操作人、任务和文献关联；不包含密码、Cookie 或业务内容。
- [index.ts](index.ts)：日志事件、输出与脱敏。
- [file-sink.ts](file-sink.ts)：`web` 服务日志落盘与按大小轮转（单个 10 MB，保留 5 个，目录 `0700`、文件 `0600`，保留 stderr 输出，每行带进程角色 `process=supervisor|library|writing`）；总控进程写入 `<home>/.sciretriever/logs/server.log`，管理员库与成员库进程各自写入 `<library_home>/.sciretriever/logs/library.log`，写作进程写入 `<home>/.sciretriever/logs/writing.log`。

## 放置边界

日志描述执行过程，不作为文献事实或任务结果数据库；真实运行日志放 sandbox/runs 或正式运行日志位置。

[上级目录](../README.md)

`actor-label.ts` 将入口身份投影成可读名称；不更改审计 actor，也不把共享密码下的会话标识宣称为个人认证。
