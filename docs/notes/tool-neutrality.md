# 工具中立性声明

类型：外部事实
负责：第三方工具的选择依据与声明边界
状态：生效

- 记录日期：2026-07-22
- 最后同步：2026-09-06
- 适用范围：SciRetriever 全部代码、文档和规划材料

本声明规定项目立场，不声明某项能力已经实现。当前公开入口和已组装能力以项目 [README](../../README.md)、Bootstrap 生产对象图、源码和直接测试为准，历史方向材料见文献库实施归档（本地留存：`docs/archive/2026-07-literature-library/README.md`）。

## 1. 核心立场

**SciRetriever 的目标是在本地完成 metadata 检索、全文获取、通用分析和引用扩展，并形成统一文献库。`MetaLiterature` 和 `Literature` 是当前身份机制。项目不按道德标签判断文献来源，也不替用户决定某个来源是否可使用。**

本声明只规定来源分类立场，不构成某项技术能力的批准、实现承诺或法律意见。用户对自身行为负责；项目仍执行明确的产品边界、工程安全、第三方接口契约和配置要求。

## 2. 工具与使用的分离

技术能力的授权边界由产品需求和 Accepted ADR 确定，当前是否可用以项目 README、Bootstrap 生产对象图、源码和直接测试为准。活动提案和执行计划只能讨论或执行已经授权的范围，不能自行批准或扩展能力。SciRetriever 对据此授权并已实现的技术能力不附加基于来源道德分类的额外条件；归档材料中的能力不因本声明重新获得批准：

- **文献来源接入**：生产 Bootstrap 按配置、实现状态和 readiness 组装 Metadata 与 Acquisition registry；配置接受 Provider 选择键仍不表示每项 capability 都有 concrete adapter。项目不对来源本身添加“合法/灰色/非法”的分类标签。
- **资产获取**：当前 Acquisition 已连接通用公开路径和经过准入的授权 Provider API；Sci-Hub 在 Acquisition Auto 中默认启用（ADR 0040），使用随版本维护的 bundled mirror set，也可用一到八个有序 HTTPS URL 完整覆盖，并只从 canonical DOI 构造 landing；程序集成仍可显式注入 resolver override。它不自动发现镜像，也不提供 Key、Cookie、代理或绕过能力，所有 landing/PDF 仍经过统一安全边界。是否存在 route、是否已启用、当前目标是否适用和是否实际取得有效 PDF 是不同事实；工具不因来源道德标签另加拒绝条件。
- **网络与访问方式**：受控 Browser foundation 使用 Owner 为浏览器选择的出口（直连或经代理，ADR 0056）和一个 operator-managed 固定身份 Profile；生产对象图只注册 `browser:generic` 和唯一 `AgentBrowserController`，不再包含 Publisher-specific route/rule 或 Rules fallback。只有 Public 与适用的 Authorized API 层正常结束、目标仍缺 PDF、存在合法文章起点，且 Browser 总开关、图像 Model、Profile/identity manifest、CloakBrowser wrapper、Playwright API、经核实 binary 与 headed display 都就绪时，Completion 才产生受控 Browser 流量。Agent 每次只看到稳定 Observation 和当前截图，并在六种封闭动作中选择一步；Network 负责精确绑定、页面稳定、capture 与清理，Acquisition 独立验证 PDF 字节和目标 DOI/标题/作者/起点 lineage。总开关、Profile presence、保存的浏览器状态或 Agent 结论都不证明组织授权、认证成功、文章 entitlement 或下载成功。无 GUI Linux 使用 Xvfb；网页请求由 patched Chromium 原生网络栈完成，所有文章共享一个 process/persistent context 和单一 `browser-generic` 限速串行政策；关闭后清理 runtime/临时下载工作区但保留 Profile。Challenge 与普通页面共享 Observation/action/终态合同。第一版不提供可见 Browser 认证、Cookie 导入导出、代理轮换、多身份池、外部 challenge solver/token 注入或登录/MFA 自动化。Agent 不能取得 Page/CDP/Cookie/Profile、任意 URL/selector/JavaScript 或第二 Browser。Publisher Profile 状态只说明访问画像和可选首页 probe，不控制通用 Browser 下载准入。

## 3. 工程约束 vs 使用限制

以下两者有本质区别：

| 类型         | 定义                                     | 示例                                                          |
| ------------ | ---------------------------------------- | ------------------------------------------------------------- |
| **工程约束** | 保证系统安全、稳定和数据完整性的技术底线 | 仅限 HTTPS、禁用 `verify=False`、不执行任意脚本、凭据不入日志 |
| **使用限制** | 只按来源标签替用户判断“该不该用”的规则   | “某类来源一律不可使用”、"灰色来源不接受"                      |

SciRetriever 只施加工程约束，不施加使用限制。

## 4. 文档规范

- 不对任何文献来源添加"合法/灰色/非法"等道德标签。
- 不将"本项目不接受"作为来源或能力的排除理由。
- 功能是否默认开启、是否需要显式配置，是工程决策，不表达价值判断。
- 当需要描述某来源的法律风险时，使用中性事实陈述（如"该来源在某些司法管辖区可能存在争议"），不做项目立场表态。

## 5. 用户责任

用户对自己使用 SciRetriever 的行为负责，包括但不限于：

- 遵守所在司法管辖区的法律法规
- 遵守其所属机构的文献使用政策
- 遵守其使用的第三方服务的条款

SciRetriever 不提供法律建议，也不作为用户行为的合规保证。
