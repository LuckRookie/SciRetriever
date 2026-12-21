import { DatabaseSync } from "node:sqlite";
import { CatalogWriteAdmission } from "../write-admission.js";
import {
  appendedColumns,
  catalogObjects,
  manifestObject,
  objectKey,
  rebuiltTable,
  registerCatalogAddition,
  type CatalogAddition,
} from "./catalog-ddl.js";
import { CatalogLayoutError, readCatalogLayout } from "./catalog-identity.js";
import { catalogConfigFor, CURRENT_CATALOG_CONFIG } from "./catalog-layout.js";
import {
  LIBRARY_MATERIAL_LEVELS_ADDITION_NAME,
  scheduleMaterialLevelsBackfillIfNeeded,
} from "./library-material-levels-schema.js";
import {
  PROCESSOR_PROJECTION_DIRTY_ADDITION,
  seedProjectionReconcileIfNeeded,
} from "./processor-projection-schema.js";
import {
  backfillLiteratureVersionLinksInlineIfSmall,
  LITERATURE_VERSION_LINKS_ADDITION,
} from "./literature-version-links-schema.js";
import {
  backfillRetrievalDocumentFtsInlineIfSmall,
  RETRIEVAL_DOCUMENT_FTS_ADDITION,
} from "./retrieval-document-fts-schema.js";
import { CATALOG_ADDITIONS } from "./schema.js";
import {
  CatalogSchemaError,
  invalidateSchemaCache,
  schemaTargetFile,
  schemaTargetPath,
} from "./schema-path.js";

/** Derived projection objects that a catalog addition is permitted to drop or replace. */
const REPLACEABLE_PROJECTION_OBJECTS: ReadonlySet<string> = new Set([
  "table:library_ordered_members",
  "index:library_ordered_members_order",
  "index:library_ordered_members_literature",
]);

function isReplaceableProjectionObject(key: string): boolean {
  if (REPLACEABLE_PROJECTION_OBJECTS.has(key)) return true;
  return /^trigger:library_paging_[a-z0-9_]+$/u.test(key);
}

function validateNewTrigger(db: DatabaseSync, name: string, sql: string) {
  const event =
    /^CREATE TRIGGER [a-z_][a-z0-9_]*\s+(?:(?:BEFORE|AFTER|INSTEAD OF)\s+)?(INSERT|UPDATE|DELETE)\b/iu
      .exec(sql)?.[1]
      ?.toUpperCase();
  const target = String(
    db
      .prepare(
        "SELECT tbl_name FROM sqlite_schema WHERE type='trigger' AND name=?",
      )
      .get(name)!.tbl_name,
  );
  const quote = (identifier: string) =>
    '"' + identifier.replaceAll('"', '""') + '"';
  let write: string;
  switch (event) {
    case "INSERT":
      write = `INSERT INTO ${quote(target)} DEFAULT VALUES`;
      break;
    case "DELETE":
      write = `DELETE FROM ${quote(target)}`;
      break;
    case "UPDATE": {
      const columns = db
        .prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden=0")
        .all(target);
      write = `UPDATE ${quote(target)} SET ${columns
        .map(({ name }) => {
          const column = quote(String(name));
          return `${column}=${column}`;
        })
        .join(",")}`;
      break;
    }
    default:
      throw new CatalogSchemaError("catalog-addition-invalid-trigger");
  }
  try {
    // Compilation resolves trigger expressions without any application functions
    // registered, as on a connection owned by an older release.
    db.prepare("EXPLAIN " + write);
  } catch (cause) {
    throw new CatalogSchemaError("catalog-addition-invalid-trigger", { cause });
  }
}

/**
 * Recreate one table with a new CREATE statement and every row, keeping its
 * indexes and triggers byte for byte. Triggers are dropped first, so copying
 * the rows back records no change: the content is the same.
 */
function rebuildTable(db: DatabaseSync, table: string, sql: string) {
  const dependents = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all(table) as { type: string; name: string; sql: string }[];
  const count = () =>
    Number(
      (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number })
        .n,
    );
  const before = count();
  for (const object of dependents)
    db.exec(`DROP ${object.type.toUpperCase()} ${object.name}`);
  db.exec(`CREATE TEMP TABLE catalog_rebuild AS SELECT * FROM main.${table}`);
  db.exec(`DROP TABLE main.${table}`);
  const statement = db.prepare(sql);
  if (statement.sourceSQL.trim() !== sql.trim())
    throw new CatalogSchemaError("catalog-addition-not-additive");
  statement.run();
  db.exec(`INSERT INTO main.${table} SELECT * FROM temp.catalog_rebuild`);
  db.exec("DROP TABLE temp.catalog_rebuild");
  for (const object of dependents) db.exec(object.sql);
  if (count() !== before)
    throw new CatalogSchemaError("catalog-addition-not-additive");
}

function dropCatalogObject(db: DatabaseSync, key: string) {
  const [type, name] = key.split(":", 2);
  if (
    !type ||
    !name ||
    !["table", "index", "trigger", "view"].includes(type) ||
    !/^[a-z_][a-z0-9_]*$/u.test(name)
  )
    throw new CatalogSchemaError("catalog-addition-not-additive");
  db.exec(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
}

/** Convert an internal `CatalogLayoutError` at a storage schema boundary. */
export function rethrowCatalogLayoutAsSchemaError(error: unknown): void {
  if (error instanceof CatalogLayoutError) {
    throw new CatalogSchemaError(
      error.reason,
      { cause: error },
      error.addition,
    );
  }
}

function runPostApplyHook(db: DatabaseSync, additionName: string): void {
  if (additionName === PROCESSOR_PROJECTION_DIRTY_ADDITION.name)
    seedProjectionReconcileIfNeeded(db);
  if (additionName === LIBRARY_MATERIAL_LEVELS_ADDITION_NAME)
    scheduleMaterialLevelsBackfillIfNeeded(db);
  if (additionName === LITERATURE_VERSION_LINKS_ADDITION.name)
    backfillLiteratureVersionLinksInlineIfSmall(db);
  if (additionName === RETRIEVAL_DOCUMENT_FTS_ADDITION.name)
    backfillRetrievalDocumentFtsInlineIfSmall(db);
}

/** Applies a built-in addition from the applying release under business admission. */
export async function applyCatalogAddition(
  path: string,
  addition: CatalogAddition,
  signal?: AbortSignal,
) {
  await schemaTargetPath(path);
  if (!(await schemaTargetFile(path)))
    throw new CatalogSchemaError("catalog-not-initialized");
  const writes = new CatalogWriteAdmission(path, { waitMs: 10_000 });
  const waiting = performance.now();
  let started = waiting;
  try {
    const applied = await writes.run(async () => {
      started = performance.now();
      const db = new DatabaseSync(path);
      const hasRebuilds = addition.rebuilds.length > 0;
      try {
        // SQLite ignores PRAGMA foreign_keys changes inside a transaction;
        // rebuilding tables referenced by FKs requires disabling FK enforcement
        // before BEGIN IMMEDIATE and verifying PRAGMA foreign_key_check before COMMIT.
        db.exec(
          `PRAGMA foreign_keys=${hasRebuilds ? "OFF" : "ON"}; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; BEGIN IMMEDIATE`,
        );
        const position = CATALOG_ADDITIONS.findIndex(
          (known) => known.name === addition.name,
        );
        const previous =
          position < 0
            ? CURRENT_CATALOG_CONFIG
            : catalogConfigFor(CATALOG_ADDITIONS.slice(0, position));
        const layout = readCatalogLayout(db, previous);
        if (!layout) throw new CatalogSchemaError("catalog-not-initialized");
        if (layout.additions.some((entry) => entry.name === addition.name))
          throw new CatalogSchemaError("catalog-addition-already-applied");
        const before = catalogObjects(db);
        const replaced = new Map<string, string>();
        const dropped = new Set<string>();
        for (const key of [...addition.drops, ...addition.replaces]) {
          if (!isReplaceableProjectionObject(key))
            throw new CatalogSchemaError("catalog-addition-not-additive");
        }
        for (const key of addition.drops) {
          if (before.has(key)) {
            dropCatalogObject(db, key);
            dropped.add(key);
          }
        }
        for (const sql of addition.statements) {
          const rebuilt = rebuiltTable(addition, sql);
          if (rebuilt) {
            if (!before.has(`table:${rebuilt}`))
              throw new CatalogSchemaError("catalog-addition-not-additive");
            rebuildTable(db, rebuilt, sql);
            replaced.set(`table:${rebuilt}`, sql);
            continue;
          }
          if (
            !/^\s*(?:CREATE\s+(?:(?:UNIQUE\s+)?INDEX|(?:VIRTUAL\s+)?TABLE|TRIGGER|VIEW)\b|ALTER\s+TABLE\s+\S+\s+ADD\s+)/iu.test(
              sql,
            )
          )
            throw new CatalogSchemaError("catalog-addition-not-additive");
          const statementKey = /^\s*CREATE\b/iu.test(sql)
            ? objectKey(manifestObject(sql))
            : null;
          if (statementKey && addition.replaces.includes(statementKey)) {
            if (before.has(statementKey)) dropCatalogObject(db, statementKey);
            replaced.set(statementKey, sql);
          }
          const statement = db.prepare(sql);
          const normalize = (source: string) =>
            source.trim().replace(/;$/u, "");
          if (normalize(statement.sourceSQL) !== normalize(sql))
            throw new CatalogSchemaError("catalog-addition-not-additive");
          statement.run();
        }
        const after = catalogObjects(db);
        for (const [key, old] of before) {
          if (dropped.has(key)) continue;
          const current = after.get(key);
          if (
            !current ||
            (old.sql !== current.sql &&
              replaced.get(key) !== current.sql &&
              !appendedColumns(db, old, current))
          )
            throw new CatalogSchemaError("catalog-addition-not-additive");
        }
        for (const [key, object] of after) {
          if (
            (!before.has(key) || replaced.has(key)) &&
            object.type === "trigger"
          )
            validateNewTrigger(db, object.name, object.sql);
        }
        const appliedAt = new Date().toISOString();
        registerCatalogAddition(db, addition, appliedAt);
        runPostApplyHook(db, addition.name);
        readCatalogLayout(
          db,
          catalogConfigFor([
            ...(position < 0
              ? CATALOG_ADDITIONS
              : CATALOG_ADDITIONS.slice(0, position)),
            addition,
          ]),
        );
        if (hasRebuilds && db.prepare("PRAGMA foreign_key_check").all().length)
          throw new CatalogSchemaError("catalog-addition-not-additive");
        db.exec("COMMIT");
        if (hasRebuilds) db.exec("PRAGMA foreign_keys=ON");
        invalidateSchemaCache(path);
        return {
          name: addition.name,
          ddl_fingerprint: addition.ddl_fingerprint,
          applied_at: appliedAt,
        };
      } catch (error) {
        rethrowCatalogLayoutAsSchemaError(error);
        throw error;
      } finally {
        try {
          if (db.isTransaction) db.exec("ROLLBACK");
          if (hasRebuilds) db.exec("PRAGMA foreign_keys=ON");
        } finally {
          db.close();
        }
      }
    }, signal);
    return {
      ...applied,
      admission_wait_ms: started - waiting,
      ddl_hold_ms: performance.now() - started,
    };
  } finally {
    await writes.close();
  }
}
