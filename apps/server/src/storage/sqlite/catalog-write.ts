import type { DatabaseSync, StatementSync } from "node:sqlite";

type CommitHook = () => () => void;
const hooks = new WeakMap<DatabaseSync, CommitHook>();
const pending = new WeakMap<DatabaseSync, () => void>();
const statementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Per-connection prepared statement cache; avoids recompiling triggers on hot write paths. */
export function prepared(db: DatabaseSync, sql: string): StatementSync {
  let cache = statementCaches.get(db);
  if (!cache) {
    cache = new Map();
    statementCaches.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

export function registerCatalogWriteHook(db: DatabaseSync, start: CommitHook) {
  hooks.set(db, start);
}

export function beginCatalogWrite(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const start = hooks.get(db);
    if (start) pending.set(db, start());
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function commitCatalogWrite(db: DatabaseSync) {
  const finish = pending.get(db);
  pending.delete(db);
  finish?.();
  db.exec("COMMIT");
}
