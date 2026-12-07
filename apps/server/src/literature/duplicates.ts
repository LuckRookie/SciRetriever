import { createHash, randomUUID } from "node:crypto";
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
  fallbackIdentityKey,
  fallbackIdentitySha256,
  stableIdentifierKeys,
} from "./identity-rules.js";
import { normalizeRecognitionTitle } from "./import-clues.js";
import {
  projectMetadata,
  sameOriginalTextObservation,
  sameProviderObservation,
  sameUserObservation,
  userObservationSemanticSha256,
} from "./metadata-rules.js";
import type { LiteratureMetadataService } from "./metadata-service.js";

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
  readonly pairs: readonly StoredDuplicatePair[];
}

export interface DuplicateMergeAuditResult extends DuplicatesMergeResult {
  readonly moved: DuplicateMergeMoved;
}

const SIMILARITY_THRESHOLD = 0.9;
const INF = 0x3fffffff;
const MAX_BUCKET_DF = 2000;
const RARE_TOKENS_PER_PAPER = 4;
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

function firstAuthorFamily(row: DuplicateScanPaperRow): string | null {
  if (!row.author_display_name && !row.author_family_name) return null;
  const raw =
    row.author_family_name ??
    (row.author_kind === "organization"
      ? row.author_display_name!
      : row.author_display_name!.includes(",")
        ? row.author_display_name!.split(",")[0]!
        : row.author_display_name!.trim().split(/\s+/u).at(-1)!);
  const normalized = raw.normalize("NFKC").toLowerCase().trim();
  return normalized.length ? normalized : null;
}

/**
 * Banded early-exit Unicode-codepoint Levenshtein similarity.
 * Returns the exact similarity when >= threshold (default 0.9), or null when
 * guaranteed strictly below threshold. Runs in O(L * maxDist) with early exit.
 */
export function bandedTitleSimilarity(
  leftNormalized: string,
  rightNormalized: string,
  threshold = SIMILARITY_THRESHOLD,
): number | null {
  if (!leftNormalized.length || !rightNormalized.length) return null;
  if (leftNormalized === rightNormalized) return 1;
  let a = [...leftNormalized];
  let b = [...rightNormalized];
  if (a.length > b.length) [a, b] = [b, a];
  const m = a.length;
  const n = b.length;
  const maxDist = Math.floor(n * (1 - threshold) + 1e-12);
  if (n - m > maxDist || maxDist === 0) return null;

  let prev = new Int32Array(m + 1);
  let curr = new Int32Array(m + 1);
  prev.fill(INF);
  for (let i = 0; i <= Math.min(m, maxDist); i++) prev[i] = i;

  for (let j = 1; j <= n; j++) {
    const lo = Math.max(1, j - maxDist);
    const hi = Math.min(m, j + maxDist);
    curr[0] = j <= maxDist ? j : INF;
    if (lo > 1) curr[lo - 1] = INF;
    if (hi < m) curr[hi + 1] = INF;
    let rowMin = lo === 1 ? curr[0]! : INF;
    const bj = b[j - 1]!;
    for (let i = lo; i <= hi; i++) {
      const del = prev[i]! + 1;
      const ins = curr[i - 1]! + 1;
      const sub = prev[i - 1]! + (a[i - 1] === bj ? 0 : 1);
      const best = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      curr[i] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxDist) return null;
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  const dist = prev[m]!;
  if (dist > maxDist) return null;
  const similarity = 1 - dist / n;
  return similarity >= threshold ? similarity : null;
}

interface IndexedPaper {
  readonly id: LiteratureId;
  readonly norm: string;
  readonly normLen: number;
  readonly family: string | null;
  readonly year: number | null;
  readonly hasStableId: boolean;
}

const NON_ASCII = /[^\p{ASCII}]/u;

function codepointLength(text: string): number {
  return NON_ASCII.test(text) ? [...text].length : text.length;
}

function extractPrimaryTokens(norm: string, len: number): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  const add = (tok: string) => {
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  };
  const ascii = !NON_ASCII.test(norm);
  for (const word of norm.split(" ")) {
    if (word.length < 2) continue;
    if (!ascii && NON_ASCII.test(word)) {
      const cps = [...word];
      if (cps.length >= 4) {
        for (let i = 0; i + 3 <= cps.length; i++) {
          add(`C:${cps.slice(i, i + 3).join("")}`);
        }
      } else if (cps.length >= 2) {
        add(`W:${word}`);
      }
    } else if (word.length >= 3) {
      add(`W:${word}`);
    }
  }
  if (tokens.length < 3) {
    const anchorLen = Math.min(6, Math.floor(len / 2));
    if (anchorLen >= 3) {
      if (ascii) {
        add(`H:${norm.slice(0, anchorLen)}`);
        add(`T:${norm.slice(len - anchorLen)}`);
      } else {
        const cps = [...norm];
        add(`H:${cps.slice(0, anchorLen).join("")}`);
        add(`T:${cps.slice(len - anchorLen).join("")}`);
      }
    }
  }
  return tokens;
}

function extractFallbackKeys(
  norm: string,
  len: number,
  tokenDf: ReadonlyMap<string, number>,
): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  const add = (key: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  };
  const words = norm.split(" ").filter((w) => w.length > 0);
  // Any n-gram containing a unique (DF < 2) word of length >= 3 cannot appear twice.
  const repeatable = (w: string) =>
    w.length < 3 || NON_ASCII.test(w) || (tokenDf.get(`W:${w}`) ?? 0) >= 2;
  for (let i = 0; i + 1 < words.length; i++) {
    const a = words[i]!;
    const b = words[i + 1]!;
    if (repeatable(a) && repeatable(b)) add(`B:${a} ${b}`);
  }
  for (let i = 0; i + 2 < words.length; i++) {
    const a = words[i]!;
    const b = words[i + 1]!;
    const c = words[i + 2]!;
    if (repeatable(a) && repeatable(b) && repeatable(c))
      add(`G:${a} ${b} ${c}`);
  }
  if (len >= 20) {
    if (!NON_ASCII.test(norm)) {
      add(`H16:${norm.slice(0, 16)}`);
      add(`T16:${norm.slice(len - 16)}`);
    } else {
      const cps = [...norm];
      add(`H16:${cps.slice(0, 16).join("")}`);
      add(`T16:${cps.slice(len - 16).join("")}`);
    }
  }
  return keys;
}

function countIndependentUniqueWords(
  norm: string,
  tokenDf: ReadonlyMap<string, number>,
): number {
  let count = 0;
  let prevPicked = false;
  for (const word of norm.split(" ")) {
    if (word.length < 3 || NON_ASCII.test(word)) {
      prevPicked = false;
      continue;
    }
    if (!prevPicked && tokenDf.get(`W:${word}`) === 1) {
      count++;
      prevPicked = true;
    } else {
      prevPicked = false;
    }
  }
  return count;
}

function pairIdFor(
  jobId: string,
  left: LiteratureId,
  right: LiteratureId,
): string {
  return createHash("sha256")
    .update(canonicalJsonBytes([jobId, left, right]))
    .digest("hex")
    .slice(0, 24);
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
 * Resumable generator implementing million-scale duplicate candidate detection
 * (03 · 6.4.17). Yields whenever elapsed time in the current slice reaches
 * `budgetMs`, allowing an async driver to yield the Node event loop and honor
 * cancellation within a single slice while preserving byte-for-byte identical
 * results to synchronous execution.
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
 * Synchronous wrapper retained for direct unit tests; delegates to the exact
 * same algorithm as `findDuplicatePairsAsync`.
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
 * Time-sliced async driver used in production `runScan`: runs the resumable
 * scanner in ~25 ms slices, yielding the event loop via `setImmediate` between
 * slices and honoring `AbortSignal` within one slice.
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
  ): Promise<DuplicateScanRunResult> {
    const allRows: DuplicateScanPaperRow[] = [];
    let afterId: string | null = null;
    const pageSize = 10_000;
    for (;;) {
      if (signal?.aborted) throw new DuplicateError("duplicate-scan-cancelled");
      const page = (await this.database.duplicates(
        { kind: "scan-page", after_id: afterId, limit: pageSize },
        signal,
      )) as readonly DuplicateScanPaperRow[];
      for (const row of page) allRows.push(row);
      if (page.length < pageSize) break;
      afterId = page.at(-1)!.literature_id;
    }
    const pairs = await findDuplicatePairsAsync(allRows, jobId, {
      ...(signal ? { signal } : {}),
    });
    return {
      scanned_at: new Date().toISOString(),
      paper_count: allRows.length,
      pair_count: pairs.length,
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
        const key = stableIdentifierKeys(projected.metadata).length
          ? null
          : fallbackIdentityKey(projected.metadata);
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
