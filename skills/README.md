# Skills

类型：代码导航
负责：文献库自带、给桌面 Agent 用的 skill
状态：现行

| 目录                                   | 内容                                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [sciretriever/](sciretriever/SKILL.md) | 连接文献库、代使用者入库（Zotero 用 skill 里的导入程序）、经 HTTP 版 MCP 使用文献库、失败与恢复 |

skill 只讲怎样使用和工作流程，接口以文献库在 `GET /api/v1/intake/instructions` 给出的说明为准（[ADR 0019](../docs/architecture/decisions/0019-agent-operable-application-and-sdk-model-runtime.md)、[ADR 0063](../docs/architecture/decisions/0063-unified-intake.md)、[ADR 0075](../docs/architecture/decisions/0075-mcp-with-the-web-key.md)）。根目录 `pnpm build` 运行 [`scripts/build-agent-access.mjs`](../scripts/build-agent-access.mjs)，把它打成 `apps/server/dist/agent-access/skill.zip`、合并的 `agent-guide.md` 与 `install.md`，并按内容给 `SKILL.md` 写上版本号；`GET /api/v1/intake/skill` 与 `/api/v1/intake/agent-guide` 接受 Web 登录或 Web 密钥，`GET /agent/install.md` 无需认证。

[项目目录地图](../docs/development/repository-map.md)
