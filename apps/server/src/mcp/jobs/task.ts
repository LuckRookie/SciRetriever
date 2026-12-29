import {
  TRANSLATION_LANGUAGES,
  parseTaskTranslation,
  type StableFailure,
  type TaskPaperCause,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { actorLabel } from "../../logging/actor-label.js";
import { clip, lines, paperLines } from "../agent-tool.js";
import { tierNote, type HeldKey } from "../key-tier.js";
import { papersHere } from "../papers.js";
import { args, named, type Answer } from "../read/voice.js";
import { abstractsHead } from "./abstracts.js";
import { alike, codeWords, kinds, listRows, reasonWords } from "./words.js";

type Reader = NonNullable<QueryApplication["tasks"]>;
export type Task = Awaited<ReturnType<Reader["read"]>>;
/** What the list and the whole of a task both have. */
interface TaskLine {
  readonly status: string;
  readonly selector: unknown;
  readonly start_requested: boolean;
  readonly pause_reason?: string | undefined;
}
interface Operation {
  readonly operation: string;
  readonly request: {
    readonly kind?: string;
    readonly query?: string;
    readonly translate_only?: string;
    readonly literature_id?: string;
    readonly processor?: { readonly id: string };
    readonly inputs?: readonly { readonly literature_id?: string }[];
  };
}
const OPERATIONS: Readonly<Record<string, string>> = {
  "parse-documents": "解析 PDF",
  "assess-article-identity": "核对 PDF 是不是这一篇",
  "build-archive": "校对全文",
  "backfill-tags": "给已有文献补标签",
  "recognize-literature": "识别书目",
  "read-bibliography-from-text": "从 PDF 正文识别书目",
  "duplicate-scan": "扫描疑似重复",
  "fill-abstracts": "补摘要",
  topic: "主题搜索",
  citation: "引用扩展",
  lookup: "补全书目",
  pdf: "获取 PDF",
  parser: "解析 PDF",
  draft: "形成初稿",
};
const operationsOf = (selector: unknown) =>
  (selector as { request?: { operations?: readonly Operation[] } })?.request
    ?.operations ?? [];
export function taskName({ selector }: Pick<TaskLine, "selector">): string {
  const [first] = operationsOf(selector),
    { kind, query, translate_only: into, processor } = first?.request ?? {},
    what =
      first?.operation === "acquire-metadata"
        ? kind
        : (first?.operation ?? (selector as { goal?: string } | null)?.goal);
  if (parseTaskTranslation(selector)) return "解析并翻译";
  if (into)
    return `翻译成${TRANSLATION_LANGUAGES.find((l) => l.code === into)?.label ?? "别的语言"}`;
  if (processor) return `运行算子“${named(processor.id)}”`;
  return `${OPERATIONS[what ?? ""] ?? "处理文献"}${query ? `“${clip(named(query), 120)}”` : ""}`;
}
/** What a paused task waits for that comes without anybody doing anything. */
export const waitsFor = (
  task: TaskLine,
): { readonly why: string; readonly then: string } | undefined =>
  task.status === "paused"
    ? {
        "quota-exhausted": {
          why: "这个月的额度用完了，管理员调高额度或下个月会自己接着做",
          then: "额度够了它会自己接着做",
        },
        "parser-unavailable": {
          why: "解析服务连不上，每分钟会再试一次，连上后自己接着做；没有做的篇目不算失败",
          then: "解析服务连上了它会自己接着做；一直这样就请使用者检查解析服务",
        },
      }[task.pause_reason ?? ""]
    : undefined;
export const notStarted = (task: TaskLine) =>
  task.status === "queued" && !task.start_requested;
/** In a word; how it went is told by its papers, not by the store. */
export const taskState = (
  task: TaskLine,
  [short, , done]: Tally,
  /** One piece of work about many papers, not one for each. */
  whole = false,
): string =>
  short && ["completed", "failed"].includes(task.status)
    ? whole
      ? "没有做完就停了"
      : `已结束，${done ? "有的" : "一篇也"}没有做成`
    : notStarted(task)
      ? "存着，还没有开始"
      : (waitsFor(task)?.why ??
        {
          queued: "排队中",
          running: "进行中",
          paused: "已暂停",
          cancelled: "已取消",
          completed: "已完成",
          failed: "已结束",
          interrupted: "中断了",
        }[task.status] ??
        "状态不明");
export const lineOf = (task: Task): TaskLine => ({
  ...{ ...task.job, start_requested: task.start_requested },
  pause_reason: task.pause_reason,
});

/** Who asked for it. */
export async function starter(q: QueryApplication, id: string) {
  const origin = (await q.reviewRead?.("job-origin-get", { job_id: id })) as
    | { readonly actor?: string }
    | null
    | undefined;
  return named(actorLabel(origin?.actor));
}

/** Gone through, but not with what the task was for. */
const SHORT = /^(?:unrecognized|candidates|conflict|unread|title-replaced)$/u;
interface Outcome {
  readonly paper: string | null | undefined;
  /** 1 not done, 2 not yet, 3 done. */
  readonly rank: 1 | 2 | 3;
  /** How it went, the same words for all it went the same for. */
  readonly how: string;
  readonly next?: string | undefined;
  /** Doing it once more may help. */
  readonly again?: boolean;
}
/** For each thing the task was given, how it went. */
function outcomesOf({ job, ...task }: Task): readonly Outcome[] {
  type Told = {
    readonly target_id?: string;
    readonly failure?: StableFailure | null;
    readonly skipped_reason?: string;
    readonly result?: { readonly outcome?: string; readonly reason?: string };
  };
  const last = new Map<string | undefined, StableFailure>(),
    said = new Map<string | undefined, readonly string[]>();
  for (const { target_id: id, failure } of task.failures as readonly Told[])
    if (failure) last.set(id, failure);
  for (const { target_id: id, ...told } of [
    ...task.skipped,
    ...task.results,
  ] as readonly Told[]) {
    const reason = told.result?.outcome ?? told.skipped_reason;
    if (reason) said.set(id, [reason, told.result?.reason ?? ""]);
  }
  return task.targets.map(({ target_id: id, stage, ...target }): Outcome => {
    const failure = last.get(id),
      [reason = "", detail = ""] = said.get(id) ?? [],
      { request } = operationsOf(job.selector)[target.ordinal] ?? {},
      { inputs = [] } = request ?? {},
      paper =
        target.literature_id ??
        request?.literature_id ??
        (inputs.length === 1 ? inputs[0]!.literature_id : null),
      short = stage === "completed" && SHORT.test(reason);
    if (reason === "already-satisfied")
      return { paper, rank: 3, how: "本来就有，不用再做" };
    if (stage === "completed" && !short)
      return { paper, rank: 3, how: "做成了" };
    if (job.status === "cancelled" && !["failed", "skipped"].includes(stage))
      return { paper, rank: 2, how: "取消之前没有做完" };
    if (!["completed", "failed", "skipped", "interrupted"].includes(stage))
      return {
        paper,
        rank: 2,
        how:
          stage === "queued"
            ? "还没有做到"
            : stage === "translating"
              ? `已经能读，正在翻译${"translation" in target && target.translation ? `，译好 ${target.translation.translated}/${target.translation.units} 段` : ""}`
              : "正在做",
      };
    const gone = stage === "skipped" || short,
      // “Not eligible” is only the outside of what stopped it.
      code = !gone || (reason === "not-eligible" && failure) ? "" : reason,
      [why, next] = codeWords(detail)
        ? codeWords(detail)!
        : code
          ? reasonWords(code)
          : reasonWords(failure?.code ?? "", failure?.reason),
      retry = !!next?.includes("retry");
    return {
      ...{ paper, rank: 1, how: `没有做成：${why}` },
      // One that was gone through is not gone through again.
      next: short && retry ? "要再做就重新发起" : next,
      again: retry && !short && (stage !== "skipped" || !!failure),
    };
  });
}
/** Causes that say more than the failure a paper's last run ended with. */
const TELLING: ReadonlySet<string | null> = new Set<TaskPaperCause>([
  "doi-unknown",
  "login-required",
  "subscription-refused",
]);
/** At most this many papers are asked for the cause, 200 at a time. */
const CAUSES = 1000;
/** Why a PDF task got no PDF, by paper, where the task page's read knows more. */
async function causesOf(q: QueryApplication, job_id: string) {
  const causes = new Map<string | null, TaskPaperCause>();
  type After = { readonly rank: number; readonly ordinal: number } | null;
  const read = (after: After) =>
    q.tasks?.repository.taskPage({
      ...{ op: "papers" as const, job_id, after },
      ...{ limit: 200, unsuccessful: true, now: new Date().toISOString() },
    });
  let after: After = null;
  for (let asked = 0; asked < CAUSES; asked += 200) {
    const page = await read(after);
    for (const { literature_id, cause } of page?.items ?? [])
      if (cause && TELLING.has(cause)) causes.set(literature_id, cause);
    after = page?.after ?? null;
    if (!after) break;
  }
  return causes;
}
function because(one: Outcome, cause: TaskPaperCause | undefined): Outcome {
  if (one.rank !== 1 || !cause) return one;
  const [why, next] = reasonWords(cause);
  return { ...one, how: `没有做成：${why}`, next, again: false };
}
/** The same as things stand now: a PDF may have come by another way since. */
export async function outcomesNow(q: QueryApplication, task: Task) {
  const all = outcomesOf(task);
  if (taskName(task.job) !== OPERATIONS.pdf) return all;
  const papers = await papersHere(
    q,
    all.flatMap((o) => (o.again && o.paper) || []),
  );
  const causes = all.some((o) => o.rank === 1)
    ? await causesOf(q, task.job.job_id)
    : undefined;
  return all.map((o) => {
    const paper = o.again && papers.get(o.paper ?? "");
    return paper && paper.missing_step !== "primary-pdf"
      ? { paper: o.paper, rank: 3 as const, how: "当时没有取到，现在已经有了" }
      : because(o, causes?.get(o.paper ?? null));
  });
}
type Tally = readonly [short: number, rest: number, done: number];
export const tally = (all: readonly Outcome[]) =>
  [1, 2, 3].map(
    (rank) => all.filter((o) => o.rank === rank).length,
  ) as unknown as Tally;
export const tallyWords = ([short, rest, done]: Tally, unit: string) =>
  `共 ${done + short + rest} ${unit}，${[
    `做成 ${done} ${unit}`,
    short && `没有做成 ${short} ${unit}`,
    rest && `没有做完 ${rest} ${unit}`,
  ]
    .filter(Boolean)
    .join("，")}`;
/** Whether doing it once more would do anything. */
export const canRetry = (all: readonly Outcome[]) => all.some((o) => o.again);
const PROBLEMS: Readonly<Record<string, string>> = {
  "not-configured": "没有配置",
  "credential-invalid": "凭据无效",
  "no-fulltext-permission": "没有全文权限",
};

/** What a task did, those that went wrong first and together. */
export async function taskAnswer(
  q: QueryApplication,
  key: HeldKey,
  task: Task,
  from: number,
  most: number,
): Promise<Answer> {
  const { job, source_results: sources } = task,
    line = lineOf(task),
    outcomes = await outcomesNow(q, task),
    groups = new Map<string, Outcome[]>();
  for (const one of outcomes) {
    const key = alike(one.how);
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(one);
  }
  const all = [...groups.values()].sort(([a], [b]) => a!.rank - b!.rank).flat(),
    count = tally(all),
    listed = all.filter((o) => o.paper),
    now = listed.slice(from, from + Math.min(most, 200)),
    papers = await papersHere(
      q,
      now.map((o) => o.paper!),
    ),
    unit = listed.length ? "篇" : "项",
    // Who cancelled it need not be who asks.
    ended =
      job.status === "cancelled" &&
      [...task.events]
        .reverse()
        .find(
          ({ kind, payload }) =>
            kind === "task-control-requested" &&
            (payload as { action?: string }).action === "cancel",
        ),
    found = sources?.metadata,
    told = ({ how, next }: Outcome) => `${how}。${next ? `${next}。` : ""}`,
    stopped = ["paused", "interrupted"].includes(job.status),
    costs = task.abstracts ? "会联网，不花钱。" : "会联网或花钱，先问使用者。",
    go = (more: Record<string, string>) =>
      `jobs，${args({ job: job.job_id, ...more })}`,
    head = lines([
      `${taskName(job)}：${taskState(line, count, !!task.abstracts)}。任务编号 ${job.job_id}，发起：${await starter(q, job.job_id)}。`,
      ended &&
        `取消它的是：${named(actorLabel((ended.payload as { actor?: string }).actor))}。`,
      task.abstracts
        ? abstractsHead(task.abstracts, job.status)
        : `${tallyWords(count, unit)}。`,
      ...[1, 2, 3].flatMap((rank) =>
        kinds(
          all
            .filter((o) => o.rank === rank && (!task.abstracts || rank === 1))
            .map(told),
          (n, words) =>
            task.abstracts
              ? `停下的原因${words.slice(words.indexOf("："))}`
              : `- ${n} ${unit}${words}`,
        ),
      ),
      found &&
        `带回新的 ${found.new_literatures} 篇，库里已有的 ${found.matched_literatures} 篇。`,
      ...[...(found?.sources ?? []), ...(sources?.pdf?.sources ?? [])].map(
        ({ source, problems }) => {
          const wrong = problems.flatMap((p) => PROBLEMS[p.display] ?? []);
          return (
            wrong.length > 0 &&
            `来源 ${named(source)}：${[...new Set(wrong)].join("、")}，请使用者在设置里处理。`
          );
        },
      ),
    ]),
    { body, end } = listRows(
      now.map(({ paper: id, how }) => ({
        ...{ group: `${groups.get(alike(how))![0]!.how}：`, said: `id ${id}` },
        text: papers.has(id!)
          ? paperLines(papers.get(id!)!)
          : "（现在已经不在库里了）",
      })),
      head,
    ),
    left = listed.length - from - end,
    next = lines([
      left > 0 &&
        `还有 ${left} 篇没有列出，接着看：${go({ more: String(from + end) })}`,
      ["queued", "running"].includes(job.status) &&
        !notStarted(line) &&
        `还没有做完，过一会儿再看：${go({})}。不要重新发起。`,
      ((stopped && !waitsFor(line)) || notStarted(line)) &&
        `${stopped ? "接着做" : "开始"}：${go({ do: "resume" })}。${task.abstracts ? "" : "可能"}${costs}`,
      ["failed", "completed"].includes(job.status) &&
        canRetry(outcomes) &&
        `${task.abstracts ? "接着做" : "把没有做成的再做一次"}：${go({ do: "retry" })}。${costs}`,
      !!found?.new_literatures &&
        `新找到的在文献池里，看它们用 find，${args({ which: "pool" })}`,
    ]);
  return {
    head,
    body,
    next: lines([
      next,
      tierNote(
        key,
        /do: "/u.test(next) ||
          outcomes.some((o) =>
            /retry|resume|重新|取到 PDF/u.test(o.next ?? ""),
          ),
      ),
    ]),
  };
}
