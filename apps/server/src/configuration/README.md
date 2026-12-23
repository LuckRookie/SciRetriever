# 配置与凭据

管理固定用户配置、凭据、校验、就绪状态和 Browser runtime 识别。

## 内容入口

- [index.ts](index.ts)：配置模型、解析与公开入口。
- [account-layer.ts](account-layer.ts)、[member-guard.ts](member-guard.ts)：账号层 `config.toml` / `credentials.toml` 白名单严格校验（含 `shared:` 模型引用与 `[parsing].source`）、两层四步合成与进程内隔离共享名、成员脱敏只读视图（可选模型、工作分配与解析状态）、成员探针权限判定，以及成员专用的 `LayeredConfigurationOwner` 写入与重置恢复。
- [service-probe-state.ts](service-probe-state.ts)：原子缓存管理员最近一次模型与解析连接测试结果及时间（`0600`，不含密钥与地址），供成员读取放出服务的测试状态。
- [account-library.ts](account-library.ts)：为成员库进程与 CLI/stdio MCP `--account` 共享的“系统配置 + 账号库目录”两层上下文加载，不把成员路径或服务回写到系统 `config.toml`。
- [owner.ts](owner.ts)：配置读取、保存和诊断的所有者；Web 启动通过 `ensureStoragePaths` 仅补齐缺失路径并保存共享配置，默认数据位于用户 `~/.sciretriever/` 下。数据库初始化仍由 Storage 负责。
- [model-entries.ts](model-entries.ts)：模型条目的 `reasoning_levels`/`adaptive_thinking` 解析、渲染与改动条目校验。
- [provider-models.ts](provider-models.ts)：已保存模型服务的只读模型列表拉取（Anthropic 翻页、OpenAI 兼容单页），复用出站代理/凭据授权与成员 `assertProbeAllowed` 权限，不写配置、不记录测试状态。
- [acquisition-selection.ts](acquisition-selection.ts)：只根据配置与字段存在性解析 PDF Auto/Custom 来源及生效/待生效路线差异；owner 的 `acquisitionRoutes` 按指定配置快照投影，供读取和保存响应使用，不调用独立的 `status` 就绪检查。
- [sources.ts](sources.ts)：15 家来源的能力/字段目录、来源级 CAS 保存与选择；只输出凭据存在性，跨文件失败明确返回部分发布；成员 owner（`isAccountLayered`）写保存、选择或测试结果时直接抛 `ConfigurationAdminOnlyError`（`admin-only`）。
- [source-probes.ts](source-probes.ts)：显式固定样本测试与串行队列，共用 Application Network；不产生文献或资产事实；成员 owner 发起 `test`/`test-all` 时直接抛 `ConfigurationAdminOnlyError`。
- [source-state.ts](source-state.ts)：非秘密测试缓存、发布身份和来源版本；读取不重写缓存。
- [apply.ts](apply.ts)、[unmanaged-apply.ts](unmanaged-apply.ts)：保存后自动应用的等待与触发、应用请求的安全状态、等待/取消与已绑定运行时检查；不执行 shell。
- [startup-preflight.ts](startup-preflight.ts)：配置应用前与库启动前的完整校验（两层合成、配置校验及运行所需 Provider 密钥与远程解析 token 存在性检查），不读或暴露任何密钥值。
- [network.ts](network.ts)、[egress.ts](egress.ts)：按发起方验证显式出口、选中远程服务的 DNS，以及 origin 绑定的代理认证 capability。
- [credentials.ts](credentials.ts)：凭据边界与授权。
- [cloak-runtime.ts](cloak-runtime.ts)：Cloak runtime 身份与可用性。

## 放置边界

这里只保存管理配置的代码。个人 config.toml、credentials.toml、Cookie 和真实值不进入源码目录。

[上级目录](../README.md)
