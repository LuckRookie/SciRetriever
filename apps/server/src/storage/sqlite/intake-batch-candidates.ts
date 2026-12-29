import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { IntakeBatch, IntakeBatchState } from "@sciretriever/contracts";

/** The batches' kinds as a condition of their row; none for every kind. */
export const kindCondition = (kinds: readonly string[]) =>
  kinds.length ? [`kind IN (${kinds.map(() => "?").join(",")})`] : [];
/** The newest batches in any of the states, one bounded index branch each. */
export function queryStateCandidates(
  db: DatabaseSync,
  states: readonly IntakeBatchState[],
  initiatedBy: string | null,
  kinds: readonly IntakeBatch["kind"][],
  after: { readonly at: string; readonly id: string } | null,
  limit: number,
  includeProjectionColumns: boolean,
) {
  const columns = includeProjectionColumns
    ? "batch_id,created_at,state,owner_pid,CASE WHEN kind='import' THEN EXISTS(SELECT 1 FROM import_sessions s WHERE s.batch_id=intake_batches.batch_id) ELSE 0 END AS has_import_session"
    : "batch_id,created_at";
  const outerColumns = includeProjectionColumns
    ? "batch_id,created_at,state,owner_pid,has_import_session"
    : "batch_id,created_at";
  const branches: { sql: string; args: SQLInputValue[] }[] = [];
  for (const state of states) {
    const conditions = [
      "state=?",
      ...(initiatedBy === null ? [] : ["initiated_by=?"]),
      ...kindCondition(kinds),
      ...(after ? ["(created_at,batch_id)<(?,?)"] : []),
    ];
    branches.push({
      sql: `SELECT ${columns} FROM intake_batches INDEXED BY intake_batches_state_order WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC,batch_id DESC LIMIT ?`,
      args: [
        state,
        ...(initiatedBy === null ? [] : [initiatedBy]),
        ...kinds,
        ...(after ? [after.at, after.id] : []),
        limit,
      ],
    });
  }
  if (branches.length === 1) {
    return db.prepare(branches[0]!.sql).all(...branches[0]!.args);
  }
  const sql = `${branches.map((branch) => `SELECT ${outerColumns} FROM (${branch.sql})`).join(" UNION ALL ")} ORDER BY created_at DESC,batch_id DESC LIMIT ?`;
  const args: SQLInputValue[] = [
    ...branches.flatMap((branch) => branch.args),
    limit,
  ];
  return db.prepare(sql).all(...args);
}
