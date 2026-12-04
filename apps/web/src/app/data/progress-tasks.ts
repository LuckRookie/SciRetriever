import {
  isEnded,
  progress as shellProgress,
  type ProgressAction,
  type ProgressStart,
  type ProgressStore,
} from "./progress.js";
import { errorMessage } from "../strings.js";
import {
  taskNotStarted,
  taskStateLabel,
  taskTitle,
  targetStatusLabel,
  type TaskDetail,
} from "./tasks.js";
import { navigate } from "./url.js";
import type { JsonRecord as Json } from "./wire.js";

/**
 * Server tasks in “进行中” (page specs): the ones this page started follow
 * their task; the ones already running when the page opened (an Agent's too)
 * are listed from the active task list. No push channel exists for task
 * progress, so the shell's paced poll of the active list drives this.
 */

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
  run: () => navigate({ view: "task", task: taskId }),
});

/** The item `itemId` now follows `taskId`; `ending` says its result. */
export function followTask(
  itemId: string,
  taskId: string,
  ending?: TaskEnding,
  store: ProgressStore = shellProgress,
) {
  store.update(itemId, { taskId });
  if (ending) endings.set(taskId, ending);
}

/** Real counts only: a task over one target has no count worth a bar. */
export function taskCount(job: Json): { done: number; total: number } | null {
  const value =
    job.progress && typeof job.progress === "object"
      ? (job.progress as Json)
      : null;
  const total = Number(value?.total),
    done = Number(value?.done);
  return Number.isFinite(total) && Number.isFinite(done) && total > 1
    ? { done: Math.min(done, total), total }
    : null;
}
/** A running task's stage: its own state, or, while it runs, nothing more. */
const taskStage = (job: Json) =>
  job.status === "running" ? "进行中" : taskStateLabel(job);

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
    const waiting = job.status === "paused" || job.status === "interrupted";
    if (!item) {
      const started = Date.parse(String(job.started_at ?? job.created_at));
      store.start({
        title: taskTitle(job),
        stage: taskStage(job),
        kind: "task",
        count,
        taskId: id,
        local: false,
        ...(Number.isFinite(started) ? { startedAt: started } : {}),
        actions: [openTask(id)],
      });
      if (waiting) store.update(store.byTask(id)!.id, { state: "waiting" });
      continue;
    }
    if (isEnded(item)) continue;
    store.update(item.id, {
      // A task this page started keeps the stage it reads from the task's
      // detail while it runs; the list only says queued or waiting.
      ...(item.local && job.status === "running"
        ? {}
        : { stage: taskStage(job) }),
      ...(count ? { count } : {}),
      state: waiting ? "waiting" : "running",
      ...(waiting ? { actions: [openTask(id)] } : {}),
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
  const running = detail.targets.find(
    (target) => target.status === "running" || target.stage,
  );
  const stage = running
    ? (targetStatusLabel(running.stage ?? running.status) ?? null)
    : null;
  return { stage, count };
}

const ACTIVE = new Set(["queued", "running", "paused", "interrupted"]);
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
    const failed = detail.failures.length;
    if (failed)
      return store.fail(
        item.id,
        `已结束，${failed.toLocaleString()} 项没有完成`,
        [openTask(taskId)],
      );
    const end = ending?.(detail) ?? {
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
        ? `没有完成：${detail.runtime_failure}`
        : "没有完成",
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
    store.fail(item, `没有开始：${errorMessage(error)}`);
    throw error;
  }
}
