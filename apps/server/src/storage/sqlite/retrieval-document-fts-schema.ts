import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { defineCatalogAddition }: typeof import("./catalog-ddl.js") =
  await import(new URL("./catalog-ddl" + suffix, import.meta.url).href);
const { runCatalogBackfillBatch }: typeof import("./catalog-backfill.js") =
  await import(new URL("./catalog-backfill" + suffix, import.meta.url).href);
const { catalogBackfillPending }: typeof import("./catalog-backfill.js") =
  await import(new URL("./catalog-backfill" + suffix, import.meta.url).href);

/**
 * Small-table inline fast path bounded to one §4.4 backfill batch (1,024 rows).
 * Larger catalogs leave `backfill_step=0` for `library-state.ts` background
 * `refreshBatch` (max 1,024 keys / 40 ms write budget per admitted batch).
 */
export const RETRIEVAL_DOCUMENT_FTS_INLINE_LIMIT = 1_024;

/**
 * Dedicated FTS5 projection for default full-text document passages and their
 * stored translations (`retrieval_entries.kind='document' AND is_default=1`).
 * Keeping document passages separate from the 1M+ metadata rows in `retrieval_fts`
 * prevents high-frequency queries from scanning millions of metadata postings.
 */
export const RETRIEVAL_DOCUMENT_FTS_TABLE_SQL =
  "CREATE VIRTUAL TABLE retrieval_document_fts USING fts5(title,body,tokenize='unicode61')";

/**
 * Pending queue for rows added via `retrieval_entries` (including by older
 * releases unaware of `retrieval_document_fts`).
 * Direct insertion inside `AFTER INSERT ON retrieval_entries` is impossible:
 * `title`/`body` live only in the `retrieval_fts` virtual table, SQLite forbids
 * triggers on virtual tables, and every writer inserts `retrieval_entries`
 * first to obtain `entry_id` before inserting `retrieval_fts`.
 */
export const RETRIEVAL_DOCUMENT_FTS_PENDING_TABLE_SQL =
  "CREATE TABLE retrieval_document_fts_pending(generation_id TEXT NOT NULL,entry_id INTEGER NOT NULL,PRIMARY KEY(generation_id,entry_id)) STRICT, WITHOUT ROWID";

/**
 * Built-in-only triggers covering inserts, deletes, demotions, and generation
 * swaps from both current and older writers (storage spec 4.4).
 */
const RETRIEVAL_DOCUMENT_FTS_TRIGGER_SQL = [
  "CREATE TRIGGER retrieval_document_fts_insert AFTER INSERT ON retrieval_entries WHEN new.kind='document' AND new.is_default=1 BEGIN INSERT OR REPLACE INTO retrieval_document_fts_pending(generation_id,entry_id) VALUES(new.generation_id,new.entry_id); END",
  "CREATE TRIGGER retrieval_document_fts_delete AFTER DELETE ON retrieval_entries WHEN old.kind='document' AND old.is_default=1 BEGIN DELETE FROM retrieval_document_fts WHERE rowid=old.entry_id; DELETE FROM retrieval_document_fts_pending WHERE generation_id=old.generation_id AND entry_id=old.entry_id; END",
  "CREATE TRIGGER retrieval_document_fts_demote AFTER UPDATE OF is_default ON retrieval_entries WHEN old.kind='document' AND old.is_default=1 AND new.is_default=0 BEGIN DELETE FROM retrieval_document_fts WHERE rowid=old.entry_id; DELETE FROM retrieval_document_fts_pending WHERE generation_id=old.generation_id AND entry_id=old.entry_id; END",
  "CREATE TRIGGER retrieval_document_fts_move AFTER UPDATE OF generation_id ON retrieval_entries WHEN new.kind='document' AND new.is_default=1 AND old.generation_id<>new.generation_id BEGIN DELETE FROM retrieval_document_fts_pending WHERE generation_id=old.generation_id AND entry_id=old.entry_id; INSERT OR REPLACE INTO retrieval_document_fts_pending(generation_id,entry_id) SELECT new.generation_id,new.entry_id WHERE NOT EXISTS(SELECT 1 FROM retrieval_document_fts_docsize WHERE id=new.entry_id); END",
] as const;

export const RETRIEVAL_DOCUMENT_FTS_ADDITION = defineCatalogAddition(
  "retrieval-document-fts",
  [
    RETRIEVAL_DOCUMENT_FTS_TABLE_SQL,
    RETRIEVAL_DOCUMENT_FTS_PENDING_TABLE_SQL,
    ...RETRIEVAL_DOCUMENT_FTS_TRIGGER_SQL,
  ],
  ["retrieval-document-fts"],
);

export interface RetrievalDocumentFtsBackfillCursor {
  readonly generation_id: string | null;
  readonly literature_id: string | null;
  readonly is_default: number | null;
  readonly document_version_id: string | null;
  readonly after_entry_id: string | null;
}

export function hasRetrievalDocumentFtsTable(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='retrieval_document_fts'",
      )
      .get(),
  );
}

function hasRetrievalDocumentFtsPendingTable(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='retrieval_document_fts_pending'",
      )
      .get(),
  );
}

/**
 * True when `retrieval_document_fts` exists, its background backfill step has
 * completed, and the active (or specified) generation has no pending rows left
 * unindexed. While false, callers mark `passage-index-partial` and fall back
 * to `retrieval_fts`.
 */
export function retrievalDocumentFtsReady(
  db: DatabaseSync,
  generationId?: string,
): boolean {
  if (!hasRetrievalDocumentFtsTable(db)) return false;
  if (catalogBackfillPending(db, RETRIEVAL_DOCUMENT_FTS_ADDITION)) return false;
  if (!hasRetrievalDocumentFtsPendingTable(db)) return true;
  const pending =
    generationId !== undefined
      ? db
          .prepare(
            "SELECT 1 FROM retrieval_document_fts_pending WHERE generation_id=? LIMIT 1",
          )
          .get(generationId)
      : db
          .prepare(
            "SELECT 1 FROM retrieval_document_fts_pending p JOIN retrieval_active_generation a ON a.singleton=1 AND a.generation_id=p.generation_id LIMIT 1",
          )
          .get();
  return !pending;
}

const BACKFILL_ALL_SQL = `INSERT INTO retrieval_document_fts(rowid,title,body)
  SELECT e.entry_id,f.title,f.body
  FROM retrieval_generations g
  CROSS JOIN retrieval_entries e ON e.generation_id=g.generation_id AND e.kind='document'
  JOIN retrieval_fts f ON f.rowid=e.entry_id
  WHERE e.is_default=1
    AND NOT EXISTS(SELECT 1 FROM retrieval_document_fts_docsize d WHERE d.id=e.entry_id)`;

const BACKFILL_IDS_SQL = `INSERT INTO retrieval_document_fts(rowid,title,body)
  SELECT e.entry_id,f.title,f.body
  FROM json_each(?) ids
  CROSS JOIN retrieval_entries e ON e.entry_id=CAST(ids.value AS INTEGER)
  JOIN retrieval_fts f ON f.rowid=e.entry_id
  WHERE e.kind='document' AND e.is_default=1
    AND NOT EXISTS(SELECT 1 FROM retrieval_document_fts_docsize d WHERE d.id=e.entry_id)`;

/**
 * When `retrieval_entries` has at most `RETRIEVAL_DOCUMENT_FTS_INLINE_LIMIT`
 * default document entries, backfill atomically inside the DDL transaction and
 * mark the backfill step done. Larger catalogs leave `backfill_step=0` for
 * bounded background backfill in `library-state.ts`.
 * Uses `CROSS JOIN` from `retrieval_generations` into `retrieval_entries_scope`
 * so 1M+ `kind='metadata'` rows are never touched.
 */
export function backfillRetrievalDocumentFtsInlineIfSmall(
  db: DatabaseSync,
  inlineLimit = RETRIEVAL_DOCUMENT_FTS_INLINE_LIMIT,
): boolean {
  const probe = db.prepare(
    `SELECT e.entry_id
     FROM retrieval_generations g
     CROSS JOIN retrieval_entries e ON e.generation_id=g.generation_id AND e.kind='document'
     WHERE e.is_default=1
     LIMIT 1 OFFSET ?`,
  );
  probe.setReadBigInts(true);
  if (probe.get(inlineLimit)) return false;
  db.prepare(BACKFILL_ALL_SQL).run();
  if (hasRetrievalDocumentFtsPendingTable(db)) {
    db.exec(
      `DELETE FROM retrieval_document_fts_pending
       WHERE EXISTS(SELECT 1 FROM retrieval_document_fts_docsize d WHERE d.id=retrieval_document_fts_pending.entry_id)
          OR NOT EXISTS(SELECT 1 FROM retrieval_entries e WHERE e.entry_id=retrieval_document_fts_pending.entry_id AND e.generation_id=retrieval_document_fts_pending.generation_id AND e.kind='document' AND e.is_default=1)`,
    );
  }
  db.prepare(
    "UPDATE catalog_schema_additions SET backfill_step=?,backfill_cursor_json='null' WHERE name=?",
  ).run(
    RETRIEVAL_DOCUMENT_FTS_ADDITION.backfill_steps.length,
    RETRIEVAL_DOCUMENT_FTS_ADDITION.name,
  );
  return true;
}

function backfillRetrievalDocumentFtsSlice(
  db: DatabaseSync,
  limit: number,
  rawCursor: unknown,
): {
  readonly done: boolean;
  readonly cursor: RetrievalDocumentFtsBackfillCursor;
} {
  const saved =
    rawCursor && typeof rawCursor === "object"
      ? (rawCursor as Partial<RetrievalDocumentFtsBackfillCursor>)
      : null;
  const generations = (
    db
      .prepare(
        "SELECT generation_id FROM retrieval_generations ORDER BY generation_id",
      )
      .all() as { generation_id: string }[]
  ).map((row) => row.generation_id);
  const startGen =
    typeof saved?.generation_id === "string"
      ? generations.find((g) => g >= saved.generation_id!)
      : generations[0];
  if (!startGen) {
    return {
      done: true,
      cursor: {
        generation_id: null,
        literature_id: null,
        is_default: null,
        document_version_id: null,
        after_entry_id: null,
      },
    };
  }
  const sameGen = saved?.generation_id === startGen;
  const hasResume =
    sameGen &&
    typeof saved?.literature_id === "string" &&
    typeof saved?.is_default === "number" &&
    typeof saved?.document_version_id === "string" &&
    typeof saved?.after_entry_id === "string";
  const select = db.prepare(
    hasResume
      ? `SELECT e.literature_id,e.is_default,e.document_version_id,e.entry_id
         FROM retrieval_entries e
         WHERE e.generation_id=? AND e.kind='document'
           AND (e.literature_id,e.is_default,e.document_version_id,e.entry_id)>(?,?,?,?)
         ORDER BY e.literature_id,e.is_default,e.document_version_id,e.entry_id
         LIMIT ?`
      : `SELECT e.literature_id,e.is_default,e.document_version_id,e.entry_id
         FROM retrieval_entries e
         WHERE e.generation_id=? AND e.kind='document'
         ORDER BY e.literature_id,e.is_default,e.document_version_id,e.entry_id
         LIMIT ?`,
  );
  select.setReadBigInts(true);
  const page = (
    hasResume
      ? select.all(
          startGen,
          saved.literature_id!,
          saved.is_default!,
          saved.document_version_id!,
          BigInt(saved.after_entry_id!),
          limit,
        )
      : select.all(startGen, limit)
  ) as {
    literature_id: string;
    is_default: bigint | number;
    document_version_id: string;
    entry_id: bigint;
  }[];
  const defaultIds = page
    .filter((row) => Number(row.is_default) === 1)
    .map((row) => String(row.entry_id));
  if (defaultIds.length) {
    const idsJson = JSON.stringify(defaultIds);
    db.prepare(BACKFILL_IDS_SQL).run(idsJson);
    if (hasRetrievalDocumentFtsPendingTable(db)) {
      db.prepare(
        "DELETE FROM retrieval_document_fts_pending WHERE generation_id=? AND entry_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))",
      ).run(startGen, idsJson);
    }
  }
  if (page.length >= limit) {
    const last = page.at(-1)!;
    return {
      done: false,
      cursor: {
        generation_id: startGen,
        literature_id: last.literature_id,
        is_default: Number(last.is_default),
        document_version_id: last.document_version_id,
        after_entry_id: String(last.entry_id),
      },
    };
  }
  const nextGen = generations.find((g) => g > startGen) ?? null;
  if (!nextGen) {
    return {
      done: true,
      cursor: {
        generation_id: null,
        literature_id: null,
        is_default: null,
        document_version_id: null,
        after_entry_id: null,
      },
    };
  }
  return {
    done: false,
    cursor: {
      generation_id: nextGen,
      literature_id: null,
      is_default: null,
      document_version_id: null,
      after_entry_id: null,
    },
  };
}

export function runRetrievalDocumentFtsBackfillStep(
  db: DatabaseSync,
  cursor: unknown,
  visit: (step: (keys: number) => boolean) => void,
  moreAfter: boolean,
) {
  let state = { done: false, cursor };
  visit((keys) => {
    state = backfillRetrievalDocumentFtsSlice(db, keys, state.cursor);
    return !state.done;
  });
  return {
    done: state.done,
    cursor: state.cursor,
    value: { rebuilt: 0, repaired: 0, more: !state.done || moreAfter },
  };
}

const PENDING_DRAINABLE_FROM = `FROM retrieval_document_fts_pending p
  LEFT JOIN retrieval_entries e ON e.entry_id=p.entry_id AND e.generation_id=p.generation_id
  LEFT JOIN retrieval_generations g ON g.generation_id=p.generation_id
  LEFT JOIN retrieval_fts_docsize f ON f.id=p.entry_id
  WHERE e.entry_id IS NULL
     OR e.kind<>'document'
     OR e.is_default<>1
     OR ((g.status IS NULL OR g.status<>'building') AND f.id IS NOT NULL)`;

/** O(1)-friendly probe for drainable rows recorded by `retrieval_document_fts_insert`/`_move`. */
export function hasRetrievalDocumentFtsPending(db: DatabaseSync): boolean {
  if (!hasRetrievalDocumentFtsPendingTable(db)) return false;
  return Boolean(
    db.prepare(`SELECT 1 ${PENDING_DRAINABLE_FROM} LIMIT 1`).get(),
  );
}

/**
 * Drain queued rows for one published/committed generation (or all drainable
 * rows when `generationId` is omitted) into `retrieval_document_fts`.
 */
export function drainRetrievalDocumentFtsPending(
  db: DatabaseSync,
  generationId: string,
): void {
  if (
    !hasRetrievalDocumentFtsTable(db) ||
    !hasRetrievalDocumentFtsPendingTable(db)
  )
    return;
  db.prepare(
    `INSERT INTO retrieval_document_fts(rowid,title,body)
     SELECT e.entry_id,f.title,f.body
     FROM retrieval_document_fts_pending p
     JOIN retrieval_entries e ON e.entry_id=p.entry_id AND e.generation_id=p.generation_id
     JOIN retrieval_fts f ON f.rowid=e.entry_id
     WHERE p.generation_id=? AND e.kind='document' AND e.is_default=1
       AND NOT EXISTS(SELECT 1 FROM retrieval_document_fts_docsize d WHERE d.id=e.entry_id)`,
  ).run(generationId);
  db.prepare(
    `DELETE FROM retrieval_document_fts_pending
     WHERE generation_id=?
       AND (
         NOT EXISTS(SELECT 1 FROM retrieval_entries e WHERE e.entry_id=retrieval_document_fts_pending.entry_id AND e.generation_id=retrieval_document_fts_pending.generation_id AND e.kind='document' AND e.is_default=1)
         OR EXISTS(SELECT 1 FROM retrieval_document_fts_docsize d WHERE d.id=retrieval_document_fts_pending.entry_id)
       )`,
  ).run(generationId);
}

/** Bounded §4.4 background drain for rows recorded by older writers. */
export function drainRetrievalDocumentFtsPendingBatch(
  db: DatabaseSync,
  visit: (step: (keys: number) => boolean) => void,
): { drained: number; more: boolean } {
  if (
    !hasRetrievalDocumentFtsTable(db) ||
    !hasRetrievalDocumentFtsPendingTable(db)
  )
    return { drained: 0, more: false };
  const select = db.prepare(
    `SELECT p.generation_id, p.entry_id,
            CASE WHEN e.entry_id IS NOT NULL AND e.kind='document' AND e.is_default=1 AND f.id IS NOT NULL THEN 1 ELSE 0 END AS indexable
     ${PENDING_DRAINABLE_FROM}
     ORDER BY p.generation_id, p.entry_id
     LIMIT ?`,
  );
  select.setReadBigInts(true);
  const del = db.prepare(
    "DELETE FROM retrieval_document_fts_pending WHERE generation_id=? AND entry_id=?",
  );
  let drained = 0;
  let more = false;
  visit((keys) => {
    const rows = select.all(keys) as {
      generation_id: string;
      entry_id: bigint;
      indexable: bigint | number;
    }[];
    const toIndex = rows
      .filter((r) => Number(r.indexable) === 1)
      .map((r) => String(r.entry_id));
    if (toIndex.length) {
      db.prepare(BACKFILL_IDS_SQL).run(JSON.stringify(toIndex));
    }
    for (const r of rows) {
      del.run(r.generation_id, r.entry_id);
    }
    drained += rows.length;
    more = rows.length >= keys;
    return more;
  });
  return { drained, more: more || hasRetrievalDocumentFtsPending(db) };
}

/** Run one bounded backfill or pending-queue drain batch for `retrieval-document-fts`. */
export function runRetrievalDocumentFtsMaintenance(
  db: DatabaseSync,
  visit: (step: (keys: number) => boolean) => void,
  moreAfter: boolean,
) {
  const backfill = runCatalogBackfillBatch(
    db,
    RETRIEVAL_DOCUMENT_FTS_ADDITION,
    {
      "retrieval-document-fts": (cursor) =>
        runRetrievalDocumentFtsBackfillStep(
          db,
          cursor,
          visit,
          moreAfter || hasRetrievalDocumentFtsPending(db),
        ),
    },
  );
  if (backfill !== undefined) return backfill;
  if (!hasRetrievalDocumentFtsPending(db)) return undefined;
  const drained = drainRetrievalDocumentFtsPendingBatch(db, visit);
  return {
    rebuilt: 0,
    repaired: drained.drained,
    more: drained.more || moreAfter,
  };
}

/** Finalize `retrieval_document_fts` and run its integrity check during generation publish. */
export function finalizeRetrievalDocumentFts(
  db: DatabaseSync,
  generationId: string,
  repairing: boolean,
): void {
  if (repairing) repairRetrievalDocumentFts(db, generationId);
  else drainRetrievalDocumentFtsPending(db, generationId);
  checkRetrievalDocumentFtsIntegrity(db);
}

/** Check `retrieval_fts` orphans plus `retrieval_document_fts` orphans and coverage. */
export function assertRetrievalFtsClean(
  db: DatabaseSync,
  counts: readonly { readonly generation_id: string }[],
  onFail: () => never,
): void {
  const orphanFts = db
    .prepare(
      "SELECT f.rowid FROM retrieval_fts f LEFT JOIN retrieval_entries e ON e.entry_id=f.rowid WHERE e.entry_id IS NULL LIMIT 1",
    )
    .get();
  if (
    orphanFts ||
    counts.some((r) => !checkRetrievalDocumentFtsCoverage(db, r.generation_id))
  )
    onFail();
}

/**
 * Rebuild `retrieval_document_fts` from `retrieval_entries` + `retrieval_fts`
 * after a full retrieval repair transaction has repopulated `retrieval_fts`.
 */
export function repairRetrievalDocumentFts(
  db: DatabaseSync,
  generationId: string,
): void {
  if (!hasRetrievalDocumentFtsTable(db)) return;
  db.exec("DROP TABLE retrieval_document_fts");
  db.exec(RETRIEVAL_DOCUMENT_FTS_TABLE_SQL);
  db.prepare(
    `INSERT INTO retrieval_document_fts(rowid,title,body)
     SELECT e.entry_id,f.title,f.body
     FROM retrieval_entries e
     JOIN retrieval_fts f ON f.rowid=e.entry_id
     WHERE e.generation_id=? AND e.kind='document' AND e.is_default=1`,
  ).run(generationId);
  if (hasRetrievalDocumentFtsPendingTable(db)) {
    db.prepare(
      `DELETE FROM retrieval_document_fts_pending
       WHERE generation_id=?
          OR NOT EXISTS(SELECT 1 FROM retrieval_entries e WHERE e.entry_id=retrieval_document_fts_pending.entry_id AND e.generation_id=retrieval_document_fts_pending.generation_id AND e.kind='document' AND e.is_default=1)`,
    ).run(generationId);
  }
}

export function checkRetrievalDocumentFtsIntegrity(db: DatabaseSync): void {
  if (hasRetrievalDocumentFtsTable(db))
    db.prepare(
      "INSERT INTO retrieval_document_fts(retrieval_document_fts) VALUES('integrity-check')",
    ).run();
}

/**
 * Verify that `retrieval_document_fts` has no orphan/non-default rows and
 * (once backfill completes) covers all default document entries of the active
 * generation either directly or via `retrieval_document_fts_pending`.
 */
export function checkRetrievalDocumentFtsCoverage(
  db: DatabaseSync,
  generationId: string,
): boolean {
  if (!hasRetrievalDocumentFtsTable(db)) return true;
  if (
    db
      .prepare(
        "SELECT f.rowid FROM retrieval_document_fts f LEFT JOIN retrieval_entries e ON e.entry_id=f.rowid WHERE e.entry_id IS NULL OR e.kind<>'document' OR e.is_default<>1 LIMIT 1",
      )
      .get()
  )
    return false;
  if (catalogBackfillPending(db, RETRIEVAL_DOCUMENT_FTS_ADDITION)) return true;
  const count = (sql: string, ...args: string[]) =>
    Number((db.prepare(sql).get(...args) as { n: number }).n);
  const expected = count(
    "SELECT count(*) AS n FROM retrieval_entries e WHERE e.generation_id=? AND e.kind='document' AND e.is_default=1",
    generationId,
  );
  const covered = count(
    "SELECT count(*) AS n FROM retrieval_entries e JOIN retrieval_document_fts f ON f.rowid=e.entry_id WHERE e.generation_id=? AND e.kind='document' AND e.is_default=1",
    generationId,
  );
  const pending = hasRetrievalDocumentFtsPendingTable(db)
    ? count(
        "SELECT count(*) AS n FROM retrieval_entries e JOIN retrieval_document_fts_pending p ON p.generation_id=e.generation_id AND p.entry_id=e.entry_id WHERE e.generation_id=? AND e.kind='document' AND e.is_default=1 AND NOT EXISTS(SELECT 1 FROM retrieval_document_fts_docsize d WHERE d.id=e.entry_id)",
        generationId,
      )
    : 0;
  return expected === covered + pending;
}

/**
 * Query `retrieval_document_fts` for default document passages when ready,
 * falling back to `retrieval_fts` while backfill is pending or when explicit
 * non-default document versions are requested.
 */
export function queryRetrievalEntriesForContext<Row>(
  db: DatabaseSync,
  visibleScope: (column: string, collectedOnly: boolean) => string,
  ftsQuery: string,
  generationId: string,
  scope: readonly string[],
  kinds: readonly ("metadata" | "document")[],
  explicitVersions: readonly string[] | null,
  collectedOnly: boolean,
): { rows: Row[]; candidateLimit: boolean } {
  const runTable = (
    table: "retrieval_fts" | "retrieval_document_fts",
    tableKinds: readonly ("metadata" | "document")[],
    versions: readonly string[] | null,
  ): Row[] => {
    const scopeJson = JSON.stringify(scope);
    const kindsJson = JSON.stringify(tableKinds);
    const versionsJson = JSON.stringify(versions ?? []);
    const join = scope.length === 0 ? "CROSS JOIN" : "JOIN";
    return db
      .prepare(
        `SELECT e.entry_id,e.generation_id,e.kind,e.literature_id,e.meta_literature_id,e.metadata_revision,e.metadata_sha256,e.document_version_id,e.representation_sha256,e.source_asset_id,e.source_asset_sha256,e.unit_start_utf8,e.unit_end_utf8,e.unit_sha256,e.section_id,e.unit_ordinal,e.is_default,e.translation_language,e.translation_sha256,${table}.title,${table}.body,(SELECT asset_id FROM literature_assets p WHERE p.literature_id=e.literature_id AND p.role='primary-pdf') AS primary_asset_id FROM ${table} ${join} retrieval_entries e ON e.entry_id=${table}.rowid WHERE ${table} MATCH ? AND ${visibleScope("e.literature_id", collectedOnly && scope.length === 0)} AND e.generation_id=? AND e.kind IN (SELECT value FROM json_each(?)) AND (json_array_length(?)=0 OR e.literature_id IN (SELECT value FROM json_each(?))) AND (e.kind='metadata' OR (?=0 AND e.is_default=1) OR (?=1 AND e.document_version_id IN (SELECT value FROM json_each(?)))) ORDER BY ${table}.rowid LIMIT 4098`,
      )
      .all(
        ftsQuery,
        generationId,
        kindsJson,
        scopeJson,
        scopeJson,
        versions === null ? 0 : 1,
        versions === null ? 0 : 1,
        versionsJson,
      ) as unknown as Row[];
  };
  const useDocFts =
    explicitVersions === null &&
    kinds.includes("document") &&
    retrievalDocumentFtsReady(db, generationId);
  if (!useDocFts) {
    const raw = runTable("retrieval_fts", kinds, explicitVersions);
    return { rows: raw.slice(0, 4097), candidateLimit: raw.length > 4097 };
  }
  const docRaw = runTable("retrieval_document_fts", ["document"], null);
  if (!kinds.includes("metadata")) {
    return {
      rows: docRaw.slice(0, 4097),
      candidateLimit: docRaw.length > 4097,
    };
  }
  const metaRaw = runTable("retrieval_fts", ["metadata"], null);
  return {
    rows: [...metaRaw.slice(0, 4097), ...docRaw.slice(0, 4097)],
    candidateLimit: metaRaw.length > 4097 || docRaw.length > 4097,
  };
}
