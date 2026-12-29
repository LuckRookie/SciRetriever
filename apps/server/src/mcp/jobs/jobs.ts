import { setTimeout as delay } from "node:timers/promises";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type {
  IntakeBatch,
  IntakeBatchSummaryPage,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { createTaskOperations } from "../../entry/task-operations.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";
import {
  inWords,
  lines,
  type AgentHost,
  type AgentWork,
} from "../agent-tool.js";
import { ago } from "../look/ago.js";
import { args, named, type Answer } from "../read/voice.js";
import { abstractsLine } from "./abstracts.js";
import { batchAnswer, batchEnded, batchName, batchState } from "./batch.js";
import {
  canRetry,
  lineOf,
  notStarted,
  outcomesNow,
  waitsFor,
  starter,
  tally,
  tallyWords,
  taskAnswer,
  taskName,
  taskState,
  type Task,
} from "./task.js";
import { takeBack } from "./withdraw.js";
import { codeWords } from "./words.js";

const LISTED = 20;
/** Of tasks and of imports; older ones are for the Web page. */
const RECENT = 100;
export const JOBS_TOOL: Tool = {
  name: "jobs",
  description:
    "Running and recent jobs, imports included; or one job: how far it is, what became of each paper, why some failed and what to do about it. Can pause, resume, cancel or retry it. A cancelled job cannot go on. resume and retry may use the network or cost money: ask the person first. withdraw takes back what an import added, and restore puts it back.",
  inputSchema: {
    type: "object",
    properties: {
      job: text(128, "Its id; without it, lists them."),
      do: {
        type: "string",
        enum: [
          ...["show", "pause", "resume", "cancel", "retry"],
          ...["withdraw", "restore"],
        ],
        default: "show",
      },
      confirm: text(
        40,
        "Only for withdraw, after the person agreed: the code the first call gave.",
      ),
      more: text(10, "From the last answer, to go on."),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
};
type Doing = "pause" | "resume" | "cancel" | "retry";
/** What can be done to an import that is over. */
type Undoing = "withdraw" | "restore";
const coded = (error: unknown) =>
  String((error as { code?: unknown } | null)?.code);
/** The store says that there is none; anything else is a failure. */
const none = (error: unknown): null => {
  if (/^(?:intake-batch-missing|processing-not-found)$/u.test(coded(error)))
    return null;
  throw error;
};

/** Running ones first, then the latest, tasks and imports in one list. */
async function list(q: QueryApplication, from: number): Promise<Answer> {
  const batches = (states: object) =>
      q.query!.intakeBatchSummaries({
        operation: "list-summary",
        request: { limit: RECENT, cursor: null, ...states },
      }) as Promise<IntakeBatchSummaryPage>,
    [active, recent, open, latest] = await Promise.all([
      q.tasks!.list(RECENT, undefined, "active"),
      q.tasks!.list(RECENT),
      batches({ states: ["collecting", "awaiting-confirmation", "running"] }),
      batches({}),
    ]),
    tasks = [...active.tasks, ...recent.tasks].map((t) => ({
      ...{ id: t.job_id, at: t.created_at, by: "" },
      open: ["queued", "running"].includes(t.status),
      what: async () => {
        const task = await q.tasks!.read(t.job_id),
          count = tally(await outcomesNow(q, task));
        return `${taskName(t)}：${taskState(t, count, !!task.abstracts)}，${task.abstracts ? abstractsLine(task.abstracts) : tallyWords(count, "项")}`;
      },
    })),
    // A search's batch is its task again; a day's own is no work of anyone.
    imports = [...open.items, ...latest.items]
      .filter((b) => b.kind === "import" && b.confirmation !== "per-item")
      .map((b) => ({
        ...{ id: b.batch_id as string, at: b.created_at },
        by:
          { mcp: "Agent", cli: "命令行" }[b.origin as string] ?? "网页或 Agent",
        open: !batchEnded(b),
        what: async () =>
          `${batchName(b)}：${batchState(b)}，认出 ${b.counts.hits} 篇，其中新加入 ${b.counts.created} 篇`,
      })),
    all = [
      ...new Map([...tasks, ...imports].map((j) => [j.id, j])).values(),
    ].sort(
      (a, b) => Number(b.open) - Number(a.open) || b.at.localeCompare(a.at),
    ),
    going = all.filter((j) => j.open).length,
    now = all.slice(from, from + LISTED),
    end = from + now.length,
    rows = await Promise.all(
      now.map(
        async ({ id, what, at, by }) =>
          `- ${await what()}；开始：${ago(at)}；发起：${by || (await starter(q, id))}；编号 ${id}`,
      ),
    );
  if (!all.length) return { head: "还没有任何任务。" };
  return {
    head: lines([
      going
        ? `正在进行的 ${going} 个，排在最前面，其余是最近的。`
        : "没有正在进行的，这些是最近的。",
      ...rows,
    ]),
    next: lines([
      end < all.length &&
        `还有 ${all.length - end} 个较早的：jobs，${args({ more: String(end) })}`,
      "看某一个：jobs，job 写它的编号。",
    ]),
  };
}

/** Why this cannot be done to a task as it stands; "" when it can. */
async function refusal(
  q: QueryApplication,
  doing: Doing,
  task: Task,
): Promise<string> {
  const line = lineOf(task),
    over = ["completed", "failed"].includes(line.status),
    going = ["queued", "running"].includes(line.status) && !notStarted(line);
  if (line.status === "cancelled")
    return doing === "cancel"
      ? "它已经取消了"
      : "取消了的不能再做，要做就重新发起";
  if (doing === "pause") return going ? "" : "它现在没有在做，不用暂停";
  if (doing === "cancel") return over ? "它已经做完了，没有可以取消的" : "";
  if (going) return "它正在做";
  const waits = waitsFor(line);
  if (waits) return waits.then;
  if (doing === "retry")
    return canRetry(await outcomesNow(q, task))
      ? ""
      : "再做一次也没有用，看下面写的原因";
  return over ? "它已经结束了；把没有做成的再做一次用 retry" : "";
}
const DONE: Readonly<Record<Doing, string>> = {
  pause: "暂停了，做完的都留着。",
  cancel: "取消了，做完的都留着。",
  resume: "接着做了。",
  retry: "没有做成的重新开始做了。",
};
/** Does it, and tells how the task stands afterwards. */
async function control(
  q: QueryApplication,
  host: AgentHost,
  task: Task,
  doing: Doing,
): Promise<Answer> {
  const id = task.job.job_id,
    tell = async (now: Task, first: string) => {
      const answer = await taskAnswer(q, host.key, now, 0, LISTED);
      return { ...answer, head: `${first}\n${answer.head}` };
    },
    no = await refusal(q, doing, task);
  if (no) return tell(task, `没有做：${no}。`);
  const app = await host.application(),
    tasks = createTaskOperations(app)!;
  let failed: string | null = null;
  try {
    // Saved but never begun: what it needs is a start.
    if (doing === "resume" && notStarted(lineOf(task))) await tasks.start(id);
    else await tasks.control(id, doing);
    if (doing === "resume" || doing === "retry") {
      await delay(300);
      failed = (await app.processingTasks!.read(id)).runtime_failure;
    }
  } catch (error) {
    failed = coded(error);
    if (!codeWords(failed)) throw error;
  }
  const now = await q.tasks!.read(id),
    wanted = { pause: "paused", cancel: "cancelled" }[doing as string];
  if (!failed && wanted && now.job.status !== wanted)
    failed = "processing-terminal";
  return tell(
    now,
    failed
      ? `没有做成：${(codeWords(failed) ?? ["服务器出错"]).filter(Boolean).join("，")}。`
      : DONE[doing],
  );
}
const FINISHED = "没有做：它已经做完了，没有可以取消的。";
/** The same for an import, which can only be cancelled, and taken back when over. */
async function importJob(
  host: AgentHost,
  found: IntakeBatch,
  doing: Doing | Undoing | "show",
  confirm: string | undefined,
  tell: () => Promise<Answer>,
): Promise<Answer> {
  if (doing === "show") return tell();
  if (doing === "withdraw" || doing === "restore") {
    if (!batchEnded(found))
      throw new ReadProblem(
        `没有做：它还没有结束，现在是“${batchState(found)}”。先取消或等它结束，再撤回。`,
      );
    return takeBack(host, found, doing, confirm);
  }
  if (doing !== "cancel" || batchEnded(found) || found.kind !== "import")
    throw new ReadProblem(
      doing !== "cancel"
        ? "没有做：加文献的任务只能取消；没有加成的，改好后用 add 再加一次。"
        : found.state === "finished"
          ? FINISHED
          : `没有做：它${batchState(found)}，没有可以取消的。`,
    );
  const { importSessions } = await host.application(),
    { state } = await importSessions.cancel(found.batch_id),
    // It may have ended while this was on its way.
    done = state === "cancelled" ? "取消了，已经加进来的都留着。" : FINISHED,
    answer = await tell();
  return { ...answer, head: `${done}\n${answer.head}` };
}

/** The `jobs` tool: what works in the background, and how to stop it. */
export const manageJobs: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      const {
          job,
          do: doing = "show",
          more = "0",
          confirm,
        } = takeArguments(JOBS_TOOL, input) as {
          readonly job?: string;
          readonly do?: Doing | Undoing | "show";
          readonly more?: string;
          readonly confirm?: string;
        },
        from = Number(/^\d{1,6}$/u.exec(more)?.[0] ?? NaN),
        page = [from, from ? Infinity : LISTED] as const;
      if (Number.isNaN(from))
        throw new ReadProblem("more 要照上次给的写。去掉它，从头再看。");
      if (doing !== "show" && (!job || !host.maintenance))
        throw new ReadProblem(
          job
            ? "这个 MCP 是以只读方式启动的，只能看任务。请使用者在网页上操作，或在启动命令里加上 --maintenance 再连接。"
            : `${doing} 要用 job 写是哪一个任务。不写 do 和 job 就列出来。`,
        );
      if (confirm && doing !== "withdraw")
        throw new ReadProblem('没有做：confirm 只和 do: "withdraw" 一起写。');
      if (!job) return list(q, from);
      if (/^[\da-f]{8}-[\da-f-]{27}$/iu.test(job)) {
        const batch = await q
          .importSessions!.status(job.toLowerCase())
          .catch(none);
        if (batch)
          return importJob(host, batch, doing, confirm, () =>
            batchAnswer(q, host, signal, batch.batch_id, ...page),
          );
      } else if (/^[\w.:-]+$/u.test(job)) {
        const task = await q.tasks!.read(job).catch(none);
        if (task) {
          if (doing === "show") return taskAnswer(q, host.key, task, ...page);
          if (doing === "withdraw" || doing === "restore")
            throw new ReadProblem(
              "没有做：只有加文献的任务能撤回。不要这个任务找来或取来的，用 organize 移出或删除那几篇。",
            );
          return control(q, host, task, doing);
        }
      }
      throw new ReadProblem(
        `没有编号为“${named(job)}”的任务。编号要写全；不写 job 就列出最近的。`,
      );
    },
    "服务器出错，不知道做成了没有。先用 jobs 看它现在的状态再试；还不行就告诉使用者。",
  );
