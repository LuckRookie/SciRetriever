import {
  EMPTY_METADATA,
  type IntakeBatchItem,
  type LiteratureId,
  type LiteratureMetadata,
  type MetadataObservation,
} from "@sciretriever/contracts";
import type { LiteratureIdentityService } from "./identity.js";
import { fallbackIdentityKey } from "./identity-rules.js";
import { normalizeRecognitionTitle } from "./import-clues.js";
import { recognitionSimilarity } from "./intake-recognition.js";

export {
  buildPossibleDuplicateExactTitleQueries,
  buildPossibleDuplicateTitleQuery,
  POSSIBLE_DUPLICATE_EXACT_FTS_SCAN_LIMIT,
  POSSIBLE_DUPLICATE_FTS_CANDIDATE_LIMIT,
  POSSIBLE_DUPLICATE_LAG_LIMIT,
  POSSIBLE_DUPLICATE_MAX_QUERY_TERMS,
  POSSIBLE_DUPLICATE_UNINDEXED_LIMIT,
  type PossibleDuplicateExactTitleQuery,
} from "./possible-duplicate-query.js";

/** A read-only bibliography projection; no document, observation or asset bytes. */
export interface PossibleDuplicatePaper {
  readonly literature_id: LiteratureId;
  readonly title: LiteratureMetadata["title"];
  readonly authors: LiteratureMetadata["authors"];
  readonly publication_year: LiteratureMetadata["publication_year"];
  readonly publication_form: LiteratureMetadata["publication_form"];
}
export type PossibleDuplicate = IntakeBatchItem["possible_duplicates"][number];
export interface PossibleDuplicateCandidateQueryResult {
  readonly revision: number;
  readonly candidates: readonly PossibleDuplicatePaper[];
}
export interface PrefetchedDuplicateCandidates {
  readonly title: string;
  readonly revision: number;
  readonly candidates: readonly PossibleDuplicatePaper[];
}

/**
 * Normalize an author family name for possible-duplicate comparison:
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

function firstFamily(metadata: Pick<LiteratureMetadata, "authors">) {
  const author = metadata.authors[0];
  if (!author) return null;
  const name =
    author.family_name ??
    (author.kind === "organization"
      ? author.display_name
      : author.display_name.includes(",")
        ? author.display_name.split(",")[0]!
        : author.display_name.trim().split(/\s+/u).at(-1)!);
  return normalizeAuthorFamily(name);
}

/** Fuzzy candidates never make an identity decision or publish a fact. */
export function findPossibleDuplicates(
  metadata: LiteratureMetadata,
  papers: readonly PossibleDuplicatePaper[],
): readonly PossibleDuplicate[] {
  if (metadata.identifiers.length || !metadata.title) return [];
  const strict = fallbackIdentityKey(metadata);
  if (
    strict &&
    papers.some((paper) => {
      const key = fallbackIdentityKey({
        ...EMPTY_METADATA,
        title: paper.title,
        authors: paper.authors,
        publication_year: paper.publication_year,
        publication_form: paper.publication_form,
      });
      return key && JSON.stringify(key) === JSON.stringify(strict);
    })
  )
    return [];
  const family = firstFamily(metadata);
  const incomingNorm = normalizeRecognitionTitle(metadata.title);
  return papers
    .flatMap((paper): PossibleDuplicate[] => {
      if (!paper.title) return [];
      const otherFamily = firstFamily(paper);
      if (family && otherFamily && family !== otherFamily) return [];
      if (
        metadata.publication_year !== null &&
        paper.publication_year !== null &&
        Math.abs(metadata.publication_year - paper.publication_year) > 1
      )
        return [];
      const candidateNorm = normalizeRecognitionTitle(paper.title);
      if (isExplicitNonDuplicateTitles(incomingNorm, candidateNorm)) return [];
      const similarity = recognitionSimilarity(metadata.title!, paper.title);
      return similarity < 0.9
        ? []
        : [
            {
              literature_id: paper.literature_id,
              title: paper.title,
              first_author: paper.authors[0]?.display_name ?? null,
              publication_year: paper.publication_year,
              similarity,
            },
          ];
    })
    .sort(
      (a, b) =>
        b.similarity - a.similarity ||
        (a.literature_id < b.literature_id
          ? -1
          : a.literature_id > b.literature_id
            ? 1
            : 0),
    )
    .slice(0, 3);
}

type IdentityPreview = Awaited<
  ReturnType<LiteratureIdentityService["preview"]>
>;
export class PossibleDuplicateService {
  constructor(
    private readonly readCandidates: (
      title: string,
    ) => Promise<
      readonly PossibleDuplicatePaper[] | PossibleDuplicateCandidateQueryResult
    >,
    private readonly identity: Pick<LiteratureIdentityService, "preview">,
    private readonly readRevision?: () => Promise<number>,
  ) {}
  /** Prefetch bounded candidates for one title outside the catalog write lock. */
  async prefetch(
    metadata: Pick<LiteratureMetadata, "identifiers" | "title">,
    hasSourceLibrary: boolean,
  ): Promise<PrefetchedDuplicateCandidates | null> {
    const title = metadata.title;
    if (hasSourceLibrary || metadata.identifiers.length || !title) return null;
    const loaded = await this.readCandidates(title);
    if (!("candidates" in loaded)) return null;
    return {
      title,
      revision: loaded.revision,
      candidates: loaded.candidates,
    };
  }
  async find(
    observation: MetadataObservation,
    hasSourceLibrary: boolean,
    options: {
      readonly assessment?: Pick<IdentityPreview, "disposition">;
      readonly prefetched?: PrefetchedDuplicateCandidates | null;
    } = {},
  ): Promise<readonly PossibleDuplicate[]> {
    const title = observation.metadata.title;
    if (hasSourceLibrary || observation.metadata.identifiers.length || !title)
      return [];
    const assessment =
      options.assessment ?? (await this.identity.preview(observation));
    if (assessment.disposition !== "created") return [];
    let candidates: readonly PossibleDuplicatePaper[];
    if (
      options.prefetched &&
      options.prefetched.title === title &&
      this.readRevision &&
      (await this.readRevision()) === options.prefetched.revision
    ) {
      candidates = options.prefetched.candidates;
    } else {
      const loaded = await this.readCandidates(title);
      candidates = "candidates" in loaded ? loaded.candidates : loaded;
    }
    return findPossibleDuplicates(observation.metadata, candidates);
  }
}
