import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  ARCHIVE_STEPS,
  parseTaskTranslation,
  type TaskKind,
} from "@sciretriever/contracts";

/**
 * This task gave the paper's text out, whatever came after. The `+` keeps the
 * index to the events of the paper (see `NOT_FOUND_SQL`).
 */
export const publishedSql = (target: string) =>
  `EXISTS(SELECT 1 FROM execution_events e INDEXED BY task_event_target WHERE e.job_id=${target}.job_id
     AND json_extract(e.payload_json,'$.target_id')=+${target}.target_id AND e.kind='archive-lane1-published')`;

const inOrder = (steps: readonly string[]) => {
  const place = (step: string) => {
    const at = ARCHIVE_STEPS.findIndex(
      (one) => step === one || step.startsWith(`${one}-`),
    );
    return at < 0 ? ARCHIVE_STEPS.length : at;
  };
  return [...new Set(steps)].sort((a, b) => place(a) - place(b));
};
/**
 * The steps a paper lacks whose text this task gave out: null for one without
 * a text, which failed; empty where the task kept no step of it.
 */
export function unfinishedSteps(
  db: DatabaseSync,
  kind: TaskKind,
  target: {
    readonly job_id: SQLInputValue;
    readonly target_id: SQLInputValue;
    readonly literature_id: SQLInputValue;
  },
): string[] | null {
  if (kind !== "full-text") return null;
  const job = db
    .prepare(
      `SELECT ${publishedSql("t")} AS published,j.selector_json FROM execution_targets t JOIN execution_jobs j ON j.job_id=t.job_id WHERE t.target_id=?`,
    )
    .get(target.target_id);
  if (!job?.published) return null;
  const steps = db
    .prepare(
      `SELECT CASE WHEN EXISTS(SELECT 1 FROM literature_assets la WHERE la.literature_id=s.literature_id AND la.asset_id=s.asset_id AND la.role='supplementary-pdf')
         THEN 'supplementary-pdf' ELSE s.step END AS step
       FROM task_steps s WHERE s.job_id=? AND s.literature_id=? AND s.status IN ('failed','unavailable')`,
    )
    .all(target.job_id, target.literature_id)
    .map((row) => String(row.step));
  if (steps.length) return inOrder(steps);
  // Such a task keeps no steps: after the text there is only the translation.
  return parseTaskTranslation(JSON.parse(String(job.selector_json)))
    ? ["translate"]
    : [];
}
/** Those of a whole task, and the papers that did fail. */
export function readUnfinished(
  db: DatabaseSync,
  jobId: string,
  kind: TaskKind,
  visible: string,
) {
  const rows = db
    .prepare(
      `SELECT t.job_id,t.target_id,
         COALESCE(t.literature_id,json_extract(j.selector_json,'$.request.operations['||t.ordinal||'].request.literature_id')) AS literature_id
       FROM execution_targets t JOIN execution_jobs j ON j.job_id=t.job_id
       WHERE t.job_id=? AND t.disposition IN ('failed','interrupted') AND ${visible}`,
    )
    .all(jobId);
  const steps: string[] = [],
    failed: string[] = [];
  let papers = 0;
  for (const { job_id, target_id, literature_id } of rows) {
    const lacking = unfinishedSteps(db, kind, {
      job_id: job_id!,
      target_id: target_id!,
      literature_id: literature_id!,
    });
    if (lacking) {
      papers++;
      steps.push(...lacking);
    } else failed.push(String(literature_id));
  }
  return { papers, steps: inOrder(steps), failed };
}
