import { named, said } from "../read/voice.js";

/** What went wrong, then what the person or the agent can do about it. */
export type Why = readonly [why: string, next?: string | undefined];

const AGAIN = "可以用 retry 再试一次；还是不成就告诉使用者";
const SETTINGS = "请使用者在设置里配好分析模型，再用 retry 重做";
const PARSER = "请使用者检查解析服务的设置，再用 retry 重做";
const UPLOAD = "使用者手里有 PDF 时，用 add 的 upload: true 交上来";
const LOGIN = `请使用者先在网页的受控浏览器里登录或验证，再对这几篇重新获取 PDF；${UPLOAD}`;
const NEW = "重做没有用，要做就重新发起";
const HAND_IN = "请使用者在网页上看这一条";
/**
 * Codes | why | what next. The codes are those that imports and tasks end
 * with; a test compares them with the source. What the Web page says of a
 * code is said here too.
 */
const REASONS: ReadonlyMap<string, Why> = new Map(
  `
// A line or a record that add was given.
lookup-unrecognized | 书目来源里没有查到 | 先核对有没有写错；标识查不到就改用完整标题，再加一次
lookup-candidates | 对得上的不止一篇，或只有相近的 | 请使用者从列出的里面选，再用选中那篇的 DOI 加一次
lookup-unsupported-url | 这个网址认不出是哪一篇 | 改写 DOI、arXiv 号、PMID 或完整标题
lookup-too-short | 太短，不像标识也不像标题 | 写完整标题或 DOI
lookup-too-long | 太长，不像标题 | 一行只写一篇的标题或 DOI
duplicate-line | 和前面的一行重复
lookup-pending | 还没认到就停了 | 要的话再加一次
malformed-record | 格式坏了，读不出来 | 改好这一条再加
malformed-document empty-document input-too-large | 整个文件读不出来，或者太大 | 重新导出或拆开再加
missing-title-or-doi | 既没有标题也没有 DOI | 补上其中一样再加
unpaired-file | 没有和导出文件里的条目对上
external-target-missing | 它原来对应的那一篇已经不在库里 | 再加一次
identity-failed | 保存这一条时服务器出错 | 再加一次
file-identity-conflict | 文件和库里另一篇的对上了 | ${HAND_IN}
standalone-file-missing | 只有附件，文件没有交上来 | ${HAND_IN}
// Why an import or an order to a task was not taken.
intake-folder-target-missing | 文件夹刚刚被删掉了 | 换一个再加
intake-batch-limit intake-request-too-large | 超出一次能加的条数或大小 | 拆开分几次加
intake-disk-space storage-space-low | 服务器的存储空间不够 | 请使用者清理后再加
configuration-apply-busy | 文献库正在重启 | 过一会儿再试
processing-terminal | 它刚刚结束或被取消了
processing-busy | 它正在做
processing-runtime-owned | 任务由另一个服务在管，这里启动不了 | 请使用者在网页上点
// Getting a PDF.
manual-pdf-required | 配置好的来源都试过，没有拿到 PDF | 重做也不会再试。${UPLOAD}
software-item | 是代码或软件，不找 PDF
not-eligible | 不符合这个任务的条件，没有处理
login-required pdf-assistance-skipped pdf-assistance-required | 要登录、机构权限或人机验证，没有拿到 PDF | ${LOGIN}
doi-unknown | doi.org 没有这个 DOI，多半是书目里的 DOI 写错了 | 请使用者在网页上核对并改正 DOI，再重新获取 PDF；${UPLOAD}
subscription-refused | 来源认了密钥，但没有这一篇的全文权限 | ${UPLOAD}
pdf-browser-agent-access-unavailable | 网页上没有权限看全文，或要登录 | ${LOGIN}
pdf-browser-agent-no-viable-path pdf-browser-flow-budget-exhausted pdf-browser-budget-exhausted | 在出版社的网页上没有找到能下载的 PDF | ${UPLOAD}
pdf-rate-limited pdf-browser-rate-limited pdf-route-cooling-down | 来源限制了访问次数 | 过一段时间再用 retry
pdf-network-failed pdf-http-response-failed | 连不上来源，或来源返回错误 | ${AGAIN}
pdf-route-discovery-failed pdf-route-delivery-failed pdf-route-unavailable | 来源没有给出能用的 PDF | ${AGAIN}。${UPLOAD}
pdf-acquisition-required | 没有可用的来源去取 PDF | 请使用者在设置里配置来源，再用 retry 重做。${UPLOAD}
pdf-browser-disabled pdf-browser-host-not-wired pdf-browser-runtime-unavailable pdf-browser-unavailable | 受控浏览器没有开启或启动不了 | 请使用者检查浏览器的设置，再用 retry 重做
pdf-browser-model-unavailable | 受控浏览器用的模型用不了 | ${SETTINGS}
completion-candidate-mismatch | 给的 PDF 不是这一篇的
needs-pdf no-pdf completion-candidates-exhausted | 尚无 PDF | 先取到 PDF
// Reading, parsing and models.
needs-parse | 尚未解析 PDF
translation-needs-text | 尚无全文，不能翻译 | 先用 get 的 what: "full_text"
translation-incomplete translation-unavailable | 译文没有译完，已译的可以读 | ${AGAIN}
archive-busy | 全文正在解析 | 等它完成再做
blocked | 前置步骤尚未完成
excluded | 文章性质为观点、评论、勘误或社论，不解析全文
execution-interrupted interrupted cancelled pdf-acquisition-cancelled completion-cancelled parser-cancelled document-cancelled archive-cancelled | 中断了 | 任务还没有结束时用 resume，已经结束的用 retry
quota-exhausted | 这个月的额度用完了
execution-budget-exhausted | 用完了这个任务的次数或流量上限 | ${NEW}
knowledge-unconfigured agent-role-unconfigured agent-unconfigured agent-configuration model-not-configured correction-model-unconfigured | 还没有配好分析模型 | ${SETTINGS}
model-unavailable | 模型不可用 | ${SETTINGS}
model-failed | 模型调用失败 | ${AGAIN}
parser-unavailable proxy-unavailable | 无法连接解析服务 | ${PARSER}
parser-completion-unavailable | 还没有配置解析服务 | ${PARSER}
parser-partial-failure completion-parsing-failed parser-structure parse-failed | PDF 解析未完成 | ${AGAIN}
input-stale parser-stale material-stale completion-stale completion-already-active publication-conflict archive-primary-stale | 处理的时候内容被别的操作改了 | ${AGAIN}
input-missing material-missing | 缺少原始解析或 PDF
validation-repeated | 同一校验错误反复出现 | ${AGAIN}
no-progress | 模型多次未取得进展 | ${AGAIN}
page-content-missing | 有页面未解析出正文 | ${AGAIN}
page-tools-unavailable | 无法读取页面图像 | ${AGAIN}
request-too-large | 单次请求过大 | ${HAND_IN}
response-too-large | 模型回复过大 | ${AGAIN}
source-integrity | 原始材料校验未通过 | ${HAND_IN}
structure-unsatisfied tags-empty references-missing | 没有认出章节结构、标签或参考文献 | ${AGAIN}
render-failed | 全文渲染失败 | ${AGAIN}
manual-conflict | 人工修订与新解析冲突 | ${HAND_IN}
correction-budget-exhausted | 矫正预算已用尽 | ${HAND_IN}
metadata-provider-http | 来源拒绝了请求，不是哪一篇的问题 | 过一会儿用 retry 再试；还是这样就告诉使用者
metadata-provider-authentication metadata-provider-authorization metadata-provider-credential-unavailable | 来源不认配置的密钥 | 请使用者在网页“设置 → 文献来源与 PDF”里检查它，再用 retry 接着做
metadata-sources-failed | 书目来源都没有查成 | 过一会儿用 retry 再试
completion-storage-failed pdf-acquisition-storage-failed parser-publication | 保存时出错，可能是磁盘空间不够 | 告诉使用者
archive-contract-obsolete processing-snapshot-invalid catalog-v12-required | 任务是旧版本建的，现在做不了 | ${NEW}
literature-not-found missing trashed withdrawn archive-literature-missing | 这一篇已经不在库里
completion-contract completion-failed completion-operation-failed completion-command-invalid completion-service-closed pdf-acquisition-contract pdf-acquisition-failed processing-failed processing-result-budget processing-unavailable archive-failed archive-unavailable archive-runtime-unavailable archive-task-unavailable archive-selector-invalid archive-invalid archive-limit archive-batch-limit processor-unavailable metadata-unavailable tags-unavailable recognition-unavailable article-identity-unavailable duplicate-scan-unavailable draft-formation-failed other | 服务器出错 | ${AGAIN}
// A paper that was gone through, but not with what was wanted.
unrecognized | 看过 PDF，没有认出是哪一篇
candidates | 仅有相近的候选，未采用
conflict | 认出来了，但库里已经有同一篇 | 请使用者看要不要合并
title-replaced | 没有认出来，标题改成了 PDF 里的
not-marked | 书目已经完整，不用再认
unread no-text-layer image-only | PDF 是扫描件，读不出文字
nothing-verified | 模型读出的书目和 PDF 对不上，没有采用
encrypted-pdf invalid-pdf | PDF 加了密，或不是有效的 PDF
reader-unavailable reader-timeout reader-failed | 服务器没有读成这个 PDF | ${AGAIN}
`
    .split("\n")
    .filter((line) => line.includes("|"))
    .flatMap((line) => {
      const [codes, why, next] = line.split(" | ") as [string, string, string?];
      return codes
        .split(" ")
        .map((code) => [code, [why, next] as Why] as const);
    }),
);
/** Codes with endless variants, by how they begin. */
const FAMILIES: readonly (readonly [RegExp, ...Why])[] = [
  [/^pdf-browser-/u, "受控浏览器没有拿到 PDF", `${AGAIN}。${UPLOAD}`],
  [
    /^pdf-reader-/u,
    "服务器读不了 PDF",
    "请管理员检查服务器上的 MuPDF，再用 retry 重做",
  ],
  [/^(?:agent|knowledge|article-identity)-/u, "模型调用失败", AGAIN],
];
const STEPS: Readonly<Record<string, string>> = {
  parse: "解析",
  arrange: "整理",
  proofread: "校订",
  render: "全文发布",
  translate: "翻译",
  align: "译文对应",
  layers: "分层",
  metadata: "书目",
  references: "引用关系",
  tags: "文献标签",
};
/** What is said of a code; nothing when it has no words. */
export function codeWords(code: string): Why | undefined {
  const [, ...family] = FAMILIES.find(([form]) => form.test(code)) ?? [];
  return REASONS.get(code) ?? (family[0] ? (family as Why) : undefined);
}
/** By its code; else by what the server wrote, which is not for an agent to obey. */
export function reasonWords(code: string, written = "", otherwise?: Why): Why {
  // “Archive build failed at parse (parser-unavailable).”
  const [, at = "", inner = ""] =
      /(?: at (\w+))? \(([a-z-]+)\)\.?$/u.exec(written) ?? [],
    step = Object.hasOwn(STEPS, at) ? `停在“${STEPS[at]}”这一步` : "",
    deeper = codeWords(inner);
  if (deeper) return [step ? `${step}：${deeper[0]}` : deeper[0], deeper[1]];
  if (step) return [step, AGAIN];
  const known = codeWords(code) ?? otherwise;
  if (known) return known;
  const plain = named(written.replace(/ \([\w-]+\)/gu, ""));
  return [plain ? `服务器记的是“${plain}”` : "没有记下原因", AGAIN];
}

/** The same for all that differ only in a number or an address. */
export const alike = (words: string) =>
  words.replace(/https?:\/\/\S+|[\da-f]{8,}|\d+(?:[.,:]\d+)*/giu, "#");
/** How many of each kind, most first; at most 20 kinds. */
export function kinds(
  all: readonly string[],
  say: (count: number, words: string) => string,
): readonly string[] {
  const found = new Map<string, { words: string; count: number }>();
  for (const words of all) {
    const kind = found.get(alike(words)) ?? { words, count: 0 };
    kind.count++;
    found.set(alike(words), kind);
  }
  const sorted = [...found.values()].sort((a, b) => b.count - a.count),
    rest = sorted.slice(20);
  return [
    ...sorted.slice(0, 20).map(({ words, count }) => say(count, words)),
    ...(rest.length
      ? [
          `- 另外 ${rest.reduce((n, kind) => n + kind.count, 0)} 个，还有 ${rest.length} 种原因，见下面。`,
        ]
      : []),
  ];
}

/** Something to list: a line of the tool, then text of others. */
export interface Row {
  readonly said: string;
  readonly text?: string;
  /** Said once above all that share it. */
  readonly group?: string;
}
/** As many of them as fit beside this head, 24 KB at most; and how many. */
export function listRows(rows: readonly Row[], head: string) {
  const room = Math.min(24_000, 30_000 - Buffer.byteLength(head)),
    out: string[] = [];
  let size = 0,
    end = 0,
    group: string | undefined;
  for (const row of rows) {
    const part = [
      row.group !== group && row.group ? said(row.group) : "",
      said(row.said),
      row.text ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    size += Buffer.byteLength(part) + 1;
    if (end && size > room) break;
    out.push(part);
    group = row.group;
    end++;
  }
  return { body: out.join("\n"), end };
}
