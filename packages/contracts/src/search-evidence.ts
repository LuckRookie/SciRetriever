import { parseLiteratureId } from "./index.js";
import { exact, failField, parseSearchText } from "./search-request.js";
import type {
  UnifiedSearchGap,
  UnifiedSearchPassageHit,
} from "./unified-search.js";

export const SEARCH_EVIDENCE_MAX_PAPERS = 50;
export const SEARCH_EVIDENCE_MAX_PASSAGES = 50;

/** Why each paper of one result page was found. */
export interface SearchEvidenceRequest {
  readonly query: string;
  readonly literature_ids: readonly string[];
}
/** Every passage of one paper the query matches, in reading order. */
export interface SearchEvidencePassagesRequest {
  readonly query: string;
  readonly literature_id: string;
  readonly group: "body" | "references";
  readonly limit: number;
  readonly cursor: string | null;
}

/**
 * The formulas of an excerpt, and escaped characters, which are none: `$$…$$`,
 * or `$…$` where the opening `$` has no space after it and the closing one no
 * space before it. A digit after the closing `$` is allowed only when the
 * content has one of `_ ^ \ { }`: P2$_{1}$2 has a formula, "$5–$9" has none.
 */
export const EXCERPT_FORMULA =
  /\\.|\$\$(?:\\.|[^\\$]|\$(?!\$))+\$\$|\$(?![\s$])(?:\\.|[^\\$])*(?<!\s)\$(?!\d)|\$(?![\s$])(?=[^$]*[_^\\{}])(?:\\.|[^\\$])*(?<!\s)\$/gu;

/** Stands in an excerpt for a formula that is too long to be quoted. */
export const SEARCH_FORMULA_PLACEHOLDER = "（公式）";

/**
 * An excerpt of the text as printed, at most 300 characters and two "…".
 * Marks of headings, of links to an address and of bold words are gone where
 * they are sure to be marks; every other star, sign or bracket is content.
 */
export interface SearchExcerpt {
  /**
   * Formulas are what `EXCERPT_FORMULA` finds.
   * There is never a part of a formula: it is whole or left out, and one longer
   * than an excerpt is a `SEARCH_FORMULA_PLACEHOLDER` in the text around it.
   */
  readonly snippet: string;
  /**
   * `[start, end)` of the matched words in `snippet`, in UTF-16 units, sorted
   * and apart. A match inside a formula covers the whole formula, or the
   * placeholder that stands for it.
   */
  readonly matches: readonly (readonly [number, number])[];
}
/** A passage of a parsed text. */
export interface SearchEvidenceTextPassage
  extends SearchExcerpt,
    Pick<
      UnifiedSearchPassageHit,
      | "document_version_id"
      | "representation_sha256"
      | "asset_id"
      | "unit_start_utf8"
      | "unit_end_utf8"
      | "section_id"
      | "section_title"
      | "text_level"
      | "in_references"
      | "matched"
      | "language"
    > {
  /** One-based; null when the text keeps no page regions. */
  readonly page: number | null;
}
/**
 * A passage of a PDF that is not parsed, in the PDF's own text: nobody has
 * proofread it, and it is no draft either. One page counts as one match.
 */
export interface SearchEvidencePdfPassage extends SearchExcerpt {
  readonly document_version_id: null;
  readonly asset_id: string;
  readonly asset_sha256: string;
  /** One-based; the range counts UTF-8 bytes in that page's own text. */
  readonly page: number;
  readonly unit_start_utf8: number;
  readonly unit_end_utf8: number;
  readonly section_title: null;
  readonly in_references?: true;
  /** It is not the paper's main PDF. */
  readonly supplementary?: true;
  readonly matched?: never;
  readonly language?: never;
}
export type SearchEvidencePassage =
  | SearchEvidenceTextPassage
  | SearchEvidencePdfPassage;
export interface SearchEvidenceResult extends SearchExcerpt {
  readonly result_id: string;
  readonly record_id: string;
  readonly processor_id: string;
  readonly freshness: "current" | "stale";
}
export interface SearchEvidencePassageCounts {
  /** References included. */
  readonly total: number;
  readonly references: number;
  /** The paper has more matches than are looked at: the counts are "at least". */
  readonly truncated: boolean;
}
export interface SearchEvidenceItem {
  readonly literature_id: string;
  /** Null when they cannot be read, which `gaps` explains. */
  readonly passages:
    | (SearchEvidencePassageCounts & {
        readonly best: SearchEvidencePassage | null;
      })
    | null;
  /** Records of results made from this paper alone; null as `passages`. */
  readonly results: {
    readonly total: number;
    readonly truncated: boolean;
    readonly best: SearchEvidenceResult | null;
  } | null;
  /** Null when no word of the query is in the abstract. */
  readonly abstract: SearchExcerpt | null;
}
export interface SearchEvidenceResponse {
  /** In the order asked for; papers that are not there are only in `gaps`. */
  readonly items: readonly SearchEvidenceItem[];
  readonly gaps: readonly UnifiedSearchGap[];
}
export interface SearchEvidencePassagesResponse {
  readonly literature_id: string;
  readonly counts: SearchEvidencePassageCounts | null;
  readonly items: readonly SearchEvidencePassage[];
  /**
   * The whole abstract as `snippet`, on one line and never cut, with the same
   * marks as any excerpt: `matches` is empty when no word of the query is in
   * it. Null when the paper has no abstract, or is not there (`gaps`).
   */
  readonly abstract: SearchExcerpt | null;
  readonly gaps: readonly UnifiedSearchGap[];
  readonly next_cursor: string | null;
}

export function parseSearchEvidenceRequest(
  value: unknown,
): SearchEvidenceRequest {
  const r = exact(value, ["query", "literature_ids"]);
  const ids = r.literature_ids;
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > SEARCH_EVIDENCE_MAX_PAPERS ||
    new Set(ids).size !== ids.length
  )
    failField(
      "literature_ids",
      `must hold 1 to ${SEARCH_EVIDENCE_MAX_PAPERS} different ids`,
    );
  return {
    query: parseSearchText(r.query),
    literature_ids: ids.map((id) => String(parseLiteratureId(id))),
  };
}
export function parseSearchEvidencePassagesRequest(
  value: unknown,
): SearchEvidencePassagesRequest {
  const r = exact(
    {
      group: "body",
      limit: 20,
      cursor: null,
      ...(value as Record<string, unknown>),
    },
    ["query", "literature_id", "group", "limit", "cursor"],
  );
  const { group, limit, cursor } = r;
  if (group !== "body" && group !== "references")
    failField("group", "must be 'body' or 'references'");
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SEARCH_EVIDENCE_MAX_PASSAGES
  )
    failField(
      "limit",
      `must be an integer between 1 and ${SEARCH_EVIDENCE_MAX_PASSAGES}`,
    );
  if (
    cursor !== null &&
    (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,1024}$/u.test(cursor))
  )
    failField("cursor", "must be a cursor string or null");
  return {
    query: parseSearchText(r.query),
    literature_id: String(parseLiteratureId(r.literature_id)),
    group,
    limit,
    cursor,
  };
}
