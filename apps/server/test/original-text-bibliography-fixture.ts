import type { DatabaseSync } from "node:sqlite";
import {
  CATALOG_BASE_SCHEMA,
  ORIGINAL_TEXT_BIBLIOGRAPHY_ADDITION,
} from "../src/storage/sqlite/schema.js";

function restoreTable(db: DatabaseSync, table: string) {
  const baseSql = CATALOG_BASE_SCHEMA.find((sql) =>
    sql.startsWith(`CREATE TABLE ${table}(`),
  )!;
  const dependents = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all(table) as { type: string; name: string; sql: string }[];
  for (const object of dependents)
    db.exec(`DROP ${object.type.toUpperCase()} ${object.name}`);
  db.exec(`CREATE TEMP TABLE restore_tmp AS SELECT * FROM main.${table}`);
  db.exec(`DROP TABLE main.${table}`);
  db.exec(baseSql);
  db.exec(`INSERT INTO main.${table} SELECT * FROM temp.restore_tmp`);
  db.exec("DROP TABLE temp.restore_tmp");
  for (const object of dependents) db.exec(object.sql);
}

/**
 * Turn a current catalog back into the layout before the
 * `original-text-bibliography` addition: restore the pre-addition CHECK
 * constraints on `provenances` and `literature_metadata_field_states` and
 * remove the addition registration.
 */
export function withoutOriginalTextBibliography(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      restoreTable(db, "provenances");
      restoreTable(db, "literature_metadata_field_states");
      db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
        ORIGINAL_TEXT_BIBLIOGRAPHY_ADDITION.name,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}
