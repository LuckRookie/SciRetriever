# 服务端测试辅助模块

类型：代码导航
负责：服务端离线测试共用本地假服务与合成请求脚手架
状态：现行

## 内容入口

- [fake-provider-server.ts](fake-provider-server.ts)：本地回环假模型服务、合成 TLS 探测 seam 与最小结构化 Agent 调用构造器。
- [mcp-bugfix-harness.ts](mcp-bugfix-harness.ts)：离线文献库应用、内存 MCP 客户端连接与合成文献构造辅助。
- [observe-spy.ts](observe-spy.ts)：替所有书目身份服务的 `observe`，用来在引用扩展等写入途中制造故障或停下。
- [synthetic-work.ts](synthetic-work.ts)：假书目来源对一篇文献的回答。

## 放置边界

仅存放离线测试复用的纯内存/回环辅助函数；不访问真实网络、真实库或外部凭据，不进入生产代码。

[上级目录](../README.md)
