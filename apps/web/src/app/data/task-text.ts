import type {
  TaskFailure,
  TaskInitiator,
  TaskKind,
  TaskPaper,
  TaskSummary,
} from "@sciretriever/contracts";
import { titleText, type TitlePart } from "../../reading/title.js";
import { archiveStrings, statusLabels } from "../strings.js";
import { sourceName, STAGES } from "./acquisition-wording.js";
import { failureReason } from "./failure-words.js";
import { initiatorName } from "./initiator.js";
import { metadataTitleParts } from "./library.js";
import { canonicalStep, stepName } from "./live-steps.js";
import { shownOperatorName } from "./operator-names.js";
import { operationLabels } from "./tasks.js";

/**
 * A task in words wherever it is listed or opened (page specs “任务”): what it
 * is called, what came of it, who started it. The service gives codes and
 * numbers only.
 */

const n = (value: number) => value.toLocaleString();

export const TASK_KIND_NAMES: Readonly<Record<TaskKind, string>> = {
  "acquire-pdf": "获取 PDF",
  "full-text": "解析全文",
  "form-drafts": "整理全文",
  "topic-discovery": "主题发现",
  "citation-expansion": "引用扩展",
  "lookup-metadata": "补全书目",
  "recognize-literature": operationLabels["recognize-literature"]!,
  "read-bibliography-from-text":
    operationLabels["read-bibliography-from-text"]!,
  "fill-abstracts": operationLabels["fill-abstracts"]!,
  "duplicate-scan": operationLabels["duplicate-scan"]!,
  "backfill-tags": operationLabels["backfill-tags"]!,
  "assess-article-identity": operationLabels["assess-article-identity"]!,
  "run-processor": "运行算子",
  import: "导入",
  other: "材料加工",
};
/** The kinds whose name on the page holds the searched words. */
export const kindsNamed = (text: string): TaskKind[] => {
  const words = text.trim().toLowerCase();
  return words
    ? (Object.keys(TASK_KIND_NAMES) as TaskKind[]).filter((kind) =>
        TASK_KIND_NAMES[kind].toLowerCase().includes(words),
      )
    : [];
};

/** “获取 PDF · 标题 等 6 篇”, its paper's title apart so that it is set as one. */
interface TaskNameParts {
  readonly kind: string;
  readonly title: readonly TitlePart[] | null;
  /** After the title, or in its place: “等 6 篇”, “6 篇”, “「检索式」”. */
  readonly rest: string;
}
/**
 * `counted`: several papers by how many (a task at work, its own page);
 * otherwise by the first one's title and how many (what was done).
 */
export function taskNameParts(
  { kind, subject }: Pick<TaskSummary, "kind" | "subject">,
  counted = false,
): TaskNameParts {
  const { papers, first_title: title, query, name } = subject;
  const called = name
    ? shownOperatorName(name)
    : (TASK_KIND_NAMES[kind] ?? TASK_KIND_NAMES.other);
  if (query) return { kind: called, title: null, rest: `“${query}”` };
  if (kind === "duplicate-scan" || kind === "backfill-tags")
    return { kind: called, title: null, rest: "" };
  const several = papers !== null && papers > 1;
  if (title && !(several && counted))
    return {
      kind: called,
      title: metadataTitleParts(title),
      rest: several ? `等 ${n(papers)} 篇` : "",
    };
  return {
    kind: called,
    title: null,
    rest: papers === null || papers === 0 ? "" : `${n(papers)} 篇`,
  };
}
export const taskNameText = (parts: TaskNameParts): string =>
  [
    parts.kind,
    [parts.title ? titleText(parts.title) : "", parts.rest]
      .filter(Boolean)
      .join(" "),
  ]
    .filter(Boolean)
    .join(" · ");

/** A choice of the filter: `agent:Antigravity` as the service writes it. */
export function initiatorKeyName(key: string): string {
  const at = key.indexOf(":"),
    kind = (at < 0 ? key : key.slice(0, at)) as TaskInitiator["kind"];
  return initiatorName({ kind, name: at < 0 ? null : key.slice(at + 1) });
}

/**
 * A part of the result sentence: red what failed, purple what has no PDF,
 * yellow what can be read and still lacks something.
 */
export interface ResultPart {
  readonly text: string;
  readonly tone?: "problem" | "unavailable" | "unfinished" | "quiet";
}
const some = (
  value: number,
  text: string,
  tone?: ResultPart["tone"],
): ResultPart[] => (value > 0 ? [{ text, ...(tone ? { tone } : {}) }] : []);

/**
 * Why a task or a step did not succeed. A step's own reason comes with the
 * step it stopped at: “校对 · 模型调用失败”.
 */
export function failureText({ code, step }: TaskFailure): string {
  if (code === "execution-interrupted") return "处理中途中断";
  const reason = failureReason(code).replace(/。$/u, ""),
    at = step && stepName(canonicalStep(step));
  return at && canonicalStep(step) !== "parse" && !reason.startsWith(at)
    ? `${at} · ${reason}`
    : reason;
}
/**
 * The same reason as it was then, not as it is now (page specs “任务”): the
 * service that did not run may run again.
 */
export function pastReason(code: string): string {
  if (code === "parser-unavailable" || code === "parser-unreachable")
    return "当时解析服务没有运行";
  if (code === "execution-interrupted" || code === "interrupted")
    return "解析中途中断";
  if (/(?:^|-)cancelled$/u.test(code)) return "解析曾被取消";
  return failureReason(code);
}

/** “书目、标签未完成”: what a paper that can be read still lacks. */
export function unfinishedText(steps: readonly string[]): string {
  const names = [
    ...new Set(
      steps.map((step) =>
        step === "supplementary-pdf" ? "补充材料" : fullTextStep(step),
      ),
    ),
  ];
  return names.length ? `${names.join("、")}未完成` : "未全部完成";
}

/** What was done, where the kind is not told by numbers of its own. */
const DONE: Partial<Record<TaskKind, (papers: number | null) => string>> = {
  "lookup-metadata": (papers) =>
    papers ? `已补全 ${n(papers)} 篇的书目` : "已补全书目",
  "recognize-literature": () => "已识别书目",
  "read-bibliography-from-text": () => "已识别书目",
  "duplicate-scan": () => "已扫描",
  "backfill-tags": () => "已回溯标签",
};
/**
 * What came of a task that has ended, never “已完成” (page specs “任务”):
 * “已获取 5 篇 · 没找到 PDF 1 篇”. One that stopped says so first.
 */
export function resultParts(summary: TaskSummary): ResultPart[] {
  const { status, failure, kind, subject } = summary;
  const counts = countedResult(summary),
    done = counts.filter((part) => part.tone !== "problem");
  if (status === "cancelled")
    return [{ text: statusLabels.cancelled! }, ...done];
  if (status === "failed" || status === "interrupted") {
    const why: ResultPart = {
      text: [
        statusLabels[status]!,
        ...(failure && failure.code !== "execution-interrupted"
          ? [failureText(failure)]
          : []),
      ].join(" · "),
      tone: "problem",
    };
    const lacking = done.some((part) => part.tone === "unfinished"),
      failed = counts.some((part) => part.tone === "problem");
    // All can be read, and what is missing has been said.
    if (lacking && !failed)
      return status === "failed"
        ? done
        : [...done, { text: statusLabels.interrupted!, tone: "problem" }];
    // Of several papers: those that were done first, then how many failed.
    return subject.papers !== null && subject.papers > 1
      ? [...done, failedCount(counts, why)]
      : [why];
  }
  if (counts.length) return counts;
  return [{ text: DONE[kind]?.(subject.papers) ?? "已处理" }];
}
/** “失败 2 篇 · 模型调用失败” in place of “失败 · 模型调用失败”. */
function failedCount(counts: readonly ResultPart[], why: ResultPart) {
  const failed = counts.find((part) => part.tone === "problem");
  return failed
    ? { ...why, text: why.text.replace(/^[^·]+/u, `${failed.text} `).trim() }
    : why;
}
function countedResult({ kind, result, subject }: TaskSummary): ResultPart[] {
  switch (result.type) {
    case "pdf":
      return [
        ...some(result.obtained, `已获取 ${n(result.obtained)} 篇`),
        ...some(
          result.not_found,
          `${statusLabels.UNAVAILABLE} ${n(result.not_found)} 篇`,
          "unavailable",
        ),
        ...some(result.failed, `失败 ${n(result.failed)} 篇`, "problem"),
        ...some(result.skipped, `跳过 ${n(result.skipped)} 篇`, "quiet"),
      ];
    case "full-text":
      return [
        ...some(result.parsed ?? 0, `已解析 ${n(result.parsed ?? 0)} 篇`),
        ...some(result.translated ?? 0, `已译 ${n(result.translated ?? 0)} 篇`),
        ...some(
          result.unfinished.papers,
          `${
            subject.papers === 1
              ? ""
              : `${n(result.unfinished.papers)} 篇${result.unfinished.steps.length ? "的" : ""}`
          }${unfinishedText(result.unfinished.steps)}`,
          "unfinished",
        ),
        ...some(result.failed, `失败 ${n(result.failed)} 篇`, "problem"),
        ...some(result.skipped, `跳过 ${n(result.skipped)} 篇`, "quiet"),
      ];
    case "abstracts":
      return [
        { text: `已补全 ${n(result.filled)} 篇` },
        ...some(result.none, `无摘要 ${n(result.none)} 篇`),
      ];
    case "discovery":
      return result.new === null
        ? []
        : [
            {
              text: result.new
                ? `文献池新增 ${n(result.new)} 篇`
                : "文献池无新增",
            },
          ];
    case "duplicates":
      return [
        {
          text: result.pairs
            ? `发现疑似重复 ${n(result.pairs)} 对`
            : "未发现疑似重复",
        },
      ];
    case "targets": {
      const { completed, failed, skipped } = result;
      // One target for the whole of its work: its papers are not counted.
      const whole = DONE[kind] !== undefined && completed + failed <= 1;
      const unit = subject.papers ? "篇" : "项";
      return [
        ...(whole ? [] : some(completed, `已处理 ${n(completed)} ${unit}`)),
        ...some(failed, `失败 ${n(failed)} ${unit}`, "problem"),
        ...some(skipped, `跳过 ${n(skipped)} ${unit}`, "quiet"),
      ];
    }
  }
}

/** “直链”, “Unpaywall”: where a PDF came from; the Agent by its work. */
export const viaText = ({ source, stage }: NonNullable<TaskPaper["via"]>) =>
  stage === "browser" ? BROWSER_WORK : sourceName(source);
/** The Agent at work on web pages, wherever it is named. */
export const BROWSER_WORK = "Agent 操作网页";
/** The stage after a source's name, left out where it only repeats it. */
export const stageHint = (
  source: string,
  stage: keyof typeof STAGES,
): string | null => {
  const name = STAGES[stage];
  return sourceName(source) === name ||
    (stage === "publisher-api" && / API$/u.test(sourceName(source)))
    ? null
    : name;
};
/** A step of the full text by its name, one table with “整理未完成”. */
export const fullTextStep = (step: string): string =>
  (canonicalStep(step) as string) in archiveStrings.steps
    ? stepName(canonicalStep(step))
    : ((TASK_KIND_NAMES as Readonly<Record<string, string>>)[step] ?? "处理");
