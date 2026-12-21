import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { defineCatalogAddition }: typeof import("./catalog-ddl.js") =
  await import(new URL("./catalog-ddl" + suffix, import.meta.url).href);

/**
 * Small-table fast path bounded to one §4.4 backfill batch (1,024 rows).
 * Larger tables leave `backfill_step=0` for `library-state.ts` background
 * `refreshBatch` (max 1,024 keys / 40 ms write budget per admitted batch).
 */
export const LITERATURE_VERSION_LINKS_INLINE_LIMIT = 1_024;

/**
 * Indexed canonical table of suspected-duplicate / possible-alternate-version
 * links between two literatures (`left_id < right_id`), derived automatically
 * from `intake_items.possible_duplicates_json` via SQLite built-in-only triggers
 * (ADR 0065 §6, storage spec 4.4 old-writer rule).
 */
export const LITERATURE_VERSION_LINKS_TABLE_SQL =
  "CREATE TABLE literature_version_links(left_id TEXT NOT NULL,right_id TEXT NOT NULL,similarity REAL NOT NULL CHECK(typeof(similarity) IN ('real','integer') AND similarity>0 AND similarity<=1),source TEXT NOT NULL CHECK(length(trim(source))>0),intake_item_id TEXT,created_at TEXT NOT NULL CHECK(length(trim(created_at))>0),PRIMARY KEY(left_id,right_id),CHECK(left_id<right_id),FOREIGN KEY(left_id) REFERENCES literatures(literature_id) ON DELETE CASCADE ON UPDATE CASCADE,FOREIGN KEY(right_id) REFERENCES literatures(literature_id) ON DELETE CASCADE ON UPDATE CASCADE) STRICT, WITHOUT ROWID";

const LITERATURE_VERSION_LINKS_INDEX_SQL = [
  "CREATE INDEX literature_version_links_right ON literature_version_links(right_id,left_id,similarity)",
  "CREATE INDEX literature_version_links_order ON literature_version_links(similarity DESC,left_id,right_id)",
] as const;

const LINK_CLEANUP_FROM_OLD =
  "DELETE FROM literature_version_links WHERE intake_item_id=old.item_id AND (left_id,right_id) IN (" +
  "SELECT CASE WHEN old.literature_id<json_extract(j.value,'$.literature_id') THEN old.literature_id ELSE json_extract(j.value,'$.literature_id') END," +
  "CASE WHEN old.literature_id<json_extract(j.value,'$.literature_id') THEN json_extract(j.value,'$.literature_id') ELSE old.literature_id END " +
  "FROM json_each(CASE WHEN old.literature_id IS NOT NULL AND old.possible_duplicates_json<>'[]' AND json_valid(old.possible_duplicates_json) AND json_type(old.possible_duplicates_json)='array' THEN old.possible_duplicates_json ELSE '[]' END) j " +
  "WHERE json_type(j.value)='object'" +
  " AND json_type(j.value,'$.literature_id')='text'" +
  " AND length(json_extract(j.value,'$.literature_id'))>0" +
  " AND json_extract(j.value,'$.literature_id')<>old.literature_id)";

const LINK_UPSERT_FROM_NEW =
  "INSERT INTO literature_version_links(left_id,right_id,similarity,source,intake_item_id,created_at) " +
  "SELECT CASE WHEN new.literature_id<json_extract(j.value,'$.literature_id') THEN new.literature_id ELSE json_extract(j.value,'$.literature_id') END," +
  "CASE WHEN new.literature_id<json_extract(j.value,'$.literature_id') THEN json_extract(j.value,'$.literature_id') ELSE new.literature_id END," +
  "CAST(json_extract(j.value,'$.similarity') AS REAL)," +
  "CASE WHEN new.origin='page' THEN 'web-capture' ELSE 'batch-import' END," +
  "new.item_id,new.created_at " +
  "FROM json_each(CASE WHEN new.literature_id IS NOT NULL AND new.possible_duplicates_json<>'[]' AND json_valid(new.possible_duplicates_json) AND json_type(new.possible_duplicates_json)='array' THEN new.possible_duplicates_json ELSE '[]' END) j " +
  "WHERE json_type(j.value)='object'" +
  " AND json_type(j.value,'$.literature_id')='text'" +
  " AND length(json_extract(j.value,'$.literature_id'))>0" +
  " AND json_extract(j.value,'$.literature_id')<>new.literature_id" +
  " AND json_type(j.value,'$.similarity') IN ('real','integer')" +
  " AND CAST(json_extract(j.value,'$.similarity') AS REAL)>0" +
  " AND CAST(json_extract(j.value,'$.similarity') AS REAL)<=1" +
  " AND EXISTS(SELECT 1 FROM literatures WHERE literature_id=new.literature_id)" +
  " AND EXISTS(SELECT 1 FROM literatures WHERE literature_id=json_extract(j.value,'$.literature_id')) " +
  "ON CONFLICT(left_id,right_id) DO UPDATE SET " +
  "similarity=excluded.similarity,source=excluded.source,intake_item_id=excluded.intake_item_id,created_at=excluded.created_at " +
  "WHERE excluded.similarity>literature_version_links.similarity";

const NEW_HAS_LINKS_WHEN =
  "new.literature_id IS NOT NULL AND new.possible_duplicates_json<>'[]' AND json_valid(new.possible_duplicates_json) AND json_type(new.possible_duplicates_json)='array'";
const OLD_HAS_LINKS_WHEN =
  "old.literature_id IS NOT NULL AND old.possible_duplicates_json<>'[]' AND json_valid(old.possible_duplicates_json) AND json_type(old.possible_duplicates_json)='array'";

const LITERATURE_VERSION_LINKS_TRIGGER_SQL = [
  `CREATE TRIGGER literature_version_links_intake_insert AFTER INSERT ON intake_items WHEN ${NEW_HAS_LINKS_WHEN} BEGIN ${LINK_UPSERT_FROM_NEW}; END`,
  `CREATE TRIGGER literature_version_links_intake_update AFTER UPDATE OF literature_id,possible_duplicates_json ON intake_items WHEN (old.literature_id IS NOT NULL AND old.possible_duplicates_json<>'[]') OR (new.literature_id IS NOT NULL AND new.possible_duplicates_json<>'[]') BEGIN ${LINK_CLEANUP_FROM_OLD}; ${LINK_UPSERT_FROM_NEW}; END`,
  `CREATE TRIGGER literature_version_links_intake_delete AFTER DELETE ON intake_items WHEN ${OLD_HAS_LINKS_WHEN} BEGIN ${LINK_CLEANUP_FROM_OLD}; END`,
] as const;

export const LITERATURE_VERSION_LINKS_ADDITION = defineCatalogAddition(
  "literature-version-links",
  [
    LITERATURE_VERSION_LINKS_TABLE_SQL,
    ...LITERATURE_VERSION_LINKS_INDEX_SQL,
    ...LITERATURE_VERSION_LINKS_TRIGGER_SQL,
  ],
  ["literature-version-links"],
);

const BACKFILL_SELECT_SQL =
  "INSERT INTO literature_version_links(left_id,right_id,similarity,source,intake_item_id,created_at) " +
  "SELECT CASE WHEN i.literature_id<json_extract(j.value,'$.literature_id') THEN i.literature_id ELSE json_extract(j.value,'$.literature_id') END," +
  "CASE WHEN i.literature_id<json_extract(j.value,'$.literature_id') THEN json_extract(j.value,'$.literature_id') ELSE i.literature_id END," +
  "CAST(json_extract(j.value,'$.similarity') AS REAL)," +
  "CASE WHEN i.origin='page' THEN 'web-capture' ELSE 'batch-import' END," +
  "i.item_id,i.created_at " +
  "FROM intake_items i " +
  "JOIN json_each(CASE WHEN i.literature_id IS NOT NULL AND i.possible_duplicates_json<>'[]' AND json_valid(i.possible_duplicates_json) AND json_type(i.possible_duplicates_json)='array' THEN i.possible_duplicates_json ELSE '[]' END) j " +
  "WHERE i.literature_id IS NOT NULL" +
  " AND i.possible_duplicates_json<>'[]'" +
  " AND json_type(j.value)='object'" +
  " AND json_type(j.value,'$.literature_id')='text'" +
  " AND length(json_extract(j.value,'$.literature_id'))>0" +
  " AND json_extract(j.value,'$.literature_id')<>i.literature_id" +
  " AND json_type(j.value,'$.similarity') IN ('real','integer')" +
  " AND CAST(json_extract(j.value,'$.similarity') AS REAL)>0" +
  " AND CAST(json_extract(j.value,'$.similarity') AS REAL)<=1" +
  " AND EXISTS(SELECT 1 FROM literatures WHERE literature_id=i.literature_id)" +
  " AND EXISTS(SELECT 1 FROM literatures WHERE literature_id=json_extract(j.value,'$.literature_id'))";

const BACKFILL_CONFLICT_SQL =
  " ON CONFLICT(left_id,right_id) DO UPDATE SET " +
  "similarity=excluded.similarity,source=excluded.source,intake_item_id=excluded.intake_item_id,created_at=excluded.created_at " +
  "WHERE excluded.similarity>literature_version_links.similarity";

const BACKFILL_ALL_SQL = BACKFILL_SELECT_SQL + BACKFILL_CONFLICT_SQL;
const BACKFILL_RANGE_SQL =
  BACKFILL_SELECT_SQL + " AND i.rowid BETWEEN ? AND ?" + BACKFILL_CONFLICT_SQL;

export interface VersionLinksBackfillCursor {
  readonly after_rowid: string | null;
}

/**
 * When `intake_items` has at most `LITERATURE_VERSION_LINKS_INLINE_LIMIT` rows
 * (bounded to one §4.4 backfill batch), backfill atomically inside the DDL
 * transaction and mark the backfill step done. Larger tables leave
 * `backfill_step=0` for background `library-state.ts` `refreshBatch`.
 */
export function backfillLiteratureVersionLinksInlineIfSmall(
  db: DatabaseSync,
  inlineLimit = LITERATURE_VERSION_LINKS_INLINE_LIMIT,
): boolean {
  const probe = db.prepare(
    "SELECT rowid AS position FROM intake_items ORDER BY rowid LIMIT 1 OFFSET ?",
  );
  probe.setReadBigInts(true);
  if (probe.get(inlineLimit)) return false;
  db.prepare(BACKFILL_ALL_SQL).run();
  db.prepare(
    "UPDATE catalog_schema_additions SET backfill_step=?,backfill_cursor_json='null' WHERE name=?",
  ).run(
    LITERATURE_VERSION_LINKS_ADDITION.backfill_steps.length,
    LITERATURE_VERSION_LINKS_ADDITION.name,
  );
  return true;
}

/** Backfill one bounded `intake_items` rowid slice inside the caller's write transaction. */
function backfillLiteratureVersionLinksSlice(
  db: DatabaseSync,
  limit: number,
  rawCursor: unknown,
): { readonly done: boolean; readonly cursor: VersionLinksBackfillCursor } {
  const saved =
    rawCursor && typeof rawCursor === "object"
      ? (rawCursor as Partial<VersionLinksBackfillCursor>)
      : null;
  const previous =
    typeof saved?.after_rowid === "string" ? BigInt(saved.after_rowid) : null;
  const select = db.prepare(
    `SELECT rowid AS position FROM intake_items ${previous === null ? "" : "WHERE rowid>?"} ORDER BY rowid LIMIT ?`,
  );
  select.setReadBigInts(true);
  const page =
    previous === null ? select.all(limit) : select.all(previous, limit);
  const first = page[0]?.position as bigint | undefined;
  const last = page.at(-1)?.position as bigint | undefined;
  if (first !== undefined && last !== undefined) {
    db.prepare(BACKFILL_RANGE_SQL).run(first, last);
  }
  const done = page.length < limit;
  return {
    done,
    cursor: { after_rowid: done || last === undefined ? null : String(last) },
  };
}

export function runVersionLinksBackfillStep(
  db: DatabaseSync,
  cursor: unknown,
  visit: (step: (keys: number) => boolean) => void,
  moreAfter: boolean,
) {
  let state = { done: false, cursor };
  visit((keys) => {
    state = backfillLiteratureVersionLinksSlice(db, keys, state.cursor);
    return !state.done;
  });
  return {
    done: state.done,
    cursor: state.cursor,
    value: { rebuilt: 0, repaired: 0, more: !state.done || moreAfter },
  };
}
