import type { DatabaseSync } from "node:sqlite";
const { collectedWhereSql }: typeof import("./library-state.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./library-state.ts"
      : "./library-state.js",
    import.meta.url,
  ).href
);
import type * as Freshness from "./processor-freshness.js";

const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { readProcessorFreshness }: typeof Freshness = await import(
  new URL(`./processor-freshness${ext}`, import.meta.url).href
);

/**
 * Clear non-live entries (`__reconcile__`, `__verify__`, `__verify_collection__`) and
 * orphan dirty rows whose result/collection no longer exists when a full rebuild finishes.
 * Live result/collection dirty rows are cleared exclusively by projection triggers.
 */
export function clearNonLiveProjectionDirty(db: DatabaseSync): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `DELETE FROM processor_projection_dirty
       WHERE (result_id='__reconcile__' AND kind='reconcile')
          OR (result_id='__verify__' AND kind='result')
          OR (result_id='__verify_collection__' AND kind='collection')
          OR (kind='result' AND NOT EXISTS(SELECT 1 FROM processor_results r WHERE r.result_id=processor_projection_dirty.result_id))
          OR (kind='collection' AND NOT EXISTS(SELECT 1 FROM processor_collections c WHERE c.collection_id=processor_projection_dirty.result_id))`,
    ).run();
    db.exec("COMMIT");
    return true;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Settle upgrade reconciliation atomically after a full verification pass:
 * - Always clears `('__reconcile__', 'reconcile')` so startup does not re-run verification forever.
 * - When mismatches are found, records a real dirty sentinel (`__verify__` / `__verify_collection__`)
 *   so short reads report stale until a rebuild or projection clears it.
 * - When fully verified clean, clears any prior `__verify__` / `__verify_collection__` sentinels.
 */
export function settleProjectionReconcile(
  db: DatabaseSync,
  counts: { readonly stale: number; readonly collections: number },
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db
      .prepare(
        "DELETE FROM processor_projection_dirty WHERE result_id='__reconcile__' AND kind='reconcile'",
      )
      .run();
    if (counts.stale > 0) {
      db.prepare(
        "INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES('__verify__','result')",
      ).run();
    } else {
      db.prepare(
        "DELETE FROM processor_projection_dirty WHERE result_id='__verify__' AND kind='result'",
      ).run();
    }
    if (counts.collections > 0) {
      db.prepare(
        "INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES('__verify_collection__','collection')",
      ).run();
    } else {
      db.prepare(
        "DELETE FROM processor_projection_dirty WHERE result_id='__verify_collection__' AND kind='collection'",
      ).run();
    }
    db.exec("COMMIT");
    return Number(res.changes ?? 0) > 0;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** O(1) probe for whether the one-time upgrade reconciliation sentinel is still present. */
export function hasProjectionReconcile(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM processor_projection_dirty WHERE result_id='__reconcile__' AND kind='reconcile') AS n",
      )
      .get() as { n?: number } | undefined;
    return Number(row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Linear O(N) table-vs-FTS projection consistency verification using single-pass GROUP BY joins.
 * Reserved for explicit maintenance checks and idle background post-upgrade reconciliation;
 * never called by short reads.
 */
export function verifyFullProjections(db: DatabaseSync): {
  readonly stale: number;
  readonly collections: number;
} {
  const row = db
    .prepare(
      `WITH
        rec_counts AS (
          SELECT result_id, count(*) AS cnt
          FROM processor_record_projection
          GROUP BY result_id
        ),
        fts_counts AS (
          SELECT result_id, count(*) AS cnt
          FROM processor_result_fts
          GROUP BY result_id
        ),
        col_fts_counts AS (
          SELECT collection_id, count(*) AS cnt
          FROM processor_collection_fts
          GROUP BY collection_id
        )
      SELECT
        (
          SELECT count(*)
          FROM processor_results r
          LEFT JOIN processor_projection_state s ON s.result_id=r.result_id
          LEFT JOIN rec_counts p ON p.result_id=r.result_id
          LEFT JOIN fts_counts f ON f.result_id=r.result_id
          WHERE s.result_id IS NULL
             OR s.content_sha256<>r.content_sha256
             OR s.record_count<>COALESCE(p.cnt,0)
             OR s.record_count+1<>COALESCE(f.cnt,0)
        ) AS stale,
        (
          SELECT count(*)
          FROM processor_collections c
          LEFT JOIN col_fts_counts cf ON cf.collection_id=c.collection_id
          WHERE COALESCE(cf.cnt,0)<>1
        ) AS collections`,
    )
    .get() as { stale: number; collections: number };
  return {
    stale: Number(row.stale ?? 0),
    collections: Number(row.collections ?? 0),
  };
}

/**
 * O(1) conservative short-read projection status check (ADR 0065 §6.5).
 * - Checks `EXISTS(SELECT 1 FROM processor_projection_dirty)` plus O(1) tail/existence probes;
 *   never runs a full table or FTS scan, even while `__reconcile__` is pending.
 * - Any missing table, empty probe, or read error conservatively reports stale (never fresh).
 * - When only `__reconcile__` is present (no real dirty rows), returns `{ stale: 0, collections: 0, unverified: true }`
 *   so callers return hits with a `result-index-unverified` gap (not `complete`).
 */
export function readShortProjectionStatus(db: DatabaseSync): {
  readonly stale: number;
  readonly collections: number;
  readonly unverified: boolean;
} {
  try {
    const probe = db
      .prepare(
        `SELECT
          EXISTS(SELECT 1 FROM processor_projection_dirty WHERE kind='result') AS dirty_results,
          EXISTS(SELECT 1 FROM processor_projection_dirty WHERE kind='collection') AS dirty_collections,
          EXISTS(SELECT 1 FROM processor_projection_dirty WHERE result_id='__reconcile__' AND kind='reconcile') AS has_reconcile,
          CASE
            WHEN NOT EXISTS(SELECT 1 FROM processor_results) THEN 0
            WHEN NOT EXISTS(SELECT 1 FROM processor_projection_state) THEN 1
            WHEN NOT EXISTS(SELECT 1 FROM processor_result_fts) THEN 1
            WHEN NOT EXISTS(
              SELECT 1 FROM processor_projection_state s
              WHERE s.result_id=(SELECT r.result_id FROM processor_results r ORDER BY r.rowid DESC LIMIT 1)
            ) THEN 1
            ELSE 0
          END AS result_probe_stale,
          CASE
            WHEN NOT EXISTS(SELECT 1 FROM processor_collections) THEN 0
            WHEN NOT EXISTS(SELECT 1 FROM processor_collection_fts) THEN 1
            ELSE 0
          END AS collection_probe_stale`,
      )
      .get() as Record<string, unknown> | undefined;
    if (!probe) return { stale: 1, collections: 1, unverified: false };
    const stale =
      Number(probe.dirty_results) || Number(probe.result_probe_stale) ? 1 : 0;
    const collections =
      Number(probe.dirty_collections) || Number(probe.collection_probe_stale)
        ? 1
        : 0;
    return {
      stale,
      collections,
      unverified:
        Boolean(Number(probe.has_reconcile)) && !stale && !collections,
    };
  } catch {
    return { stale: 1, collections: 1, unverified: false };
  }
}

export interface ContextSearchCursor {
  readonly freshness_rank: number;
  readonly result_id: string;
  readonly record_id: string;
}

export type ContextCandidateFreshness = ReturnType<
  typeof readProcessorFreshness
>;

/**
 * Fetch the next matching processor candidate ordered with current results before stale results,
 * reading both the ordering rank and the item's freshness payload in the same SQLite read snapshot.
 */
export function searchContextCandidate(
  db: DatabaseSync,
  q: {
    query: string;
    scope: readonly string[];
    watermark: number | null;
    after: ContextSearchCursor | null;
    collectedOnly?: boolean;
  },
): {
  watermark: number;
  row: ContextSearchCursor | null;
  freshness: ContextCandidateFreshness | null;
} {
  const started = !db.isTransaction;
  if (started) db.exec("BEGIN DEFERRED");
  try {
    const watermark =
      q.watermark ??
      Number(
        (
          db
            .prepare(
              "SELECT coalesce(max(rowid),0) AS n FROM processor_results",
            )
            .get() as { n?: number } | undefined
        )?.n ?? 0,
      );
    const scope = JSON.stringify(q.scope);
    const collectedSql =
      q.collectedOnly && q.scope.length === 0
        ? ` AND EXISTS(SELECT 1 FROM processor_result_literatures l WHERE l.result_id=f.result_id AND ${collectedWhereSql(db, "l.literature_id")})`
        : "";
    const afterRank = q.after?.freshness_rank ?? -1;
    const afterResult = q.after?.result_id ?? "";
    const afterRecord = q.after?.record_id ?? "";
    const rows = db
      .prepare(
        `SELECT CASE WHEN c.state='current' THEN 0 ELSE 1 END AS freshness_rank,f.result_id,f.record_id
         FROM processor_result_fts f
         JOIN processor_results r ON r.result_id=f.result_id
         JOIN processor_result_currentness c ON c.result_id=r.result_id
         WHERE processor_result_fts MATCH ?
           AND r.rowid<=?
           AND (f.record_id<>'' OR NOT EXISTS(SELECT 1 FROM processor_record_projection p WHERE p.result_id=f.result_id))
           AND (?='[]' OR EXISTS(SELECT 1 FROM processor_result_literatures l WHERE l.result_id=f.result_id AND l.literature_id IN (SELECT value FROM json_each(?))))${collectedSql}
           AND ((CASE WHEN c.state='current' THEN 0 ELSE 1 END)>? OR ((CASE WHEN c.state='current' THEN 0 ELSE 1 END)=? AND (f.result_id>? OR (f.result_id=? AND f.record_id>?))))
         ORDER BY freshness_rank,f.result_id,f.record_id LIMIT 1`,
      )
      .all(
        q.query,
        watermark,
        scope,
        scope,
        afterRank,
        afterRank,
        afterResult,
        afterResult,
        afterRecord,
      ) as unknown as ContextSearchCursor[];
    const row = rows[0] ?? null;
    const freshness = row ? readProcessorFreshness(db, row.result_id) : null;
    if (started) db.exec("COMMIT");
    return { watermark, row, freshness };
  } catch (error) {
    if (started && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Update `processor_collection_fts` and upsert `processor_collection_projection_state`
 * so the built-in trigger clears the collection's dirty marker in the same write transaction.
 */
export function projectCollectionFts(
  db: DatabaseSync,
  p: { collection_id: string; text: string },
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "DELETE FROM processor_collection_fts WHERE collection_id=?",
    ).run(p.collection_id);
    db.prepare(
      "INSERT INTO processor_collection_fts(collection_id,body) VALUES(?,?)",
    ).run(p.collection_id, p.text);
    db.prepare(
      "INSERT INTO processor_collection_projection_state(collection_id) VALUES(?) ON CONFLICT(collection_id) DO UPDATE SET projected_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    ).run(p.collection_id);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
