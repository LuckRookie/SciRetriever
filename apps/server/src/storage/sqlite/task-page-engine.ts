import type { DatabaseSync } from "node:sqlite";
import type { TaskListRequest } from "./task-list-engine.js";
import type { TaskPapersRequest } from "./task-paper-engine.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  readTaskInitiators,
  readTaskList,
}: typeof import("./task-list-engine.js") = await import(
  new URL("./task-list-engine" + suffix, import.meta.url).href
);
const {
  readJobList,
  readJobProgress,
  readJobsById,
  summarizeTask,
}: typeof import("./task-summary-engine.js") = await import(
  new URL("./task-summary-engine" + suffix, import.meta.url).href
);
/** The rows of every other list of tasks, and one task's progress. */
export { readJobList, readJobProgress };
const { readTaskAttention }: typeof import("./task-attention-engine.js") =
  await import(
    new URL("./task-attention-engine" + suffix, import.meta.url).href
  );
const {
  readTaskPaper,
  readTaskPapers,
}: typeof import("./task-paper-engine.js") = await import(
  new URL("./task-paper-engine" + suffix, import.meta.url).href
);

/** The reads behind the task list and the task page (technical 02, 10.4). */
export type TaskPageRead =
  | ({ readonly op: "list" } & TaskListRequest)
  | { readonly op: "summaries"; readonly job_ids: readonly string[] }
  | { readonly op: "initiators" }
  | { readonly op: "attention"; readonly now: string }
  /** Whether every one of these is a task or a batch of this library. */
  | {
      readonly op: "known";
      readonly job_ids: readonly string[];
      readonly batch_ids: readonly string[];
    }
  | ({ readonly op: "papers" } & TaskPapersRequest)
  | {
      readonly op: "paper";
      readonly job_id: string;
      readonly target_id: string;
      readonly now: string;
    };
export interface TaskPageCommand {
  readonly kind: "task_page";
  readonly request: TaskPageRead;
}
interface Answers {
  readonly list: ReturnType<typeof readTaskList>;
  readonly summaries: readonly ReturnType<typeof summarizeTask>[];
  readonly initiators: ReturnType<typeof readTaskInitiators>;
  readonly attention: ReturnType<typeof readTaskAttention>;
  readonly known: boolean;
  readonly papers: ReturnType<typeof readTaskPapers>;
  readonly paper: ReturnType<typeof readTaskPaper>;
}
export type TaskPageAnswer<R extends TaskPageRead> = Answers[R["op"]];
const holds = (
  db: DatabaseSync,
  table: "execution_jobs" | "intake_batches",
  key: "job_id" | "batch_id",
  ids: readonly string[],
) =>
  !db
    .prepare(
      `SELECT 1 FROM json_each(?) asked WHERE NOT EXISTS(SELECT 1 FROM ${table} WHERE ${key}=asked.value) LIMIT 1`,
    )
    .get(JSON.stringify(ids));
export function readTaskPage(
  db: DatabaseSync,
  r: TaskPageRead,
): Answers[keyof Answers] {
  switch (r.op) {
    case "list":
      return readTaskList(db, r);
    case "summaries":
      return readJobsById(db, r.job_ids).map((job) => summarizeTask(db, job));
    case "initiators":
      return readTaskInitiators(db);
    case "attention":
      return readTaskAttention(db, r.now);
    case "known":
      return (
        holds(db, "execution_jobs", "job_id", r.job_ids) &&
        holds(db, "intake_batches", "batch_id", r.batch_ids)
      );
    case "papers":
      return readTaskPapers(db, r);
    case "paper":
      return readTaskPaper(db, r);
  }
}
