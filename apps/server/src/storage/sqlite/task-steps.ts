import type { DatabaseSync } from "node:sqlite";
import {
  ARCHIVE_STEPS,
  archivePageCursor,
  parseDocumentReceipt,
  type TaskRunActiveStep,
  type TaskRunActiveStepPages,
  type TaskRunActiveSummary,
  type TaskRunStepInterval,
} from "@sciretriever/contracts";
type Row = Record<string, unknown>;
// A running session counts a call when it is sent and its tokens when the
// provider answers; until then it adds nothing, so a call in flight cannot
// make the recorded usage read as unrecorded (page specs “进行中”).
const usageSql = (sessions: string, usage: string) =>
  `SELECT COALESCE(sum(calls),0) AS calls,COALESCE(sum(input_tokens),0) AS input_tokens,COALESCE(sum(output_tokens),0) AS output_tokens FROM (
     SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=?${usage}
     UNION ALL SELECT calls,input_tokens,output_tokens FROM agent_sessions ${sessions} AND status='running' AND (input_tokens>0 OR output_tokens>0))`;
const TASK_USAGE_SQL = usageSql("WHERE job_id=?", "");
/** What no paper is named for. */
const UNNAMED_USAGE_SQL = usageSql(
  "WHERE job_id=? AND COALESCE(literature_id,'')=''",
  " AND literature_id=''",
);
/** Through the paper: a task may have thousands of sessions of others. */
const PAPER_USAGE_SQL = usageSql(
  "WHERE +job_id=? AND literature_id=?",
  " AND literature_id=?",
);
export function projectTaskUsage(u: Row | undefined) {
  const calls = Number(u?.calls ?? 0),
    i = Number(u?.input_tokens ?? 0),
    o = Number(u?.output_tokens ?? 0),
    miss = calls > 0 && !i && !o;
  return {
    calls,
    input_tokens: miss ? null : i,
    output_tokens: miss ? null : o,
  };
}
export const readModelUsage = (
  db: DatabaseSync,
  id: string,
  lit: string | null = null,
) =>
  (lit
    ? db.prepare(PAPER_USAGE_SQL).get(id, lit, id, lit)
    : db
        .prepare(lit === null ? TASK_USAGE_SQL : UNNAMED_USAGE_SQL)
        .get(id, id)) as Row;
/** Runs of a paper by their first and last event: its steps are told between. */
export type EventSpans = readonly (readonly [number, number])[];
const WHOLE_TASK: EventSpans = [[0, Number.MAX_SAFE_INTEGER]];
/** What the steps of one paper told, in order. */
export const readPaperProgress = (
  db: DatabaseSync,
  job: string,
  lit: string,
  spans: EventSpans,
) =>
  db
    .prepare(
      `SELECT e.payload_json,e.created_at FROM json_each(?) span CROSS JOIN execution_events e
       WHERE e.job_id=? AND e.sequence BETWEEN json_extract(span.value,'$[0]') AND json_extract(span.value,'$[1]')
         AND e.kind='archive-progress' AND json_extract(e.payload_json,'$.literature_id')=? ORDER BY e.sequence`,
    )
    .all(JSON.stringify(spans), job, lit)
    .map((row) => ({
      at: String(row.created_at),
      payload: JSON.parse(String(row.payload_json)) as Row,
    }));
/** Step rows keep progress; bound events own parse receipts, incomplete-usage flags and real working intervals. */
export function readTaskSteps(
  db: DatabaseSync,
  id: string,
  lit: string,
  spans: EventSpans = WHOLE_TASK,
): Row[] {
  const rows = db
    .prepare(
      "SELECT job_id,literature_id,asset_id,step,status,reason,calls,input_tokens,output_tokens,elapsed_ms,updated_at FROM task_steps WHERE job_id=? AND literature_id=? ORDER BY updated_at",
    )
    .all(id, lit) as Row[];
  if (!rows.length) return [];
  const parseEv = new Map<string, Row>(),
    incomplete = new Set<string>(),
    rawIntervals = new Map<
      string,
      { started_at: string; ended_at: string | null }[]
    >(),
    openAttempts = new Map<
      string,
      { started_at: string; ended_at: string | null }
    >();
  if (lit) {
    for (const { at, payload: p } of readPaperProgress(db, id, lit, spans)) {
      const a = String(p.asset_id),
        s = String(p.step),
        k = `${a}\0${s}`,
        u = p.usage as Row | undefined;
      if (s === "parse") parseEv.set(a, p);
      if (
        p.phase !== "started" &&
        (u?.usage_complete === false ||
          u?.input_tokens === null ||
          u?.output_tokens === null)
      )
        incomplete.add(k);
      // Per-page proofread events carry a numeric page_index and never open/close step intervals.
      if (p.page_index !== null && p.page_index !== undefined) continue;
      const attemptId =
        typeof p.attempt_id === "string" && p.attempt_id ? p.attempt_id : null;
      if (!attemptId) continue;
      const attemptKey = `${k}\0${attemptId}`;
      if (p.phase === "started") {
        if (!openAttempts.has(attemptKey)) {
          const entry = { started_at: at, ended_at: null };
          openAttempts.set(attemptKey, entry);
          const list = rawIntervals.get(k);
          if (list) list.push(entry);
          else rawIntervals.set(k, [entry]);
        }
      } else if (p.phase === "completed" || p.phase === "stopped") {
        const open = openAttempts.get(attemptKey);
        if (open) {
          open.ended_at = at;
          openAttempts.delete(attemptKey);
        }
      }
    }
  }
  return rows.map((row) => {
    const k = `${String(row.asset_id)}\0${String(row.step)}`,
      miss =
        Number(row.calls) > 0 &&
        (incomplete.has(k) ||
          (!Number(row.input_tokens) && !Number(row.output_tokens))),
      raw = rawIntervals.get(k) ?? [],
      lastOpen =
        row.status === "running"
          ? raw.reduce((idx, item, i) => (item.ended_at === null ? i : idx), -1)
          : -1,
      intervals: TaskRunStepInterval[] = raw
        .filter((item, i) => item.ended_at !== null || i === lastOpen)
        .map((item) => ({
          started_at: item.started_at,
          ended_at: item.ended_at,
        })),
      base = {
        ...row,
        ...(miss ? projectTaskUsage({ calls: row.calls }) : {}),
        usage_complete: !miss,
        intervals,
      },
      p = row.step === "parse" ? parseEv.get(String(row.asset_id)) : undefined;
    if (!p || !("receipt" in p)) return base;
    const receipt = parseDocumentReceipt(p.receipt);
    if (receipt.literature_id !== lit || receipt.asset_id !== row.asset_id)
      throw new Error("review-invalid");
    return { ...base, receipt };
  });
}

/**
 * A running proofread's page counts: they live only in this attempt's latest
 * `archive-progress` event until the step ends. The step row keeps the time it
 * began, so page events never restart its clock.
 */
function livePages(
  db: DatabaseSync,
  job: string,
  lit: string,
  asset: string,
  step: string,
): Row | null {
  const row = db
    .prepare(
      "SELECT json_extract(e.payload_json,'$.pages') AS pages FROM execution_events e WHERE e.job_id=? AND e.kind='archive-progress' AND json_extract(e.payload_json,'$.attempt_id')=(SELECT json_extract(output_json,'$.attempt_id') FROM archive_steps WHERE literature_id=? AND asset_id=? AND step=?) AND json_extract(e.payload_json,'$.pages') IS NOT NULL ORDER BY e.sequence DESC LIMIT 1",
    )
    .get(job, lit, asset, step);
  return row?.pages ? (JSON.parse(String(row.pages)) as Row) : null;
}

/** One paper's archive steps for task-run, with a running step's pages so far. */
export function readArchiveRunSteps(
  db: DatabaseSync,
  job: string,
  lit: string,
  steps: readonly Row[],
) {
  return (
    db
      .prepare(
        "SELECT asset_id,step,status,output_json,reason FROM archive_steps WHERE literature_id=? AND json_extract(output_json,'$.schema_version')=2 ORDER BY asset_id,updated_at",
      )
      .all(lit)
      .map(({ output_json, ...s }) => {
        // The row's own status wins over any status inside a step's output; source maps stay in the document.
        const {
          pages,
          source_map: _sourceMap,
          ...output
        } = JSON.parse(String(output_json));
        void _sourceMap;
        return {
          ...output,
          ...s,
          pages: Array.isArray(pages)
            ? {
                ...(pages.some((p) => p.status === "unreviewed")
                  ? {
                      unreviewed: pages.filter((p) => p.status === "unreviewed")
                        .length,
                    }
                  : {}),
                required: pages.filter((p) => p.status !== "not-required")
                  .length,
                accepted: pages.filter((p) => p.status === "accepted").length,
                failed: pages.filter((p) => p.status === "failed").length,
                pending: pages.filter((p) => p.status === "pending").length,
              }
            : null,
          page_status: Array.isArray(pages)
            ? {
                items: pages.slice(0, 200),
                next_cursor:
                  pages.length > 200
                    ? archivePageCursor(String(output.proofread_id), 200)
                    : null,
              }
            : null,
        };
      })
      // Parsing ran as this task's first step (Owner 2026-10-30); it has no archive_steps row.
      .concat(
        steps
          .filter((row) => row.literature_id === lit && row.step === "parse")
          .map((r) => ({
            asset_id: r.asset_id,
            step: r.step,
            status: r.status,
            reason: r.reason,
            elapsed_ms: r.elapsed_ms,
            ...(r.receipt ? { receipt: r.receipt } : {}),
            usage: {
              calls: 0,
              compaction_calls: 0,
              input_tokens: 0,
              output_tokens: 0,
              usage_complete: true,
              elapsed_ms: Number(r.elapsed_ms),
            },
            pages: null,
            page_status: null,
          })),
      )
      .map((s) =>
        s.status === "running" && s.pages === null
          ? {
              ...s,
              pages: livePages(
                db,
                job,
                lit,
                String(s.asset_id),
                String(s.step),
              ),
            }
          : s,
      )
  );
}

/** The targets named at most in the summary's “正在” line. */
const ACTIVE_NAMED = 3;
const ACTIVE_STEP_ORDER: readonly string[] = ["parse", ...ARCHIVE_STEPS];
function activeStepRank(step: string): number {
  const canonical = step.replace(/^(translate|align)-.+$/u, "$1");
  const idx = ACTIVE_STEP_ORDER.indexOf(canonical);
  return idx >= 0 ? idx : ACTIVE_STEP_ORDER.length;
}
/**
 * The whole task's targets at work (a step running, the target not ended),
 * however the paper list is paged: how many, and the first three in task
 * order with all their running steps in step order (plus legacy `step`,
 * `started_at`, `pages` from the first step for compatibility).
 */
export function readActiveTargets(
  db: DatabaseSync,
  job: string,
): TaskRunActiveSummary {
  const rows = db
    .prepare(
      "SELECT t.target_id,s.literature_id,s.asset_id,s.step,s.updated_at AS started_at,m.title FROM task_steps s JOIN execution_targets t ON t.job_id=s.job_id AND t.literature_id=s.literature_id LEFT JOIN literature_metadata m ON m.literature_id=s.literature_id WHERE s.job_id=? AND s.status='running' AND t.stage NOT IN ('completed','failed','skipped','interrupted') ORDER BY t.ordinal,s.updated_at",
    )
    .all(job) as Row[];
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = String(row.target_id);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const ordered = [...groups.values()];
  return {
    count: ordered.length,
    items: ordered.slice(0, ACTIVE_NAMED).map((group) => {
      const sorted = [...group].sort((a, b) => {
        const rankDiff =
          activeStepRank(String(a.step)) - activeStepRank(String(b.step));
        if (rankDiff !== 0) return rankDiff;
        const timeDiff = String(a.started_at).localeCompare(
          String(b.started_at),
        );
        return timeDiff !== 0
          ? timeDiff
          : String(a.step).localeCompare(String(b.step));
      });
      const resolved = sorted.map((r) => ({
        row: r,
        step: String(r.step),
        pages: livePages(
          db,
          job,
          String(r.literature_id),
          String(r.asset_id),
          String(r.step),
        ) as TaskRunActiveStepPages | null,
      }));
      const first = resolved[0]!;
      const steps: TaskRunActiveStep[] = resolved.map(({ step, pages }) =>
        pages ? { step, pages } : { step },
      );
      return {
        target_id: String(first.row.target_id),
        literature_id: String(first.row.literature_id),
        title:
          first.row.title === null || first.row.title === undefined
            ? null
            : String(first.row.title),
        step: first.step,
        started_at: String(first.row.started_at),
        pages: first.pages,
        steps,
      };
    }),
  };
}
