/**
 * Why a task, a step or a paper stopped, as a short phrase for each code the
 * service keeps (page specs “任务详情”). `failure-words.test.ts` compares the
 * codes with the source: one that is new there needs its words here.
 */
const PHRASES: ReadonlyMap<string, string> = new Map(
  `
// The parsing service.
无法连接解析服务 | parser-unreachable
解析服务返回异常 | parser-unhealthy parser-response-invalid parser-redirect-refused parser-protocol-mismatch
解析服务版本不符 | parser-release-mismatch
解析服务拒绝了密钥 | parser-credential-rejected
解析服务未配置密钥 | parser-credential-unavailable
尚未配置解析服务 | parser-completion-unavailable
解析结果无法识别 | parser-structure
PDF 解析未完成 | parser-partial-failure completion-parsing-failed parse-failed
代理不可用 | proxy-unavailable
// The model service, and what it answered.
模型服务返回错误 | agent-remote
无法连接模型服务 | agent-network
模型服务响应超时 | agent-timeout
模型服务额度不足或请求过于频繁 | agent-quota
模型服务拒绝了密钥 | agent-auth
模型服务未配置密钥 | agent-credentials model-credential-unavailable model-credential-not-allowed
模型服务不允许使用此模型 | agent-permission
模型服务未接受请求 | agent-request
尚未配置分析模型 | model-not-configured model-provider-not-configured
模型不支持此项操作 | agent-capability model-api-unsupported
模型拒绝作答 | agent-refusal
模型回复不完整 | agent-truncated
模型回复过大 | agent-response-limit agent-result-limit proofread-response-budget
单次请求过大 | agent-request-limit
模型未在限定次数内完成 | agent-task-budget agent-task-incomplete
模型回复不符合要求 | agent-response agent-protocol agent-result-schema agent-result-missing agent-tool agent-tool-input agent-tool-output agent-usage agent-model-mismatch knowledge-response article-identity-response processor-model-response processor-response processor-output-schema processor-answer-type processor-number-invalid processor-field-unknown processor-field-evidence processor-invalid-evidence processor-missing-value processor-coverage processor-evidence-outside-scope processor-read-outside-scope tag-output-invalid tag-output-limit tags-invalid page-submission-invalid page-outside-session tool-input query-invalid query-cursor-stale
生成标签时模型不可用 | tag-model-unavailable
翻译时模型不可用 | translation-model-unavailable
对照译文时模型不可用 | alignment-unavailable
// What was worked on is not there, or not as it was.
尚无 PDF | needs-pdf
缺少原始解析 | material-missing
尚未解析 PDF | proofread-input-missing proofread-needs-parse
尚无译文 | translation-missing
尚无全文 | translation-not-archived alignment-not-archived proofread-missing document-missing tag-proofread-required tag-input-empty
全文尚未读完 | knowledge-images-unread-use-reading-status knowledge-text-unread-use-reading-status
不适用于本文献 | knowledge-not-applicable
不支持这种全文格式 | document-unsupported
PDF 过大 | pdf-too-large
全文过大 | draft-too-large document-budget
文献已不在库中 | archive-literature-missing literature-not-found
处理期间内容有改动 | archive-primary-stale material-stale translation-stale annotation-manual-stale parser-stale completion-stale completion-already-active literature-stale document-input-stale knowledge-input-invalidated processor-input-changed processor-binding-changed processor-snapshot-changed article-identity-stale tag-input-stale tag-evidence-stale tag-assignment-stale tag-vocabulary-stale proofread-manual-stale proofread-input-mismatch
原始材料校验未通过 | proofread-integrity proofread-resource-missing document-integrity agent-image-integrity
无法读取页面图像 | proofread-page-tools-unavailable
无法读取 PDF 文件 | file-missing reader-missing not-run mupdf-unavailable
PDF 不属于本文献 | completion-candidate-mismatch candidate-misattributed
本文献已有主 PDF | primary-asset-conflict
// A step that came to nothing.
整理未完成 | arrange-failed
校对未完成 | proofread-failed
翻译未完成 | translate-failed translation-failed
译文对照未完成 | align-failed
有段落尚未对上译文 | alignment-incomplete
要点未完成 | layers-failed
书目未完成 | metadata-failed
参考文献未完成 | references-failed
未识别出参考文献 | references-missing
全文生成失败 | draft-formation-failed
译文版 PDF 生成失败 | generation-failed clean-pdf-not-found
结果未能保存 | parser-publication draft-publication completion-storage-failed pdf-acquisition-storage-failed tag-storage-failed processor-submission-conflict
书目来源均未查成 | metadata-sources-failed
部分步骤未完成 | archive-failed metadata-task-failed
// Getting a PDF.
来源限制了访问频率 | pdf-rate-limited pdf-browser-rate-limited pdf-route-cooling-down
无法连接来源 | pdf-network-failed pdf-http-response-failed
来源未给出可用的 PDF | pdf-route-discovery-failed pdf-route-delivery-failed pdf-route-unavailable
需要登录或人机验证 | pdf-assistance-required pdf-assistance-skipped pdf-browser-agent-access-unavailable
没有可用的 PDF 来源 | pdf-acquisition-required
各来源都没有这篇的 PDF | completion-candidates-exhausted
浏览器不可用 | pdf-browser-disabled pdf-browser-host-not-wired pdf-browser-runtime-unavailable pdf-browser-unavailable pdf-browser-open-failed
浏览器使用的模型不可用 | pdf-browser-model-unavailable
// The task itself.
处理中途中断 | execution-interrupted processing-resume-required
本月额度已用完 | quota-exhausted
已达任务的次数上限 | execution-budget-exhausted processing-result-budget
超出单次处理的上限 | archive-limit archive-batch-limit
任务由旧版本创建，无法继续 | archive-contract-obsolete processing-snapshot-invalid catalog-current-required catalog-v12-required
任务由另一个服务进程运行 | processing-runtime-owned
同时运行的任务过多 | processing-capacity concurrency-limit
任务正在运行 | processing-busy workspace-busy
服务已停止 | processing-closed completion-service-closed
此功能当前不可用 | archive-unavailable archive-runtime-unavailable archive-task-unavailable processing-unavailable processor-unavailable metadata-unavailable tags-unavailable tag-unavailable tag-change-unavailable recognition-unavailable article-identity-unavailable original-text-bibliography-unavailable duplicate-scan-unavailable snapshot-write-unavailable context-compaction-unavailable
程序内部错误 | execution-handler-failed archive-invalid archive-selector-invalid
`
    .split("\n")
    .filter((line) => line.includes(" | "))
    .flatMap((line) => {
      const [phrase, codes] = line.split(" | ") as [string, string];
      return codes.split(" ").map((code) => [code, phrase] as const);
    }),
);
/** Codes with many variants, by how they begin or end; the first that fits. */
const FAMILIES: readonly (readonly [RegExp, string])[] = [
  [/(?:^|-)cancelled$/u, "处理被取消"],
  [/^pdf-reader-/u, "无法读取 PDF 文件"],
  [/^pdf-browser-/u, "网页上未获取到 PDF"],
  [/^(?:pdf-acquisition|completion)-/u, "获取 PDF 未完成"],
  [/^(?:agent|knowledge)-/u, "模型调用失败"],
  [/^article-identity-/u, "判断文章性质未完成"],
  [/^processor-/u, "加工未完成"],
  [/^snapshot-/u, "文献快照不可用"],
  [/^tags?-/u, "标签生成失败"],
  [/^proofread-/u, "校对未完成"],
  [/^arrangement-/u, "整理未完成"],
  [/^annotation-/u, "章节结构未完成"],
  [/^document-/u, "全文无法读取"],
  // “processing-failed” only says that no reason was kept.
  [/^processing-(?!failed$)/u, "程序内部错误"],
];

/** The phrase for a code; null for one that nobody knows. */
export const failurePhrase = (code: string): string | null =>
  PHRASES.get(code) ?? FAMILIES.find(([form]) => form.test(code))?.[1] ?? null;
