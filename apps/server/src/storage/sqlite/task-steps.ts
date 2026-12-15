import type { DatabaseSync } from "node:sqlite";
import {
  archivePageCursor,
  parseDocumentReceipt,
} from "@sciretriever/contracts";
type Row = Record<string, unknown>;
// A running session counts a call when it is sent and its tokens when the
// provider answers; until then it adds nothing, so a call in flight cannot
// make the recorded usage read as unrecorded (page specs “进行中”).
const USAGE_SQL =
  "SELECT COALESCE(sum(calls),0) AS calls,COALESCE(sum(input_tokens),0) AS input_tokens,COALESCE(sum(output_tokens),0) AS output_tokens FROM (SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=? AND (? IS NULL OR literature_id=?) UNION ALL SELECT calls,input_tokens,output_tokens FROM agent_sessions WHERE job_id=? AND status='running' AND (input_tokens>0 OR output_tokens>0) AND (? IS NULL OR COALESCE(literature_id,'')=?))";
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
) => db.prepare(USAGE_SQL).get(id, lit, lit, id, lit, lit) as Row;
/** Step rows keep progress; bound events own parse receipts and incomplete-usage flags. */
export function readTaskSteps(
  db: DatabaseSync,
  id: string,
  lit: string,
): Row[] {
  const rows = db
    .prepare(
      "SELECT job_id,literature_id,asset_id,step,status,reason,calls,input_tokens,output_tokens,elapsed_ms,updated_at FROM task_steps WHERE job_id=? AND literature_id=? ORDER BY updated_at",
    )
    .all(id, lit) as Row[];
  if (!rows.some((r) => r.step === "parse" || Number(r.calls) > 0))
    return rows.map((r) => ({ ...r, usage_complete: true }));
  const parseEv = new Map<string, Row>(),
    incomplete = new Set<string>();
  for (const row of db
    .prepare(
      "SELECT payload_json FROM execution_events WHERE job_id=? AND kind='archive-progress' AND json_extract(payload_json,'$.literature_id')=? ORDER BY sequence DESC",
    )
    .all(id, lit)) {
    const p = JSON.parse(String(row.payload_json)) as Row,
      a = String(p.asset_id),
      s = String(p.step),
      u = p.usage as Row | undefined;
    if (s === "parse" && !parseEv.has(a)) parseEv.set(a, p);
    if (
      p.phase !== "started" &&
      (u?.usage_complete === false ||
        u?.input_tokens === null ||
        u?.output_tokens === null)
    )
      incomplete.add(`${a}\0${s}`);
  }
  return rows.map((row) => {
    const k = `${String(row.asset_id)}\0${String(row.step)}`,
      miss =
        Number(row.calls) > 0 &&
        (incomplete.has(k) ||
          (!Number(row.input_tokens) && !Number(row.output_tokens))),
      base = {
        ...row,
        ...(miss ? projectTaskUsage({ calls: row.calls }) : {}),
        usage_complete: !miss,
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
/**
 * The whole task's targets at work (a step running, the target not ended),
 * however the paper list is paged: how many, and the first three in task
 * order with their step, pages so far and the time the step began.
 */
export function readActiveTargets(db: DatabaseSync, job: string) {
  const rows = db
    .prepare(
      "SELECT t.target_id,s.literature_id,s.asset_id,s.step,s.updated_at AS started_at,m.title FROM task_steps s JOIN execution_targets t ON t.job_id=s.job_id AND t.literature_id=s.literature_id LEFT JOIN literature_metadata m ON m.literature_id=s.literature_id WHERE s.job_id=? AND s.status='running' AND t.stage NOT IN ('completed','failed','skipped','interrupted') ORDER BY t.ordinal,s.updated_at",
    )
    .all(job) as Row[];
  const seen = new Set<string>(),
    targets: Row[] = [];
  for (const row of rows)
    if (!seen.has(String(row.target_id))) {
      seen.add(String(row.target_id));
      targets.push(row);
    }
  return {
    count: targets.length,
    items: targets.slice(0, ACTIVE_NAMED).map((t) => ({
      target_id: t.target_id,
      literature_id: t.literature_id,
      title: t.title ?? null,
      step: t.step,
      started_at: t.started_at,
      pages: livePages(
        db,
        job,
        String(t.literature_id),
        String(t.asset_id),
        String(t.step),
      ),
    })),
  };
}
