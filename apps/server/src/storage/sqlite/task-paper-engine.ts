import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Attempts } from "./task-paper-sources.js";
import {
  TASK_PAPER_STATES,
  type AcquisitionRouteStage,
  type TaskKind,
  type TaskPaper,
  type TaskPaperPage,
  type TaskPaperProcess,
  type TaskPaperStep,
  type TaskStepNumbers,
} from "@sciretriever/contracts";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  NOT_FOUND_SQL,
  rowTaskKind,
  taskKindColumnsSql,
  visibleTargetSql,
}: typeof import("./task-summary-engine.js") = await import(
  new URL("./task-summary-engine" + suffix, import.meta.url).href
);
const {
  projectTaskUsage,
  readModelUsage,
  readPaperProgress,
  readTaskSteps,
}: typeof import("./task-steps.js") = await import(
  new URL("./task-steps" + suffix, import.meta.url).href
);
const {
  ACTIONS,
  attemptsOf,
  elapsed,
  pdfCause,
  presentSources,
  stepCause,
}: typeof import("./task-paper-sources.js") = await import(
  new URL("./task-paper-sources" + suffix, import.meta.url).href
);
const { unfinishedSteps }: typeof import("./task-unfinished.js") = await import(
  new URL("./task-unfinished" + suffix, import.meta.url).href
);
const { readBrowserSteps }: typeof import("./browser-steps-engine.js") =
  await import(
    new URL("./browser-steps-engine" + suffix, import.meta.url).href
  );

type Row = Record<string, SQLInputValue>;
type Json = Record<string, unknown>;
type Cause = NonNullable<TaskPaperProcess["cause"]>;
const text = (value: unknown) => (typeof value === "string" ? value : null);
const record = (value: unknown): Json =>
  value && typeof value === "object" ? (value as Json) : {};
/** Pages, blocks and points a step left, from what its last run wrote. */
function stepNumbers(outputs: ReadonlyMap<string, Json>, step: string) {
  const output = outputs.get(step),
    of = (key: string) => record(output?.[key]),
    stats = of("stats");
  const pagesOf = (value: unknown) =>
    Array.isArray(value) ? (value as { status?: unknown }[]) : null;
  let values: Partial<Record<keyof TaskStepNumbers, unknown>>;
  switch (step.replace(/^(translate|align)-.+$/u, "$1")) {
    // The parsing itself keeps no count; arranging and proofreading saw its pages.
    case "parse":
      values = {
        pages:
          record(outputs.get("arrange")?.classification).pages ??
          pagesOf(outputs.get("proofread")?.pages)?.length,
      };
      break;
    case "arrange":
      values = {
        pages: of("classification").pages,
        removed_blocks: stats.dropped_count,
      };
      break;
    case "proofread": {
      const pages = pagesOf(output?.pages);
      values = {
        pages: pages?.length,
        accepted_pages: pages?.filter((page) => page.status === "accepted")
          .length,
        corrections: stats.correction_count,
      };
      break;
    }
    case "metadata":
      values = { fields: output?.changed_fields };
      break;
    case "references":
      values = { references: output?.total, linked_references: output?.linked };
      break;
    case "tags": {
      const { items } = of("assignment");
      values = { tags: Array.isArray(items) ? items.length : undefined };
      break;
    }
    case "layers":
      values = {
        sections: of("layers").sections,
        points: of("layers").points,
      };
      break;
    case "translate":
      values = {
        paragraphs: of("translation").units,
        translated_paragraphs: of("translation").translated,
      };
      break;
    case "align":
      values = {
        paragraphs: of("alignment").units,
        aligned_paragraphs: of("alignment").aligned,
      };
      break;
    default:
      values = {};
  }
  const known = Object.entries(values).filter(
    ([, value]) => Number.isSafeInteger(value) && Number(value) >= 0,
  );
  return known.length ? (Object.fromEntries(known) as TaskStepNumbers) : null;
}
/**
 * Where the events of each run of a paper begin and end among the task's. Its
 * steps are told between them, without its target: this way they are found
 * without going through those of thousands of other papers.
 */
function attemptSpans(db: DatabaseSync, job: string, target: string) {
  const spans: { from: number; to: number | null }[] = [];
  for (const { sequence, kind } of db
    .prepare(
      `SELECT sequence,kind FROM execution_events INDEXED BY task_event_target
       WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind GLOB 'attempt-*' ORDER BY sequence`,
    )
    .all(job, target)) {
    const last = spans.at(-1),
      at = Number(sequence);
    if (kind !== "attempt-started") {
      if (last) last.to = at;
    } else {
      // The process of the run before stopped without a word.
      if (last) last.to ??= at;
      spans.push({ from: at, to: null });
    }
  }
  return spans.map(
    ({ from, to }) => [from, to ?? Number.MAX_SAFE_INTEGER] as const,
  );
}
/**
 * The steps this task ran for the paper. `archive_steps` keeps only the latest
 * run of each: its numbers are this task's when a run of this task wrote them.
 */
function archiveSteps(
  db: DatabaseSync,
  job: string,
  target: string,
  literature: string,
): TaskPaperStep[] {
  const spans = attemptSpans(db, job, target);
  const rows = readTaskSteps(db, job, literature, spans);
  if (!rows.length) return [];
  const runs = new Set<unknown>(),
    phases = new Set<string>();
  for (const { payload } of readPaperProgress(db, job, literature, spans)) {
    runs.add(payload.run_id);
    if (payload.page_index === undefined || payload.page_index === null)
      phases.add([payload.asset_id, payload.step, payload.phase].join("\0"));
  }
  const outputs = new Map<string, Map<string, Json>>();
  for (const row of db
    .prepare(
      "SELECT asset_id,step,output_json FROM archive_steps WHERE literature_id=?",
    )
    .all(literature)) {
    const output = JSON.parse(String(row.output_json)) as Json;
    if (!runs.has(output.run_id as string)) continue;
    const asset = String(row.asset_id);
    if (!outputs.has(asset)) outputs.set(asset, new Map());
    outputs.get(asset)!.set(String(row.step), output);
  }
  return rows.map((row) => {
    const asset_id = String(row.asset_id),
      step = String(row.step),
      status = String(row.status),
      intervals = row.intervals as {
        started_at: string;
        ended_at: string | null;
      }[];
    const did = (phase: string) =>
      phases.has([asset_id, step, phase].join("\0"));
    return {
      asset_id: asset_id || null,
      step,
      status,
      reason: text(row.reason),
      reused: status === "done" && did("completed") && !did("started"),
      started_at: intervals[0]?.started_at ?? null,
      finished_at:
        status === "running"
          ? null
          : (intervals.at(-1)?.ended_at ?? String(row.updated_at)),
      elapsed_ms: Number(row.elapsed_ms),
      numbers: stepNumbers(outputs.get(asset_id) ?? new Map(), step),
    };
  });
}
/** A task that keeps no steps: each run of the paper is one, by its attempt. */
function attemptSteps(
  db: DatabaseSync,
  job: string,
  target: string,
  kind: TaskKind,
): TaskPaperStep[] {
  const published =
    kind !== "full-text"
      ? null
      : text(
          db
            .prepare(
              `SELECT created_at FROM execution_events INDEXED BY task_event_target WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='archive-lane1-published' ORDER BY sequence DESC LIMIT 1`,
            )
            .get(job, target)?.created_at,
        );
  return runsOf(db, target).flatMap((run): TaskPaperStep[] => {
    const one = (
      step: string,
      started_at: string,
      finished_at: string | null,
      status: string,
    ): TaskPaperStep => ({
      asset_id: null,
      step,
      status,
      reason: status === "done" ? null : run.failure,
      reused: false,
      started_at,
      finished_at,
      elapsed_ms: elapsed(started_at, finished_at ?? started_at),
      numbers: null,
    });
    const status = run.status === "completed" ? "done" : run.status;
    const step = kind === "full-text" ? "parse" : kind;
    // Text was published before the end: what came after it is the translation.
    return published && published >= run.started_at
      ? [
          one("parse", run.started_at, published, "done"),
          one("translate", published, run.finished_at, status),
        ]
      : [one(step, run.started_at, run.finished_at, status)];
  });
}

function runsOf(db: DatabaseSync, target: string) {
  return db
    .prepare(
      "SELECT status,started_at,finished_at,failure_code FROM execution_attempts WHERE target_id=? ORDER BY started_at,attempt_id",
    )
    .all(target)
    .map((row) => ({
      status: String(row.status),
      started_at: String(row.started_at),
      finished_at: text(row.finished_at),
      failure: text(row.failure_code),
    }));
}

function causeOf(
  db: DatabaseSync,
  row: Row,
  kind: TaskKind,
  attempts: Attempts,
): Cause | null {
  if (row.rank !== 0) return null;
  const job = String(row.job_id),
    failure = runsOf(db, String(row.target_id)).at(-1)?.failure ?? null;
  let cause: Pick<Cause, "code" | "detail"> &
    Partial<Pick<Cause, "step" | "source">>;
  if (kind === "acquire-pdf" && row.disposition !== "interrupted") {
    const last = attempts.at(-1)?.run;
    cause = pdfCause(
      attempts.filter(({ run }) => run === last).map(({ attempt }) => attempt),
      failure,
    );
  } else {
    const step =
      row.literature_id === null
        ? undefined
        : db
            .prepare(
              "SELECT step,reason FROM task_steps WHERE job_id=? AND literature_id=? AND status IN ('failed','unavailable') AND reason IS NOT NULL ORDER BY updated_at LIMIT 1",
            )
            .get(job, row.literature_id!);
    cause = stepCause(
      text(step?.step),
      text(step?.reason) ??
        failure ??
        (row.disposition === "interrupted" ? "execution-interrupted" : null),
    );
  }
  const doi =
    cause.code === "doi-unknown"
      ? text(
          db
            .prepare(
              "SELECT value FROM literature_metadata_identifiers WHERE literature_id=? AND namespace='doi' ORDER BY ordinal LIMIT 1",
            )
            .get(row.literature_id!)?.value,
        )
      : null;
  return {
    code: cause.code,
    detail: cause.detail,
    step: cause.step ?? null,
    source: cause.source ?? null,
    doi,
    actions: ACTIONS[cause.code].map((action) =>
      action === "retry" && kind === "full-text" ? "redo" : action,
    ),
  };
}

/** 0 without success, 1 at work, 2 done, 3 waiting: the order of the page. */
const RANK = `CASE WHEN t.disposition IN ('failed','interrupted') THEN 0 WHEN t.disposition='skipped' THEN CASE WHEN ${NOT_FOUND_SQL} THEN 0 ELSE 2 END
    WHEN t.disposition='completed' THEN 2 WHEN t.stage='queued' THEN 3 ELSE 1 END`;
const targetSql = `SELECT t.job_id,t.target_id,t.ordinal,t.disposition,
      COALESCE(t.literature_id,json_extract(j.selector_json,'$.request.operations['||t.ordinal||'].request.literature_id'),
        CASE WHEN json_array_length(j.selector_json,'$.request.operations['||t.ordinal||'].request.inputs')=1 THEN json_extract(j.selector_json,'$.request.operations['||t.ordinal||'].request.inputs[0].literature_id') END) AS literature_id,
      ${RANK} AS rank
    FROM execution_targets t JOIN execution_jobs j ON j.job_id=t.job_id WHERE t.job_id=? AND ${visibleTargetSql("t")}`;

function presentPaper(
  db: DatabaseSync,
  row: Row,
  kind: TaskKind,
  now: string,
  cause: Cause | null,
): TaskPaper {
  const target_id = String(row.target_id),
    runs = runsOf(db, target_id),
    state = TASK_PAPER_STATES[Number(row.rank)]!;
  // Only a PDF task has them; a discovery may have a million other events.
  const got =
    kind !== "acquire-pdf"
      ? undefined
      : db
          .prepare(
            `SELECT json_extract(payload_json,'$.result.source') AS source,json_extract(payload_json,'$.result.stage') AS stage
       FROM execution_events INDEXED BY task_event_target WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='pdf-source-result' ORDER BY sequence DESC LIMIT 1`,
          )
          .get(row.job_id!, target_id);
  return {
    target_id,
    literature_id: text(row.literature_id),
    title:
      row.literature_id === null
        ? null
        : text(
            db
              .prepare(
                "SELECT title FROM literature_metadata WHERE literature_id=?",
              )
              .get(row.literature_id!)?.title,
          ),
    state,
    skipped: state === "done" && row.disposition === "skipped",
    via: got?.source
      ? {
          source: String(got.source),
          stage: got.stage as AcquisitionRouteStage,
        }
      : null,
    cause: cause?.code ?? null,
    unfinished:
      row.rank === 0
        ? unfinishedSteps(db, kind, {
            job_id: row.job_id!,
            target_id,
            literature_id: row.literature_id!,
          })
        : null,
    started_at: runs[0]?.started_at ?? null,
    finished_at:
      state === "running" ? null : (runs.at(-1)?.finished_at ?? null),
    elapsed_ms: runs.reduce(
      (sum, run) =>
        sum +
        elapsed(
          run.started_at,
          run.finished_at ?? (state === "running" ? now : run.started_at),
        ),
      0,
    ),
  };
}
function jobKind(db: DatabaseSync, job: string): TaskKind | null {
  const row = db
    .prepare(
      `SELECT ${taskKindColumnsSql("j")} FROM execution_jobs j WHERE j.job_id=?`,
    )
    .get(job) as Row | undefined;
  return row ? rowTaskKind(row) : null;
}

export interface TaskPapersRequest {
  readonly job_id: string;
  readonly limit: number;
  readonly after: { readonly rank: number; readonly ordinal: number } | null;
  readonly unsuccessful: boolean;
  /** Only the papers whose PDF this source gave. */
  readonly via?: string | null;
  readonly now: string;
}
/** The source a paper of a PDF task was obtained from: of its last result. */
const VIA_SQL = `(SELECT json_extract(e.payload_json,'$.result.source') FROM execution_events e INDEXED BY task_event_target
    WHERE e.job_id=p.job_id AND json_extract(e.payload_json,'$.target_id')=+p.target_id AND e.kind='pdf-source-result' ORDER BY e.sequence DESC LIMIT 1)`;
/** How long the papers took that are over; those with nothing to do are left out. */
function papersElapsed(db: DatabaseSync, job: string) {
  const row = db
    .prepare(
      `SELECT count(*) AS n,avg(ms) AS average,max(ms) AS longest FROM (
         SELECT sum(max(0,(julianday(a.finished_at)-julianday(a.started_at))*86400000)) AS ms
         FROM execution_targets t JOIN execution_attempts a ON a.target_id=t.target_id
         WHERE t.job_id=? AND ${visibleTargetSql("t")} AND a.finished_at IS NOT NULL
           AND (t.disposition='completed' OR ${RANK}=0) GROUP BY t.target_id)`,
    )
    .get(job)!;
  return Number(row.n) > 1
    ? {
        average_ms: Math.round(Number(row.average)),
        longest_ms: Math.round(Number(row.longest)),
      }
    : null;
}
/** A task's papers, those without success first; null for a task that is not there. */
export function readTaskPapers(
  db: DatabaseSync,
  request: TaskPapersRequest,
):
  | (Omit<TaskPaperPage, "next_cursor"> & {
      readonly after: TaskPapersRequest["after"];
    })
  | null {
  const { job_id, limit, after } = request;
  const kind = jobKind(db, job_id);
  if (!kind) return null;
  const ranked = db
    .prepare(
      `SELECT rank,count(*) AS n FROM (SELECT ${RANK} AS rank FROM execution_targets t WHERE t.job_id=? AND ${visibleTargetSql("t")}) GROUP BY rank`,
    )
    .all(job_id);
  const rows = db
    .prepare(
      `SELECT * FROM (${targetSql}) p WHERE ${request.unsuccessful ? "rank=0 AND " : ""}(rank,ordinal)>(?,?) ${request.via ? `AND ${VIA_SQL}=?` : ""} ORDER BY rank,ordinal LIMIT ?`,
    )
    .all(
      job_id,
      after?.rank ?? -1,
      after?.ordinal ?? -1,
      ...(request.via ? [request.via] : []),
      limit + 1,
    ) as Row[];
  const last = rows[limit - 1];
  return {
    items: rows
      .slice(0, limit)
      .map((row) =>
        presentPaper(
          db,
          row,
          kind,
          request.now,
          row.rank === 0
            ? causeOf(
                db,
                row,
                kind,
                kind === "acquire-pdf"
                  ? attemptsOf(db, job_id, String(row.target_id))
                  : [],
              )
            : null,
        ),
      ),
    total: ranked.reduce((sum, row) => sum + Number(row.n), 0),
    unsuccessful: Number(ranked.find((row) => row.rank === 0)?.n ?? 0),
    elapsed: after ? null : papersElapsed(db, job_id),
    after:
      rows.length > limit && last
        ? { rank: Number(last.rank), ordinal: Number(last.ordinal) }
        : null,
  };
}
/** The steps of the browser come as they are kept: entry/task-page.ts presents them. */
type TaskPaperRead = Omit<TaskPaperProcess, "browser"> & {
  readonly browser: ReturnType<typeof readBrowserSteps>;
};
/** All that was done for one paper; null when the task or the paper is not there. */
export function readTaskPaper(
  db: DatabaseSync,
  request: {
    readonly job_id: string;
    readonly target_id: string;
    readonly now: string;
  },
): TaskPaperRead | null {
  const { job_id, target_id, now } = request;
  const kind = jobKind(db, job_id);
  const row = db
    .prepare(`SELECT * FROM (${targetSql}) WHERE target_id=?`)
    .get(job_id, target_id) as Row | undefined;
  if (!kind || !row) return null;
  const attempts =
      kind === "acquire-pdf" ? attemptsOf(db, job_id, target_id) : [],
    literature_id = text(row.literature_id),
    cause = causeOf(db, row, kind, attempts);
  const archived =
    literature_id && kind !== "acquire-pdf"
      ? archiveSteps(db, job_id, target_id, literature_id)
      : [];
  return {
    job_id,
    paper: presentPaper(db, row, kind, now, cause),
    cause,
    ...presentSources(attempts),
    browser: readBrowserSteps(db, {
      job_id,
      literature_id,
      used_until:
        attempts
          .filter(
            ({ attempt }) => attempt.stage === "browser" && attempt.requested,
          )
          .at(-1)?.attempt.finished_at ?? null,
      now,
    }),
    steps:
      archived.length || kind === "acquire-pdf"
        ? archived
        : attemptSteps(db, job_id, target_id, kind),
    usage: projectTaskUsage(readModelUsage(db, job_id, literature_id ?? "")),
  };
}
