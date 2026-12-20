import { randomUUID } from "node:crypto";
import {
  canonicalJsonBytes,
  parseDuplicatesMergeRequest,
  parseDuplicatesQueryRequest,
  sha256,
  type DuplicateReason,
  type DuplicatesMergeResult,
  type DuplicatesQueryResult,
  type DuplicatesScanResult,
  type LiteratureId,
  type MetadataObservation,
} from "@sciretriever/contracts";
import type { ProcessingTaskService } from "../application/jobs/processing.js";
import { activityContext } from "../logging/activity.js";
import type {
  DuplicateMergeMetadataUpdate,
  DuplicateMergeMoved,
  DuplicateMergeObservationCopy,
  DuplicateScanPaperRow,
  StoredDuplicatePair,
} from "../storage/sqlite/duplicates-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import {
  DUPLICATE_SCAN_CHUNK_ROWS,
  runChunkedDuplicateScan,
  type ChunkedDuplicateScanStats,
} from "./duplicate-scan-partition.js";
import {
  bandedTitleSimilarity,
  codepointLength,
  countIndependentUniqueWords,
  extractFallbackKeys,
  extractPrimaryTokens,
  firstAuthorFamily,
  MAX_BUCKET_DF,
  pairIdFor,
  RARE_TOKENS_PER_PAPER,
  type IndexedPaper,
} from "./duplicate-scan-rules.js";
import {
  fallbackIdentityKey,
  fallbackIdentitySha256,
} from "./identity-rules.js";
import { normalizeRecognitionTitle } from "./import-clues.js";
import { isExplicitNonDuplicateTitles } from "./possible-duplicates.js";
import {
  projectMetadata,
  sameOriginalTextObservation,
  sameProviderObservation,
  sameUserObservation,
  userObservationSemanticSha256,
} from "./metadata-rules.js";
import type { LiteratureMetadataService } from "./metadata-service.js";

export { bandedTitleSimilarity };

export class DuplicateError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DuplicateError";
  }
}

export interface DuplicateScanRunResult {
  readonly scanned_at: string;
  readonly paper_count: number;
  readonly pair_count: number;
  readonly skipped_generic_title_groups: number;
  readonly skipped_generic_title_papers: number;
  readonly pairs: readonly StoredDuplicatePair[];
}

export interface DuplicateMergeAuditResult extends DuplicatesMergeResult {
  readonly moved: DuplicateMergeMoved;
}

/** Default main-thread time budget per slice before yielding to the event loop. */
export const DEFAULT_DUPLICATE_SCAN_SLICE_BUDGET_MS = 25;
const CHUNKED_SORT_THRESHOLD = 16_384;

export interface DuplicateScanStepperOptions {
  readonly budgetMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface DuplicateScanAsyncOptions extends DuplicateScanStepperOptions {
  readonly yieldTurn?: () => Promise<void>;
  readonly onSlice?: (durationMs: number) => void;
}

/**
 * Million-scale duplicate candidate detection (03 · 6.4.17):
 * 1. Exact normalized title pass (O(N)): pairs identical titles directly with
 *    similarity 1.0 (covers 100% of short titles < 10 codepoints where 0.90
 *    requires 0 edits).
 * 2. Two-pass rare-token blocking for titles >= 10 codepoints:
 *    - Pass 1 counts document frequency (DF) of shift-invariant word tokens
 *      (and 3-codepoint CJK trigrams / 6-codepoint head+tail anchors for
 *      space-less or <3-token titles).
 *    - Pass 2 indexes each paper into its rarest 4 tokens with 2 <= DF <= 2000
 *      (skipping DF=1 unique tokens and DF>2000 boilerplate stopwords). Titles
 *      with <2 medium-rarity tokens that are not pruned by the exact
 *      independent-unique-word lower bound fall back to word bigrams/trigrams
 *      and 16-char head/tail anchors (also capped at 2 <= DF <= 2000).
 * 3. Within each bucket, sub-groups by first-author family name and applies a
 *    length-ratio sliding window, only comparing pairs where at least one side
 *    lacks a stable identifier (doi/arxiv/pmid/pmcid), matching 6.4.8 rules.
 */
function compareDuplicatePairs(
  a: StoredDuplicatePair,
  b: StoredDuplicatePair,
): number {
  return (
    b.similarity - a.similarity ||
    (a.pair_id < b.pair_id ? -1 : a.pair_id > b.pair_id ? 1 : 0)
  );
}

/**
 * Test-only in-memory reference generator implementing duplicate candidate
 * detection (03 · 6.4.17). Not used in production `runScan` (which executes
 * the worker-backed chunked partition scan in `duplicate-scan-partition.ts` /
 * `duplicate-scan-worker.ts`).
 */
export function* createDuplicatePairsScanner(
  rows: readonly DuplicateScanPaperRow[],
  jobId: string,
  options: DuplicateScanStepperOptions = {},
): Generator<void, StoredDuplicatePair[], number | undefined> {
  const budgetMs = options.budgetMs ?? DEFAULT_DUPLICATE_SCAN_SLICE_BUDGET_MS;
  const signal = options.signal;
  const now = options.now ?? (() => performance.now());
  let deadline = now() + budgetMs;

  const checkCancelled = () => {
    if (signal?.aborted) throw new DuplicateError("duplicate-scan-cancelled");
  };

  const papers: IndexedPaper[] = [];
  const exactDf = new Map<string, number>();
  const tokenDf = new Map<string, number>();

  // Pass 1: normalize rows and count exact-title and primary-token DF.
  for (let i = 0; i < rows.length; i++) {
    if ((i & 255) === 0) {
      checkCancelled();
      if (now() >= deadline) {
        const nextDeadline = yield;
        checkCancelled();
        deadline = nextDeadline ?? now() + budgetMs;
      }
    }
    const row = rows[i]!;
    const norm = normalizeRecognitionTitle(row.title);
    if (!norm.length) continue;
    const normLen = codepointLength(norm);
    papers.push({
      id: row.literature_id,
      norm,
      normLen,
      family: firstAuthorFamily(row),
      year: row.publication_year,
      hasStableId: row.has_stable_id,
    });
    exactDf.set(norm, (exactDf.get(norm) ?? 0) + 1);
    if (normLen >= 10) {
      for (const tok of extractPrimaryTokens(norm, normLen)) {
        tokenDf.set(tok, (tokenDf.get(tok) ?? 0) + 1);
      }
    }
  }

  // Pass 2: build bounded buckets (exact title + rarest medium-DF tokens + rare fallback).
  const exactBuckets = new Map<string, number[]>();
  const fuzzyBuckets = new Map<string, number[]>();
  const fallbackCandidates: number[] = [];

  for (let i = 0; i < papers.length; i++) {
    if ((i & 255) === 0) {
      checkCancelled();
      if (now() >= deadline) {
        const nextDeadline = yield;
        checkCancelled();
        deadline = nextDeadline ?? now() + budgetMs;
      }
    }
    const paper = papers[i]!;
    if ((exactDf.get(paper.norm) ?? 0) >= 2) {
      const list = exactBuckets.get(paper.norm);
      if (list) list.push(i);
      else exactBuckets.set(paper.norm, [i]);
    }
    if (paper.normLen < 10) continue;
    const eligible: { tok: string; df: number }[] = [];
    for (const tok of extractPrimaryTokens(paper.norm, paper.normLen)) {
      const df = tokenDf.get(tok) ?? 0;
      if (df >= 2 && df <= MAX_BUCKET_DF) eligible.push({ tok, df });
    }
    eligible.sort(
      (a, b) => a.df - b.df || (a.tok < b.tok ? -1 : a.tok > b.tok ? 1 : 0),
    );
    const chosen = eligible.slice(0, RARE_TOKENS_PER_PAPER);
    for (const { tok } of chosen) {
      const list = fuzzyBuckets.get(tok);
      if (list) list.push(i);
      else fuzzyBuckets.set(tok, [i]);
    }
    if (chosen.length < 2) {
      const maxEdits = Math.floor(paper.normLen / 9);
      if (countIndependentUniqueWords(paper.norm, tokenDf) <= maxEdits) {
        fallbackCandidates.push(i);
      }
    }
  }

  if (fallbackCandidates.length >= 2) {
    const fbDf = new Map<string, number>();
    for (let k = 0; k < fallbackCandidates.length; k++) {
      if ((k & 255) === 0) {
        checkCancelled();
        if (now() >= deadline) {
          const nextDeadline = yield;
          checkCancelled();
          deadline = nextDeadline ?? now() + budgetMs;
        }
      }
      const paper = papers[fallbackCandidates[k]!]!;
      for (const key of extractFallbackKeys(
        paper.norm,
        paper.normLen,
        tokenDf,
      )) {
        fbDf.set(key, (fbDf.get(key) ?? 0) + 1);
      }
    }
    for (let k = 0; k < fallbackCandidates.length; k++) {
      if ((k & 255) === 0) {
        checkCancelled();
        if (now() >= deadline) {
          const nextDeadline = yield;
          checkCancelled();
          deadline = nextDeadline ?? now() + budgetMs;
        }
      }
      const idx = fallbackCandidates[k]!;
      const paper = papers[idx]!;
      const eligible: { key: string; df: number }[] = [];
      for (const key of extractFallbackKeys(
        paper.norm,
        paper.normLen,
        tokenDf,
      )) {
        const df = fbDf.get(key) ?? 0;
        if (df >= 2 && df <= MAX_BUCKET_DF) eligible.push({ key, df });
      }
      eligible.sort(
        (a, b) => a.df - b.df || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
      for (const { key } of eligible.slice(0, RARE_TOKENS_PER_PAPER)) {
        const list = fuzzyBuckets.get(key);
        if (list) list.push(idx);
        else fuzzyBuckets.set(key, [idx]);
      }
    }
  }
  exactDf.clear();
  tokenDf.clear();

  const stride = papers.length + 1;
  const matchedPairs = new Set<number>();
  let results: StoredDuplicatePair[] = [];

  const evaluatePair = (idxA: number, idxB: number, exactMatch: boolean) => {
    const pA = papers[idxA]!;
    const pB = papers[idxB]!;
    if (pA.hasStableId && pB.hasStableId) return;
    if (pA.year !== null && pB.year !== null && Math.abs(pA.year - pB.year) > 1)
      return;
    if (!exactMatch) {
      const maxLen = Math.max(pA.normLen, pB.normLen);
      if (Math.abs(pA.normLen - pB.normLen) > Math.floor(maxLen * 0.1 + 1e-12))
        return;
      if (isExplicitNonDuplicateTitles(pA.norm, pB.norm)) return;
    }
    const lo = idxA < idxB ? idxA : idxB;
    const hi = idxA < idxB ? idxB : idxA;
    const pairKey = lo * stride + hi;
    if (matchedPairs.has(pairKey)) return;
    const similarity = exactMatch ? 1 : bandedTitleSimilarity(pA.norm, pB.norm);
    if (similarity === null) return;
    matchedPairs.add(pairKey);
    const [left, right] = pA.id < pB.id ? [pA, pB] : [pB, pA];
    const reasons: DuplicateReason[] = ["title-similarity"];
    if (left.family !== null && right.family !== null)
      reasons.push("first-author");
    if (left.year !== null && right.year !== null) reasons.push("year");
    results.push({
      pair_id: pairIdFor(jobId, left.id, right.id),
      literature_ids: [left.id, right.id],
      similarity,
      reasons,
    });
  };

  let pairOps = 0;

  function* compareGroup(
    group: number[],
    exactMatch: boolean,
  ): Generator<void, void, number | undefined> {
    if (group.length < 2) return;
    if (!exactMatch) {
      group.sort((x, y) => papers[x]!.normLen - papers[y]!.normLen);
    }
    for (let i = 0; i < group.length; i++) {
      const idxI = group[i]!;
      const lenI = papers[idxI]!.normLen;
      for (let j = i + 1; j < group.length; j++) {
        if ((++pairOps & 63) === 0) {
          checkCancelled();
          if (now() >= deadline) {
            const nextDeadline = yield;
            checkCancelled();
            deadline = nextDeadline ?? now() + budgetMs;
          }
        }
        const idxJ = group[j]!;
        if (!exactMatch) {
          const lenJ = papers[idxJ]!.normLen;
          if (lenJ - lenI > Math.floor(lenJ * 0.1 + 1e-12)) break;
        }
        evaluatePair(idxI, idxJ, exactMatch);
      }
    }
  }

  function* compareCross(
    groupA: number[],
    groupB: number[],
    exactMatch: boolean,
  ): Generator<void, void, number | undefined> {
    if (!groupA.length || !groupB.length) return;
    if (!exactMatch) {
      groupA.sort((x, y) => papers[x]!.normLen - papers[y]!.normLen);
      groupB.sort((x, y) => papers[x]!.normLen - papers[y]!.normLen);
    }
    let bStart = 0;
    for (let i = 0; i < groupA.length; i++) {
      const idxI = groupA[i]!;
      const lenI = papers[idxI]!.normLen;
      if (!exactMatch) {
        const minLenB = Math.ceil(lenI * 0.9 - 1e-12);
        while (
          bStart < groupB.length &&
          papers[groupB[bStart]!]!.normLen < minLenB
        )
          bStart++;
      }
      for (let j = exactMatch ? 0 : bStart; j < groupB.length; j++) {
        if ((++pairOps & 63) === 0) {
          checkCancelled();
          if (now() >= deadline) {
            const nextDeadline = yield;
            checkCancelled();
            deadline = nextDeadline ?? now() + budgetMs;
          }
        }
        const idxJ = groupB[j]!;
        if (!exactMatch) {
          const lenJ = papers[idxJ]!.normLen;
          const maxLen = Math.max(lenI, lenJ);
          if (lenJ - lenI > Math.floor(maxLen * 0.1 + 1e-12)) break;
        }
        evaluatePair(idxI, idxJ, exactMatch);
      }
    }
  }

  function* processBuckets(
    bucketMap: ReadonlyMap<string, number[]>,
    exactMatch: boolean,
  ): Generator<void, void, number | undefined> {
    let visitedBuckets = 0;
    for (const bucket of bucketMap.values()) {
      if ((visitedBuckets++ & 63) === 0) {
        checkCancelled();
        if (now() >= deadline) {
          const nextDeadline = yield;
          checkCancelled();
          deadline = nextDeadline ?? now() + budgetMs;
        }
      }
      if (bucket.length < 2) continue;
      if (bucket.every((idx) => papers[idx]!.hasStableId)) continue;
      const noAuthor: number[] = [];
      const byFamily = new Map<string, number[]>();
      for (const idx of bucket) {
        const fam = papers[idx]!.family;
        if (fam === null) noAuthor.push(idx);
        else {
          const list = byFamily.get(fam);
          if (list) list.push(idx);
          else byFamily.set(fam, [idx]);
        }
      }
      yield* compareGroup(noAuthor, exactMatch);
      for (const familyGroup of byFamily.values()) {
        yield* compareGroup(familyGroup, exactMatch);
        yield* compareCross(familyGroup, noAuthor, exactMatch);
      }
    }
  }

  yield* processBuckets(exactBuckets, true);
  yield* processBuckets(fuzzyBuckets, false);

  checkCancelled();
  if (now() >= deadline) {
    const nextDeadline = yield;
    checkCancelled();
    deadline = nextDeadline ?? now() + budgetMs;
  }

  if (results.length <= CHUNKED_SORT_THRESHOLD) {
    results.sort(compareDuplicatePairs);
  } else {
    // Chunked bottom-up merge sort keeps even pathological >16k-pair sorts bounded per slice.
    const n = results.length;
    let src = results;
    let dst = new Array<StoredDuplicatePair>(n);
    let sortOps = 0;
    for (let width = 1; width < n; width *= 2) {
      for (let left = 0; left < n; left += 2 * width) {
        const mid = Math.min(left + width, n);
        const right = Math.min(left + 2 * width, n);
        let i = left;
        let j = mid;
        let k = left;
        while (i < mid && j < right) {
          if (compareDuplicatePairs(src[i]!, src[j]!) <= 0) {
            dst[k++] = src[i++]!;
          } else {
            dst[k++] = src[j++]!;
          }
          if ((++sortOps & 4095) === 0) {
            checkCancelled();
            if (now() >= deadline) {
              const nextDeadline = yield;
              checkCancelled();
              deadline = nextDeadline ?? now() + budgetMs;
            }
          }
        }
        while (i < mid) dst[k++] = src[i++]!;
        while (j < right) dst[k++] = src[j++]!;
      }
      const swap = src;
      src = dst;
      dst = swap;
    }
    results = src;
  }
  return results;
}

/**
 * Test-only synchronous reference wrapper; delegates to
 * `createDuplicatePairsScanner`. Not used in production `runScan`.
 */
export function findDuplicatePairs(
  rows: readonly DuplicateScanPaperRow[],
  jobId: string,
  signal?: AbortSignal,
): StoredDuplicatePair[] {
  const scanner = createDuplicatePairsScanner(rows, jobId, {
    budgetMs: Number.POSITIVE_INFINITY,
    ...(signal ? { signal } : {}),
  });
  for (;;) {
    if (signal?.aborted) throw new DuplicateError("duplicate-scan-cancelled");
    const step = scanner.next();
    if (step.done) return step.value;
  }
}

/**
 * Test-only time-sliced async reference driver; retained only for direct unit
 * tests and equivalence checks. Not used in production `runScan` (which runs
 * `runChunkedDuplicateScan` in a dedicated worker thread).
 */
export async function findDuplicatePairsAsync(
  rows: readonly DuplicateScanPaperRow[],
  jobId: string,
  options: DuplicateScanAsyncOptions = {},
): Promise<StoredDuplicatePair[]> {
  const budgetMs = options.budgetMs ?? DEFAULT_DUPLICATE_SCAN_SLICE_BUDGET_MS;
  const signal = options.signal;
  const yieldTurn =
    options.yieldTurn ??
    (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const clock = options.now ?? (() => performance.now());
  const scanner = createDuplicatePairsScanner(rows, jobId, {
    budgetMs,
    ...(signal ? { signal } : {}),
    now: clock,
  });
  for (;;) {
    if (signal?.aborted) throw new DuplicateError("duplicate-scan-cancelled");
    const sliceStart = clock();
    const step = scanner.next(sliceStart + budgetMs);
    const sliceDuration = clock() - sliceStart;
    options.onSlice?.(sliceDuration);
    if (step.done) return step.value;
    if (signal?.aborted) throw new DuplicateError("duplicate-scan-cancelled");
    await yieldTurn();
  }
}

export class DuplicatesReader {
  constructor(protected readonly database: SqliteWorker) {}

  async query(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<DuplicatesQueryResult> {
    const request = parseDuplicatesQueryRequest(value);
    return (await this.database.duplicates(
      { kind: "query", cursor: request.cursor, limit: request.limit },
      signal,
    )) as DuplicatesQueryResult;
  }
}

export class DuplicatesService extends DuplicatesReader {
  private launching: Promise<DuplicatesScanResult> | null = null;

  constructor(
    database: SqliteWorker,
    private readonly tasks: ProcessingTaskService | null,
    private readonly metadataFields: LiteratureMetadataService,
    private readonly providerPrecedence: readonly string[] = [],
    private readonly tempDir?: string,
  ) {
    super(database);
  }

  async scan(signal?: AbortSignal): Promise<DuplicatesScanResult> {
    if (!this.tasks) throw new DuplicateError("duplicate-scan-unavailable");
    if (this.launching) return this.launching;
    const run = (async (): Promise<DuplicatesScanResult> => {
      const existing = (await this.database.duplicates(
        { kind: "active-scan" },
        signal,
      )) as { job_id: string } | null;
      if (existing) return { job_id: existing.job_id };
      const job = await this.tasks!.submit({
        schema_version: 1,
        idempotency_key: `duplicate-scan-${randomUUID()}`,
        operations: [{ operation: "duplicate-scan", request: {} }],
      });
      await this.tasks!.start(job.job_id);
      return { job_id: job.job_id };
    })();
    this.launching = run;
    try {
      return await run;
    } finally {
      if (this.launching === run) this.launching = null;
    }
  }

  async runScan(
    jobId: string,
    signal?: AbortSignal,
    options?: { readonly onStats?: (stats: ChunkedDuplicateScanStats) => void },
  ): Promise<DuplicateScanRunResult> {
    const {
      paper_count,
      pairs,
      skipped_generic_title_groups,
      skipped_generic_title_papers,
    } = await runChunkedDuplicateScan({
      jobId,
      pageSize: DUPLICATE_SCAN_CHUNK_ROWS,
      chunkSize: DUPLICATE_SCAN_CHUNK_ROWS,
      ...(this.tempDir ? { tempDir: this.tempDir } : {}),
      ...(signal ? { signal } : {}),
      ...(options?.onStats ? { onStats: options.onStats } : {}),
      onCancelled: () => {
        throw new DuplicateError("duplicate-scan-cancelled");
      },
      fetchPage: (afterId, limit) =>
        this.database.duplicates(
          { kind: "scan-page", after_id: afterId, limit },
          signal,
        ) as Promise<readonly DuplicateScanPaperRow[]>,
    });
    return {
      scanned_at: new Date().toISOString(),
      paper_count,
      pair_count: pairs.length,
      skipped_generic_title_groups,
      skipped_generic_title_papers,
      pairs,
    };
  }

  async merge(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<DuplicateMergeAuditResult> {
    const request = parseDuplicatesMergeRequest(value);
    const { kept, removed } = (await this.database.duplicates(
      {
        kind: "merge-prepare",
        pair_id: request.pair_id,
        keep: request.keep,
      },
      signal,
    )) as { kept: LiteratureId; removed: LiteratureId };

    const [keptSnapshot, removedSnapshot] = await Promise.all([
      this.metadataFields.read(kept, signal),
      this.metadataFields.read(removed, signal),
    ]);

    const copiedObservations: DuplicateMergeObservationCopy[] = [];
    const combinedObservations: MetadataObservation[] = [
      ...keptSnapshot.observations,
    ];
    for (const obs of removedSnapshot.observations) {
      const alreadyPresent = combinedObservations.some(
        (existing) =>
          sameUserObservation(existing, obs) ||
          sameProviderObservation(existing, obs) ||
          sameOriginalTextObservation(existing, obs),
      );
      if (alreadyPresent) continue;
      const cloned: MetadataObservation = {
        ...obs,
        observation_id: randomUUID(),
      };
      const userSemanticSha256 =
        cloned.provenance.source_kind === "user"
          ? await userObservationSemanticSha256(cloned)
          : null;
      copiedObservations.push({
        observation: cloned,
        user_semantic_sha256: userSemanticSha256,
      });
      combinedObservations.push(cloned);
    }

    let metadataUpdate: DuplicateMergeMetadataUpdate | null = null;
    if (copiedObservations.length > 0 && combinedObservations.length > 0) {
      const projected = projectMetadata(combinedObservations, {
        provider_precedence: this.providerPrecedence,
        current_metadata: keptSnapshot.literature.metadata,
        metadata_revision: keptSnapshot.metadata_revision,
        content_ready: false,
        field_states: keptSnapshot.field_states,
      });
      if (projected.outcome !== "rejected" && projected.metadata) {
        const key = fallbackIdentityKey(projected.metadata);
        metadataUpdate = {
          expected_revision: keptSnapshot.metadata_revision,
          expected_sha256: keptSnapshot.metadata_sha256,
          metadata: projected.metadata,
          metadata_revision: projected.metadata_revision,
          metadata_sha256: await sha256(canonicalJsonBytes(projected.metadata)),
          fallback_identity_sha256: key
            ? await fallbackIdentitySha256(key)
            : null,
          field_states: projected.field_states,
        };
      }
    }

    return (await this.database.duplicates(
      {
        kind: "merge-commit",
        pair_id: request.pair_id,
        keep: request.keep,
        actor: activityContext().actor,
        at: new Date().toISOString(),
        metadata_update: metadataUpdate,
        observations: copiedObservations,
      },
      signal,
    )) as DuplicateMergeAuditResult;
  }
}
