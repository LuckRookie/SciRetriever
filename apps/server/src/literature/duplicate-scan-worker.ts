import { randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { DuplicateReason, LiteratureId } from "@sciretriever/contracts";
import type {
  DuplicateScanPaperRow,
  StoredDuplicatePair,
} from "../storage/sqlite/duplicates-engine.js";
import type { BucketMatchSink, IndexedPaper } from "./duplicate-scan-rules.js";

const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  codepointLength,
  countIndependentUniqueWords,
  evaluateBucketPapers,
  extractFallbackKeys,
  extractPrimaryTokens,
  firstAuthorFamily,
  MAX_BUCKET_DF,
  RARE_TOKENS_PER_PAPER,
}: typeof import("./duplicate-scan-rules.js") = await import(
  new URL(`./duplicate-scan-rules${ext}`, import.meta.url).href
);
const { normalizeRecognitionTitle }: typeof import("./import-clues.js") =
  await import(new URL(`./import-clues${ext}`, import.meta.url).href);

const BUCKET_KEY_BATCH = 500;
const TOKEN_LOOKUP_BATCH = 900;
const PAIRS_STREAM_BATCH = 4_000;
const TEMP_CACHE_KIB = 8192;

export interface DuplicateScanWorkerData {
  readonly jobId: string;
  readonly chunkSize: number;
  readonly tempDir: string;
  readonly cancelBuffer: SharedArrayBuffer;
}

export type DuplicateScanWorkerRequest =
  | { readonly type: "page"; readonly rows: readonly DuplicateScanPaperRow[] }
  | { readonly type: "finish" }
  | { readonly type: "cancel" };

export type DuplicateScanWorkerReply =
  | { readonly type: "page-ack" }
  | {
      readonly type: "pairs-chunk";
      readonly pairs: readonly StoredDuplicatePair[];
    }
  | {
      readonly type: "done";
      readonly paper_count: number;
      readonly indexed_count: number;
      readonly max_resident_papers: number;
      readonly pages_read: number;
      readonly skipped_generic_title_groups: number;
      readonly skipped_generic_title_papers: number;
    }
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly message: string };

class ScanCancelled extends Error {
  constructor() {
    super("duplicate-scan-cancelled");
  }
}

interface TempPartitionHandle {
  readonly db: DatabaseSync;
  readonly filePath: string;
  readonly unlinked: boolean;
  closed: boolean;
}

function openTempPartition(tempDir: string): TempPartitionHandle {
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const filePath = join(tempDir, `duplicate-scan-${randomUUID()}.sqlite`);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(filePath);
  let unlinked = false;
  try {
    db.exec(`
      PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
      PRAGMA temp_store=FILE; PRAGMA cache_size=-${TEMP_CACHE_KIB};
      CREATE TABLE papers(pid INTEGER PRIMARY KEY,literature_id TEXT NOT NULL,norm TEXT NOT NULL,norm_len INTEGER NOT NULL,family TEXT,pub_year INTEGER,has_stable_id INTEGER NOT NULL);
      CREATE TABLE paper_tokens(tok TEXT NOT NULL,cnt INTEGER NOT NULL);
      CREATE TABLE fuzzy_bucket_entries(tok TEXT NOT NULL,pid INTEGER NOT NULL);
      CREATE TABLE fallback_keys_raw(fb_key TEXT NOT NULL,pid INTEGER NOT NULL);
      CREATE TABLE matched_pairs(left_id TEXT NOT NULL,right_id TEXT NOT NULL,pair_id TEXT NOT NULL,similarity REAL NOT NULL,reasons_json TEXT NOT NULL,PRIMARY KEY(left_id,right_id)) WITHOUT ROWID;
    `);
    try {
      unlinkSync(filePath);
      unlinked = true;
    } catch {
      // Non-POSIX filesystems cannot unlink an open file; cleaned up on close.
    }
    return { db, filePath, unlinked, closed: false };
  } catch (error) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    try {
      unlinkSync(filePath);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function closeTempPartition(handle: TempPartitionHandle | null): void {
  if (!handle || handle.closed) return;
  handle.closed = true;
  try {
    handle.db.close();
  } finally {
    if (!handle.unlinked) {
      try {
        unlinkSync(handle.filePath);
      } catch {
        /* ignore */
      }
    }
  }
}

function tx(db: DatabaseSync, action: () => void): void {
  db.exec("BEGIN");
  try {
    action();
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function rowToIndexedPaper(row: Record<string, unknown>): IndexedPaper {
  return {
    id: String(row.literature_id) as LiteratureId,
    norm: String(row.norm),
    normLen: Number(row.norm_len),
    family: row.family === null ? null : String(row.family),
    year: row.pub_year === null ? null : Number(row.pub_year),
    hasStableId: Number(row.has_stable_id) === 1,
  };
}

function lookupChunkTokenDf(
  db: DatabaseSync,
  tokens: readonly string[],
): Map<string, number> {
  const map = new Map<string, number>();
  if (!tokens.length) return map;
  const query = db.prepare(
    "SELECT tok, df FROM token_df WHERE tok IN (SELECT value FROM json_each(?))",
  );
  for (let i = 0; i < tokens.length; i += TOKEN_LOOKUP_BATCH) {
    const slice = tokens.slice(i, i + TOKEN_LOOKUP_BATCH);
    for (const row of query.all(JSON.stringify(slice)) as {
      tok: string;
      df: number;
    }[])
      map.set(String(row.tok), Number(row.df));
  }
  return map;
}

function indexFallbackBucketsOnDisk(
  db: DatabaseSync,
  chunkSize: number,
  checkCancelled: () => void,
): void {
  checkCancelled();
  db.exec(`
    CREATE TABLE fallback_df (fb_key TEXT PRIMARY KEY, df INTEGER NOT NULL) WITHOUT ROWID;
    INSERT INTO fallback_df(fb_key, df)
    SELECT fb_key, count(*) FROM fallback_keys_raw
    GROUP BY fb_key HAVING count(*) BETWEEN 2 AND ${MAX_BUCKET_DF};
    CREATE INDEX fallback_keys_pid ON fallback_keys_raw(pid);
  `);
  const insertFuzzy = db.prepare(
    "INSERT INTO fuzzy_bucket_entries(tok, pid) VALUES(?, ?)",
  );
  const selectPids = db.prepare(
    "SELECT DISTINCT pid FROM fallback_keys_raw WHERE pid > ? ORDER BY pid LIMIT ?",
  );
  const selectKeys = db.prepare(
    "SELECT r.pid, r.fb_key FROM fallback_keys_raw r JOIN fallback_df d ON d.fb_key = r.fb_key WHERE r.pid >= ? AND r.pid <= ? ORDER BY r.pid ASC, d.df ASC, r.fb_key COLLATE BINARY ASC",
  );
  let afterPid = 0;
  for (;;) {
    checkCancelled();
    const pidRows = selectPids.all(afterPid, chunkSize) as { pid: number }[];
    if (!pidRows.length) break;
    const minPid = Number(pidRows[0]!.pid);
    const maxPid = Number(pidRows.at(-1)!.pid);
    const joined = selectKeys.all(minPid, maxPid) as {
      pid: number;
      fb_key: string;
    }[];
    tx(db, () => {
      let currentPid = -1;
      let picked = 0;
      for (const row of joined) {
        const pid = Number(row.pid);
        if (pid !== currentPid) {
          currentPid = pid;
          picked = 0;
        }
        if (picked < RARE_TOKENS_PER_PAPER) {
          insertFuzzy.run(String(row.fb_key), pid);
          picked++;
        }
      }
    });
    afterPid = maxPid;
  }
  db.exec("DROP TABLE fallback_df;");
}

function buildFuzzyBucketsOnDisk(
  db: DatabaseSync,
  chunkSize: number,
  recordResident: (n: number) => void,
  checkCancelled: () => void,
): void {
  checkCancelled();
  db.exec(`
    CREATE TABLE token_df (tok TEXT PRIMARY KEY, df INTEGER NOT NULL) WITHOUT ROWID;
    INSERT INTO token_df(tok, df)
    SELECT tok, sum(cnt) FROM paper_tokens GROUP BY tok HAVING sum(cnt) >= 2;
    DROP TABLE paper_tokens;
  `);
  const selectChunk = db.prepare(
    "SELECT pid, norm, norm_len FROM papers WHERE pid > ? ORDER BY pid LIMIT ?",
  );
  const insertFuzzy = db.prepare(
    "INSERT INTO fuzzy_bucket_entries(tok, pid) VALUES(?, ?)",
  );
  const insertFallback = db.prepare(
    "INSERT INTO fallback_keys_raw(fb_key, pid) VALUES(?, ?)",
  );
  let afterPid = 0;
  let fallbackPaperCount = 0;
  for (;;) {
    checkCancelled();
    const rows = selectChunk.all(afterPid, chunkSize) as {
      pid: number;
      norm: string;
      norm_len: number;
    }[];
    if (!rows.length) break;
    recordResident(rows.length);
    const tokenSet = new Set<string>();
    const perPaper: (string[] | null)[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const len = Number(rows[i]!.norm_len);
      if (len < 10) {
        perPaper[i] = null;
        continue;
      }
      const toks = extractPrimaryTokens(String(rows[i]!.norm), len);
      perPaper[i] = toks;
      for (const tok of toks) tokenSet.add(tok);
    }
    const chunkDf = lookupChunkTokenDf(db, [...tokenSet]);
    tx(db, () => {
      for (let i = 0; i < rows.length; i++) {
        const toks = perPaper[i];
        if (!toks) continue;
        const pid = Number(rows[i]!.pid);
        const norm = String(rows[i]!.norm);
        const normLen = Number(rows[i]!.norm_len);
        const eligible: { tok: string; df: number }[] = [];
        for (const tok of toks) {
          const df = chunkDf.get(tok) ?? 0;
          if (df >= 2 && df <= MAX_BUCKET_DF) eligible.push({ tok, df });
        }
        eligible.sort(
          (a, b) => a.df - b.df || (a.tok < b.tok ? -1 : a.tok > b.tok ? 1 : 0),
        );
        const chosen = eligible.slice(0, RARE_TOKENS_PER_PAPER);
        for (const { tok } of chosen) insertFuzzy.run(tok, pid);
        if (
          chosen.length < 2 &&
          countIndependentUniqueWords(norm, chunkDf) <= Math.floor(normLen / 9)
        ) {
          fallbackPaperCount++;
          for (const key of extractFallbackKeys(norm, normLen, chunkDf))
            insertFallback.run(key, pid);
        }
      }
    });
    afterPid = Number(rows.at(-1)!.pid);
  }
  db.exec("DROP TABLE token_df;");
  if (fallbackPaperCount >= 2)
    indexFallbackBucketsOnDisk(db, chunkSize, checkCancelled);
  db.exec("DROP TABLE fallback_keys_raw;");
}

function scanBucketKeyBatches(
  db: DatabaseSync,
  firstStmt: ReturnType<DatabaseSync["prepare"]>,
  nextStmt: ReturnType<DatabaseSync["prepare"]>,
  rowsStmt: ReturnType<DatabaseSync["prepare"]>,
  exactMatch: boolean,
  jobId: string,
  sink: BucketMatchSink,
  recordResident: (n: number) => void,
  checkCancelled: () => void,
): void {
  let afterKey: string | null = null;
  for (;;) {
    checkCancelled();
    const keys = (
      afterKey === null
        ? firstStmt.all(BUCKET_KEY_BATCH)
        : nextStmt.all(afterKey, BUCKET_KEY_BATCH)
    ) as { k: string }[];
    if (!keys.length) break;
    tx(db, () => {
      for (const { k } of keys) {
        checkCancelled();
        const bucket = (rowsStmt.all(k) as Record<string, unknown>[]).map(
          rowToIndexedPaper,
        );
        recordResident(bucket.length);
        evaluateBucketPapers(jobId, bucket, exactMatch, sink);
      }
    });
    afterKey = String(keys.at(-1)!.k);
  }
}

function evaluateDiskBuckets(
  db: DatabaseSync,
  jobId: string,
  recordResident: (n: number) => void,
  checkCancelled: () => void,
): {
  readonly skippedGenericTitleGroups: number;
  readonly skippedGenericTitlePapers: number;
} {
  const putPairStmt = db.prepare(
    "INSERT INTO matched_pairs(left_id,right_id,pair_id,similarity,reasons_json) VALUES(?,?,?,?,?) ON CONFLICT(left_id,right_id) DO NOTHING",
  );
  const sink: BucketMatchSink = {
    putPair: (leftId, rightId, pairId, similarity, reasons) => {
      putPairStmt.run(
        leftId,
        rightId,
        pairId,
        similarity,
        JSON.stringify(reasons),
      );
    },
    checkCancelled,
  };

  checkCancelled();
  db.exec("CREATE INDEX papers_norm ON papers(norm, has_stable_id, pid);");
  checkCancelled();
  const skipped = db
    .prepare(
      `SELECT count(*) AS groups, coalesce(sum(cnt), 0) AS papers
       FROM (SELECT count(*) AS cnt FROM papers GROUP BY norm HAVING count(*) > ${MAX_BUCKET_DF})`,
    )
    .get() as { groups?: number; papers?: number } | undefined;
  const skippedGenericTitleGroups = Number(skipped?.groups ?? 0);
  const skippedGenericTitlePapers = Number(skipped?.papers ?? 0);

  scanBucketKeyBatches(
    db,
    db.prepare(
      `SELECT norm AS k FROM papers GROUP BY norm HAVING count(*) BETWEEN 2 AND ${MAX_BUCKET_DF} AND sum(CASE WHEN has_stable_id=0 THEN 1 ELSE 0 END)>=1 ORDER BY norm LIMIT ?`,
    ),
    db.prepare(
      `SELECT norm AS k FROM papers WHERE norm>? GROUP BY norm HAVING count(*) BETWEEN 2 AND ${MAX_BUCKET_DF} AND sum(CASE WHEN has_stable_id=0 THEN 1 ELSE 0 END)>=1 ORDER BY norm LIMIT ?`,
    ),
    db.prepare(
      "SELECT literature_id,norm,norm_len,family,pub_year,has_stable_id FROM papers WHERE norm=? ORDER BY pid",
    ),
    true,
    jobId,
    sink,
    recordResident,
    checkCancelled,
  );
  db.exec("DROP INDEX papers_norm;");

  checkCancelled();
  db.exec("CREATE INDEX fuzzy_bucket_tok ON fuzzy_bucket_entries(tok, pid);");
  scanBucketKeyBatches(
    db,
    db.prepare(
      "SELECT tok AS k FROM fuzzy_bucket_entries GROUP BY tok HAVING count(*)>=2 ORDER BY tok LIMIT ?",
    ),
    db.prepare(
      "SELECT tok AS k FROM fuzzy_bucket_entries WHERE tok>? GROUP BY tok HAVING count(*)>=2 ORDER BY tok LIMIT ?",
    ),
    db.prepare(
      "SELECT p.literature_id,p.norm,p.norm_len,p.family,p.pub_year,p.has_stable_id FROM fuzzy_bucket_entries b JOIN papers p ON p.pid=b.pid WHERE b.tok=? ORDER BY b.pid",
    ),
    false,
    jobId,
    sink,
    recordResident,
    checkCancelled,
  );
  return { skippedGenericTitleGroups, skippedGenericTitlePapers };
}

function streamOrderedPairs(
  db: DatabaseSync,
  post: (reply: DuplicateScanWorkerReply) => void,
  checkCancelled: () => void,
): void {
  checkCancelled();
  const stmt = db.prepare(
    "SELECT pair_id,left_id,right_id,similarity,reasons_json FROM matched_pairs ORDER BY similarity DESC,pair_id COLLATE BINARY ASC",
  );
  let batch: StoredDuplicatePair[] = [];
  for (const raw of stmt.iterate()) {
    const row = raw as {
      pair_id: string;
      left_id: string;
      right_id: string;
      similarity: number;
      reasons_json: string;
    };
    batch.push({
      pair_id: String(row.pair_id),
      literature_ids: [
        String(row.left_id) as LiteratureId,
        String(row.right_id) as LiteratureId,
      ],
      similarity: Number(row.similarity),
      reasons: JSON.parse(String(row.reasons_json)) as DuplicateReason[],
    });
    if (batch.length >= PAIRS_STREAM_BATCH) {
      checkCancelled();
      post({ type: "pairs-chunk", pairs: batch });
      batch = [];
    }
  }
  if (batch.length > 0) {
    checkCancelled();
    post({ type: "pairs-chunk", pairs: batch });
  }
}

function runWorker(): void {
  const port = parentPort;
  if (!port) return;
  const data = workerData as DuplicateScanWorkerData;
  const cancelFlag = new Int32Array(data.cancelBuffer);
  const checkCancelled = () => {
    if (Atomics.load(cancelFlag, 0) !== 0) throw new ScanCancelled();
  };
  const post = (reply: DuplicateScanWorkerReply) => port.postMessage(reply);
  let handle: TempPartitionHandle | null = null;
  let insertPaper: ReturnType<DatabaseSync["prepare"]> | null = null;
  let insertToken: ReturnType<DatabaseSync["prepare"]> | null = null;
  let finished = false;
  let paperCount = 0;
  let indexedCount = 0;
  let pagesRead = 0;
  let maxResident = 0;
  const recordResident = (n: number) => {
    if (n > maxResident) maxResident = n;
  };
  const ensureOpen = () => {
    if (!handle) {
      handle = openTempPartition(data.tempDir);
      insertPaper = handle.db.prepare(
        "INSERT INTO papers(pid,literature_id,norm,norm_len,family,pub_year,has_stable_id) VALUES(?,?,?,?,?,?,?)",
      );
      insertToken = handle.db.prepare(
        "INSERT INTO paper_tokens(tok,cnt) VALUES(?,?)",
      );
    }
    return handle.db;
  };

  port.on("message", (msg: DuplicateScanWorkerRequest) => {
    if (finished) return;
    try {
      if (msg.type === "cancel") throw new ScanCancelled();
      checkCancelled();
      if (msg.type === "page") {
        const db = ensureOpen();
        const page = msg.rows;
        pagesRead++;
        recordResident(page.length);
        paperCount += page.length;
        if (page.length > 0) {
          const pageTokDf = new Map<string, number>();
          tx(db, () => {
            for (const row of page) {
              const norm = normalizeRecognitionTitle(row.title);
              if (!norm.length) continue;
              const normLen = codepointLength(norm);
              indexedCount++;
              insertPaper!.run(
                indexedCount,
                row.literature_id,
                norm,
                normLen,
                firstAuthorFamily(row),
                row.publication_year,
                row.has_stable_id ? 1 : 0,
              );
              if (normLen >= 10) {
                for (const tok of extractPrimaryTokens(norm, normLen))
                  pageTokDf.set(tok, (pageTokDf.get(tok) ?? 0) + 1);
              }
            }
            for (const [tok, cnt] of pageTokDf) insertToken!.run(tok, cnt);
          });
        }
        post({ type: "page-ack" });
        return;
      }
      if (msg.type === "finish") {
        finished = true;
        let skippedGroups = 0;
        let skippedPapers = 0;
        if (indexedCount >= 2) {
          const db = ensureOpen();
          buildFuzzyBucketsOnDisk(
            db,
            data.chunkSize,
            recordResident,
            checkCancelled,
          );
          const summary = evaluateDiskBuckets(
            db,
            data.jobId,
            recordResident,
            checkCancelled,
          );
          skippedGroups = summary.skippedGenericTitleGroups;
          skippedPapers = summary.skippedGenericTitlePapers;
          streamOrderedPairs(db, post, checkCancelled);
        }
        closeTempPartition(handle);
        post({
          type: "done",
          paper_count: paperCount,
          indexed_count: indexedCount,
          max_resident_papers: maxResident,
          pages_read: pagesRead,
          skipped_generic_title_groups: skippedGroups,
          skipped_generic_title_papers: skippedPapers,
        });
        port.close();
      }
    } catch (error) {
      finished = true;
      closeTempPartition(handle);
      if (error instanceof ScanCancelled) {
        post({ type: "cancelled" });
      } else {
        post({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      port.close();
    }
  });
}

runWorker();
