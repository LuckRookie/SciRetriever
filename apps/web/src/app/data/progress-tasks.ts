import {
  isEnded,
  progress as shellProgress,
  type ProgressAction,
  type ProgressStart,
  type ProgressStore,
} from "./progress.js";
import { TRANSLATION_LANGUAGES } from "@sciretriever/contracts";
import { errorMessage, processorName } from "../strings.js";
import { failureReason } from "./failure-words.js";
import { shownOperatorName } from "./operator-names.js";
import {
  operationLabels,
  parserPaused,
  parseTask,
  taskNotStarted,
  taskScope,
  type TaskDetail,
} from "./tasks.js";
import { taskPlace } from "./task-page.js";
import { targetPhrase, taskCount, taskStage } from "./task-words.js";
import { navigate } from "./url.js";
import type { JsonRecord as Json } from "./wire.js";

/**
 * Server tasks in “进行中” (page specs): the ones this page started follow
 * their task; the ones already running when the page opened (an Agent's too)
 * are listed from the active task list. No push channel exists for task
 * progress, so the shell's paced poll of the active list drives this.
 */

const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/** How one kind of task reads when it ends; the generic line otherwise. */
export type TaskEnding = (detail: TaskDetail) => {
  result: string;
  actions?: readonly ProgressAction[];
};
const endings = new Map<string, TaskEnding>();

/** Opens the paper in the reader, in `reader` view and `layer` when given. */
export const openPaperAction = (
  literatureId: string,
  label = "打开",
  view: { reader?: string; layer?: string } = {},
): ProgressAction => ({
  label,
  run: () =>
    navigate(
      {
        literature: literatureId,
        reader: view.reader ?? null,
        layer: view.layer ?? null,
      },
      { clearSource: true },
    ),
});
export const openTask = (taskId: string): ProgressAction => ({
  label: "打开任务",
  run: () => navigate(taskPlace(taskId)),
});

/** How a task is stopped: the shell gives the task page's own cancel. */
let stopTask: ((taskId: string) => Promise<void>) | null = null;
export const setTaskStop = (stop: (taskId: string) => Promise<void>) => {
  stopTask = stop;
};
/**
 * 停止 on a running task's item (page specs “进行中”: 在跑的): what is done
 * stays; asked once before.
 */
export const stopAction = (taskId: string): ProgressAction => ({
  label: "停止",
  confirm: {
    title: "停止此任务？",
    description: "已完成的部分予以保留，其余不再执行。",
    confirmLabel: "停止",
  },
  run: async () => {
    await stopTask?.(taskId);
  },
});

/** Where an administrator looks at the parsing service; null for the others. */
let parserSettings: (() => void) | null = null;
export const setParserSettings = (open: (() => void) | null) => {
  parserSettings = open;
};
/**
 * What can be done on a paused or interrupted task's item. One that waits
 * for the parsing service goes on by itself (ADR 0089, 6): the way to the
 * service for who runs it, and 停止; any other has its task to open.
 */
const heldActions = (job: Json): readonly ProgressAction[] => {
  const id = String(job.job_id);
  if (!parserPaused(job)) return [openTask(id)];
  return [
    ...(parserSettings ? [{ label: "前往设置", run: parserSettings }] : []),
    stopAction(id),
  ];
};
const isHeld = (job: Json) =>
  job.status === "paused" || job.status === "interrupted";

/** The item `itemId` now follows `taskId`; `ending` says its result. */
export function followTask(
  itemId: string,
  taskId: string,
  ending?: TaskEnding,
  store: ProgressStore = shellProgress,
) {
  store.update(itemId, { taskId, actions: [stopAction(taskId)] });
  if (ending) endings.set(taskId, ending);
}

/** An operation's action in the person's words. */
function operationName(operation: Json): string {
  const request = object(operation.request);
  switch (operation.operation) {
    case "build-archive": {
      const into = request.translate_only;
      if (typeof into !== "string") return "解析全文";
      const language = TRANSLATION_LANGUAGES.find((l) => l.code === into);
      return `翻译为${language?.label ?? into}`;
    }
    case "run-processor": {
      const id = object(request.processor).id;
      return `运行算子「${processorName(String(id ?? ""))}」`;
    }
    case "acquire-metadata": {
      const kind = request.kind;
      return kind === "topic"
        ? "主题发现"
        : kind === "citation"
          ? "引用扩展"
          : kind === "lookup"
            ? "补全书目"
            : "获取书目";
    }
    default:
      return operationLabels[String(operation.operation)] ?? "材料加工";
  }
}
/** The one paper an operation works on, when it names one. */
function operationPaper(operation: Json): string | null {
  const request = object(operation.request);
  if (typeof request.literature_id === "string") return request.literature_id;
  const inputs = list(request.inputs);
  if (operation.operation !== "run-processor" || inputs.length !== 1)
    return null;
  const input = object(inputs[0]);
  if (typeof input.literature_id === "string") return input.literature_id;
  const material = object(object(input.document).source_material_ref);
  return typeof material.literature_id === "string"
    ? material.literature_id
    : null;
}
/** “n 篇” from a count the task carries: its progress total or fixed scope. */
function papersCounted(job: Json): string | null {
  const total = Number(object(job.progress).total);
  if (Number.isFinite(total) && total > 0)
    return `${total.toLocaleString()} 篇`;
  const counts = object(object(taskScope(job)).counts);
  const process = Number(counts.process);
  return Number.isFinite(process) && process > 0
    ? `${process.toLocaleString()} 篇`
    : null;
}
/**
 * A local item's title: the action and its object — the known title
 * (“《题名》”), the one paper to read, or “n 篇”.
 */
export function paperSubject(
  action: string,
  ids: readonly string[],
  known?: string | null,
): { title: string; paper?: string } {
  const distinct = [...new Set(ids)];
  if (known) return { title: `${action} · ${known}` };
  if (distinct.length === 1) return { title: action, paper: distinct[0]! };
  return { title: `${action} · ${distinct.length.toLocaleString()} 篇` };
}

/**
 * A server task's item title (page specs “进行中”): its kind's own name and
 * its object — `paper` when it works on one paper (the title is read to
 * complete it), else “n 篇”.
 */
export function progressSubject(job: Json): {
  title: string;
  paper: string | null;
} {
  const selector = object(job.selector);
  if (selector.schema_version === 3) {
    const request = object(selector.request);
    const operations = list(request.operations).map(object);
    const named =
      request.schema_version === 2 &&
      typeof request.collection_name === "string"
        ? shownOperatorName(request.collection_name)
        : null;
    const name =
      named ?? [...new Set(operations.map(operationName))].join("、");
    if (
      operations.length === 1 &&
      operations[0]!.operation === "acquire-metadata"
    ) {
      const metadata = object(operations[0]!.request);
      if (metadata.kind === "topic" && typeof metadata.query === "string")
        return { title: `${name} · “${metadata.query}”`, paper: null };
      const ids = list(
        metadata.kind === "citation"
          ? metadata.seed_literature_ids
          : metadata.literature_ids,
      );
      if (ids.length === 1) return { title: name, paper: String(ids[0]) };
      if (ids.length)
        return {
          title: `${name} · ${ids.length.toLocaleString()} 篇`,
          paper: null,
        };
    }
    if (
      operations.length === 1 &&
      operations[0]!.operation === "duplicate-scan"
    )
      return { title: name, paper: null };
    if (
      operations.length === 1 &&
      operations[0]!.operation === "backfill-tags"
    ) {
      const tags = list(object(operations[0]!.request).tag_ids).length;
      return {
        title: `${name} · ${tags.toLocaleString()} 个标签`,
        paper: null,
      };
    }
    const papers = operations.map(operationPaper);
    if (operations.length && papers.every(Boolean)) {
      const distinct = new Set(papers);
      return distinct.size === 1
        ? { title: name, paper: papers[0]! }
        : {
            title: `${name} · ${distinct.size.toLocaleString()} 篇`,
            paper: null,
          };
    }
    const counted = papersCounted(job);
    return { title: counted ? `${name} · ${counted}` : name, paper: null };
  }
  const name =
    selector.goal === "pdf"
      ? "获取 PDF"
      : parseTask(job)
        ? "解析全文"
        : "处理文献";
  const input = object(selector.selector);
  if (input.kind === "literatures") {
    const distinct = new Set(list(input.literature_ids).map(String));
    if (distinct.size === 1) return { title: name, paper: [...distinct][0]! };
    return {
      title: `${name} · ${distinct.size.toLocaleString()} 篇`,
      paper: null,
    };
  }
  const counted = papersCounted(job);
  return {
    title: counted
      ? `${name} · ${counted}`
      : input.kind === "all-pending"
        ? `${name} · 待处理的文献`
        : name,
    paper: null,
  };
}

/** Which of the page's own kinds of work a server task is. */
function taskKind(job: Json): string {
  if (parseTask(job)) return "parse";
  const selector = object(job.selector);
  if (selector.goal === "pdf") return "acquire";
  const operations = list(object(selector.request).operations).map(object);
  if (
    !operations.length ||
    operations.some((o) => o.operation !== "build-archive")
  )
    return "task";
  return operations.every(
    (o) => typeof object(o.request).translate_only === "string",
  )
    ? "translate"
    : "parse";
}

/**
 * Brings the store up to the active list: lists tasks it does not follow yet
 * (not those never asked to start), and updates the followed ones. Returns
 * the followed tasks the list no longer has: they ended, or have not shown
 * up yet; the caller reads each and ends it with {@link endTask}.
 */
export function syncActiveTasks(
  tasks: readonly Json[],
  store: ProgressStore = shellProgress,
): string[] {
  const active = new Map<string, Json>();
  for (const job of tasks)
    if (typeof job.job_id === "string") active.set(job.job_id, job);
  for (const [id, job] of active) {
    if (taskNotStarted(job)) continue;
    const item = store.byTask(id);
    const count = taskCount(job);
    // Paused or interrupted by a person or a restart, never waiting for
    // one (ADR 0079): it stays among what runs, with the task to open.
    const actions = isHeld(job) ? heldActions(job) : [stopAction(id)];
    if (!item) {
      const started = Date.parse(String(job.started_at ?? job.created_at));
      const subject = progressSubject(job);
      store.start({
        ...subject,
        stage: taskStage(job),
        kind: taskKind(job),
        // The paper's own row and its reader show the work too, whoever
        // started it.
        literatureIds: subject.paper ? [subject.paper] : [],
        count,
        taskId: id,
        local: false,
        ...(Number.isFinite(started) ? { startedAt: started } : {}),
        actions,
      });
      continue;
    }
    if (isEnded(item)) continue;
    store.update(item.id, {
      // While it runs, the stage is the one read from the task's detail; the
      // list only says queued or paused.
      ...(job.status === "running" ? {} : { stage: taskStage(job) }),
      ...(count ? { count } : {}),
      // One paper's actions come with its stage (“打开” once it can be read).
      ...(count || isHeld(job) ? { actions } : {}),
    });
  }
  return store
    .get()
    .items.filter(
      (item) => item.taskId && !isEnded(item) && !active.has(item.taskId),
    )
    .map((item) => item.taskId!);
}

/**
 * A single-target task's stage from its detail (“获取 PDF”, “解析材料”), and
 * a recognition task's papers read so far.
 */
export function detailProgress(detail: TaskDetail): {
  stage: string | null;
  count: { done: number; total: number } | null;
} {
  const recognition = detail.literature_recognition;
  const count =
    recognition && recognition.total > 0
      ? {
          done: Math.min(recognition.processed, recognition.total),
          total: recognition.total,
        }
      : null;
  // The first target still under way: running, else the next in line.
  const open = (target: Json) => targetPhrase(target) !== null;
  const target =
    detail.targets.find(
      (t) => (t.status === "running" || t.stage === "translating") && open(t),
    ) ?? detail.targets.find(open);
  return { stage: target ? targetPhrase(target) : null, count };
}

/** The task's only paper, by the task's targets; null over several. */
const onlyPaper = (detail: TaskDetail): string | null => {
  const id =
    detail.targets.length === 1 ? detail.targets[0]!.literature_id : null;
  return typeof id === "string" ? id : null;
};
/**
 * A task that parses one paper whose steps its run knows (`task-run`): its
 * detail has only one long stage for them all.
 */
export const hasSteps = (detail: TaskDetail): boolean =>
  detail.job.status === "running" &&
  taskKind(detail.job) === "parse" &&
  !parseTask(detail.job);

/**
 * A followed task's detail was read: its item says where it is — the step
 * the run names (`live`) before the target's stage — or why it waits, and
 * ends with the task. One paper has “打开” from the moment its full text can
 * be read; true when that moment is now.
 */
export function moveTask(
  detail: TaskDetail,
  live: string | null = null,
  store: ProgressStore = shellProgress,
): boolean {
  const item = store.byTask(String(detail.job.job_id));
  if (!item || isEnded(item)) return false;
  if (isHeld(detail.job)) {
    store.update(item.id, {
      stage: taskStage(detail.job),
      // Its count comes back with the list, once it runs again.
      count: null,
      actions: heldActions(detail.job),
    });
    return false;
  }
  if (detail.job.status !== "running") {
    endTask(detail, store);
    return false;
  }
  const { stage, count } = detailProgress(detail);
  const paper = item.literatureIds[0] ?? item.paper ?? onlyPaper(detail),
    progress = object(detail.progress);
  const readable =
    taskKind(detail.job) === "parse" &&
    !!paper &&
    Number(progress.total) === 1 &&
    Number(progress.published) === 1;
  const first = readable && !item.actions.some((a) => a.label === "打开");
  store.update(item.id, {
    ...((live ?? stage) ? { stage: (live ?? stage)! } : {}),
    ...(count ? { count } : {}),
    actions: [
      ...(readable ? [openPaperAction(paper, "打开", { reader: "doc" })] : []),
      stopAction(String(detail.job.job_id)),
    ],
  });
  return first;
}

/**
 * The papers a finished task left undone, read by each target's final state:
 * an attempt that was interrupted or failed and then retried to completion
 * is not counted, and a target with several failures counts once. A failure
 * that names no target (the run itself), or one whose target the detail does
 * not list, is counted as it stands.
 */
export function unfinishedTargets(detail: TaskDetail): number {
  const disposition = new Map<string, string>();
  for (const target of detail.targets)
    if (typeof target.target_id === "string")
      disposition.set(target.target_id, String(target.disposition));
  // A target that settled as skipped is undone only if its last skip says why.
  const lastSkip = new Map<string, Json>();
  for (const skip of detail.skipped)
    if (typeof skip.target_id === "string") lastSkip.set(skip.target_id, skip);
  const targets = new Set<string>();
  let loose = 0;
  for (const failure of detail.failures) {
    const id = failure.target_id;
    if (typeof id !== "string" || !disposition.has(id)) {
      loose += 1;
      continue;
    }
    const settled = disposition.get(id);
    if (settled === "completed") continue;
    const skip = lastSkip.get(id);
    if (settled === "skipped" && skip && skip.failure == null) continue;
    targets.add(id);
  }
  return targets.size + loose;
}

const ACTIVE = new Set(["queued", "running", "paused", "interrupted"]);
/** How one paper's full text ends when somewhere else started it: what is there to read. */
function parsedEnding(detail: TaskDetail): ReturnType<TaskEnding> | null {
  const paper = onlyPaper(detail);
  if (!paper || taskKind(detail.job) !== "parse") return null;
  return {
    result: !parseTask(detail.job)
      ? "已校对"
      : object(detail.job.selector).translate
        ? "已译完"
        : "已解析",
    actions: [openPaperAction(paper, "打开", { reader: "doc" })],
  };
}
/** A followed task left the active list: end its item by what the task says. */
export function endTask(
  detail: TaskDetail,
  store: ProgressStore = shellProgress,
): void {
  const taskId = String(detail.job.job_id);
  const item = store.byTask(taskId);
  if (!item || isEnded(item)) return;
  const status = String(detail.job.status);
  if (ACTIVE.has(status)) return;
  const ending = endings.get(taskId);
  endings.delete(taskId);
  if (status === "completed") {
    const failed = unfinishedTargets(detail);
    if (failed)
      return store.fail(
        item.id,
        `已结束，${failed.toLocaleString()} 项未完成`,
        [openTask(taskId)],
      );
    const end = ending?.(detail) ??
      parsedEnding(detail) ?? {
        result: "已完成",
        actions: [openTask(taskId)],
      };
    return store.finish(item.id, end.result, end.actions);
  }
  store.fail(
    item.id,
    status === "cancelled"
      ? "已取消"
      : detail.runtime_failure
        ? `未完成：${failureReason(detail.runtime_failure)}`
        : "未完成",
    [openTask(taskId)],
  );
}

/** The task id in a write's answer: `{job: {job_id}}` or `{task: {job_id}}`. */
export function answeredTask(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  for (const key of ["job", "task"]) {
    const job = (value as Record<string, unknown>)[key];
    if (job && typeof job === "object") {
      const id = (job as Record<string, unknown>).job_id;
      if (typeof id === "string") return id;
    }
  }
  return null;
}

/**
 * A long action that starts a server task: its item is added before the
 * request goes, then follows the task the answer names. Without a task in
 * the answer the item ends with `noTask`; a refused start fails it with the
 * reason, and the error goes on to the caller.
 */
export async function trackTask(
  input: ProgressStart,
  start: () => Promise<string | null>,
  options: {
    ending?: TaskEnding;
    noTask?: string;
    store?: ProgressStore;
  } = {},
): Promise<string | null> {
  const store = options.store ?? shellProgress;
  const item = store.start(input);
  try {
    const taskId = await start();
    if (taskId) followTask(item, taskId, options.ending, store);
    else store.finish(item, options.noTask ?? "已完成");
    return taskId;
  } catch (error) {
    store.fail(item, `启动失败：${errorMessage(error)}`);
    throw error;
  }
}
