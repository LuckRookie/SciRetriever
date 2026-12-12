import type { DatabaseSync } from "node:sqlite";

/** Direct single-paper reads by ID and the `deleted: true` view exclude only
 * intake-withdrawn papers; papers in recently deleted (`library_trash`) stay
 * readable by ID. */
export function readableLiteratureSql(expression: string): string {
  return (
    "NOT EXISTS(SELECT 1 FROM intake_withdrawn_objects withdrawn WHERE withdrawn.object_kind='literature' AND withdrawn.object_id=" +
    expression +
    ")"
  );
}
/** Only static expressions from adapters belong here, never request SQL. A
 * paper is hidden from list/count/search/task reads while withdrawn with its
 * intake batch or while in recently deleted (`library_trash`). The trash column
 * is renamed in a subquery so that an unqualified `literature_id` still names
 * the caller's row; SQLite flattens it into a primary-key search. */
export function visibleLiteratureSql(expression: string): string {
  return (
    "(" +
    readableLiteratureSql(expression) +
    " AND NOT EXISTS(SELECT 1 FROM (SELECT literature_id AS trashed_id FROM library_trash) WHERE trashed_id=" +
    expression +
    "))"
  );
}
export function visibleObjectSql(
  kind: "folder" | "folder-member" | "mark" | "literature-asset",
  expression: string,
): string {
  return (
    "NOT EXISTS(SELECT 1 FROM intake_withdrawn_objects withdrawn WHERE withdrawn.object_kind='" +
    kind +
    "' AND withdrawn.object_id=" +
    expression +
    ")"
  );
}
/** Withdrawn or deleted: hidden from lists, counts, search, tasks and writes. Identity matching ignores this. */
export function literatureWithdrawn(db: DatabaseSync, id: string): boolean {
  return !!db
    .prepare(
      "SELECT 1 FROM intake_withdrawn_objects WHERE object_kind='literature' AND object_id=? UNION ALL SELECT 1 FROM library_trash WHERE literature_id=?",
    )
    .get(id, id);
}
/** Only the intake withdrawal itself: its marks and search rows, not deletion. */
export function intakeWithdrawnLiterature(
  db: DatabaseSync,
  id: string,
): boolean {
  return !!db
    .prepare(
      "SELECT 1 FROM intake_withdrawn_objects WHERE object_kind='literature' AND object_id=?",
    )
    .get(id);
}
/** Absent on direct single-paper reads by ID: intake-withdrawn only, not `library_trash`. */
export function literatureAbsentById(db: DatabaseSync, id: string): boolean {
  return intakeWithdrawnLiterature(db, id);
}
/** Deletion timestamp (UTC) if the paper is currently in `library_trash`; null otherwise. */
export function literatureDeletedAt(
  db: DatabaseSync,
  id: string,
): string | null {
  const row = db
    .prepare("SELECT deleted_at FROM library_trash WHERE literature_id=?")
    .get(id) as { deleted_at?: unknown } | undefined;
  return typeof row?.deleted_at === "string" ? row.deleted_at : null;
}
/** Read projection only: the identity owner retains its original representative. */
export function visibleMetaLiterature(db: DatabaseSync, id: string) {
  return (
    db
      .prepare(
        "SELECT m.meta_literature_id,l.literature_id AS representative_literature_id FROM meta_literatures m JOIN literatures l USING(meta_literature_id) WHERE m.meta_literature_id=? AND " +
          visibleLiteratureSql("l.literature_id") +
          " ORDER BY (l.literature_id=m.representative_literature_id) DESC,CASE l.version_role WHEN 'published' THEN 0 WHEN 'accepted-manuscript' THEN 1 WHEN 'preprint' THEN 2 ELSE 3 END,l.literature_id LIMIT 1",
      )
      .get(id) ?? null
  );
}
/** Direct single-paper detail projection: prefers a visible version, falling
 * back to a trashed version when every version of the paper is in `library_trash`. */
export function readableMetaLiterature(db: DatabaseSync, id: string) {
  return (
    visibleMetaLiterature(db, id) ??
    db
      .prepare(
        "SELECT m.meta_literature_id,l.literature_id AS representative_literature_id FROM meta_literatures m JOIN literatures l USING(meta_literature_id) WHERE m.meta_literature_id=? AND " +
          readableLiteratureSql("l.literature_id") +
          " ORDER BY (l.literature_id=m.representative_literature_id) DESC,CASE l.version_role WHEN 'published' THEN 0 WHEN 'accepted-manuscript' THEN 1 WHEN 'preprint' THEN 2 ELSE 3 END,l.literature_id LIMIT 1",
      )
      .get(id) ??
    null
  );
}

export function visibleCitationSql(
  alias = "citation_discovery_causes",
): string {
  return (
    visibleLiteratureSql(alias + ".source_literature_id") +
    " AND " +
    visibleLiteratureSql(alias + ".target_literature_id")
  );
}
