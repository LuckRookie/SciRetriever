import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  parseIntakeBatchSummary,
  taskInitiator,
  taskInitiatorKey,
  type TaskKind,
  type TaskListBatch,
  type TaskSummary,
} from "@sciretriever/contracts";
import type { ExecutionJobListItem, ExecutionJobStatus } from "./worker.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(new URL("./intake-visibility" + suffix, import.meta.url).href);
const { readIntakeBatchFields }: typeof import("./intake-engine.js") =
  await import(new URL("./intake-engine" + suffix, import.meta.url).href);
const {
  FINISHED,
  FIRST,
  readJobsById,
  rowTaskKind,
  summarizeTask,
  taskKindColumnsSql,
  visibleTargetSql,
}: typeof import("./task-summary-engine.js") = await import(
  new URL("./task-summary-engine" + suffix, import.meta.url).href
);

type Row = Record<string, SQLInputValue>;
const batchSummary = (db: DatabaseSync, id: string) =>
  parseIntakeBatchSummary(readIntakeBatchFields(db, id, null).fields);
export interface TaskListRequest {
  readonly limit: number;
  readonly order: "created" | "finished";
  readonly after: { readonly at: string; readonly id: string } | null;
  readonly statuses: readonly ExecutionJobStatus[];
  /** Batches come with the tasks: those still forming or running, or the ended. */
  readonly batches: "current" | "past" | "all";
  readonly kinds: readonly TaskKind[] | null;
  readonly initiator: string | null;
  readonly text: string | null;
  /** Kinds whose name the page shows holds the text. */
  readonly named_kinds: readonly TaskKind[];
  readonly now: string;
}
export interface TaskListPage {
  readonly tasks: readonly (ExecutionJobListItem & {
    readonly summary: TaskSummary;
  })[];
  readonly batches: readonly TaskListBatch[];
  readonly after: { readonly at: string; readonly id: string } | null;
}

/** A page's sending may pause between two files; two minutes without one is its end. */
const SENDING_ENDS_MS = 120_000;
/**
 * Batches whose web page closed before the last file was sent (page specs
 * “任务”): nothing recognized and nothing sent for two minutes.
 */
export function stoppedBatches(db: DatabaseSync, now: string): string[] {
  return db
    .prepare(
      `SELECT b.batch_id FROM intake_batches b JOIN import_sessions s ON s.batch_id=b.batch_id
       WHERE b.state IN ('collecting','awaiting-confirmation') AND b.kind='import' AND b.initiated_by='local:web'
         AND COALESCE(json_extract(b.request_json,'$.format'),'')<>'lookup' AND s.updated_at<=?
       ORDER BY b.created_at DESC`,
    )
    .all(new Date(Date.parse(now) - SENDING_ENDS_MS).toISOString())
    .map((row) => String(row.batch_id))
    .filter((id) => {
      const state = batchSummary(db, id).recognition?.state;
      return state !== "running" && state !== "done";
    });
}

const OPEN = "('collecting','awaiting-confirmation','running')";
/** An ended batch by the words a task ends with. */
const BATCH_STATUS = `CASE WHEN b.batch_id IN (SELECT value FROM json_each(?)) THEN 'interrupted'
    WHEN b.state IN ('cancelled','withdrawn') THEN 'cancelled' WHEN b.state<>'finished' THEN 'running'
    WHEN b.result='partial' THEN 'completed' ELSE b.result END`;
function entriesSql(
  request: TaskListRequest,
  stopped: string,
): { sql: string; args: SQLInputValue[] } {
  const time = request.order === "finished" ? FINISHED : "created_at";
  const statuses = JSON.stringify(request.statuses);
  const inStatuses = "IN (SELECT value FROM json_each(?))";
  const tasks = `SELECT 'task' AS type,j.job_id AS id,${time.replace(/(finished_at|created_at)/gu, "j.$1")} AS at,o.actor,
      json_extract(j.selector_json,'${FIRST}.request.query') AS query,json_extract(j.selector_json,'$.request.collection_name') AS name,${taskKindColumnsSql("j")}
    FROM execution_jobs j LEFT JOIN job_origins o ON o.job_id=j.job_id
    WHERE COALESCE(json_extract(j.selector_json,'$.freezing'),0)<>1${request.statuses.length ? ` AND j.status ${inStatuses}` : ""}`;
  const args: SQLInputValue[] = request.statuses.length ? [statuses] : [];
  const inPart = `(b.state NOT IN ${OPEN} OR b.batch_id IN (SELECT value FROM json_each(?)))`;
  const part =
    request.batches === "all"
      ? ""
      : ` AND ${request.batches === "past" ? inPart : `NOT ${inPart}`}`;
  return {
    // A day's open batch (网页收藏, 补充文件) stays `running` all day: it is
    // no work in progress, and listed once it ended.
    sql: `${tasks} UNION ALL SELECT 'batch',b.batch_id,${time.replace(/(finished_at|created_at)/gu, "b.$1")},b.initiated_by,NULL,COALESCE(b.label,b.default_label),NULL,NULL,NULL
      FROM intake_batches b WHERE b.kind='import' AND NOT (b.state='running' AND COALESCE(b.confirmation,'')='per-item')${part}
        ${request.statuses.length ? ` AND ${BATCH_STATUS} ${inStatuses}` : ""}`,
    args: [
      ...args,
      ...(part ? [stopped] : []),
      ...(request.statuses.length ? [stopped, statuses] : []),
    ],
  };
}
/** A search goes through this many papers of one import, however large it is. */
const TITLES = 20_000;
const titleMatch =
  "m.title LIKE '%'||replace(replace(replace(?,'\\','\\\\'),'%','\\%'),'_','\\_')||'%' ESCAPE '\\'";
function holdsTitle(db: DatabaseSync, entry: Row, text: string): boolean {
  const id = String(entry.id);
  if (entry.type === "batch")
    return !!db
      .prepare(
        `SELECT 1 FROM (SELECT literature_id FROM intake_batch_members WHERE batch_id=? LIMIT ${TITLES}) b JOIN literature_metadata m ON m.literature_id=b.literature_id WHERE ${titleMatch} AND ${visibleLiteratureSql("b.literature_id")} LIMIT 1`,
      )
      .get(id, text);
  return !!db
    .prepare(
      `SELECT 1 FROM execution_targets t JOIN literature_metadata m ON m.literature_id=t.literature_id WHERE t.job_id=? AND ${titleMatch} AND ${visibleTargetSql("t")}
       UNION ALL SELECT 1 FROM execution_jobs j,json_each(j.selector_json,'${FIRST}.request.seed_literature_ids') s JOIN literature_metadata m ON m.literature_id=s.value WHERE j.job_id=? AND ${titleMatch}
       UNION ALL SELECT 1 FROM execution_jobs j,json_each(j.selector_json,'${FIRST}.request.literature_ids') s JOIN literature_metadata m ON m.literature_id=s.value WHERE j.job_id=? AND ${titleMatch} LIMIT 1`,
    )
    .get(id, text, id, text, id, text);
}
/** A search looks through this long at a time; the next page goes on from there. */
const SEARCH_MS = 80;

/**
 * Tasks, with the intake batches among them, in one order of time: a page is
 * cut from the whole of it, so no page misses or repeats one. A search may
 * answer with fewer than `limit`, or none, and still have a next page.
 */
export function readTaskList(
  db: DatabaseSync,
  request: TaskListRequest,
): TaskListPage {
  const { after, limit, text } = request;
  const stopped = stoppedBatches(db, request.now);
  const { sql, args } = entriesSql(request, JSON.stringify(stopped));
  const entries = db
    .prepare(
      `SELECT * FROM (${sql})${after ? " WHERE at<? OR (at=? AND id<?)" : ""} ORDER BY at DESC,id DESC`,
    )
    .iterate(...args, ...(after ? [after.at, after.at, after.id] : []));
  const wanted = (entry: Row) => {
    const kind = entry.type === "batch" ? "import" : rowTaskKind(entry);
    if (request.kinds && !request.kinds.includes(kind)) return false;
    if (
      request.initiator !== null &&
      taskInitiatorKey(taskInitiator(entry.actor as string | null)) !==
        request.initiator
    )
      return false;
    return (
      text === null ||
      request.named_kinds.includes(kind) ||
      [entry.query, entry.name, entry.id].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(text.toLowerCase()),
      ) ||
      holdsTitle(db, entry, text)
    );
  };
  const started = performance.now(),
    chosen: { type: string; id: string; at: string }[] = [];
  let seen: TaskListPage["after"] = null,
    more = false;
  for (const entry of entries as Iterable<Row>) {
    if (
      chosen.length === limit ||
      (text !== null && seen && performance.now() - started > SEARCH_MS)
    ) {
      more = true;
      break;
    }
    const { type, id, at } = entry;
    seen = { at: String(at), id: String(id) };
    if (wanted(entry)) chosen.push({ type: String(type), ...seen });
  }
  const ids = (type: string) =>
    chosen.filter((entry) => entry.type === type).map(({ id }) => id);
  return {
    tasks: readJobsById(db, ids("task")).map((job) => ({
      ...job,
      summary: summarizeTask(db, job, job.finished_at !== null),
    })),
    batches: chosen
      .filter((entry) => entry.type === "batch")
      .map(({ id, at }) => ({
        at,
        sending_stopped: stopped.includes(id),
        batch: batchSummary(db, id),
      })),
    after: more ? seen : null,
  };
}
/** Everyone who started something, for the filter. */
export function readTaskInitiators(db: DatabaseSync): string[] {
  return [
    ...new Set(
      db
        .prepare(
          "SELECT DISTINCT actor FROM job_origins UNION SELECT DISTINCT initiated_by FROM intake_batches WHERE kind='import'",
        )
        .all()
        .map((row) => taskInitiatorKey(taskInitiator(row.actor as string))),
    ),
  ].sort();
}
