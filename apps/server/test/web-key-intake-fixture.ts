import type { DatabaseSync } from "node:sqlite";
import {
  CATALOG_BASE_SCHEMA,
  INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION,
  JOB_SOURCE_STATISTICS_ADDITION,
  LIBRARY_ADDED_AT_ORDER_ADDITION,
  LIBRARY_COUNT_COLUMNS,
  LIBRARY_MATERIAL_LEVELS_ADDITION,
  MATERIAL_LEVEL_GATING_ADDITION,
  PROCESSOR_PROJECTION_DIRTY_ADDITION,
  LIBRARY_SCALE_ADDITION,
  LIBRARY_TRASH_ADDITION,
  LITERATURE_ATTACHMENTS_ADDITION,
  LITERATURE_VERSION_LINKS_ADDITION,
  PDF_TEXT_ADDITION,
  RETRIEVAL_DOCUMENT_FTS_ADDITION,
  WEB_KEY_INTAKE_ADDITION,
} from "../src/storage/sqlite/schema.js";
import { manifestObject } from "../src/storage/sqlite/catalog-ddl.js";

function baseTable(name: string): string {
  const found = CATALOG_BASE_SCHEMA.find((sql) =>
    sql.startsWith(`CREATE TABLE ${name}(`),
  );
  if (!found) throw new Error(`missing base table ${name}`);
  return found;
}

function restoreTable(
  db: DatabaseSync,
  table: string,
  sql: string,
  columns?: readonly string[],
) {
  const dependents = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all(table) as { type: string; name: string; sql: string }[];
  for (const object of dependents)
    db.exec(`DROP ${object.type.toUpperCase()} ${object.name}`);
  const selectCols = columns ? columns.join(",") : "*";
  db.exec(
    `CREATE TEMP TABLE rollback_table AS SELECT ${selectCols} FROM main.${table}`,
  );
  db.exec(`DROP TABLE main.${table}`);
  db.exec(sql);
  db.exec(`INSERT INTO main.${table} SELECT * FROM temp.rollback_table`);
  db.exec("DROP TABLE temp.rollback_table");
  for (const object of dependents) db.exec(object.sql);
}

/**
 * Turn a current catalog back into the layout before the `web-key-intake`
 * addition: drop later intake additions, restore the three rebuilt intake
 * tables and `import_sessions` to their base schema 19 DDL, and remove the
 * addition registrations.
 */
export function withoutWebKeyIntake(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
  try {
    for (const { type, name } of PDF_TEXT_ADDITION.statements
      .map(manifestObject)
      .reverse())
      db.exec(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
    db.exec("DROP TRIGGER IF EXISTS retrieval_document_fts_insert");
    db.exec("DROP TRIGGER IF EXISTS retrieval_document_fts_delete");
    db.exec("DROP TRIGGER IF EXISTS retrieval_document_fts_demote");
    db.exec("DROP TRIGGER IF EXISTS retrieval_document_fts_move");
    db.exec("DROP TABLE IF EXISTS retrieval_document_fts_pending");
    db.exec("DROP TABLE IF EXISTS retrieval_document_fts");
    for (const row of db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'literature_version_links_*'",
      )
      .all() as { name: string }[])
      db.exec(`DROP TRIGGER ${row.name}`);
    db.exec("DROP TABLE IF EXISTS literature_version_links");
    restoreTable(db, "processor_results", baseTable("processor_results"), [
      "result_id",
      "comparison_sha256",
      "processor_id",
      "processor_version",
      "complete",
      "producer",
      "content_reference",
      "content_sha256",
      "content_size",
      "content_media_type",
      "created_at",
    ]);
    restoreTable(db, "snapshots", baseTable("snapshots"), [
      "snapshot_id",
      "created_at",
      "definition_json",
      "content_sha256",
      "member_count",
      "excluded_count",
    ]);
    restoreTable(db, "archive_runs", baseTable("archive_runs"), [
      "literature_id",
      "asset_id",
      "mode",
      "run_id",
      "job_id",
      "state",
      "started_at",
      "finished_at",
    ]);
    db.exec("DROP INDEX IF EXISTS library_literature_states_material");
    for (const table of [
      "document_defaults",
      "intake_withdrawn_objects",
      "literature_assets",
    ])
      for (const ev of ["insert", "update", "delete"])
        db.exec(`DROP TRIGGER IF EXISTS stored_state_${table}_${ev}`);
    const scaleTable = (name: string) =>
      LIBRARY_SCALE_ADDITION.manifest.find((sql) =>
        sql.startsWith(`CREATE TABLE ${name}(`),
      )!;
    restoreTable(
      db,
      "library_literature_states",
      scaleTable("library_literature_states"),
      ["literature_id", "status", "missing_step", "generation", "intake_at"],
    );
    restoreTable(
      db,
      "library_count_contributions",
      scaleTable("library_count_contributions"),
      ["meta_literature_id", "scope", ...LIBRARY_COUNT_COLUMNS],
    );
    restoreTable(
      db,
      "library_count_totals",
      scaleTable("library_count_totals"),
      ["scope", ...LIBRARY_COUNT_COLUMNS],
    );
    db.exec("DROP TABLE IF EXISTS literature_notes");
    db.exec("DROP TABLE IF EXISTS literature_links");
    db.exec("DROP TABLE IF EXISTS literature_attachments");
    db.exec("DROP TABLE IF EXISTS job_source_statistics");
    for (const row of db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'processor_projection_dirty_*'",
      )
      .all() as { name: string }[])
      db.exec(`DROP TRIGGER ${row.name}`);
    db.exec("DROP TABLE IF EXISTS processor_collection_projection_state");
    db.exec("DROP TABLE IF EXISTS processor_projection_dirty");
    db.exec("DROP INDEX IF EXISTS intake_items_batch_literature");
    for (const row of db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'library_paging_*'",
      )
      .all() as { name: string }[])
      db.exec(`DROP TRIGGER ${row.name}`);
    db.exec("DROP TABLE IF EXISTS library_ordered_members");
    for (const sql of [
      ...LIBRARY_SCALE_ADDITION.manifest,
      ...LIBRARY_TRASH_ADDITION.manifest,
    ]) {
      const obj = manifestObject(sql);
      if (
        obj.name === "library_ordered_members" ||
        obj.name.startsWith("library_ordered_members_") ||
        (obj.type === "trigger" && obj.name.startsWith("library_paging_"))
      )
        db.exec(sql);
    }
    db.exec("DROP INDEX IF EXISTS intake_batches_state_order");
    db.exec("DROP INDEX IF EXISTS import_record_results_pending_decision");
    restoreTable(db, "import_files", baseTable("import_files"), [
      "file_id",
      "batch_id",
      "item_id",
      "external_id",
      "record_external_id",
      "literature_id",
      "file_name",
      "size_bytes",
      "expected_sha256",
      "action",
      "status",
      "sha256",
      "reason",
      "source_url",
    ]);
    restoreTable(db, "import_sessions", baseTable("import_sessions"), [
      "batch_id",
      "library_key",
      "library_json",
      "format",
      "scope",
      "file_name",
      "import_user_tags",
      "active",
      "phase",
      "storage_failures",
      "created_at",
      "updated_at",
      "last_file_at",
      "metadata_complete",
      "record_count",
      "summary_json",
    ]);
    for (const table of [
      "intake_batches",
      "intake_open_batches",
      "intake_page_requests",
    ])
      restoreTable(db, table, baseTable(table));
    db.prepare(
      "DELETE FROM catalog_schema_additions WHERE name IN (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      WEB_KEY_INTAKE_ADDITION.name,
      INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
      LITERATURE_ATTACHMENTS_ADDITION.name,
      JOB_SOURCE_STATISTICS_ADDITION.name,
      LIBRARY_ADDED_AT_ORDER_ADDITION.name,
      PROCESSOR_PROJECTION_DIRTY_ADDITION.name,
      LIBRARY_MATERIAL_LEVELS_ADDITION.name,
      MATERIAL_LEVEL_GATING_ADDITION.name,
      LITERATURE_VERSION_LINKS_ADDITION.name,
      RETRIEVAL_DOCUMENT_FTS_ADDITION.name,
      PDF_TEXT_ADDITION.name,
    );
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}
