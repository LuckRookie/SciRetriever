import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  abstractFillDone,
  abstractFillOf,
  abstractsAdded,
  projectTaskProgress,
  taskInitiator,
  taskKind,
  type TaskFailure,
  type TaskKind,
  type TaskProgress,
  type TaskResult,
  type TaskSummary,
} from "@sciretriever/contracts";
import type {
  ExecutionJobCursor,
  ExecutionJobListItem,
  ExecutionJobStatus,
} from "./worker.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(new URL("./intake-visibility" + suffix, import.meta.url).href);
const { abstractFillProgress }: typeof import("./abstract-fill-engine.js") =
  await import(
    new URL("./abstract-fill-engine" + suffix, import.meta.url).href
  );
const { publishedSql, readUnfinished }: typeof import("./task-unfinished.js") =
  await import(new URL("./task-unfinished" + suffix, import.meta.url).href);
type Row = Record<string, SQLInputValue>;
const JOB_COLUMNS =
  "job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at";
const NOT_FREEZING = "COALESCE(json_extract(selector_json,'$.freezing'),0)<>1";
export const FIRST = "$.request.operations[0]";
/** What `taskKind` asks of a selector, without reading all of it. */
export const taskKindColumnsSql = (job: string) =>
  `json_extract(${job}.selector_json,'$.goal') AS goal,json_extract(${job}.selector_json,'${FIRST}.operation') AS operation,json_extract(${job}.selector_json,'${FIRST}.request.kind') AS metadata`;
export const rowTaskKind = (row: Row): TaskKind =>
  taskKind({
    goal: row.goal,
    operation: row.operation,
    metadata: row.metadata,
  });
export const visibleTargetSql = (target: string) =>
  `(${target}.literature_id IS NULL OR ${visibleLiteratureSql(`${target}.literature_id`)})`;

/**
 * Shared SQL CTE for task list and task detail progress. Only a task that
 * publishes text before it is done with a paper has published events: the
 * events of no other are read, nor those of its other papers, of which there
 * may be millions.
 */
function progressSql(jobsTable: string): string {
  return `progress AS (
        SELECT t.job_id, count(*) AS total,
          count(CASE WHEN t.disposition IN ('completed','failed','skipped') THEN 1 END) AS done,
          count(CASE WHEN t.disposition = 'completed' OR (
            (instr(s.selector_json,'"build-archive"')>0 OR instr(s.selector_json,'"translate"')>0)
            AND ${publishedSql("t")}
          ) THEN 1 END) AS published,
          count(CASE WHEN t.disposition = 'completed' THEN 1 END) AS translated
        FROM ${jobsTable} s CROSS JOIN execution_targets t
        WHERE t.job_id=s.job_id AND ${visibleTargetSql("t")}
        GROUP BY t.job_id
      )`;
}
const PROGRESS_COLUMNS = `COALESCE(progress.total,0) AS progress_total,
        COALESCE(progress.done,0) AS progress_done,
        COALESCE(progress.published,0) AS progress_published,
        COALESCE(progress.translated,0) AS progress_translated`;
/** A task that fills in abstracts has one target; how far it is, it saves itself. */
function taskProgress(
  db: DatabaseSync,
  jobId: string,
  selector: unknown,
  row: Row,
): TaskProgress {
  const fill = abstractFillOf(selector);
  if (fill) return abstractFillDone(fill, abstractFillProgress(db, jobId));
  return projectTaskProgress(selector, {
    total: Number(row.progress_total),
    done: Number(row.progress_done),
    published: Number(row.progress_published),
    translated: Number(row.progress_translated),
  });
}
export function readJobProgress(
  db: DatabaseSync,
  jobId: string,
): TaskProgress | null {
  const row = db
    .prepare(
      `WITH selected_jobs AS MATERIALIZED (
        SELECT job_id, selector_json FROM execution_jobs WHERE job_id=?
      ), ${progressSql("selected_jobs")}
      SELECT job.selector_json, ${PROGRESS_COLUMNS}
      FROM selected_jobs job LEFT JOIN progress ON progress.job_id=job.job_id`,
    )
    .get(jobId) as Row | undefined;
  return row
    ? taskProgress(db, jobId, JSON.parse(String(row.selector_json)), row)
    : null;
}

/** Aggregate only the chosen jobs' target rows, through the job_id index. */
function readJobRows(
  db: DatabaseSync,
  where: string,
  order: string,
  args: readonly SQLInputValue[],
): ExecutionJobListItem[] {
  return (
    db
      .prepare(
        `WITH selected_jobs AS MATERIALIZED (
        SELECT ${JOB_COLUMNS} FROM execution_jobs WHERE ${where}
        ORDER BY ${order} LIMIT ?
      ), ${progressSql("selected_jobs")}, requested_starts AS (
        SELECT job_id, 1 AS requested
        FROM execution_events
        WHERE job_id IN (SELECT job_id FROM selected_jobs) AND kind='task-start-requested'
        GROUP BY job_id
      )
      SELECT job.*, ${PROGRESS_COLUMNS},
        COALESCE(requested_starts.requested,0) AS start_requested
      FROM selected_jobs job
      LEFT JOIN progress ON progress.job_id=job.job_id
      LEFT JOIN requested_starts ON requested_starts.job_id=job.job_id
      ORDER BY ${order.replaceAll("job_id", "job.job_id")}`,
      )
      .all(...args) as Row[]
  ).map((row) => {
    const job_id = String(row.job_id),
      selector: unknown = JSON.parse(String(row.selector_json));
    return {
      job_id,
      target_kind: row.target_kind as ExecutionJobListItem["target_kind"],
      selector,
      policy_version: String(row.policy_version),
      status: row.status as ExecutionJobStatus,
      idempotency_key: String(row.idempotency_key),
      created_at: String(row.created_at),
      finished_at: row.finished_at === null ? null : String(row.finished_at),
      progress: taskProgress(db, job_id, selector, row),
      start_requested: Boolean(row.start_requested),
    };
  });
}
/** When a task ended, or began while it has not. */
export const FINISHED = "COALESCE(finished_at,created_at)";
/** The caller has checked the request (worker.ts `listExecutionJobs`). */
export function readJobList(
  db: DatabaseSync,
  request: {
    readonly limit: number;
    readonly order: "oldest" | "newest" | "finished";
    readonly before: ExecutionJobCursor | null;
    readonly statuses: readonly ExecutionJobStatus[];
  },
): ExecutionJobListItem[] {
  const { limit, order, before, statuses } = request;
  const time = order === "finished" ? FINISHED : "created_at";
  return readJobRows(
    db,
    [
      NOT_FREEZING,
      ...(before ? [`(${time} < ? OR (${time} = ? AND job_id < ?))`] : []),
      ...(statuses.length
        ? [`status IN (${statuses.map(() => "?").join(",")})`]
        : []),
    ].join(" AND "),
    order === "oldest" ? "created_at,job_id" : `${time} DESC,job_id DESC`,
    [
      ...(before ? [before.timestamp, before.timestamp, before.job_id] : []),
      ...statuses,
      limit,
    ],
  );
}

export interface TargetEvent {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
}
/**
 * The last events of one target, newest first. How a run ended is among them;
 * a discovery may have written a million before, which are not gone through.
 */
export function lastTargetEvents(
  db: DatabaseSync,
  jobId: string,
  targetId: string,
  kinds: readonly string[],
): TargetEvent[] {
  return db
    .prepare(
      `SELECT kind,payload_json FROM (
         SELECT kind,payload_json,sequence FROM execution_events INDEXED BY task_event_target
         WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? ORDER BY sequence DESC LIMIT 32
       ) WHERE kind IN (SELECT value FROM json_each(?)) ORDER BY sequence DESC`,
    )
    .all(jobId, targetId, JSON.stringify(kinds))
    .map((row) => ({
      kind: String(row.kind),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
    }));
}
/**
 * A paper a PDF task found nothing for, rather than one it had no need to look
 * for. The `+` leaves the column's type out of the comparison: with it the
 * index would give all events of the task, not those of the paper.
 */
export const NOT_FOUND_SQL = `COALESCE((
    SELECT json_extract(e.payload_json,'$.failure.code') IS NOT NULL
      OR COALESCE(json_extract(e.payload_json,'$.skipped_reason'),'')='manual-pdf-required'
    FROM execution_events e INDEXED BY task_event_target
    WHERE e.job_id=t.job_id AND json_extract(e.payload_json,'$.target_id')=+t.target_id
      AND e.kind='attempt-skipped' ORDER BY e.sequence DESC LIMIT 1),0)`;

/**
 * Where a paper of a PDF task was obtained from, by its last delivery: as
 * 按来源 counts it (`TaskSourceAggregation`), so that both name the same
 * papers. Null for none. Its target may say something else: a run that
 * stopped after the PDF was kept finds the paper has one and skips it.
 */
export const gotSql = (target: string, field: "source" | "stage" = "source") =>
  `(SELECT COALESCE(json_extract(got.payload_json,'$.result.${field}'),json_extract(got.payload_json,'$.attempt.${field}'))
    FROM execution_events got INDEXED BY task_event_target
    WHERE got.job_id=${target}.job_id AND json_extract(got.payload_json,'$.target_id')=+${target}.target_id
      AND (got.kind='pdf-source-result' AND json_extract(got.payload_json,'$.result.source') IS NOT NULL
        OR got.kind='acquisition-attempt' AND json_extract(got.payload_json,'$.attempt.result')='hit'
          AND json_extract(got.payload_json,'$.attempt.source')<>'doi-resolution')
    ORDER BY got.kind='pdf-source-result' DESC,got.sequence DESC LIMIT 1)`;

const record = (value: unknown) =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
function discoveryResult(db: DatabaseSync, jobId: string): TaskResult {
  const result = record(
    lastTargetEvents(db, jobId, `${jobId}:0`, ["processing-result"])[0]?.payload
      .result,
  );
  // A lookup completes papers that are there; it finds none.
  const batch =
    typeof result.intake_batch_id === "string" ? result.intake_batch_id : null;
  const counts = batch
    ? db
        .prepare(
          "SELECT count(*) AS found,coalesce(sum(disposition='created'),0) AS new FROM intake_batch_members WHERE batch_id=?",
        )
        .get(batch)
    : undefined;
  const sources = Array.isArray(result.source_results)
    ? result.source_results.map(record)
    : [];
  return {
    type: "discovery",
    found: counts ? Number(counts.found) : null,
    new: counts ? Number(counts.new) : null,
    batch_id: batch,
    incomplete_sources: sources.filter((s) => s.outcome !== "EXHAUSTED").length,
  };
}
function duplicatesResult(db: DatabaseSync, jobId: string): TaskResult | null {
  const row = db
    .prepare(
      `SELECT json_extract(payload_json,'$.result.paper_count') AS papers,json_extract(payload_json,'$.result.pair_count') AS pairs
       FROM execution_events INDEXED BY task_event_target
       WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='processing-result' ORDER BY sequence DESC LIMIT 1`,
    )
    .get(jobId, `${jobId}:0`);
  return typeof row?.papers === "number" && typeof row.pairs === "number"
    ? { type: "duplicates", papers: row.papers, pairs: row.pairs }
    : null;
}
interface Tally {
  readonly completed: number;
  readonly skipped: number;
  readonly failed: number;
}
function tally(db: DatabaseSync, jobId: string): Tally {
  const row = db
    .prepare(
      `SELECT coalesce(sum(t.disposition='completed'),0) AS completed,coalesce(sum(t.disposition='skipped'),0) AS skipped,
         coalesce(sum(t.disposition IN ('failed','interrupted')),0) AS failed
       FROM execution_targets t WHERE t.job_id=? AND ${visibleTargetSql("t")}`,
    )
    .get(jobId)!;
  return {
    completed: Number(row.completed),
    skipped: Number(row.skipped),
    failed: Number(row.failed),
  };
}
type Lacking = ReturnType<typeof readUnfinished>;
function taskResult(
  db: DatabaseSync,
  job: ExecutionJobListItem,
  kind: TaskKind,
  ends: Tally,
  { papers, steps }: Lacking,
): TaskResult {
  const targets: TaskResult = { type: "targets", ...ends };
  switch (kind) {
    case "acquire-pdf": {
      // Those obtained whose target ended otherwise count as obtained.
      const row = db
        .prepare(
          `SELECT coalesce(sum(got),0) AS got,coalesce(sum(got AND disposition='skipped'),0) AS skipped,
             coalesce(sum(got AND disposition IN ('failed','interrupted')),0) AS failed,coalesce(sum(NOT got AND missed),0) AS missed
           FROM (SELECT t.disposition,${gotSql("t")} IS NOT NULL AS got,t.disposition='skipped' AND ${NOT_FOUND_SQL} AS missed
             FROM execution_targets t WHERE t.job_id=? AND COALESCE(t.disposition,'pending')<>'completed' AND ${visibleTargetSql("t")})`,
        )
        .get(job.job_id)!;
      const not_found = Number(row.missed);
      return {
        type: "pdf",
        obtained: ends.completed + Number(row.got),
        not_found,
        skipped: ends.skipped - Number(row.skipped) - not_found,
        failed: ends.failed - Number(row.failed),
      };
    }
    case "full-text": {
      const { published, translated } = job.progress,
        translateOnly =
          published === undefined &&
          record(
            record(
              (
                record(record(job.selector).request).operations as unknown[]
              )?.[0],
            ).request,
          ).translate_only !== undefined;
      return {
        type: "full-text",
        parsed: translateOnly ? null : (published ?? ends.completed),
        translated: translateOnly ? ends.completed : (translated ?? null),
        skipped: ends.skipped,
        failed: ends.failed - papers,
        unfinished: { papers, steps },
      };
    }
    case "fill-abstracts": {
      const progress = abstractFillProgress(db, job.job_id);
      return {
        type: "abstracts",
        filled: progress ? abstractsAdded(progress) : 0,
        none: progress?.settled ?? 0,
      };
    }
    case "topic-discovery":
    case "citation-expansion":
      return discoveryResult(db, job.job_id);
    case "duplicate-scan":
      return duplicatesResult(db, job.job_id) ?? targets;
    default:
      return targets;
  }
}

/** Why the task, or a paper of it, did not succeed: the last cause that was kept. */
function taskFailure(
  db: DatabaseSync,
  job: ExecutionJobListItem,
  kind: TaskKind,
  { papers, failed: without }: Lacking,
  failed: number,
): TaskFailure | null {
  const ended = job.status === "failed" || job.status === "interrupted";
  if (!failed && !ended) return null;
  // A step says what went wrong; the task around it only that it did.
  const step =
    kind === "full-text"
      ? db
          .prepare(
            // Of papers with a text and papers without: why those have none.
            `SELECT step,reason FROM task_steps WHERE job_id=? AND status IN ('failed','unavailable') AND reason IS NOT NULL
             ORDER BY literature_id IN (SELECT value FROM json_each(?)) DESC,updated_at DESC LIMIT 1`,
          )
          .get(job.job_id, JSON.stringify(papers ? without : []))
      : undefined;
  if (step) return { code: String(step.reason), step: String(step.step) };
  const attempt = db
    .prepare(
      `SELECT a.failure_code AS code FROM execution_targets t JOIN execution_attempts a ON a.target_id=t.target_id
       WHERE t.job_id=? AND t.disposition IN ('failed','interrupted') AND a.failure_code IS NOT NULL
       ORDER BY a.started_at DESC LIMIT 1`,
    )
    .get(job.job_id);
  return {
    code: attempt
      ? String(attempt.code)
      : job.status === "interrupted"
        ? "execution-interrupted"
        : "processing-failed",
    step: null,
  };
}

/** A task's papers where it keeps no target for each: the request names them. */
const NAMED_PAPERS = [
  `${FIRST}.request.seed_literature_ids`,
  `${FIRST}.request.literature_ids`,
] as const;
function taskSubject(
  db: DatabaseSync,
  job: ExecutionJobListItem,
): TaskSummary["subject"] {
  const row = db
    .prepare(
      `SELECT json_extract(j.selector_json,'${FIRST}.request.query') AS query,json_extract(j.selector_json,'$.request.collection_name') AS name,
         COALESCE(${NAMED_PAPERS.map((path) => `json_array_length(j.selector_json,'${path}')`).join(",")}) AS named,
         COALESCE(${NAMED_PAPERS.map((path) => `json_extract(j.selector_json,'${path}[0]')`).join(",")},
           json_extract(j.selector_json,'${FIRST}.request.inputs[0].literature_id')) AS first_named,
         (SELECT count(*) FROM execution_targets t WHERE t.job_id=j.job_id AND t.literature_id IS NOT NULL AND ${visibleTargetSql("t")}) AS papers,
         (SELECT m.title FROM execution_targets t JOIN literature_metadata m ON m.literature_id=t.literature_id
            WHERE t.job_id=j.job_id AND ${visibleTargetSql("t")} ORDER BY t.ordinal LIMIT 1) AS title
       FROM execution_jobs j WHERE j.job_id=?`,
    )
    .get(job.job_id)!;
  const first =
    row.title ??
    (row.first_named === null
      ? null
      : db
          .prepare(
            "SELECT title FROM literature_metadata WHERE literature_id=?",
          )
          .get(row.first_named!)?.title);
  const fill = abstractFillOf(job.selector);
  return {
    papers: fill
      ? fill.total
      : Number(row.papers) || (row.named === null ? null : Number(row.named)),
    first_title: typeof first === "string" ? first : null,
    query: typeof row.query === "string" ? row.query : null,
    name: typeof row.name === "string" ? row.name : null,
  };
}

/** How far the events of each task were gone through for `runStart`. */
const lookedAt = new WeakMap<
  DatabaseSync,
  Map<string, { readonly to: number; readonly at: string | null }>
>();
/**
 * When a task last went on after 继续 or 重试. Only its events say so, among
 * what may be a hundred thousand others; those gone through once are not read
 * again, as the list asks every few seconds.
 */
function runStart(db: DatabaseSync, jobId: string): string | null {
  let seen = lookedAt.get(db);
  if (!seen || seen.size > 500) lookedAt.set(db, (seen = new Map()));
  const known = seen.get(jobId) ?? { to: -1, at: null };
  const row = db
    .prepare(
      `SELECT max(sequence) AS last,max(CASE WHEN kind='task-control-requested'
         AND json_extract(payload_json,'$.action') IN ('resume','retry') THEN created_at END) AS at
       FROM execution_events WHERE job_id=? AND sequence>?`,
    )
    .get(jobId, known.to)!;
  const at = typeof row.at === "string" ? row.at : known.at;
  seen.set(jobId, { to: Number(row.last ?? known.to), at });
  return at;
}

/** `past`: for a list of ended tasks, which does not tell how long they took. */
export function summarizeTask(
  db: DatabaseSync,
  job: ExecutionJobListItem,
  past = false,
): TaskSummary {
  const selected = db
    .prepare(
      `SELECT ${taskKindColumnsSql("j")},o.actor FROM execution_jobs j LEFT JOIN job_origins o ON o.job_id=j.job_id WHERE j.job_id=?`,
    )
    .get(job.job_id) as Row;
  const kind = rowTaskKind(selected),
    ends = tally(db, job.job_id),
    lacking =
      kind === "full-text" && ends.failed
        ? readUnfinished(db, job.job_id, kind, visibleTargetSql("t"))
        : { papers: 0, steps: [], failed: [] };
  return {
    job_id: job.job_id,
    kind,
    status: job.status,
    created_at: job.created_at,
    finished_at: job.finished_at,
    run_started_at: past ? null : runStart(db, job.job_id),
    subject: taskSubject(db, job),
    initiator: taskInitiator(selected.actor as string | null),
    result: taskResult(db, job, kind, ends, lacking),
    failure: taskFailure(db, job, kind, lacking, ends.failed),
  };
}
/** The named jobs in the order they are named; one that is not there is left out. */
export function readJobsById(
  db: DatabaseSync,
  ids: readonly string[],
): ExecutionJobListItem[] {
  const jobs = new Map(
    readJobRows(
      db,
      "job_id IN (SELECT value FROM json_each(?))",
      "created_at,job_id",
      [JSON.stringify(ids), ids.length],
    ).map((job) => [job.job_id, job]),
  );
  return ids.flatMap((id) => jobs.get(id) ?? []);
}
