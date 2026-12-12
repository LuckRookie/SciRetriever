# 项目级开发 skill

类型：导航
负责：开发者与 Agent 共用的项目级开发 skill
状态：现行

本目录保存开发本仓库时使用的判断方法与审查清单，由 Claude Code 按工具约定自动发现，Codex、Antigravity 等执行者直接读取文件。每个子目录只有一份 `SKILL.md`，文件开头的 YAML 元数据由工具读取，不另设子目录 README。实施义务以 [HARNESS](../../HARNESS.md) 为准，这里只提供判断方法和例子。

产品自带、面向使用 SciRetriever 的 Agent 的 skill 在仓库根目录的 [skills/](../../skills/README.md)，与本目录无关。

| skill                                                     | 用途                                                   |
| --------------------------------------------------------- | ------------------------------------------------------ |
| [engineering-principles](engineering-principles/SKILL.md) | 复用与删除、边界、迁移、读者负担、根因、证明等判断方法 |
| [typescript-discipline](typescript-discipline/SKILL.md)   | 类型建模、收窄、断言与派生的常见情形                   |
| [test-first-fix](test-first-fix/SKILL.md)                 | 修缺陷时先证明修复前失败                               |
| [quality-review](quality-review/SKILL.md)                 | 合并前由另一模型独立审查并裁决                         |

第三方来源与许可见 [NOTICE.md](NOTICE.md)。

[项目 README](../../README.md) · [开发手册](../../docs/development/README.md)
