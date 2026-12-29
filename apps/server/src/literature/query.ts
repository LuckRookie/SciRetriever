import {
  parseLibraryFacetsRequest,
  parseAcquirePdfSelector,
  parseIntakeBatchQuery,
  parseIntakeBatchSummaryQuery,
  type IntakeBatchSummaryPage,
  type IntakeBatchSummaryQuery,
  type LibraryFacets,
} from "@sciretriever/contracts";
import {
  canonicalJsonBytes,
  ContractValidationError,
  parseLiteratureBibliographySummary,
  type LiteratureBibliographySummary,
  LITERATURE_STATUSES,
  LIBRARY_SORT_SCOPE_LIMIT,
  searchesFullText,
  RELEVANCE_RESULT_LIMIT,
  type LibraryCounts,
  type LibraryExactCount,
  type LibraryExactCountRequest,
  type LibrarySearchTotal,
  parseLibraryExactCountRequest,
  parseLibrarySearchTotal,
  parseLibraryQuery,
  parseLibrarySearchRequest,
  parseLiteratureDetail,
  parseLiteratureId,
  parseLiteratureReferenceRequest,
  parseReferenceId,
  parseUtcTimestamp,
  sha256,
  type LibraryQuery,
  type LibrarySearchPage,
  type LibrarySort,
  type LiteratureDetail,
  type LiteratureId,
  type LiteratureReferencePage,
  type LiteratureReferenceRequest,
  type LiteratureSearchItem,
  type MetaLiteratureId,
  draftSortFields,
  resolveQueryMaterialLevels,
  type MaterialLevel,
  type ReferenceDetail,
} from "@sciretriever/contracts";
import {
  isWorksetTimeSort,
  libraryWorksetTimeSort,
  type LibrarySearchWindow,
  type LibraryPageStart,
  type LibraryPageWindow,
} from "./library-workset-order.js";
export type * from "./library-workset-order.js";
import {
  sortCursorSpec,
  sortItemValue,
  sortPositionPayload,
  validSortCursorValue,
} from "./library-sort-keys.js";
import {
  canonical,
  compareText,
  decodeWindowCursor,
  digest,
  nextWindow,
  fail,
  LiteratureQueryError,
  object,
  parseHitWindow,
  parseLibrarySearchWindow,
  unique,
} from "./library-cursor.js";
import {
  decodePlace,
  encodePlace,
  inTypedWords,
  phrasingsOf,
  type PartialMatches,
  type PartialSearchPage,
  type PartialSearchRequest,
  type Phrasing,
} from "./partial-search.js";
import { queryWords, wordMatches } from "./query-words.js";
export {
  LiteratureQueryError,
  parseLibraryPageWindow,
} from "./library-cursor.js";
import { normalizeQueryText } from "./unicode-casefold.js";
import type {
  ReferencePageRequest,
  ReferencePageSnapshot,
} from "../storage/sqlite/reference-query.js";
import type {
  CompletionCandidateRow,
  CompletionSelectionPage,
  ExportLiteratureRecord,
} from "../storage/sqlite/worker.js";

export interface SearchSnapshotRow {
  readonly item: LiteratureSearchItem;
  readonly relevance: number | null;
  readonly workset_at?: string | null;
  readonly discovery_run_ids: readonly string[];
  readonly has_pdf_exhaustion: boolean;
  readonly tag_match?: boolean;
  readonly scope_match?: boolean;
}
export interface PdfSelectionOptions {
  /** Preview counts only: skip loading eligible target rows. */
  readonly previewOnly?: boolean;
  /** Continuation cursor returned by a prior selection page. */
  readonly after?: Position | null;
  /** Page size when streaming frozen targets. */
  readonly pageSize?: number;
  /** For parsing: also what has no whole translation into this language (spec 9.11). */
  readonly translate?: import("@sciretriever/contracts").TranslationLanguage;
}
export interface PdfSelectionRequest extends PdfSelectionOptions {
  readonly selector: import("@sciretriever/contracts").AcquirePdfSelector;
  readonly ftsQuery: string | null;
  readonly judged?: LibraryPageQuery["judged"];
}
/** Judge these, then ask again: nothing was selected yet. */
interface Unjudged {
  readonly unjudged?: readonly PassageOnlyPaper[];
}
export interface PdfSelection extends Unjudged {
  readonly counts: import("@sciretriever/contracts").AcquirePdfCounts;
  readonly items: readonly {
    readonly literature_id: import("@sciretriever/contracts").LiteratureId;
    readonly version_role: import("@sciretriever/contracts").VersionRole;
  }[];
  readonly next_cursor?: Position | null;
}
export interface ParseDocumentSelection extends Unjudged {
  readonly counts: import("@sciretriever/contracts").ParseDocumentCounts;
  readonly items: PdfSelection["items"];
  readonly next_cursor?: Position | null;
}
export interface LibraryRowsPage extends LibrarySearchTotal, Unjudged {
  readonly rows: readonly SearchSnapshotRow[];
  readonly tag_backfill_pending?: number;
  readonly ranking_id?: string;
  readonly relevance_scored_count?: number;
  readonly search_window?: LibraryPageWindow;
  /** Of a search by `phrasings`. */
  readonly partial?: PartialMatches;
  /** How many a search with `leaveOutPeerReviews` had found. */
  readonly peer_reviews?: number;
}
export interface LibraryQueryRepository {
  literatureBibliographies?(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly unknown[]>;
  intakeBatches?(
    value: unknown,
  ): Promise<
    | import("@sciretriever/contracts").IntakeBatch
    | import("@sciretriever/contracts").IntakeBatchPage
  >;
  intakeBatchSummaries?(
    request: IntakeBatchSummaryQuery["request"],
    signal?: AbortSignal,
  ): Promise<IntakeBatchSummaryPage>;
  libraryFacets?(
    query: LibraryQuery,
    limit: number,
    ftsQuery: string | null,
    signal?: AbortSignal,
    windowStart?: LibraryPageStart,
  ): Promise<LibraryFacets>;
  acquirePdfSelection?(
    request: PdfSelectionRequest,
    signal?: AbortSignal,
  ): Promise<PdfSelection>;
  parseDocumentSelection?(
    request: PdfSelectionRequest,
    signal?: AbortSignal,
  ): Promise<ParseDocumentSelection>;
  libraryCounts(
    query: LibraryQuery,
    ftsQuery: string | null,
    signal?: AbortSignal,
    windowStart?: LibraryPageStart,
  ): Promise<LibraryCounts>;
  libraryExactCount?(
    request: LibraryExactCountRequest,
    ftsQuery: string | null,
    signal?: AbortSignal,
  ): Promise<LibraryExactCount>;
  librarySearchPage(
    request: LibraryPageQuery,
    signal?: AbortSignal,
  ): Promise<LibraryRowsPage>;
  literatureDetailSnapshot(literatureId: string): Promise<{
    readonly detail: unknown;
  } | null>;
  librarySnapshot(
    ftsQuery: string | null,
    discoveryRunIds?: readonly string[],
    includeOtherVersions?: boolean,
    literatureIds?: readonly string[],
    metaLiteratureIds?: readonly string[],
    tags?: LibraryQuery["tags"],
    scope?: LibraryQuery,
  ): Promise<readonly SearchSnapshotRow[]>;
  withReadSnapshot?<T>(
    consume: (reader: LibraryQueryRepository) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  libraryCompletionPage?(
    query: LibraryQuery,
    ftsQuery: string | null,
    afterLiteratureId: string | null,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<CompletionSelectionPage>;
  openSelectionCursor?(
    options: {
      readonly mode: "search" | "selection" | "export";
      readonly query: LibraryQuery;
      readonly ftsQuery: string | null;
      readonly sort: "publication-year-desc" | "relevance";
      readonly deduplicateByMeta?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<string>;
  nextSelectionCursor?(
    cursorId: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly mode: "search";
        readonly rows: readonly SearchSnapshotRow[];
        readonly done: boolean;
      }
    | {
        readonly mode: "selection";
        readonly matches: readonly SearchSnapshotRow[];
        readonly members: readonly SearchSnapshotRow[];
        readonly done: boolean;
      }
    | {
        readonly mode: "export";
        readonly items: readonly ExportLiteratureRecord[];
        readonly done: boolean;
      }
  >;
  closeSelectionCursor?(cursorId: string): Promise<void>;
  libraryExportTargets?(
    selection:
      | { readonly literatureIds: readonly string[] }
      | { readonly metaLiteratureIds: readonly string[] },
    signal?: AbortSignal,
  ): Promise<readonly ExportLiteratureRecord[]>;
  referenceQuerySnapshot(selection: {
    readonly reference_id: string;
  }): Promise<readonly ReferenceDetail[] | null>;
  referencePage?(
    request: ReferencePageRequest,
  ): Promise<ReferencePageSnapshot | null>;
}
export interface LiteratureArtifactReader {
  read(reference: string, maxBytes: number): Promise<Uint8Array>;
}
/** Matching versions and their complete Meta membership from one read snapshot. */
export interface LiteratureSelectionSnapshot {
  readonly matches: readonly LiteratureSearchItem[];
  readonly members: readonly LiteratureSearchItem[];
}
export class LiteratureNotFoundError extends Error {
  readonly code = "literature-not-found";
  constructor() {
    super("requested literature or reference was not found");
  }
}
export class LibrarySortScopeLimitError extends Error {
  readonly code = LIBRARY_SORT_SCOPE_LIMIT;
  constructor() {
    super("narrow the library query or choose a supported sort");
  }
}
/** The distinct words of a query, as the index writes them (scoring, emptiness). */
export function queryTerms(value: string): readonly string[] {
  const terms = queryWords(value).flatMap(([typed, ...others]) => [
    ...typed!,
    ...others.map((phrase) => phrase.join(" ")),
  ]);
  return [...new Set(terms)];
}
/** The FTS5 MATCH of a query: every word is required (spec 9.7). */
export function ftsMatchQuery(value: string): string {
  return wordMatches(queryWords(value)).join(" AND ");
}
function libraryFtsMatch(text: string | null): string | null {
  return text === null ? null : ftsMatchQuery(text);
}
export function browseQuery(q: LibraryQuery): LibraryQuery {
  const listing =
    q.text === null &&
    q.title === null &&
    q.author === null &&
    q.venue === null &&
    q.publisher === null &&
    !q.identifiers.length &&
    !q.author_orcids.length &&
    !q.discovery_run_ids.length &&
    !q.intake_batch_ids.length;
  // Recent reading and recently deleted include candidates as well as library items.
  return listing &&
    !q.recently_opened &&
    !q.deleted &&
    q.collection_scope === undefined
    ? { ...q, collection_scope: "collected" }
    : q;
}
export function applyBrowseQueryArgs(
  args: Record<string, unknown>,
  toolName?: string,
): unknown {
  if (Object.hasOwn(args, "request")) return args.request;
  if (
    toolName !== undefined &&
    toolName !== "library_counts" &&
    !(toolName === "library_exact_count" && args.kind === "counts")
  )
    return args;
  if (
    !Object.hasOwn(args, "query") ||
    !args.query ||
    typeof args.query !== "object" ||
    Array.isArray(args.query)
  )
    return args;
  const parsed = parseLibrarySearchRequest({ query: args.query }).query;
  const effective = browseQuery(parsed);
  if (effective.collection_scope === parsed.collection_scope) return args;
  return {
    ...args,
    query: {
      ...(args.query as Record<string, unknown>),
      collection_scope: effective.collection_scope,
    },
  };
}
export function queryFingerprint(query: LibraryQuery): string {
  const contains = (value: string | null) =>
    value === null ? null : normalizeQueryText(value);
  const identifiers = [
    ...new Map(
      query.identifiers.map((item) => [
        `${item.namespace}\u0000${item.value}`,
        item,
      ]),
    ).values(),
  ].sort(
    (a, b) =>
      compareText(a.namespace, b.namespace) || compareText(a.value, b.value),
  );
  return digest({
    author: contains(query.author),
    author_orcids: unique(query.author_orcids),
    discovery_run_ids: unique(query.discovery_run_ids),
    ...(query.collection_scope === "collected" ||
    query.collection_scope === "candidates"
      ? { collection_scope: query.collection_scope }
      : {}),
    ...(query.intake_batch_ids?.length
      ? { intake_batch_ids: unique(query.intake_batch_ids) }
      : {}),
    ...(query.subject_terms?.length
      ? { subject_terms: unique(query.subject_terms.map(normalizeQueryText)) }
      : {}),
    ...(query.tags?.ids.length
      ? { tags: { ids: unique(query.tags.ids), mode: query.tags.mode } }
      : {}),
    publication_forms: unique(query.publication_forms),
    article_kinds: unique(query.article_kinds),
    identifiers,
    keywords: unique(query.keywords),
    languages: unique(query.languages),
    missing_steps: unique(query.missing_steps),
    needs_manual_pdf: query.needs_manual_pdf,
    publication_year_from: query.publication_year_from,
    publication_year_to: query.publication_year_to,
    publisher: contains(query.publisher),
    schema: "sciretriever-library-query-v1",
    ...(query.folder ? { folder: query.folder } : {}),
    ...(query.recently_opened ? { recently_opened: true } : {}),
    ...(query.deleted ? { deleted: true } : {}),
    statuses: unique(query.statuses),
    text_terms: query.text === null ? null : unique(queryTerms(query.text)),
    title: contains(query.title),
    venue: contains(query.venue),
    version_roles: unique(query.version_roles),
    ...(query.match_in ? { match_in: query.match_in } : {}),
    ...(query.min_material_level
      ? { min_material_level: query.min_material_level }
      : {}),
    ...(query.text_levels?.length
      ? { text_levels: unique(query.text_levels) }
      : {}),
    ...Object.fromEntries(
      (
        [
          "has_primary_pdf",
          "needs_metadata",
          "has_draft_differences",
          "has_image_only_pages",
          "cited_by_results",
          "has_unfound_citations",
        ] as const
      )
        .filter((key) => typeof query[key] === "boolean")
        .map((key) => [key, query[key]]),
    ),
  });
}
export interface Position {
  readonly literature_id: string;
  readonly value: string | number | null;
  readonly secondary?: number | null;
  readonly total?: Pick<LibrarySearchTotal, "total_count" | "count_truncated">;
  readonly ranking_id?: string;
  readonly workset_at?: string | null;
  readonly search_window?: LibrarySearchWindow;
  readonly legacy_newest_rowid?: string;
}
export type LibraryEffectiveSort = LibrarySort | "deleted-desc";
export interface LibraryPageQuery {
  readonly query: LibraryQuery;
  readonly ftsQuery: string | null;
  readonly sort: LibraryEffectiveSort;
  readonly after: Position | null;
  readonly limit: number;
  readonly windowStart?: LibraryPageStart;
  readonly fullRelevance?: true;
  readonly relevanceForLargeScope?: true;
  readonly rankingKey?: string;
  /** Sent when the caller can tell which papers match only in their references. */
  readonly judged?: {
    readonly ranking_id: string | null;
    readonly papers: readonly {
      readonly literature_id: string;
      readonly references_only: boolean;
      /** Those of its passages that stand in the reference list. */
      readonly in_references?: PassageOnlyPaper["passages"];
    }[];
  };
  /** Papers that lack some of the words are found too (`findPartly`). */
  readonly phrasings?: readonly Phrasing[];
  /** Without the candidates that are records of a peer review. */
  readonly leaveOutPeerReviews?: boolean;
}
/** A paper found by its full text alone, with every passage that matched. */
export interface PassageOnlyPaper {
  readonly literature_id: string;
  readonly passages: readonly {
    readonly document_version_id: string;
    readonly unit_ordinal: number;
  }[];
}
export interface LibraryCollectRequest {
  readonly selector: import("@sciretriever/contracts").CollectLiteraturesRequest["selector"];
  readonly ftsQuery: string | null;
}
function position(
  row: SearchSnapshotRow,
  sort: LibraryEffectiveSort,
): Position {
  const l = row.item.literature;
  const fields = sort === "deleted-desc" ? undefined : draftSortFields(sort),
    facts = row.item.draft_facts;
  if (fields)
    return {
      literature_id: l.literature_id,
      value: facts?.[fields[0]!] ?? null,
      ...(fields.length === 2
        ? { secondary: facts?.[fields[1]!] ?? null }
        : {}),
    };
  if (sort === "relevance" && row.workset_at !== undefined)
    return {
      literature_id: l.literature_id,
      value: null,
      workset_at: row.workset_at,
    };
  return {
    literature_id: l.literature_id,
    value: sortItemValue(row.item, row.relevance, sort),
  };
}
function compare(a: Position, b: Position, sort: LibraryEffectiveSort): number {
  if (a.value === null && b.value !== null) return 1;
  if (b.value === null && a.value !== null) return -1;
  let result = 0;
  if (a.value !== null && b.value !== null)
    result =
      typeof a.value === "string" && typeof b.value === "string"
        ? compareText(a.value, b.value)
        : a.value < b.value
          ? -1
          : a.value > b.value
            ? 1
            : 0;
  if (sort.endsWith("desc")) result = -result;
  if (
    !result &&
    (sort === "deleted-desc" ? undefined : draftSortFields(sort))?.length ===
      2 &&
    a.value !== null &&
    b.value !== null
  )
    result = b.secondary! - a.secondary!;
  return result || compareText(a.literature_id, b.literature_id);
}
function positionPayload(p: Position, sort: LibraryEffectiveSort): object {
  const fields = sort === "deleted-desc" ? undefined : draftSortFields(sort);
  if (fields)
    return {
      literature_id: p.literature_id,
      value: p.value,
      ...(fields.length === 2 ? { secondary: p.secondary } : {}),
      facts_is_null: p.value === null,
    };
  return sortPositionPayload(p.literature_id, p.value, p.workset_at, sort);
}
function encodePosition(
  p: Position,
  query: LibraryQuery,
  sort: LibraryEffectiveSort,
  total: NonNullable<Position["total"]>,
  rankingId?: string,
  window?: LibrarySearchWindow,
  laterWindow?: string,
): string {
  const unscored = p.workset_at !== undefined;
  const typedWindow = window && ("side" in window || unscored);
  const core = {
    kind: "library-search",
    payload: {
      position: positionPayload(p, sort),
      query_fingerprint: pageFingerprint(query, laterWindow),
      sort,
      total,
      ...(window
        ? { ranking_id: rankingId ?? null, search_window: window }
        : unscored
          ? { ranking_id: rankingId ?? null }
          : rankingId
            ? { ranking_id: rankingId }
            : {}),
    },
    version: typedWindow ? 7 : unscored ? 6 : window ? 5 : rankingId ? 3 : 2,
  };
  return Buffer.from(canonical({ checksum: digest(core), ...core })).toString(
    "base64url",
  );
}
/** A page inside a later window of several places is only read there. */
const pageFingerprint = (query: LibraryQuery, window?: string) =>
  window ? digest([queryFingerprint(query), window]) : queryFingerprint(query);

function decodePosition(
  cursor: string,
  query: LibraryQuery,
  sort: LibraryEffectiveSort,
  laterWindow?: string,
): Position {
  try {
    if (cursor.length > 65536 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) fail();
    const raw = Buffer.from(cursor, "base64url");
    if (raw.toString("base64url") !== cursor) fail();
    const e = object(JSON.parse(raw.toString("utf8")), [
      "checksum",
      "kind",
      "payload",
      "version",
    ]);
    if (
      canonical(e) !== raw.toString("utf8") ||
      (e.version !== 1 &&
        e.version !== 2 &&
        e.version !== 3 &&
        e.version !== 4 &&
        e.version !== 5 &&
        e.version !== 6 &&
        e.version !== 7) ||
      e.kind !== "library-search" ||
      digest({ kind: e.kind, payload: e.payload, version: e.version }) !==
        e.checksum
    )
      fail();
    const payload = object(e.payload, [
      "position",
      "query_fingerprint",
      "sort",
      ...(e.version !== 1 ? ["total"] : []),
      ...(Number(e.version) >= 3 ? ["ranking_id"] : []),
      ...(e.version === 4 ? ["candidate_window"] : []),
      ...(e.version === 5 || e.version === 7 ? ["search_window"] : []),
    ]);
    if (
      payload.query_fingerprint !== pageFingerprint(query, laterWindow) ||
      payload.sort !== sort
    )
      fail();
    const total =
      e.version !== 1 ? parseLibrarySearchTotal(payload.total) : undefined;
    const rankingId = payload.ranking_id;
    const unscored =
      e.version === 6 ||
      (e.version === 7 &&
        !!payload.position &&
        typeof payload.position === "object" &&
        Object.hasOwn(payload.position, "workset_at"));
    if (
      ((e.version === 3 || e.version === 4 || unscored) &&
        sort !== "relevance") ||
      (unscored && query.text === null)
    )
      fail();
    if (
      (e.version === 3 ||
        ((e.version === 4 || e.version === 5 || e.version === 7 || unscored) &&
          rankingId !== null)) &&
      (sort !== "relevance" ||
        typeof rankingId !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(rankingId))
    )
      fail();
    const searchWindow =
      e.version === 5 || e.version === 7
        ? parseLibrarySearchWindow(payload.search_window)
        : undefined;
    // V4 measured its limit after filtering. Rebase it to a raw window at
    // the old upper edge and recalculate its total with the new semantics.
    const legacy =
      e.version === 4
        ? parseHitWindow(
            object(payload.candidate_window, [
              "oldest_rowid",
              "newest_rowid",
              "limit",
            ]),
          )
        : undefined;
    const memberWindow = searchWindow && "side" in searchWindow;
    const timeSort = libraryWorksetTimeSort(query);
    if (
      (e.version === 5 && memberWindow) ||
      (e.version === 7 && (!timeSort || (!memberWindow && !unscored))) ||
      ((searchWindow || legacy) && query.text === null) ||
      (searchWindow?.scan_incomplete &&
        sort !== "relevance" &&
        !(memberWindow && isWorksetTimeSort(query, sort))) ||
      (total &&
        (total.status_updating ||
          total.counts_backfill_pending ||
          total.scan_incomplete))
    )
      fail();
    const metrics = sort === "deleted-desc" ? undefined : draftSortFields(sort);
    if (metrics) {
      const p = object(payload.position, [
        "literature_id",
        "value",
        "facts_is_null",
        ...(metrics.length === 2 ? ["secondary"] : []),
      ]);
      if (
        typeof p.literature_id !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(
          p.literature_id,
        ) ||
        p.facts_is_null !== (p.value === null) ||
        (p.value !== null &&
          (!Number.isSafeInteger(p.value) || Number(p.value) < 0))
      )
        fail();
      if (
        metrics.length === 2 &&
        (p.value === null
          ? p.secondary !== null
          : !Number.isSafeInteger(p.secondary) || Number(p.secondary) < 0)
      )
        fail();
      return {
        literature_id: p.literature_id,
        value: p.value as number | null,
        ...(total ? { total } : {}),
        ...(searchWindow ? { search_window: searchWindow } : {}),
        ...(metrics.length === 2
          ? { secondary: p.secondary as number | null }
          : {}),
      };
    }
    const { field, flag, kind } = sortCursorSpec(sort, unscored);
    const p = object(
      payload.position,
      flag ? ["literature_id", field, flag] : ["literature_id", field],
    );
    if (
      typeof p.literature_id !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(p.literature_id)
    )
      fail();
    const value = p[field];
    if (flag && p[flag] !== (value === null)) fail();
    if (!validSortCursorValue(kind, value, parseUtcTimestamp)) fail();
    return {
      literature_id: p.literature_id,
      value: unscored ? null : (value as Position["value"]),
      ...(unscored ? { workset_at: value as string | null } : {}),
      ...(total && !legacy ? { total } : {}),
      ...(typeof rankingId === "string" && !legacy
        ? { ranking_id: rankingId }
        : {}),
      ...(searchWindow ? { search_window: searchWindow } : {}),
      ...(legacy ? { legacy_newest_rowid: legacy.newest_rowid } : {}),
    };
  } catch {
    return fail();
  }
}
function matches(row: SearchSnapshotRow, q: LibraryQuery): boolean {
  const l = row.item.literature,
    m = l.metadata;
  const contains = (actual: string | null, wanted: string | null) =>
    wanted === null ||
    (actual !== null &&
      normalizeQueryText(actual).includes(normalizeQueryText(wanted)));
  const any = (wanted: readonly unknown[], actual: readonly unknown[]) =>
    !wanted.length || wanted.some((value) => actual.includes(value));
  const allowedLevels = resolveQueryMaterialLevels(q);
  const rowLevel: MaterialLevel = row.item.material_level;
  return (
    (q.needs_metadata === undefined ||
      row.item.needs_metadata === q.needs_metadata) &&
    (allowedLevels === null || allowedLevels.includes(rowLevel)) &&
    (
      [
        ["has_draft_differences", "differs_segments"],
        ["has_image_only_pages", "image_only_pages"],
        ["cited_by_results", "citing_results"],
        ["has_unfound_citations", "unfound_citations"],
      ] as const
    ).every(
      ([key, field]) =>
        typeof q[key] !== "boolean" ||
        (row.item.draft_facts != null &&
          row.item.draft_facts[field] > 0 === q[key]),
    ) &&
    contains(m.title, q.title) &&
    contains(m.venue, q.venue) &&
    contains(m.publisher, q.publisher) &&
    (q.author === null ||
      m.authors.some((a) =>
        [a.display_name, a.given_name, a.family_name].some((name) =>
          contains(name, q.author),
        ),
      )) &&
    any(
      q.author_orcids,
      m.authors.map((a) => a.orcid),
    ) &&
    (!q.identifiers.length ||
      q.identifiers.some((wanted) =>
        m.identifiers.some(
          (actual) =>
            wanted.namespace === actual.namespace &&
            wanted.value === actual.value,
        ),
      )) &&
    (q.publication_year_from === null ||
      (m.publication_year !== null &&
        m.publication_year >= q.publication_year_from)) &&
    (q.publication_year_to === null ||
      (m.publication_year !== null &&
        m.publication_year <= q.publication_year_to)) &&
    any(q.publication_forms, [m.publication_form]) &&
    any(q.article_kinds, [m.article_kind]) &&
    any(q.languages, [m.language]) &&
    q.keywords.every((value) =>
      m.keywords.some(
        (k) => normalizeQueryText(k) === normalizeQueryText(value),
      ),
    ) &&
    (q.subject_terms ?? []).every((value) =>
      m.subject_terms.some(
        (k) => normalizeQueryText(k) === normalizeQueryText(value),
      ),
    ) &&
    any(q.version_roles, [l.version_role]) &&
    any(q.statuses, [l.status]) &&
    any(q.missing_steps, [row.item.missing_step]) &&
    (q.needs_manual_pdf === null ||
      (q.needs_manual_pdf
        ? row.item.needs_manual_pdf
        : !row.has_pdf_exhaustion)) &&
    any(q.discovery_run_ids, row.discovery_run_ids) &&
    (!q.tags?.ids.length || row.tag_match !== false)
  );
}
export type LiteratureDetailSnapshot = {
  readonly detail: unknown;
};
export async function verifyLiteratureDetailSnapshot(
  id: string,
  snapshot: LiteratureDetailSnapshot | null,
): Promise<LiteratureDetail> {
  if (snapshot === null) throw new LiteratureNotFoundError();
  const detail = await parseLiteratureDetail(snapshot.detail);
  if (
    detail.literature.literature_id !== id ||
    detail.meta_literature.meta_literature_id !==
      detail.literature.meta_literature_id ||
    (await sha256(canonicalJsonBytes(detail.literature.metadata))) !==
      detail.metadata_sha256
  )
    fail();
  if (
    detail.other_versions.some(
      (v) =>
        v.literature.literature_id === id ||
        v.literature.meta_literature_id !==
          detail.literature.meta_literature_id,
    )
  )
    fail();
  for (const asset of [
    ...detail.additional_assets,
    ...(detail.primary_pdf ? [detail.primary_pdf] : []),
  ])
    if (asset.literature_asset.literature_id !== id) fail();
  if (
    detail.primary_pdf &&
    (detail.primary_pdf.literature_asset.role !== "primary-pdf" ||
      detail.primary_pdf.asset.media_type !== "application/pdf")
  )
    fail();
  if (
    detail.additional_assets.some(
      (a) => a.literature_asset.role === "primary-pdf",
    )
  )
    fail();

  const metadata_observations = [...detail.metadata_observations].sort(
    (a, b) =>
      Date.parse(b.provenance.observed_at) -
        Date.parse(a.provenance.observed_at) ||
      compareText(a.observation_id, b.observation_id),
  );
  return Object.freeze({
    ...detail,
    metadata_observations: Object.freeze(metadata_observations),
  });
}
const leftOut = ({ peer_reviews }: Pick<LibraryRowsPage, "peer_reviews">) =>
  peer_reviews === undefined ? {} : { peer_reviews };
const matchIndexFlags = (page: LibraryRowsPage) => ({
  ...(page.match_index_stale && { match_index_stale: true as const }),
  ...(page.match_index_unavailable && {
    match_index_unavailable: true as const,
  }),
});
export class LiteratureQueryService {
  constructor(private readonly repository: LibraryQueryRepository) {}
  /** Public current identifiers/title/year read, sharing the repository's snapshot. */
  async bibliographies(
    values: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<readonly LiteratureBibliographySummary[]> {
    if (!this.repository.literatureBibliographies || values.length > 1000)
      fail();
    const ids = [...new Set(values.map((value) => parseLiteratureId(value)))];
    const rows = (
      await this.repository.literatureBibliographies(ids, signal)
    ).map(parseLiteratureBibliographySummary);
    if (
      rows.length !== ids.length ||
      new Set(rows.map((row) => row.literature_id)).size !== ids.length ||
      rows.some((row) => !ids.includes(row.literature_id))
    )
      throw new LiteratureNotFoundError();
    return rows;
  }
  intakeBatches(value: unknown) {
    if (!this.repository.intakeBatches) throw new LiteratureQueryError();
    return this.repository.intakeBatches(parseIntakeBatchQuery(value));
  }
  intakeBatchSummaries(value: unknown, signal?: AbortSignal) {
    if (!this.repository.intakeBatchSummaries) throw new LiteratureQueryError();
    return this.repository.intakeBatchSummaries(
      parseIntakeBatchSummaryQuery(value).request,
      signal,
    );
  }
  async facets(value: unknown, signal?: AbortSignal) {
    if (!this.repository.libraryFacets) throw new LiteratureQueryError();
    const r = parseLibraryFacetsRequest(value);
    const query = browseQuery(r.query);
    const scope = query.collection_scope ?? "all";
    const ftsQuery = libraryFtsMatch(query.text);
    const windowStart = r.window_cursor
      ? decodeWindowCursor(r.window_cursor, query, ftsQuery)
      : undefined;
    if (ftsQuery === "")
      return {
        collection_scope: scope,
        total: 0,
        coverage: { tags: 0, keywords: 0, subject_terms: 0 },
        tags: [],
        keywords: [],
        subject_terms: [],
      } as LibraryFacets;
    const result = await this.repository.libraryFacets(
      query,
      r.limit,
      ftsQuery,
      signal,
      windowStart,
    );
    return { ...result, collection_scope: scope };
  }
  async pdfSelection(
    value: unknown,
    signal?: AbortSignal,
    options?: PdfSelectionOptions,
  ): Promise<PdfSelection> {
    if (!this.repository.acquirePdfSelection) throw new LiteratureQueryError();
    const parsed = parseAcquirePdfSelector(value);
    const selector =
      parsed.kind === "query"
        ? { ...parsed, query: browseQuery(parsed.query) }
        : parsed;
    const scope =
      selector.kind === "query"
        ? { collection_scope: selector.query.collection_scope ?? "all" }
        : {};
    if (
      selector.kind === "query" &&
      selector.query.text !== null &&
      queryTerms(selector.query.text).length === 0
    )
      return {
        counts: {
          ...scope,
          matched: 0,
          process: 0,
          skipped_has_pdf: 0,
          skipped_unavailable: 0,
          over_limit: 0,
        },
        items: [],
        ...(options?.pageSize !== undefined ? { next_cursor: null } : {}),
      };
    const ftsQuery =
      selector.kind !== "query" || selector.query.text === null
        ? null
        : ftsMatchQuery(selector.query.text);
    const result = await this.repository.acquirePdfSelection(
      { selector, ftsQuery, ...(options ?? {}) },
      signal,
    );
    return { ...result, counts: { ...result.counts, ...scope } };
  }
  async parseSelection(
    value: unknown,
    signal?: AbortSignal,
    options?: PdfSelectionOptions,
  ): Promise<ParseDocumentSelection> {
    if (!this.repository.parseDocumentSelection)
      throw new LiteratureQueryError();
    const parsed = parseAcquirePdfSelector(value);
    const selector =
      parsed.kind === "query"
        ? { ...parsed, query: browseQuery(parsed.query) }
        : parsed;
    const scope =
      selector.kind === "query"
        ? { collection_scope: selector.query.collection_scope ?? "all" }
        : {};
    const terms =
      selector.kind === "query" && selector.query.text !== null
        ? queryTerms(selector.query.text)
        : null;
    if (terms !== null && terms.length === 0)
      return {
        counts: {
          ...scope,
          matched: 0,
          process: 0,
          skipped_no_pdf: 0,
          skipped_parsed: 0,
          over_limit: 0,
        },
        items: [],
        ...(options?.pageSize !== undefined ? { next_cursor: null } : {}),
      } as ParseDocumentSelection;
    const result = await this.repository.parseDocumentSelection(
      {
        selector,
        ftsQuery:
          selector.kind === "query" && selector.query.text !== null
            ? ftsMatchQuery(selector.query.text)
            : null,
        ...(options ?? {}),
      },
      signal,
    );
    return { ...result, counts: { ...result.counts, ...scope } };
  }
  async detail(value: unknown): Promise<LiteratureDetail> {
    const id = parseLiteratureId(value);
    const snapshot = await this.repository.literatureDetailSnapshot(id);
    return verifyLiteratureDetailSnapshot(id, snapshot);
  }
  async referenceDetail(value: unknown): Promise<ReferenceDetail> {
    const reference_id = parseReferenceId(value);
    const rows = await this.repository.referenceQuerySnapshot({ reference_id });
    if (!rows?.length) throw new LiteratureNotFoundError();

    if (rows.length !== 1 || rows[0]!.reference.reference_id !== reference_id)
      fail();
    return rows[0]!;
  }
  /** One targeted, consistent snapshot for explicit Entry/Jobs selection. */
  async targetedSnapshot(
    selection:
      | { readonly literature_ids: readonly LiteratureId[] }
      | { readonly meta_literature_ids: readonly MetaLiteratureId[] },
  ): Promise<LibrarySearchPage> {
    const literatureIds =
      "literature_ids" in selection ? selection.literature_ids : [];
    const metaLiteratureIds =
      "meta_literature_ids" in selection ? selection.meta_literature_ids : [];
    const batchSize = 500;
    const totalIds = literatureIds.length || metaLiteratureIds.length;
    if (totalIds <= batchSize) {
      const rows = await this.repository.librarySnapshot(
        null,
        [],
        false,
        literatureIds,
        metaLiteratureIds,
      );
      const items = Object.freeze(rows.map((row) => row.item));
      return Object.freeze({
        items,
        total_count: items.length,
        next_cursor: null,
      });
    }
    const readAll = async (repo: LibraryQueryRepository) => {
      const items: LiteratureSearchItem[] = [];
      for (let offset = 0; offset < totalIds; offset += batchSize) {
        const rows = await repo.librarySnapshot(
          null,
          [],
          false,
          literatureIds.length
            ? literatureIds.slice(offset, offset + batchSize)
            : [],
          metaLiteratureIds.length
            ? metaLiteratureIds.slice(offset, offset + batchSize)
            : [],
        );
        for (const row of rows) items.push(row.item);
      }
      return Object.freeze({
        items: Object.freeze(items),
        total_count: items.length,
        next_cursor: null,
      });
    };
    return this.repository.withReadSnapshot
      ? this.repository.withReadSnapshot(readAll)
      : readAll(this.repository);
  }
  async references(value: unknown): Promise<LiteratureReferencePage> {
    const request = parseLiteratureReferenceRequest(value);
    const after =
      request.cursor === null
        ? null
        : decodeReferencePosition(request.cursor, request);
    if (!this.repository.referencePage) fail();
    const page = await this.repository.referencePage({
      literature_id: request.literature_id,
      direction: request.direction,
      limit: request.limit,
      after,
    });
    if (page === null) throw new LiteratureNotFoundError();
    const items = page.items.map((row) => {
      const endpointId =
        request.direction === "references"
          ? row.reference.source_literature_id
          : row.reference.target_literature_id;
      const relatedId =
        request.direction === "references"
          ? row.reference.target_literature_id
          : row.reference.source_literature_id;
      if (
        endpointId !== request.literature_id ||
        row.related_literature.literature.literature_id !== relatedId
      )
        fail();
      return Object.freeze({
        reference: row.reference,
        related_literature: row.related_literature,
        support_count: row.support_count,
      });
    });
    if (
      new Set(
        items.map((row) => row.related_literature.literature.literature_id),
      ).size !== items.length
    )
      fail();
    return Object.freeze({
      items: Object.freeze(items),
      total_count: page.total_count,
      next_cursor:
        page.has_more && items.length
          ? encodeReferencePosition(
              referencePosition(items.at(-1)!.related_literature),
              request,
            )
          : null,
    });
  }
  async counts(
    value: unknown,
    signal?: AbortSignal,
    windowCursor?: unknown,
  ): Promise<LibraryCounts> {
    signal?.throwIfAborted();
    const request = parseLibrarySearchRequest({
      query: value,
      ...(windowCursor === undefined ? {} : { window_cursor: windowCursor }),
    });
    const query = request.query;
    const scope = query.collection_scope ?? "all";
    const ftsQuery = libraryFtsMatch(query.text);
    const windowStart = request.window_cursor
      ? decodeWindowCursor(request.window_cursor, query, ftsQuery)
      : undefined;
    if (ftsQuery === "")
      return {
        collection_scope: scope,
        total: 0,
        recently_opened: 0,
        unavailable_pdf: 0,
        with_primary_pdf: 0,
        material_levels: { original: 0, text: 0, proofread: 0 },
        full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
        statuses: Object.fromEntries(
          LITERATURE_STATUSES.map((s) => [s, 0]),
        ) as Record<(typeof LITERATURE_STATUSES)[number], number>,
      };
    const result = await this.repository.libraryCounts(
      query,
      ftsQuery,
      signal,
      windowStart,
    );
    return { ...result, collection_scope: scope };
  }
  async exactCount(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<LibraryExactCount> {
    signal?.throwIfAborted();
    if (!this.repository.libraryExactCount) fail();
    const request = parseLibraryExactCountRequest(value);
    const query =
      request.kind === "search-total" || request.kind === "facets"
        ? browseQuery(request.query)
        : request.query;
    const scope = query.collection_scope ?? "all";
    const ftsQuery = query.text === null ? null : ftsMatchQuery(query.text);
    const result = await this.repository.libraryExactCount(
      { ...request, query },
      ftsQuery,
      signal,
    );
    if (result.kind === "counts")
      return {
        ...result,
        counts: { ...result.counts, collection_scope: scope },
      };
    if (result.kind === "facets")
      return {
        ...result,
        facets: { ...result.facets, collection_scope: scope },
      };
    return result;
  }
  /**
   * Papers that hold most of the words of one of several phrasings, those with
   * all of them first (retrieval 4.13). Lists and selections of the library
   * itself keep asking for every word.
   */
  async searchPartly(
    {
      query: conditions,
      texts,
      limit,
      cursor,
      leaveOutPeerReviews = false,
    }: PartialSearchRequest,
    signal?: AbortSignal,
  ): Promise<PartialSearchPage> {
    signal?.throwIfAborted();
    const phrasings = phrasingsOf(texts);
    const { query } = parseLibrarySearchRequest({
      query: { ...conditions, text: texts[0] },
      sort: "relevance",
      limit,
    });
    if (!phrasings.length)
      return {
        papers: [],
        total_count: 0,
        full_count: 0,
        absent: [],
        next_cursor: null,
      };
    const result = await this.repository.librarySearchPage(
      {
        ...{
          query,
          limit,
          sort: "relevance",
          ftsQuery: phrasings[0]!.phrasing.words[0]!,
        },
        phrasings: phrasings.map(({ phrasing }) => phrasing),
        leaveOutPeerReviews,
        after: cursor ? decodePlace(cursor) : null,
        rankingKey: digest([
          queryFingerprint(query),
          texts,
          leaveOutPeerReviews,
        ]),
      },
      signal,
    );
    signal?.throwIfAborted();
    const page = result.rows.slice(0, limit);
    const last = page.at(-1);
    const { full_count, full_records, incomplete } = result.partial!;
    return {
      ...inTypedWords(
        phrasings,
        result.partial!,
        page.map((row) => row.item),
      ),
      ...{ total_count: result.total_count, full_count },
      ...(full_records ? { full_records } : {}),
      ...(incomplete ? { incomplete } : {}),
      ...leftOut(result.partial!),
      ...matchIndexFlags(result),
      next_cursor:
        last && result.rows.length > limit
          ? encodePlace(position(last, "relevance"), result.ranking_id)
          : null,
    };
  }
  async search(
    value: unknown,
    signal?: AbortSignal,
    mode: "page" | "browse" | "selection" = "page",
    leaveOutPeerReviews = false,
  ): Promise<LibrarySearchPage & Pick<LibraryRowsPage, "peer_reviews">> {
    signal?.throwIfAborted();
    const rawInput =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const explicitDeletedSort =
      rawInput !== null && rawInput.sort === "deleted-desc";
    const parseInput = explicitDeletedSort
      ? Object.fromEntries(
          Object.entries(rawInput).filter(([k]) => k !== "sort"),
        )
      : value;
    const request = parseLibrarySearchRequest(parseInput);
    if (explicitDeletedSort && !request.query.deleted)
      throw new ContractValidationError();
    const query =
      mode === "browse" || mode === "selection"
        ? browseQuery(request.query)
        : request.query;
    // Task/batch/export selection never includes recently deleted papers.
    if (mode === "selection" && query.deleted)
      return Object.freeze({ items: [], total_count: 0, next_cursor: null });
    const ftsQuery = libraryFtsMatch(query.text);
    if (request.window_cursor && mode === "selection") fail();
    // Inside a later window of several places, a page cursor names it as well.
    const [cursor, laterWindow, ...more] = request.cursor?.split(".") ?? [];
    if (laterWindow === "" || more.length) fail();
    if (laterWindow && !searchesFullText(query)) fail();
    const windowCursor = laterWindow ?? request.window_cursor;
    const ownWindow = searchesFullText(query) ? windowCursor : undefined;
    const windowStart = windowCursor
      ? decodeWindowCursor(windowCursor, query, ftsQuery)
      : undefined;
    const defaultSort =
      !explicitDeletedSort &&
      !Object.hasOwn(value as object, "sort") &&
      mode !== "selection";
    const relevanceForLargeScope = defaultSort && query.text !== null;
    const worksetDefault =
      defaultSort && query.text === null
        ? libraryWorksetTimeSort(query)
        : undefined;
    let sort: LibraryEffectiveSort =
      explicitDeletedSort || (defaultSort && query.deleted)
        ? "deleted-desc"
        : worksetDefault === "collected-desc" || worksetDefault === "added-desc"
          ? worksetDefault
          : request.sort;
    let after: Position | null = null;
    if (request.cursor !== null) {
      try {
        after = decodePosition(cursor!, query, sort, laterWindow);
      } catch (error) {
        // An omitted sort can resume an older intake cursor or a ranked
        // cursor from a large text query with an implicit sort.
        if (
          !defaultSort ||
          (sort !== "collected-desc" &&
            sort !== "added-desc" &&
            !relevanceForLargeScope)
        )
          throw error;
        sort =
          sort === "collected-desc" || sort === "added-desc"
            ? "intake-desc"
            : "relevance";
        after = decodePosition(cursor!, query, sort, laterWindow);
      }
    }
    if (ftsQuery === "")
      return Object.freeze({ items: [], total_count: 0, next_cursor: null });
    const result = await this.repository.librarySearchPage(
      {
        ...{ query, ftsQuery, sort, after },
        limit: request.limit,
        ...(windowStart === undefined ? {} : { windowStart }),
        ...(relevanceForLargeScope
          ? { relevanceForLargeScope: true as const }
          : {}),
        ...(sort === "relevance" || relevanceForLargeScope
          ? { rankingKey: queryFingerprint(query) }
          : {}),
        ...(mode === "selection" ? { fullRelevance: true as const } : {}),
        ...(leaveOutPeerReviews ? { leaveOutPeerReviews } : {}),
      },
      signal,
    );
    signal?.throwIfAborted();
    const window = result.search_window;
    const incomplete = result.scan_incomplete || window?.scan_incomplete;
    const memberTime =
      window && "side" in window && isWorksetTimeSort(query, sort);
    if (
      result.ranking_id ||
      (relevanceForLargeScope &&
        !after &&
        (incomplete || result.count_truncated) &&
        !memberTime)
    )
      sort = "relevance";
    const page = result.rows.slice(0, request.limit);
    const total = {
      total_count: result.total_count,
      ...(result.count_truncated ? { count_truncated: true as const } : {}),
    };
    return Object.freeze({
      items: Object.freeze(page.map((row) => row.item)),
      ...total,
      ...(mode !== "selection" &&
      sort === "relevance" &&
      (result.total_count > RELEVANCE_RESULT_LIMIT || incomplete)
        ? { relevance_limit: RELEVANCE_RESULT_LIMIT }
        : {}),
      ...(result.relevance_scored_count === undefined
        ? {}
        : { relevance_scored_count: result.relevance_scored_count }),
      ...(incomplete ? { scan_incomplete: true as const } : {}),
      ...leftOut(result),
      ...matchIndexFlags(result),
      ...(ftsQuery && window?.scan_incomplete
        ? nextWindow(query, ftsQuery, window)
        : {}),
      ...(result.tag_backfill_pending === undefined
        ? {}
        : { tag_backfill_pending: result.tag_backfill_pending }),
      ...(result.status_updating ? { status_updating: true as const } : {}),
      ...(result.counts_backfill_pending
        ? { counts_backfill_pending: true as const }
        : {}),
      next_cursor:
        result.rows.length > request.limit && page.length
          ? encodePosition(
              position(page.at(-1)!, sort),
              query,
              sort,
              total,
              result.ranking_id,
              window && "limit" in window ? window : undefined,
              ownWindow,
            ) + (ownWindow ? `.${ownWindow}` : "")
          : null,
    });
  }

  /** Entry decides target eligibility; this read only supplies the complete version view. */
  async selectionSnapshot(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<LiteratureSelectionSnapshot> {
    const query = browseQuery(parseLibraryQuery(value));
    if (query.deleted)
      return Object.freeze({
        matches: Object.freeze([]),
        members: Object.freeze([]),
      });
    const terms = query.text === null ? null : queryTerms(query.text);
    if (terms?.length === 0)
      return Object.freeze({
        matches: Object.freeze([]),
        members: Object.freeze([]),
      });
    const ftsQuery = query.text === null ? null : ftsMatchQuery(query.text);
    const sort = query.text === null ? "publication-year-desc" : "relevance";
    if (
      this.repository.openSelectionCursor &&
      this.repository.nextSelectionCursor &&
      this.repository.closeSelectionCursor
    ) {
      const readAll = async (repo: LibraryQueryRepository) => {
        const cursorId = await repo.openSelectionCursor!(
          { mode: "selection", query, ftsQuery, sort },
          signal,
        );
        const matchedItems: LiteratureSearchItem[] = [];
        const memberItems: LiteratureSearchItem[] = [];
        try {
          for (;;) {
            signal?.throwIfAborted();
            const page = await repo.nextSelectionCursor!(cursorId, 500, signal);
            if (page.mode !== "selection") fail();
            for (const row of page.matches) matchedItems.push(row.item);
            for (const row of page.members) memberItems.push(row.item);
            if (page.done) break;
          }
        } finally {
          await repo.closeSelectionCursor!(cursorId).catch(() => undefined);
        }
        return Object.freeze({
          matches: Object.freeze(matchedItems),
          members: Object.freeze(memberItems),
        });
      };
      return this.repository.withReadSnapshot
        ? this.repository.withReadSnapshot(readAll, signal)
        : readAll(this.repository);
    }
    const rows = await this.repository.librarySnapshot(
      ftsQuery,
      query.discovery_run_ids,
      true,
      [],
      [],
      query.tags,
      query.folder ||
        query.collection_scope === "collected" ||
        query.collection_scope === "candidates" ||
        query.recently_opened ||
        query.intake_batch_ids?.length ||
        query.min_material_level ||
        typeof query.has_primary_pdf === "boolean" ||
        searchesFullText(query)
        ? query
        : undefined,
    );
    // Fallback for minimal non-SQLite test repositories that only implement librarySnapshot.
    const selected = rows.filter(
      (row) =>
        (terms === null || row.relevance !== null) &&
        row.scope_match !== false &&
        matches(row, query),
    );
    selected.sort((a, b) =>
      compare(position(a, sort), position(b, sort), sort),
    );
    const metas = new Set(
      selected.map((row) => row.item.literature.meta_literature_id),
    );
    return Object.freeze({
      matches: Object.freeze(selected.map((row) => row.item)),
      members: Object.freeze(
        rows
          .filter((row) => metas.has(row.item.literature.meta_literature_id))
          .map((row) => row.item),
      ),
    });
  }

  /** Stream bounded, DB-filtered and DB-sorted selection pages from one WAL read snapshot. */
  async forEachSelectionPage(
    value: unknown,
    consume: (items: readonly LiteratureSearchItem[]) => Promise<void> | void,
    options: { readonly pageSize?: number; readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    const query = browseQuery(parseLibraryQuery(value));
    if (query.deleted) return;
    const terms = query.text === null ? null : queryTerms(query.text);
    if (terms?.length === 0) return;
    const ftsQuery = query.text === null ? null : ftsMatchQuery(query.text);
    const sort = query.text === null ? "publication-year-desc" : "relevance";
    const pageSize = options.pageSize ?? 500;
    const signal = options.signal;
    if (
      this.repository.openSelectionCursor &&
      this.repository.nextSelectionCursor &&
      this.repository.closeSelectionCursor
    ) {
      const stream = async (repo: LibraryQueryRepository) => {
        const cursorId = await repo.openSelectionCursor!(
          { mode: "search", query, ftsQuery, sort },
          signal,
        );
        try {
          for (;;) {
            signal?.throwIfAborted();
            const page = await repo.nextSelectionCursor!(
              cursorId,
              pageSize,
              signal,
            );
            if (page.mode !== "search") fail();
            if (page.rows.length)
              await consume(page.rows.map((row) => row.item));
            if (page.done) break;
          }
        } finally {
          await repo.closeSelectionCursor!(cursorId).catch(() => undefined);
        }
      };
      if (this.repository.withReadSnapshot)
        await this.repository.withReadSnapshot(stream, signal);
      else await stream(this.repository);
      return;
    }
    let cursor: string | null = null;
    for (;;) {
      signal?.throwIfAborted();
      const page = await this.search(
        { query, sort, limit: pageSize, cursor },
        signal,
        "selection",
      );
      if (page.items.length) await consume(page.items);
      if (page.next_cursor === null) break;
      cursor = page.next_cursor;
    }
  }

  /** Stream primary-key-paginated completion candidates inside one WAL read snapshot. */
  async forEachCompletionPage(
    value: unknown,
    consume: (page: CompletionSelectionPage) => Promise<void> | void,
    options: { readonly pageSize?: number; readonly signal?: AbortSignal } = {},
  ): Promise<boolean> {
    if (!this.repository.libraryCompletionPage) return false;
    const query = browseQuery(parseLibraryQuery(value));
    const terms = query.text === null ? null : queryTerms(query.text);
    if (terms?.length === 0) return true;
    const ftsQuery = query.text === null ? null : ftsMatchQuery(query.text);
    const pageSize = options.pageSize ?? 500;
    const signal = options.signal;
    const stream = async (repo: LibraryQueryRepository) => {
      let after: string | null = null;
      for (;;) {
        signal?.throwIfAborted();
        const page = await repo.libraryCompletionPage!(
          query,
          ftsQuery,
          after,
          pageSize,
          signal,
        );
        if (page.matched_meta_ids.length || page.members.length)
          await consume(page);
        if (page.next_after_literature_id === null) break;
        after = page.next_after_literature_id;
      }
    };
    if (this.repository.withReadSnapshot)
      await this.repository.withReadSnapshot(stream, signal);
    else await stream(this.repository);
    return true;
  }

  /** Stream lightweight bibliography export pages inside one WAL read snapshot. */
  async forEachExportPage(
    selection:
      | { readonly kind: "query"; readonly query: LibraryQuery }
      | {
          readonly kind: "literatures";
          readonly literature_ids: readonly LiteratureId[];
        }
      | {
          readonly kind: "meta-literatures";
          readonly meta_literature_ids: readonly MetaLiteratureId[];
        },
    consume: (items: readonly ExportLiteratureRecord[]) => Promise<void> | void,
    options: { readonly pageSize?: number; readonly signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const pageSize = options.pageSize ?? 250;
    const signal = options.signal;
    if (selection.kind === "query") {
      if (
        !this.repository.openSelectionCursor ||
        !this.repository.nextSelectionCursor ||
        !this.repository.closeSelectionCursor
      )
        return false;
      const query = browseQuery(parseLibraryQuery(selection.query));
      const terms = query.text === null ? null : queryTerms(query.text);
      if (terms?.length === 0) return true;
      const ftsQuery = query.text === null ? null : ftsMatchQuery(query.text);
      const sort = query.text === null ? "publication-year-desc" : "relevance";
      const stream = async (repo: LibraryQueryRepository) => {
        const cursorId = await repo.openSelectionCursor!(
          {
            mode: "export",
            query,
            ftsQuery,
            sort,
            deduplicateByMeta: true,
          },
          signal,
        );
        try {
          for (;;) {
            signal?.throwIfAborted();
            const page = await repo.nextSelectionCursor!(
              cursorId,
              pageSize,
              signal,
            );
            if (page.mode !== "export") fail();
            if (page.items.length) await consume(page.items);
            if (page.done) break;
          }
        } finally {
          await repo.closeSelectionCursor!(cursorId).catch(() => undefined);
        }
      };
      if (this.repository.withReadSnapshot)
        await this.repository.withReadSnapshot(stream, signal);
      else await stream(this.repository);
      return true;
    }
    if (!this.repository.libraryExportTargets) return false;
    const streamTargeted = async (repo: LibraryQueryRepository) => {
      if (selection.kind === "literatures") {
        const ids = selection.literature_ids;
        for (let offset = 0; offset < ids.length; offset += pageSize) {
          signal?.throwIfAborted();
          const chunk = ids.slice(offset, offset + pageSize);
          const items = await repo.libraryExportTargets!(
            { literatureIds: chunk },
            signal,
          );
          if (items.length !== chunk.length)
            throw new LiteratureNotFoundError();
          await consume(items);
        }
        return;
      }
      const metaIds = selection.meta_literature_ids;
      for (let offset = 0; offset < metaIds.length; offset += pageSize) {
        signal?.throwIfAborted();
        const chunk = metaIds.slice(offset, offset + pageSize);
        const items = await repo.libraryExportTargets!(
          { metaLiteratureIds: chunk },
          signal,
        );
        if (items.length !== chunk.length)
          throw new Error("selector MetaLiterature was not found");
        await consume(items);
      }
    };
    if (this.repository.withReadSnapshot)
      await this.repository.withReadSnapshot(streamTargeted, signal);
    else await streamTargeted(this.repository);
    return true;
  }
}
export type {
  CompletionCandidateRow,
  CompletionSelectionPage,
  ExportLiteratureRecord,
};

interface ReferencePosition {
  readonly related_literature_id: string;
  readonly publication_year: number | null;
  readonly normalized_title: string | null;
}
function referencePosition(item: LiteratureSearchItem): ReferencePosition {
  return {
    related_literature_id: item.literature.literature_id,
    publication_year: item.literature.metadata.publication_year,
    normalized_title:
      item.literature.metadata.title === null
        ? null
        : normalizeQueryText(item.literature.metadata.title),
  };
}
function encodeReferencePosition(
  position: ReferencePosition,
  request: LiteratureReferenceRequest,
): string {
  const core = {
    kind: "literature-references",
    version: 1,
    payload: {
      literature_id: request.literature_id,
      direction: request.direction,
      position: {
        ...position,
        year_is_null: position.publication_year === null,
        title_is_null: position.normalized_title === null,
      },
    },
  };
  return Buffer.from(canonical({ checksum: digest(core), ...core })).toString(
    "base64url",
  );
}
function decodeReferencePosition(
  cursor: string,
  request: LiteratureReferenceRequest,
): ReferencePosition {
  try {
    if (cursor.length > 65536 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) fail();
    const raw = Buffer.from(cursor, "base64url");
    if (raw.toString("base64url") !== cursor) fail();
    const e = object(JSON.parse(raw.toString("utf8")), [
      "checksum",
      "kind",
      "payload",
      "version",
    ]);
    if (
      canonical(e) !== raw.toString("utf8") ||
      e.version !== 1 ||
      e.kind !== "literature-references" ||
      digest({ kind: e.kind, payload: e.payload, version: e.version }) !==
        e.checksum
    )
      fail();
    const payload = object(e.payload, [
      "literature_id",
      "direction",
      "position",
    ]);
    if (
      payload.literature_id !== request.literature_id ||
      payload.direction !== request.direction
    )
      fail();
    const p = object(payload.position, [
      "related_literature_id",
      "publication_year",
      "normalized_title",
      "year_is_null",
      "title_is_null",
    ]);
    if (
      typeof p.related_literature_id !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(
        p.related_literature_id,
      ) ||
      p.year_is_null !== (p.publication_year === null) ||
      p.title_is_null !== (p.normalized_title === null)
    )
      fail();
    if (
      p.publication_year !== null &&
      (typeof p.publication_year !== "number" ||
        !Number.isSafeInteger(p.publication_year) ||
        p.publication_year < 1 ||
        p.publication_year > 9999)
    )
      fail();
    if (
      p.normalized_title !== null &&
      (typeof p.normalized_title !== "string" ||
        !p.normalized_title ||
        normalizeQueryText(p.normalized_title) !== p.normalized_title)
    )
      fail();
    return {
      related_literature_id: p.related_literature_id,
      publication_year: p.publication_year as number | null,
      normalized_title: p.normalized_title as string | null,
    };
  } catch {
    return fail();
  }
}
