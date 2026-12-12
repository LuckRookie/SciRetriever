# 浏览器扩展

类型：代码导航
负责：网页收藏扩展（计划 25 · 16）
状态：现行

Chrome、Edge 用的 Manifest V3 扩展，用法见[浏览器扩展指南](../../docs/guides/browser-extension.md)，弹窗规格见[页面规格](../../docs/architecture/web/page-specs.md#浏览器扩展弹窗)。

| 文件                                           | 职责                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/page.ts`                                  | `readPage`：注入当前页读标识与书目标签，自包含，不引用外部代码                                                                                                                                                                                                                                                                               |
| `src/capture.ts`                               | 地址规整、页面字段到中性书目的转换、文献库收藏接口的客户端（每个请求带 `Authorization: Bearer <Web 密钥>`）                                                                                                                                                                                                                                  |
| `src/popup.ts`                                 | 弹窗界面，只有“收藏这一页”：连接（地址与密钥，密钥框下写明多账号服务在网页“设置 → Agent 接入”新建钥匙、单库服务的密钥文件在运行文献库那台电脑的 `~/.sciretriever/web-key`，试一次成功才存进扩展自己的本地存储；ADR 0077、账号与门户 9.4）、底部“已连接”一行（多账号服务经 `/api/v1/intake/account` 写出钥匙所属的账号）、读页、查询、收藏、PDF 下载与上传、设置。扩展不从 Zotero 导入（ADR 0063 第 6 节，2026-12-04 修订） |
| `src/manifest.json`、`popup.html`、`popup.css` | 扩展清单与弹窗页面                                                                                                                                                                                                                                                                                                                           |

构建：根目录 `pnpm build` 的最后一步运行 [`scripts/build-browser-extension.mjs`](../../scripts/build-browser-extension.mjs)，用 esbuild 打包到 `dist/extension/`，再打成 `apps/server/dist/agent-access/browser-extension.zip`，由文献库在 `GET /api/v1/intake/extension` 提供下载。收藏走入库接口：`/api/v1/intake/pages/preview` 预览、`/pages/save` 保存，PDF 经保存回执里的批次与文件编号上传；发往文献库的请求一律 `credentials: "omit"`，只带 Web 密钥（[ADR 0075](../../docs/architecture/decisions/0075-mcp-with-the-web-key.md)，2026-12-04 修订）；密钥被拒（401 `login-failed`）时删去本机的密钥、回到未连接。测试在 `test/`：页面读取用 Chromium 加载合成页面；客户端（`capture.test.ts`）对一个按 Web 密钥应答的替身文献库验证每个请求都带 Bearer、不带 Cookie，以及 401、429 与连不上时的说法，并检查构建出的包只有弹窗；弹窗（`popup.test.ts`）在 Chromium 里以替身代替扩展接口，覆盖未连接、密钥不对、尝试太多、密钥失效、断开连接、所连账号（多账号服务写出，单库与不支持的文献库只写地址）、已在库（按标识或按相似都当作库里那一篇，不请人选择；收藏即放进所选文件夹、补上缺的 PDF，ADR 0079 第 3 节）、候选（不选文件夹也可收进文献库，ADR 0067 第 3 节）、不在库、收藏成功、PDF 失败、当前页就是 PDF（必须带 PDF、下载或上传失败写“未收藏”、存为附件、手填 DOI 随收藏交出），以及弹窗里没有 Zotero 导入。对真实文献库的端到端收藏等服务端的入库接口接受 Web 密钥后补上（`capture.test.ts` 里的 todo）。

[应用实现](../README.md)
