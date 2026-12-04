import type { DatabaseSync } from "node:sqlite";
import {
  CATALOG_BASE_SCHEMA,
  WEB_KEY_INTAKE_ADDITION,
} from "../src/storage/sqlite/schema.js";

function baseTable(name: string): string {
  const found = CATALOG_BASE_SCHEMA.find((sql) =>
    sql.startsWith(`CREATE TABLE ${name}(`),
  );
  if (!found) throw new Error(`missing base table ${name}`);
  return found;
}

function restoreTable(db: DatabaseSync, table: string, sql: string) {
  const dependents = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all(table) as { type: string; name: string; sql: string }[];
  for (const object of dependents)
    db.exec(`DROP ${object.type.toUpperCase()} ${object.name}`);
  db.exec(`CREATE TEMP TABLE rollback_table AS SELECT * FROM main.${table}`);
  db.exec(`DROP TABLE main.${table}`);
  db.exec(sql);
  db.exec(`INSERT INTO main.${table} SELECT * FROM temp.rollback_table`);
  db.exec("DROP TABLE temp.rollback_table");
  for (const object of dependents) db.exec(object.sql);
}

/**
 * Turn a current catalog back into the layout before the `web-key-intake`
 * addition: restore the three rebuilt intake tables to their base schema 19
 * DDL and remove the addition registration.
 */
export function withoutWebKeyIntake(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
  try {
    for (const table of [
      "intake_batches",
      "intake_open_batches",
      "intake_page_requests",
    ])
      restoreTable(db, table, baseTable(table));
    db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
      WEB_KEY_INTAKE_ADDITION.name,
    );
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}
