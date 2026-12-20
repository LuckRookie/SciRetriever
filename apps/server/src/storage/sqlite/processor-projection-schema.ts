import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { defineCatalogAddition }: typeof import("./catalog-ddl.js") =
  await import(new URL("./catalog-ddl" + suffix, import.meta.url).href);

/**
 * Transactional dirty-state tables and built-in-only triggers for processor projections
 * (ADR 0065 §6.5, storage spec 4.4 old-writer rule).
 * Triggers maintain `processor_projection_dirty` automatically on inserts into
 * `processor_results` / `processor_collections` and clear entries on projection upserts
 * into `processor_projection_state` / `processor_collection_projection_state`.
 */
export const PROCESSOR_PROJECTION_DIRTY_TABLE_SQL =
  "CREATE TABLE processor_projection_dirty(result_id TEXT NOT NULL PRIMARY KEY,kind TEXT NOT NULL DEFAULT 'result' CHECK(kind IN ('result','collection','reconcile'))) STRICT";

export const PROCESSOR_COLLECTION_PROJECTION_STATE_TABLE_SQL =
  "CREATE TABLE processor_collection_projection_state(collection_id TEXT NOT NULL PRIMARY KEY,projected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),FOREIGN KEY(collection_id) REFERENCES processor_collections(collection_id) ON DELETE CASCADE) STRICT";

const PROCESSOR_PROJECTION_DIRTY_TRIGGER_SQL = [
  "CREATE TRIGGER processor_projection_dirty_result_insert AFTER INSERT ON processor_results BEGIN INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES(new.result_id,'result'); END",
  "CREATE TRIGGER processor_projection_dirty_result_projected_insert AFTER INSERT ON processor_projection_state BEGIN DELETE FROM processor_projection_dirty WHERE result_id=new.result_id AND kind='result'; END",
  "CREATE TRIGGER processor_projection_dirty_result_projected_update AFTER UPDATE ON processor_projection_state BEGIN DELETE FROM processor_projection_dirty WHERE result_id=new.result_id AND kind='result'; END",
  "CREATE TRIGGER processor_projection_dirty_collection_insert AFTER INSERT ON processor_collections BEGIN INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES(new.collection_id,'collection'); END",
  "CREATE TRIGGER processor_projection_dirty_collection_projected_insert AFTER INSERT ON processor_collection_projection_state BEGIN DELETE FROM processor_projection_dirty WHERE result_id=new.collection_id AND kind='collection'; END",
  "CREATE TRIGGER processor_projection_dirty_collection_projected_update AFTER UPDATE ON processor_collection_projection_state BEGIN DELETE FROM processor_projection_dirty WHERE result_id=new.collection_id AND kind='collection'; END",
] as const;

export const PROCESSOR_PROJECTION_DIRTY_ADDITION = defineCatalogAddition(
  "processor-projection-dirty",
  [
    PROCESSOR_PROJECTION_DIRTY_TABLE_SQL,
    PROCESSOR_COLLECTION_PROJECTION_STATE_TABLE_SQL,
    ...PROCESSOR_PROJECTION_DIRTY_TRIGGER_SQL,
  ],
  [],
);

/**
 * Mark an upgraded catalog with existing processor rows as needing one background or
 * maintenance verification before short reads switch fully to the O(1) dirty-table check.
 */
export function seedProjectionReconcileIfNeeded(db: DatabaseSync): void {
  const hasAny = db
    .prepare(
      "SELECT EXISTS(SELECT 1 FROM processor_results) OR EXISTS(SELECT 1 FROM processor_collections) AS n",
    )
    .get() as { n?: number } | undefined;
  if (Number(hasAny?.n ?? 0)) {
    db.prepare(
      "INSERT OR IGNORE INTO processor_projection_dirty(result_id,kind) VALUES('__reconcile__','reconcile')",
    ).run();
  }
}
