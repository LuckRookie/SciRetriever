import type {
  TaskPaper,
  TaskPaperProcess,
  TaskPaperSource,
  TaskPaperStep,
  TaskPaperUnusedSource,
  TaskSummary,
} from "@sciretriever/contracts";
import {
  archiveReason,
  knownServiceMessage,
  statusLabels,
} from "../strings.js";
import type { TaskDetail } from "./tasks.js";
import type { JsonRecord } from "./wire.js";
import { sourceName } from "./acquisition-wording.js";
import { failureReason } from "./failure-words.js";
import {
  BROWSER_WORK,
  failureText,
  pastReason,
  unfinishedText,
  viaText,
} from "./task-text.js";
import type { ResultPart } from "./task-text.js";

/**
 * What was done for one paper in words (page specs “任务详情 · 过程”), from
 * the codes and numbers of `GET /api/tasks/:id/papers/:target_id`.
 */
const n = (value: number) => value.toLocaleString();

type Cause = NonNullable<TaskPaperProcess["cause"]>;
interface CauseWords {
  readonly title: string;
  readonly note?: string;
}
/**
 * Why it did not succeed: one line, and what more is known of it. Of a paper
 * that can be read, first what it lacks, then why.
 */
export function causeText(
  cause: Cause,
  unfinished: TaskPaper["unfinished"] = null,
): CauseWords {
  if (!unfinished) return whyText(cause);
  const why =
    cause.code === "failed"
      ? cause.detail && failureReason(cause.detail)
      : whyText(cause).title;
  return { title: unfinishedText(unfinished), ...(why ? { note: why } : {}) };
}
function whyText(cause: Cause): CauseWords {
  const source = cause.source ? sourceName(cause.source) : null;
  switch (cause.code) {
    case "doi-unknown":
      return {
        title: "书目里的 DOI 打不开",
        note: `${cause.doi ? `${cause.doi}，` : ""}doi.org 查不到这个编号`,
      };
    case "login-required":
      return {
        title: "需要登录",
        note: "网页要求登录或人机验证，当时无人处理",
      };
    case "subscription-refused":
      return { title: `${source ?? "出版社"}没有本文献的全文权限` };
    case "key-refused":
      return {
        title: `${source ?? (cause.detail === "parser-credential-rejected" ? "解析服务" : "模型服务")}拒绝了密钥`,
        note: "更换密钥后可重试",
      };
    case "file-rejected":
      return {
        title: "找到的文件未采用",
        note: "文件未能下载，或不是有效的 PDF",
      };
    case "rate-limited":
      return {
        title: `${source ?? "来源"}限制了访问频率`,
        note: "稍后可重试",
      };
    case "network":
      return { title: "网络连接失败", note: "各来源均未能连接" };
    case "browser-unavailable":
      return {
        title: "浏览器不可用",
        note: "直接获取未成功，且 Agent 无法打开网页",
      };
    case "service-unreachable":
      return { title: pastReason("parser-unavailable") };
    case "not-found":
      return { title: "各来源都没有这篇的 PDF" };
    case "interrupted":
      return { title: "处理中途中断" };
    case "failed":
      return {
        title: cause.detail
          ? failureText({ code: cause.detail, step: cause.step })
          : failureReason(null),
      };
  }
}

const NETWORK: ReadonlySet<string> = new Set([
  "network-failed",
  "proxy-unavailable",
  "http-response-failed",
]);
/** What a source answered; the HTTP number helps where nothing else is known. */
export function sourceOutcome({
  result,
  code,
  http_status,
}: TaskPaperSource): string {
  if (result === "hit") return "已获取 PDF";
  if (result === "miss") return "没有本文献的 PDF";
  if (result === "rejected") return "找到的文件未采用";
  if (code === "doi-not-found") return "doi.org 查不到此 DOI";
  if (code === "candidate-download-failed") return "找到的文件未能下载";
  if (code === "rate-limited" || http_status === 429)
    return "请求过于频繁，被限制访问";
  if (http_status === 401 || http_status === 403) return "网站拒绝访问";
  const known = code
    ? NETWORK.has(code)
      ? "网络连接失败"
      : knownServiceMessage(code)?.replace(/。$/u, "")
    : null;
  return (
    known ??
    `${result === "unavailable" ? "当时不可用" : "请求失败"}${http_status ? `（HTTP ${http_status}）` : ""}`
  );
}
const UNUSED: Readonly<Record<TaskPaperUnusedSource["reason"], string>> = {
  "not-applicable": "不适用于本文献",
  "not-enabled": "未启用",
  "cooling-down": "冷却中",
  "not-configured": "未配置",
  "asked-before": "地址已由其他来源请求过",
  "not-sent": "未发出请求",
};
export const unusedText = ({ source, stage, reason }: TaskPaperUnusedSource) =>
  `${stage === "browser" ? BROWSER_WORK : sourceName(source)}：${UNUSED[reason]}`;

/** What a step of the full text came to, in numbers where they were kept. */
export function stepResult(step: TaskPaperStep): ResultPart {
  const { status, reason, reused, numbers: x } = step;
  if (status === "failed" || status === "interrupted")
    return { text: failureReason(reason), tone: "problem" };
  if (status === "unavailable" || status === "skipped")
    return {
      text: reason ? archiveReason(reason).replace(/。$/u, "") : "已跳过",
      tone: "quiet",
    };
  if (status === "running") return { text: statusLabels.running! };
  if (status === "queued" || status === "pending")
    return { text: "等待", tone: "quiet" };
  const kept = numbersText(
    step.step.replace(/^(translate|align)-.+$/u, "$1"),
    x,
  );
  if (reused) return { text: ["复用", kept].filter(Boolean).join(" · ") };
  // Done, with nothing kept to count.
  return { text: kept || "完成" };
}
function numbersText(step: string, x: TaskPaperStep["numbers"]): string {
  if (!x) return "";
  const { pages = 0, paragraphs = 0 } = x;
  switch (step) {
    case "parse":
      return pages ? `${n(pages)} 页` : "";
    case "arrange":
      return x.removed_blocks === undefined
        ? ""
        : x.removed_blocks
          ? `去掉 ${n(x.removed_blocks)} 处页眉页脚等`
          : "无需去除的内容";
    case "proofread": {
      if (!pages) return "";
      const accepted = x.accepted_pages ?? pages;
      return [
        accepted === pages
          ? `${n(pages)} 页全部通过`
          : `${n(pages)} 页中 ${n(accepted)} 页通过`,
        x.corrections ? `改正 ${n(x.corrections)} 处` : "",
      ]
        .filter(Boolean)
        .join("，");
    }
    case "metadata":
      return x.fields === undefined
        ? ""
        : x.fields
          ? `更新 ${n(x.fields)} 项`
          : "无改动";
    case "references":
      if (x.references === undefined) return "";
      if (!x.references) return "未发现参考文献";
      return `${n(x.references)} 条，${x.linked_references ? `对应到库里 ${n(x.linked_references)} 篇` : "都没有对应到库里的文献"}`;
    case "tags":
      return x.tags === undefined ? "" : `${n(x.tags)} 个`;
    case "layers":
      return x.sections === undefined && x.points === undefined
        ? ""
        : `${n(x.sections ?? 0)} 节、${n(x.points ?? 0)} 条`;
    case "translate": {
      const done = x.translated_paragraphs ?? paragraphs;
      return !paragraphs
        ? ""
        : done === paragraphs
          ? `${n(paragraphs)} 段`
          : `${n(paragraphs)} 段中 ${n(done)} 段已译`;
    }
    case "align": {
      const aligned = x.aligned_paragraphs ?? 0;
      return !paragraphs
        ? ""
        : aligned === paragraphs
          ? `${n(paragraphs)} 段全部对上`
          : `${n(paragraphs)} 段中 ${n(aligned)} 段已对上`;
    }
    default:
      return "";
  }
}

/** A paper's line in the list: how it stands, and by which way. */
export function paperState(
  paper: TaskPaper,
  kind: TaskSummary["kind"],
  watched: boolean,
): ResultPart {
  const pdf = kind === "acquire-pdf";
  switch (paper.state) {
    case "queued":
      return { text: statusLabels.queued! };
    case "running":
      return {
        text: watched ? "Agent 正在操作" : pdf ? "正在获取" : "进行中",
      };
    case "done":
      return {
        text: paper.skipped
          ? "已跳过"
          : pdf
            ? ["已获取", paper.via ? viaText(paper.via) : null]
                .filter(Boolean)
                .join(" · ")
            : "已处理",
      };
    case "unsuccessful":
      if (paper.unfinished)
        return { text: unfinishedText(paper.unfinished), tone: "unfinished" };
      if (paper.cause === "interrupted")
        return { text: statusLabels.interrupted!, tone: "problem" };
      if (pdf && paper.cause !== "failed")
        return {
          text: [
            statusLabels.UNAVAILABLE!,
            paper.cause === "login-required" ? "需要登录" : null,
          ]
            .filter(Boolean)
            .join(" · "),
          tone: "unavailable",
        };
      return { text: statusLabels.failed!, tone: "problem" };
  }
}
/**
 * “各来源都没有这篇的 PDF 10 篇 · 需要登录 2 篇”: why a task's papers have no
 * success, the most common first. Of several papers only the cause is known.
 */
export function causesText(papers: readonly TaskPaper[]): string {
  const counts = new Map<string, number>();
  for (const { cause, unfinished } of papers) {
    if (!cause) continue;
    const why = unfinished
      ? unfinishedText(unfinished)
      : cause === "failed"
        ? "失败"
        : whyText({
            ...{ code: cause, detail: null, step: null, source: null },
            ...{ doi: null, actions: [] },
          }).title;
    counts.set(why, (counts.get(why) ?? 0) + 1);
  }
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([why, count]) => `${why} ${n(count)} 篇`)
    .join(" · ");
}

const WAN = 10_000;
/** “33 万”, “3.1 万”, “8,200”. */
const about = (value: number) =>
  value < WAN
    ? `${n(value)} `
    : `${(value / WAN).toLocaleString("zh-CN", { maximumFractionDigits: value < 10 * WAN ? 1 : 0 })} 万`;
/** “33 万输入、3.1 万输出（进行中）”; empty when no model was called. */
export function usageText(
  { calls, input_tokens: i, output_tokens: o }: TaskPaperProcess["usage"],
  running: boolean,
): string {
  if (!calls) return "";
  return i === null || o === null
    ? "未记录"
    : `${about(i)}输入、${about(o)}输出${running ? "（进行中）" : ""}`;
}

/** Not found, or something that failed: the colour of its cause. */
export const causeTone = (
  cause: Cause,
  kind: TaskSummary["kind"],
  unfinished: TaskPaper["unfinished"] = null,
) =>
  unfinished
    ? "unfinished"
    : kind === "acquire-pdf" &&
        cause.code !== "failed" &&
        cause.code !== "interrupted"
      ? "unavailable"
      : "problem";

export const DISCOVERY_ENDS = {
  "scan-limit": "已达扫描上限，未读完",
  failed: "请求失败",
  interrupted: "中途中断",
} as const;

/** Why a paper was left untouched, and what to do about it where it can be. */
const SKIPPED: Readonly<Record<string, string>> = {
  "needs-parse": "尚未解析 PDF，请先解析全文",
  "needs-pdf": "尚无 PDF，请获取或补充 PDF",
  blocked: "前置步骤尚未完成",
  excluded: "文章性质为观点、评论、勘误或社论，不解析全文",
  "software-item": "代码，不找 PDF",
  "already-satisfied": "已有 PDF",
  "manual-pdf-required": "需要手动补充 PDF",
};
/** From the task's detail: the operation's receipt, else the skip's own event. */
export function skippedText(
  task: Pick<TaskDetail, "results" | "skipped"> | undefined,
  target: string | null,
): string {
  const of = (rows: readonly JsonRecord[]) =>
    rows.find((row) => row.target_id === target);
  const receipt = of(task?.results ?? [])?.result,
    outcome =
      receipt && typeof receipt === "object" && "outcome" in receipt
        ? receipt.outcome
        : of(task?.skipped ?? [])?.skipped_reason;
  return SKIPPED[String(outcome)] ?? "未处理：无需处理，或不属于可处理的文献";
}
