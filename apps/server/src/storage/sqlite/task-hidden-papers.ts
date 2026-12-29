import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const { visibleTargetSql }: typeof import("./task-summary-engine.js") =
  await import(
    new URL(
      "./task-summary-engine" +
        (import.meta.url.endsWith(".ts") ? ".ts" : ".js"),
      import.meta.url,
    ).href
  );

/** The papers of a task that no number of it counts: in 最近删除, or withdrawn. */
export interface HiddenPapers {
  /** Which they are: deleting or restoring one writes no event of the task. */
  readonly key: string;
  /** By their target, or by the paper where an old event has no target. */
  readonly names: ReadonlySet<string>;
}
export function hiddenPapers(db: DatabaseSync, job: string): HiddenPapers {
  const names = db
    .prepare(
      `SELECT t.target_id,t.literature_id FROM execution_targets t WHERE t.job_id=? AND NOT ${visibleTargetSql("t")} ORDER BY t.target_id`,
    )
    .all(job)
    .flatMap((row) => [String(row.target_id), String(row.literature_id)]);
  return {
    key: names.length
      ? createHash("sha256").update(JSON.stringify(names)).digest("hex")
      : "",
    names: new Set(names),
  };
}
/** Whether an event is of one of them. */
export function isHidden({ names }: HiddenPapers, payload: unknown): boolean {
  if (!names.size) return false;
  const { target_id, literature_id, result } = payload as Record<
    string,
    unknown
  >;
  return names.has(
    String(
      target_id ??
        literature_id ??
        (result as Record<string, unknown> | undefined)?.literature_id,
    ),
  );
}
