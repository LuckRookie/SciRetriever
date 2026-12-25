import type { LiteratureId } from "@sciretriever/contracts";
import {
  processingJobId,
  type ProcessingTaskService,
} from "../../application/jobs/processing.js";
import { recordOperation } from "../../application/operations.js";
import { isQuotaExhaustedError } from "../../application/portal-gate.js";
import type {
  Application,
  QueryApplication,
} from "../../bootstrap/application.js";
import type { AgentRole } from "../../agents/protocol.js";
import type { EstimateBasis } from "../../analysis/usage-estimate.js";
import type {
  UnfinishedWork,
  unfinishedWork,
} from "../../storage/sqlite/capture-queries.js";
import type { ExecutionJobStatus } from "../../storage/sqlite/worker.js";
import {
  listField,
  ReadProblem,
  textField as text,
} from "../agent-arguments.js";
import { codeOf, lines, paperLines, type AgentHost } from "../agent-tool.js";
import { folderNamed } from "../find/names.js";
import { quote } from "../folders.js";
import { shortOfTier, tierNote, type HeldKey } from "../key-tier.js";
import { idOf, papersIn, papersNamed, type NamedPaper } from "../papers.js";
import { args, named, said, type Answer } from "../read/voice.js";

/** What costs nothing but the network is done unasked for up to this many. */
export const UNASKED = 10;
export const MOST = 200;
const LISTED = 20;
/** What the tools that begin jobs have in common in their definitions. */
export const PAPERS = listField(
  MOST,
  300,
  "Paper ids or DOIs; or give folder.",
);
export const FOLDER = text(
  1_000,
  "Folder name, path or id; includes subfolders.",
);
export const CONFIRM = text(
  40,
  "After the person agreed: the code the first call gave.",
);
export const STARTS_JOB = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** The papers a call is about, none of them in the trash. */
export async function papersOf(
  q: QueryApplication,
  papers: readonly string[] | undefined,
  folder: string | undefined,
  signal: AbortSignal,
  or = "",
): Promise<{ readonly all: readonly NamedPaper[]; readonly from: string }> {
  if (!papers === !folder)
    throw new ReadProblem(
      `papers 和 folder 写一个${papers ? "" : or}，${papers ? "不能都写" : "现在都没有写"}。什么都没有做。`,
    );
  const place = folder ? await folderNamed(q, folder, signal) : null,
    from = place ? `文件夹${quote(place.path)}（含下级）` : "";
  if (place && place.total_count > MOST)
    throw new ReadProblem(
      `${from}共 ${place.total_count} 篇，一次最多 ${MOST} 篇，什么都没有做。folder 写它的下级文件夹；没有下级就用 find 列出来，把 id 写进 papers，分几次做，先把总数告诉使用者。`,
    );
  const all = place
      ? await papersIn(q, place.folder_id, signal)
      : await papersNamed(q, papers),
    gone = all.filter((paper) => paper.deleted_at);
  if (gone.length)
    throw new ReadProblem(
      `有 ${gone.length} 篇在“最近删除”里，什么都没有做。先用 organize 恢复，或从 papers 里去掉：`,
      listPapers(gone),
    );
  if (!all.length) throw new ReadProblem(`${from}里没有文献，没有可以做的。`);
  return { all, from };
}

/** Papers by id and name, as many as one cares to read. */
export const listPapers = (papers: readonly NamedPaper[]) =>
  lines([
    ...papers
      .slice(0, LISTED)
      .flatMap((paper) => [said(`id ${idOf(paper)}`), paperLines(paper)]),
    papers.length > LISTED &&
      said(`另有 ${papers.length - LISTED} 篇没有列出。`),
  ]);
/** Papers left out, under the reason they share. */
export const leftOut = (
  groups: readonly (readonly [why: string, papers: readonly NamedPaper[]])[],
) =>
  lines(
    groups.flatMap(([why, papers]) =>
      papers.length
        ? [said(`${why}，${papers.length} 篇：`), listPapers(papers)]
        : [],
    ),
  );

/** Why a model cannot be used now, and where a person changes that. */
export async function modelProblems(
  app: Application | null,
  ready: { readonly configured: boolean; readonly missing: readonly unknown[] },
  work: Parameters<ProcessingTaskService["assertQuota"]>[2],
  signal: AbortSignal,
  parsing = false,
): Promise<readonly string[]> {
  if (!app) return [];
  const spent = async (category: "agents" | "parsing", what: string) => {
    try {
      await app.processingTasks!.assertQuota(category, signal, work);
      return "";
    } catch (error) {
      // Only a full quota is a reason; the job itself asks again.
      return isQuotaExhaustedError(error)
        ? `这个月的${what}额度用完了。用量在网页“设置 → 账号”，要更多请管理员在“设置 → 成员”里加。`
        : "";
    }
  };
  return [
    (!ready.configured || ready.missing.length > 0) &&
      `${ready.configured ? "现在选的模型做不了这件事" : "还没有配置模型"}。请使用者在网页“设置 → 模型”里${ready.configured ? "换一个能看图的" : "配置"}。`,
    parsing &&
      !app.rawParsing &&
      "还没有配置解析服务。请使用者在网页“设置 → 全文处理”里配置，保存后自动生效。",
    await spent("agents", "模型"),
    parsing && (await spent("parsing", "解析")),
  ].filter((problem): problem is string => !!problem);
}

type Range = { readonly median: number; readonly p90: number };
/** The part of what `usage_estimate` gives that is told. */
export interface Estimate {
  readonly count: number | null;
  readonly reused_count: number | null;
  readonly refusal?: string | null;
  readonly state?: string | null;
  readonly components: readonly {
    readonly input_tokens: Range | readonly number[] | null;
    readonly output_tokens: Range | readonly number[] | null;
  }[];
}
export const estimate = async (
  q: QueryApplication,
  kind: string,
  request: unknown,
  signal: AbortSignal,
  basis: EstimateBasis,
) => (await q.usageEstimate!({ kind, request }, signal, basis)) as Estimate;
/** The models that will work: what a person prices, and what a code stands for. */
export function modelsFor(
  app: Application | null,
  roles: Readonly<Partial<Record<AgentRole, string>>>,
  translates = false,
) {
  if (!app) return { told: "", basis: null };
  const { configuration, translation } = app,
    by = translates ? translation.catalog().default_model : null,
    uses = Object.entries(roles)
      .filter(([role]) => app.agents.readiness(role as AgentRole).configured)
      .map(
        ([role, does]) =>
          [does, app.agents.effectiveIdentity(role as AgentRole)] as const,
      ),
    each = uses.map(([does, { model }]) => [does, model] as const);
  if (by) each.push(["翻译", by.slice(by.indexOf("/") + 1)]);
  const one = new Set(each.map(([, model]) => model)).size === 1;
  return {
    told:
      each.length > 0 &&
      `用的模型：${one ? named(each[0]![1]) : each.map(([does, model]) => `${does} ${named(model)}`).join("，")}。`,
    basis: [
      uses,
      translates && [by, configuration.models[by!], configuration.translation],
      configuration.parsing.archive_profile,
    ],
  };
}
/** All the cost rests on, for the code: a change of any of it is told anew. */
export const costScope = ({ facts }: EstimateBasis, models: unknown) => [
  ...facts.map((fact) => JSON.stringify(fact)).sort(),
  JSON.stringify(models),
];
/** What one paper took on average. */
export type Average = Readonly<
  Record<"elapsed_ms" | "input_tokens" | "output_tokens", number>
>;
/** What it will use, by what the like has used before; never a guess. */
export function usage(
  estimates: readonly Estimate[],
  average?: Average,
): string {
  const parts = estimates.flatMap(({ components }) => components),
    sum = (key: "input_tokens" | "output_tokens") =>
      [0, 1].map((i) =>
        parts.reduce((n, { [key]: range }) => {
          if (!range) return NaN;
          return n + ("p90" in range ? [range.median, range.p90] : range)[i]!;
        }, 0),
      ),
    count = ([from, to]: readonly number[]) =>
      [...new Set([from!, to!])].map(each).join("–"),
    input = sum("input_tokens"),
    output = sum("output_tokens"),
    each = (n: number) => n.toLocaleString("en-US");
  return lines([
    input.concat(output).some(Number.isNaN)
      ? average
        ? `用量只能粗估，有几页要解析了才知道：以往平均一篇输入 ${each(average.input_tokens)} token，输出 ${each(average.output_tokens)} token，长的会多得多。会用模型，要花钱。`
        : "用量估不出：这个库里还没有做过同样的事，没有可以参照的记录。会用模型，要花钱。"
      : `大约用量：输入 ${count(input)} token，输出 ${count(output)} token（按这个库以往同样的事算，前一个数是一般情况，后一个是偏多的情况）。库里没有模型的单价，折合多少钱要使用者按自己的价格算。`,
    average
      ? `大约多久：以往平均一篇 ${Math.ceil(average.elapsed_ms / 60_000)} 分钟，几篇会同时做。`
      : "大约多久估不出，开始后看进度。",
  ]);
}

const STATUS: Readonly<Record<ExecutionJobStatus, string>> = {
  queued: "排着队",
  running: "正在做",
  paused: "暂停着",
  interrupted: "中断了",
  completed: "已经做完",
  failed: "没有做成",
  cancelled: "已经取消",
};
const OVER: readonly ExecutionJobStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

export interface Plan {
  /** What is agreed to: any change of it is another matter. */
  readonly scope: readonly string[];
  readonly operation: string;
  readonly papers: readonly LiteratureId[];
  readonly what: string;
  /** How many are done and how many not, and what it takes. */
  readonly head: string;
  readonly body?: string;
  /** What stands in the way, with where a person clears it. */
  readonly problems: readonly string[];
  /** Small and without cost: begins with the first call. */
  readonly unasked?: boolean;
  /** Saves the job; under one key there is only ever one. */
  readonly submit: (app: Application, key: string) => Promise<string>;
  readonly after: string;
}

// A code stands for one start, so the job it began can be found by it.
const keyOf = (code: string) => `agent-${code}`;
const jobOf = async (app: Application, code: string) =>
  app.jobs!.getJob(await processingJobId(keyOf(code)));
const follow = (job: string, status?: ExecutionJobStatus) =>
  `看进度、每篇的结果和没成的原因：jobs 的 ${args({ job })}。${status === "paused" || status === "interrupted" ? `接着做：再加 ${args({ do: "resume" })}，先问使用者。` : ""}`;

/** Text that says to use another tool, or go on with a job, which a key may be too little for. */
export const ADVISES = /(?:what|do): "/u;
/** Nothing is begun again: there is this job. */
export const sameAs = (
  { job_id, status }: Pick<UnfinishedWork, "job_id" | "status">,
  key: HeldKey,
  why = "同样的事已经有",
  /** For work that goes on otherwise than most. */
  own: { readonly status?: string; readonly next?: string } = {},
) => {
  const next = `${follow(job_id, status)}${own.next ?? ""}`;
  return {
    head: `没有再开一次。${why}任务 ${job_id}，${own.status ?? STATUS[status]}。`,
    next: lines([next, tierNote(key, ADVISES.test(next))]),
  };
};
/** A stop between saving a job and starting it leaves it waiting: it was agreed to. */
async function wake(app: Application, key: HeldKey, job_id: string) {
  if (!shortOfTier(key, "network-process"))
    await app.processingTasks!.start(job_id);
}
/** What a code was used for: looked at first, as its papers are now in work or done. */
export async function begunWith(
  confirm: string | undefined,
  { maintenance, application, key }: AgentHost,
): Promise<Answer | null> {
  const app = maintenance && confirm ? await application() : null,
    job = app && (await jobOf(app, confirm!));
  if (!job) return null;
  if (job.status === "queued") await wake(app, key, job.job_id);
  const { head, next } = sameAs(job, key, "这个确认码用过了，开的是");
  return {
    head,
    next: `${next}要重新做一次，去掉 confirm 重新来，先问使用者。`,
  };
}
/** Work of a kind that is agreed to and not done yet, whoever asked for it. */
export async function unfinished(
  { maintenance, application, key }: AgentHost,
  operation: Parameters<typeof unfinishedWork>[1],
): Promise<readonly UnfinishedWork[]> {
  if (!maintenance) return [];
  const app = await application(),
    { value } = await app.database.run<{ value: UnfinishedWork[] }>({
      kind: "capture_read",
      action: { op: "unfinished-work", operation },
    });
  for (const job of new Set(value.map((w) => w.unstarted && w.job_id)))
    if (job) await wake(app, key, job);
  return value;
}
/** Papers in work elsewhere, under the job each is in and how to go on with it. */
export const inWork = (
  papers: readonly NamedPaper[],
  works: ReadonlyMap<string, UnfinishedWork>,
) =>
  [...new Set(papers.map((p) => works.get(idOf(p))?.job_id))].map((job) => {
    const mine = papers.filter((p) => works.get(idOf(p))?.job_id === job),
      status = works.get(idOf(mine[0]!))?.status;
    return [
      `已经在做、不重复开（${status ? `任务 ${job}，${STATUS[status]}；${follow(job!, status).slice(0, -1)}` : "看进度用 jobs"}）`,
      mine,
    ] as const;
  });

const starting = new Map<string, Promise<string>>();
/** The job of this code, saved and started once however often it is asked for. */
function start(app: Application, code: string, plan: Plan): Promise<string> {
  const key = `${app.home}\n${code}`,
    submit = async () => {
      const saved =
        (await jobOf(app, code))?.job_id ??
        (await recordOperation(
          app.database,
          plan.operation,
          { literature_ids: plan.papers },
          () => plan.submit(app, keyOf(code)),
        ));
      await app.processingTasks!.start(saved);
      return saved;
    };
  let job = starting.get(key);
  if (!job) {
    job = submit().finally(() => starting.delete(key));
    starting.set(key, job);
  }
  return job;
}

/** Tells what would be done; does it when that was agreed to, or needs no asking. */
export async function begin(
  plan: Plan,
  confirm: string | undefined,
  { maintenance, application, key }: AgentHost,
  signal: AbortSignal,
): Promise<Answer> {
  const app = maintenance ? await application() : null,
    { head, body = "", problems, unasked, what } = plan;
  let code = "";
  if (app) {
    // The same again, once it is over, is a new matter with a new code.
    for (let n = 0; ; n++) {
      code = codeOf([plan.operation, ...plan.scope, String(n)]);
      const job = await jobOf(app, code);
      if (!job) break;
      if (!OVER.includes(job.status)) {
        if (job.status === "queued") await wake(app, key, job.job_id);
        return sameAs(job, key);
      }
    }
  }
  const stop = !app
      ? "这个 MCP 是以只读方式启动的，不能开始。请使用者在网页上做，或在启动命令里加上 --maintenance 再连接。"
      : (shortOfTier(key, "network-process") ??
        (problems.length ? `现在开始不了：${problems.join("")}` : "")),
    agreed = unasked || confirm === code;
  if (stop && (agreed || confirm))
    throw new ReadProblem(lines(["没有开始。", head, stop]), body);
  if (app && !stop && agreed) {
    signal.throwIfAborted();
    // Once begun it is seen through, and its outcome told, cancelled or not.
    const job = await start(app, code, plan).catch(async (cause: unknown) => {
      // Known not to be saved, it is an error like any other.
      if ((await jobOf(app, code).catch(() => undefined)) === null) throw cause;
      throw Object.assign(new ReadProblem(UNSURE), { cause });
    });
    return {
      head: lines([`开始了：${what}。任务 ${job}。`, head]),
      body,
      next: lines([follow(job), plan.after]),
    };
  }
  return {
    head: lines([
      `还没有开始，什么都没有做。${confirm ? "确认码对不上：抄错了，或者上次说明之后有变化，以现在说的为准。" : ""}要做的是：${what}。`,
      head,
      stop,
    ]),
    body,
    next: stop
      ? ""
      : `先把上面的告诉使用者，他同意后参数照原样再写一遍，加上 ${args({ confirm: code })}。不要为了不问而拆成几次。`,
  };
}
const UNSURE =
  "服务器出错，不知道开始了没有。原样再调用一次，已经开始的不会开第二次；还不行就告诉使用者。";
/** Said when something failed before anything was saved. */
export const NOT_BEGUN =
  "服务器出错，什么都没有开始。原样再试一次；还不行就告诉使用者。";
