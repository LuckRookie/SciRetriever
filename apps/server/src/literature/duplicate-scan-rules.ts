import { createHash } from "node:crypto";
import {
  canonicalJsonBytes,
  type DuplicateReason,
  type LiteratureId,
} from "@sciretriever/contracts";
import type { DuplicateScanPaperRow } from "../storage/sqlite/duplicates-engine.js";

const SIMILARITY_THRESHOLD = 0.9;
const INF = 0x3fffffff;
export const MAX_BUCKET_DF = 2000;
export const RARE_TOKENS_PER_PAPER = 4;
const NON_ASCII = /[^\p{ASCII}]/u;

const ROMAN_VALUES: Readonly<Record<string, number>> = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
};
const ROMAN_NUMERAL_RE = /^(?:c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/u;
const CJK_PART_DIGITS: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const PART_TOKEN_RE =
  /\bpart\s+([0-9]+|[ivxlc]+)\b|第\s*([0-9]+|[一二三四五六七八九十]{1,3})\s*部分/gu;
const NOTICE_PREFIX_RE =
  /^(?:(?:author|publisher)\s+)?(?:correction|errat(?:um|a)|corrigendum|addendum|retraction(?:\s+note)?)\b/u;

/**
 * NFKC, lowercase, and unify all hyphen/dash variants, punctuation, symbols,
 * and whitespace so e.g. U+2010 and ASCII `-` compare equal.
 */
export function normalizeAuthorFamily(raw: string): string | null {
  const normalized = raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
  return normalized.length ? normalized : null;
}

function parseChinesePartOrdinal(raw: string): number | null {
  if (!raw.length) return null;
  if (raw === "十") return 10;
  if (raw.length === 1) return CJK_PART_DIGITS[raw] ?? null;
  const tenIndex = raw.indexOf("十");
  if (tenIndex === -1) return null;
  const tensPart = raw.slice(0, tenIndex);
  const onesPart = raw.slice(tenIndex + 1);
  const tens = tensPart === "" ? 1 : CJK_PART_DIGITS[tensPart];
  const ones = onesPart === "" ? 0 : CJK_PART_DIGITS[onesPart];
  if (tens === undefined || ones === undefined) return null;
  return tens * 10 + ones;
}

function parsePartOrdinal(raw: string): number | null {
  if (/^\d+$/u.test(raw)) {
    const value = Number.parseInt(raw, 10);
    return value > 0 ? value : null;
  }
  if (raw.length > 0 && ROMAN_NUMERAL_RE.test(raw)) {
    let total = 0;
    for (let i = 0; i < raw.length; i++) {
      const current = ROMAN_VALUES[raw[i]!]!;
      const next = i + 1 < raw.length ? ROMAN_VALUES[raw[i + 1]!]! : 0;
      total += current < next ? -current : current;
    }
    return total > 0 ? total : null;
  }
  return parseChinesePartOrdinal(raw);
}

function extractPartNumbers(normalizedTitle: string): number[] {
  const numbers: number[] = [];
  for (const match of normalizedTitle.matchAll(PART_TOKEN_RE)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const ordinal = parsePartOrdinal(raw);
    if (ordinal !== null) numbers.push(ordinal);
  }
  return numbers;
}

/**
 * Explicit non-duplicate title pairs shared by intake possible-duplicate checks
 * and full-library duplicate scans (03 · 6.4.8 / 6.4.17):
 * 1. Series siblings whose Part / 部分 ordinals differ (e.g. Part I vs Part II,
 *    Part 1 vs Part 2; Roman and Arabic forms of the same ordinal still match).
 * 2. Notice vs original article where exactly one title begins with a
 *    Correction / Erratum / Corrigendum / Addendum / Retraction prefix.
 */
export function isExplicitNonDuplicateTitles(
  leftNormalized: string,
  rightNormalized: string,
): boolean {
  if (!leftNormalized.length || !rightNormalized.length) return false;
  if (
    NOTICE_PREFIX_RE.test(leftNormalized) !==
    NOTICE_PREFIX_RE.test(rightNormalized)
  )
    return true;
  const leftParts = extractPartNumbers(leftNormalized);
  if (leftParts.length > 0) {
    const rightParts = extractPartNumbers(rightNormalized);
    if (
      rightParts.length > 0 &&
      (leftParts.length !== rightParts.length ||
        leftParts.some((value, index) => value !== rightParts[index]))
    )
      return true;
  }
  return false;
}

export interface IndexedPaper {
  readonly id: LiteratureId;
  readonly norm: string;
  readonly normLen: number;
  readonly family: string | null;
  readonly year: number | null;
  readonly hasStableId: boolean;
}

export function firstAuthorFamily(
  row: Pick<
    DuplicateScanPaperRow,
    "author_kind" | "author_display_name" | "author_family_name"
  >,
): string | null {
  if (!row.author_display_name && !row.author_family_name) return null;
  const raw =
    row.author_family_name ??
    (row.author_kind === "organization"
      ? row.author_display_name!
      : row.author_display_name!.includes(",")
        ? row.author_display_name!.split(",")[0]!
        : row.author_display_name!.trim().split(/\s+/u).at(-1)!);
  return normalizeAuthorFamily(raw);
}

export function codepointLength(text: string): number {
  return NON_ASCII.test(text) ? [...text].length : text.length;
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

export function extractPrimaryTokens(norm: string, len: number): string[] {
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
        for (let i = 0; i + 3 <= cps.length; i++)
          add(`C:${cps.slice(i, i + 3).join("")}`);
      } else if (cps.length >= 2) add(`W:${word}`);
    } else if (word.length >= 3) add(`W:${word}`);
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

export function extractFallbackKeys(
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

export function countIndependentUniqueWords(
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
    const df = tokenDf.get(`W:${word}`) ?? 1;
    if (!prevPicked && df === 1) {
      count++;
      prevPicked = true;
    } else {
      prevPicked = false;
    }
  }
  return count;
}

export function pairIdFor(
  jobId: string,
  left: LiteratureId,
  right: LiteratureId,
): string {
  return createHash("sha256")
    .update(canonicalJsonBytes([jobId, left, right]))
    .digest("hex")
    .slice(0, 24);
}

export interface BucketMatchSink {
  readonly putPair: (
    leftId: LiteratureId,
    rightId: LiteratureId,
    pairId: string,
    similarity: number,
    reasons: readonly DuplicateReason[],
  ) => void;
  readonly checkCancelled: () => void;
}

function evaluateCandidatePair(
  jobId: string,
  sink: BucketMatchSink,
  seenInGroup: Set<string>,
  pA: IndexedPaper,
  pB: IndexedPaper,
  exactMatch: boolean,
): void {
  if (pA.hasStableId && pB.hasStableId) return;
  if (pA.year !== null && pB.year !== null && Math.abs(pA.year - pB.year) > 1)
    return;
  if (!exactMatch) {
    // Identical normalized titles are already handled (or skipped if > MAX_BUCKET_DF)
    // in the exact-title pass.
    if (pA.norm === pB.norm) return;
    const maxLen = Math.max(pA.normLen, pB.normLen);
    if (Math.abs(pA.normLen - pB.normLen) > Math.floor(maxLen * 0.1 + 1e-12))
      return;
    if (isExplicitNonDuplicateTitles(pA.norm, pB.norm)) return;
  }
  const [left, right] = pA.id < pB.id ? [pA, pB] : [pB, pA];
  const similarity = exactMatch ? 1 : bandedTitleSimilarity(pA.norm, pB.norm);
  if (similarity === null) return;
  const pairKey = `${left.id}\0${right.id}`;
  if (seenInGroup.has(pairKey)) return;
  seenInGroup.add(pairKey);
  const reasons: DuplicateReason[] = ["title-similarity"];
  if (left.family !== null && right.family !== null)
    reasons.push("first-author");
  if (left.year !== null && right.year !== null) reasons.push("year");
  sink.putPair(
    left.id,
    right.id,
    pairIdFor(jobId, left.id, right.id),
    similarity,
    reasons,
  );
}

/**
 * Evaluate all eligible candidate pairs inside one bounded bucket (`<= MAX_BUCKET_DF`).
 * Deduplicates bucket members and matched pairs purely in memory with no per-pair
 * SQLite lookups; cross-bucket deduplication is handled by `matched_pairs` UPSERT.
 */
export function evaluateBucketPapers(
  jobId: string,
  bucket: readonly IndexedPaper[],
  exactMatch: boolean,
  sink: BucketMatchSink,
): void {
  if (bucket.length < 2 || bucket.every((p) => p.hasStableId)) return;
  const seenIds = new Set<LiteratureId>();
  const noAuthor: IndexedPaper[] = [];
  const byFamily = new Map<string, IndexedPaper[]>();
  for (const paper of bucket) {
    if (seenIds.has(paper.id)) continue;
    seenIds.add(paper.id);
    if (paper.family === null) noAuthor.push(paper);
    else {
      const list = byFamily.get(paper.family);
      if (list) list.push(paper);
      else byFamily.set(paper.family, [paper]);
    }
  }
  const seenInGroup = new Set<string>();
  let pairOps = 0;
  const compareGroup = (group: IndexedPaper[]) => {
    if (group.length < 2) return;
    if (!exactMatch) group.sort((x, y) => x.normLen - y.normLen);
    for (let i = 0; i < group.length; i++) {
      const pI = group[i]!;
      for (let j = i + 1; j < group.length; j++) {
        if ((++pairOps & 63) === 0) sink.checkCancelled();
        const pJ = group[j]!;
        if (
          !exactMatch &&
          pJ.normLen - pI.normLen > Math.floor(pJ.normLen * 0.1 + 1e-12)
        )
          break;
        evaluateCandidatePair(jobId, sink, seenInGroup, pI, pJ, exactMatch);
      }
    }
  };
  const compareCross = (groupA: IndexedPaper[], groupB: IndexedPaper[]) => {
    if (!groupA.length || !groupB.length) return;
    if (!exactMatch) {
      groupA.sort((x, y) => x.normLen - y.normLen);
      groupB.sort((x, y) => x.normLen - y.normLen);
    }
    let bStart = 0;
    for (let i = 0; i < groupA.length; i++) {
      const pI = groupA[i]!;
      if (!exactMatch) {
        const minLenB = Math.ceil(pI.normLen * 0.9 - 1e-12);
        while (bStart < groupB.length && groupB[bStart]!.normLen < minLenB)
          bStart++;
      }
      for (let j = exactMatch ? 0 : bStart; j < groupB.length; j++) {
        if ((++pairOps & 63) === 0) sink.checkCancelled();
        const pJ = groupB[j]!;
        if (!exactMatch) {
          const maxLen = Math.max(pI.normLen, pJ.normLen);
          if (pJ.normLen - pI.normLen > Math.floor(maxLen * 0.1 + 1e-12)) break;
        }
        evaluateCandidatePair(jobId, sink, seenInGroup, pI, pJ, exactMatch);
      }
    }
  };
  compareGroup(noAuthor);
  for (const familyGroup of byFamily.values()) {
    compareGroup(familyGroup);
    compareCross(familyGroup, noAuthor);
  }
}
