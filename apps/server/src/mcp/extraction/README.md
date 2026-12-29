# 提取交付

服务器本机的 stdio 版 MCP 才有的工具：调用方按自己的规范提取，把带依据的候选交回来。HTTP 版不提供，按这些名字调用会得到一句说明（[../gone.ts](../gone.ts)）。

- [tools.ts](tools.ts)：工具声明。`document_read` 与 `document_inspect` 留在这里，因为候选的依据要写段落编号与校验值，别的工具不给。
- [call.ts](call.ts)：参数检查、转交 `entry/` 的操作、图片资源；返回 `{protocol_version, result}`。
- [failure.ts](failure.ts)：出错时的稳定代码、字段与英文说明。

[上级目录](../README.md)
