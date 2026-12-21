# 共享模型与受控 Agent 执行

DSH/Cordis 是唯一的模型与 Agent 执行底座，提供单次调用、完整消息调用及通用持续会话。Analysis、综合、身份核验、名称治理、模型 probe 与 Browser 均经同一基础执行；单篇/长文与综合使用持续阅读工具，历史结果合同保持。持续会话支持纯文本、多图和业务 owner 注册的受控工具，不限定为 Browser。

默认生产后端固定为 DSH，不提供原内置 Agents 后端开关；DSH 失败会返回失败，不回退到直接模型调用。保留的供应商协议 adapter 是 DSH 的受控模型传输，不是可独立选择的 Agents 后端。公开类为 `DshAgentRuntime`，原 `AgentRuntime` 兼容导出已删除。

## 内容入口

- [dsh/runtime.ts](dsh/runtime.ts)：唯一 `DshAgentRuntime` 公开门面，无旧兼容入口或执行后端。
- [protocol.ts](protocol.ts)：兼容的 `AgentCall/AgentResult`、严格 schema 与单次生命周期。
- [model-protocol.ts](model-protocol.ts)：内部多轮消息、工具调用 ID、结果状态、图像与私有续接状态；不属于文献持久化 schema。
- [common.ts](common.ts)、[openai.ts](openai.ts)、[anthropic.ts](anthropic.ts)、[anthropic-capabilities.ts](anthropic-capabilities.ts)、[model-adapter.ts](model-adapter.ts)：共享凭据和 Network 路径上的三种 wire、Anthropic 能力探测与请求级适配及统一构造入口，不自动重试普通远端故障。缓存路由照 DSH 官方适配器：调用带 `cache_key` 时，OpenAI 两种 wire 发送 `session_id` 与 `x-client-request-id` 请求头，Responses 另在请求体带 `prompt_cache_key`，Chat 只在直连 `api.openai.com` 时带；Anthropic 在系统提示、最后一个工具、显式标记 `cache_control: "ephemeral"` 的静态前缀文本块和最新用户回合末块上标 `cache_control`。`lane2CacheKey(literatureId, substep)` 为第二道各子步骤派生独立的不透明路由键。用量的 `input_tokens` 计入全部输入，另报缓存读写与推理 token（OpenAI `*_tokens_details`、DeepSeek `prompt_cache_hit_tokens`、Anthropic `cache_*_input_tokens`），并随追踪事件与步骤用量一并持久化。
- [probe.ts](probe.ts)：显式模型测试与 Anthropic 线级能力探测。对 `anthropic-messages` 目标先发最小闭合探测请求判定“是否接受 `thinking: { type: "disabled" }`”和“是否接受强制 `tool_choice: { type: "any" }`”，按 `(endpoint, model)` 记入进程内能力表；未先运行测试的冷启动请求也会在收到对应 400 拒绝或未请求思考却返回思考块时学习并缓存，不按模型名硬编码分支。
  - 对不接受强制工具调用的模型：将 `tool_choice: "required"` 改为 `{ type: "auto" }`，为每个工具附加 `strict: true`，并在系统提示末尾追加必须调用工具的指令；若模型仍未调工具，走现有 repair/重试路径并以明确错误码失败（如 `agent-tool`、`browser-agent-no-action`、`metadata-proposal-invalid`）。
  - 对不能用 `disabled` 关闭思考的模型：`adaptive_thinking = false` 且 `reasoning` 不高于 `high`（含 `default`/`low`/`medium`/`high`）时仅发 `thinking: { type: "between_tools" }`（不附带 `display`/`budget_tokens` 等其他键）；`reasoning` 高于 `high`（`xhigh`/`max`）或默认开启思考时省略 `thinking` 并将 `max_tokens` 下限抬升至 `16_384`，避免思考挤占输出预算。
  - Anthropic 适配层不发送 `temperature`、`top_p`、`top_k` 等采样参数；结构化输出继续使用 `output_config.format.json_schema`；`stop_reason: "refusal"` 映射为 `agent-refusal`；有意**不开启** Anthropic beta 服务端 fallbacks，以保证请求固定落在用户配置的模型上。
- [capability.ts](capability.ts)：中性会话、工具、取消和逐请求准入合同。
- [dsh/](dsh/README.md)：统一配置绑定、原生 LlmRuntime 调用、AgentLoop 会话、附件及压缩适配；vendor 类型不进入业务模块。

业务消费者使用 `execute(call)` 获取既有结构化结果，`executeModel(request)` 保留完整工具历史/续接状态，或通过 `createSession({id,role,system,input_sha256,tools,...})` 创建会话。会话从 role 解析同一模型绑定，不要求消费者自行传入模型 transport。`close()` 取消并等待调用及会话释放，应当 `await`；关闭后拒绝新操作。构造对象不请求模型，首次使用时惰性组装 DSH。

会话默认保留全部输入图片；Browser 明确指定 `image_policy: "latest"`、必须返回动作和该动作输出限制。纯文本会话不要求视觉能力，实际收到图片/工具时按绑定检查，能力不足明确拒绝。DSH 的工具循环可接收证据及校验反馈；单篇/长文 Analysis 已通过固定材料工具执行多轮阅读、看图和回查；这不证明科研内容质量普遍优于旧结果。

## 放置边界

DSH 管理会话和模型—工具循环；Browser 掌握文章、控制版本、每份观察至多一个动作、节奏和探索预算。工具的副作用及结果验收归相应业务 owner，下载与发布继续走 Acquisition/Entry。完整的可恢复会话、截图及压缩状态只存当前进程内存，关闭时释放，不支持跨进程恢复；可见消息经脱敏、去除图片后，与工具过程一起持久化，结束 7 天后清理，每会话最多 2 MiB。`trace.ts` 与 `traced-session.ts` 把脱敏、有界的工具过程和用量交给 Application 保存；不记录图像、凭据或隐藏推理，不增加模型回合。

普通推理与压缩都经过同一模型绑定、凭据和 Network，并分别触发真实请求派发生命周期。完整 SSE body 经有界读取后重建响应，再转成 DSH 事件；这里不提供逐 token 网络交付。

[上级目录](../README.md)
