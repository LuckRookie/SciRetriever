import type { DatabaseSync } from "node:sqlite";

/** Only untouched manual tags written by this batch are ignored on withdrawal; a tag without the batch in its reason counts as processing. */
const importedTagChangeSql = (
  tc: string,
  batchIdExpr: string,
  finishedAtExpr: string,
) =>
  `${tc}.revision=1 AND ${tc}.actor='manual' AND ${tc}.before_json IS NULL
  AND ${tc}.reason='Imported user tags (batch:' || ${batchIdExpr} || ')'
  AND (${finishedAtExpr} IS NULL OR julianday(${tc}.created_at)<=julianday(${finishedAtExpr}))`;

/** SQL predicate matching an untouched revision-1 manual tag assignment created by the batch. */
export const batchImportedTagSql = (
  assignmentAlias: string,
  batchIdExpr: string,
  finishedAtExpr: string,
) =>
  `(${assignmentAlias}.revision=1
    AND NOT EXISTS(SELECT 1 FROM json_each(${assignmentAlias}.row_json,'$.items') ti
      WHERE json_extract(ti.value,'$.origin') IS NOT 'manual'
        OR json_extract(ti.value,'$.locked') IS NOT 1
        OR json_extract(ti.value,'$.reason') IS NOT ''
        OR coalesce(json_array_length(json_extract(ti.value,'$.evidence')),0)<>0)
    AND coalesce(json_array_length(json_extract(${assignmentAlias}.row_json,'$.suppressed_tag_ids')),0)=0
    AND EXISTS(SELECT 1 FROM tag_assignment_changes tc
      WHERE tc.literature_id=${assignmentAlias}.literature_id AND ${importedTagChangeSql("tc", batchIdExpr, finishedAtExpr)}))`;

/** Remove untouched batch-imported manual tag assignments for newly withdrawn papers. */
export function removeBatchImportedTags(
  db: DatabaseSync,
  batchId: string,
  finishedAt: string | null,
  literatureIds: readonly string[],
): void {
  if (!literatureIds.length) return;
  const ids = db
    .prepare(
      `WITH b(batch_id,finished_at) AS (SELECT ?,?)
       SELECT a.literature_id FROM literature_tag_assignments a
       WHERE a.literature_id IN (SELECT value FROM json_each(?))
         AND ${batchImportedTagSql("a", "(SELECT batch_id FROM b)", "(SELECT finished_at FROM b)")}`,
    )
    .all(batchId, finishedAt, JSON.stringify(literatureIds))
    .map((row) => String(row.literature_id));
  if (!ids.length) return;
  const payload = JSON.stringify(ids);
  for (const table of ["literature_tag_items", "literature_tag_assignments"])
    db.prepare(
      `DELETE FROM ${table} WHERE literature_id IN (SELECT value FROM json_each(?))`,
    ).run(payload);
}

/** Restore untouched batch-imported manual tags from `tag_assignment_changes` when restoring papers. */
export function restoreBatchImportedTags(
  db: DatabaseSync,
  batchId: string,
  literatureIds: readonly string[],
): void {
  if (!literatureIds.length) return;
  const rows = db
    .prepare(
      `WITH b AS (SELECT batch_id,finished_at FROM intake_batches WHERE batch_id=?)
       SELECT tc.literature_id,tc.after_json FROM tag_assignment_changes tc
       WHERE tc.literature_id IN (SELECT value FROM json_each(?))
         AND ${importedTagChangeSql("tc", "(SELECT batch_id FROM b)", "(SELECT finished_at FROM b)")}
         AND NOT EXISTS(SELECT 1 FROM literature_tag_assignments a WHERE a.literature_id=tc.literature_id)`,
    )
    .all(batchId, JSON.stringify(literatureIds));
  const tagExists = db.prepare("SELECT 1 FROM tags WHERE tag_id=?");
  const insertAssignment = db.prepare(
    "INSERT INTO literature_tag_assignments(literature_id,revision,vocab_version,assignment_sha256,row_json) VALUES(?,?,?,?,?)",
  );
  const insertItem = db.prepare(
    "INSERT INTO literature_tag_items(literature_id,tag_id,rank,locked) VALUES(?,?,?,?)",
  );
  for (const row of rows) {
    const raw = String(row.after_json);
    const p = JSON.parse(raw) as {
      revision: number;
      vocab_version: number;
      assignment_sha256: string;
      suppressed_tag_ids?: unknown[];
      items: {
        tag_id: string;
        rank: number;
        origin: string;
        locked: boolean;
        reason: string;
        evidence: unknown[];
      }[];
    };
    const untouched =
      Array.isArray(p.items) &&
      p.items.length > 0 &&
      !p.suppressed_tag_ids?.length &&
      p.items.every(
        (i) =>
          i.origin === "manual" &&
          i.locked === true &&
          i.reason === "" &&
          Array.isArray(i.evidence) &&
          i.evidence.length === 0 &&
          tagExists.get(i.tag_id),
      );
    if (!untouched) continue;
    insertAssignment.run(
      String(row.literature_id),
      p.revision,
      p.vocab_version,
      p.assignment_sha256,
      raw,
    );
    for (const i of p.items)
      insertItem.run(String(row.literature_id), i.tag_id, i.rank, 1);
  }
}
