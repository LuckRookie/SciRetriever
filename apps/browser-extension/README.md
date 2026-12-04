# 浏览器扩展

类型：代码导航
负责：网页收藏扩展（计划 25 · 16）
状态：现行

Chrome、Edge 用的 Manifest V3 扩展，用法见[浏览器扩展指南](../../docs/guides/browser-extension.md)，弹窗规格见[页面规格](../../docs/architecture/web/page-specs.md#浏览器扩展弹窗)。

| 文件                                           | 职责                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/page.ts`                                  | `readPage`：注入当前页读标识与书目标签，自包含，不引用外部代码                                                                                                                                                                                                                                    |
| `src/capture.ts`                               | 连接码解析、页面字段到中性书目的转换、文献库收藏接口的客户端                                                                                                                                                                                                                                      |
| `src/popup.ts`                                 | 弹窗界面，分两项：“收藏这一页”是正文（连接、读页、查询、收藏、PDF 下载与上传、设置）；“从 Zotero 导入”是正文下方一行，连接后才显示，计划 25 的 16.4 完成前不可用                                                                                                                                  |
| `src/upload.ts`                                | 后台上传（计划 28 的 16.5，文献与材料 6.4.9“文件”“续传”）：按文献库的待交清单逐个交文件，`action` 为 `upload` 的交字节，为 `hash` 的只交 sha256；本地只存批次、库与 Zotero 地址，不存清单与进度；文件取自 Zotero 本地接口的 `/items/<编号>/file`（路径待 14 的探测确认，跳到本机文件的留给 16.6） |
| `src/background.ts`                            | Manifest V3 后台：启动、每分钟的闹钟、重新连接或收到“开始上传”的消息时，读存下的记录，从待交清单接着上传；令牌被拒时删去令牌、记下暂停，弹窗请使用者重新连接                                                                                                                                      |
| `src/manifest.json`、`popup.html`、`popup.css` | 扩展清单与弹窗页面                                                                                                                                                                                                                                                                                |

构建：根目录 `pnpm build` 的最后一步运行 [`scripts/build-browser-extension.mjs`](../../scripts/build-browser-extension.mjs)，用 esbuild 打包到 `dist/extension/`，再打成 `apps/server/dist/agent-access/browser-extension.zip`，由文献库在 `GET /api/v1/intake/extension` 提供下载。收藏走入库接口：`/api/v1/intake/pages/preview` 预览、`/pages/save` 保存，PDF 经保存回执里的批次与文件编号上传；发往文献库的请求一律 `credentials: "omit"`，只带设备令牌。测试在 `test/`：页面读取用 Chromium 加载合成页面，收藏流程对合成文献库走通配对、预览、保存（含只有标题的页面）与 PDF 上传；弹窗（`popup.test.ts`）在 Chromium 里以替身代替扩展接口，覆盖未连接、已在库、不在库、收藏成功、PDF 失败、“从 Zotero 导入”一行与后台上传因撤销而暂停；后台上传（`upload.test.ts`）把构建出的 `background.js` 放进工作线程（`background-worker.mjs` 代替扩展接口，存储写在文件里），对假的文献库与假的 Zotero 本地接口上传 2,000 个合成文件，中途两次停掉后台，并验证撤销令牌后停止。

[应用实现](../README.md)
