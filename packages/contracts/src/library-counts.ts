import {
  ContractValidationError,
  LITERATURE_STATUSES,
  parseLibrarySearchRequest,
  parseUtcTimestamp,
  type LibraryQuery,
  type LiteratureStatus,
} from "./index.js";
import {
  LIBRARY_MATCH_LOCATIONS,
  MIN_MATERIAL_LEVELS,
  type LibraryMatchLocation,
  type MinMaterialLevel,
} from "./library-query-schema.js";
export { MIN_MATERIAL_LEVELS, type MinMaterialLevel };
import {
  parseLibraryFacets,
  parseLibraryFacetsRequest,
  type LibraryFacets,
} from "./intake.js";

export const MATERIAL_LEVELS = [
  "none",
  "original",
  "text",
  "proofread",
] as const;
export type MaterialLevel = (typeof MATERIAL_LEVELS)[number];
export const PROCESSOR_MATERIAL_LEVELS = ["text", "proofread"] as const;
export type ProcessorMaterialLevel = (typeof PROCESSOR_MATERIAL_LEVELS)[number];

export function parseProcessorMaterialLevel(
  value: unknown,
): ProcessorMaterialLevel {
  if (value !== "text" && value !== "proofread") return fail();
  return value;
}

const MATERIAL_LEVEL_RANK: Record<MaterialLevel, number> = {
  none: 0,
  original: 1,
  text: 2,
  proofread: 3,
};

export function materialLevelMeets(
  actual: MaterialLevel,
  required: ProcessorMaterialLevel,
): boolean {
  return MATERIAL_LEVEL_RANK[actual] >= MATERIAL_LEVEL_RANK[required];
}

export function missingMaterialReason(
  required: ProcessorMaterialLevel,
): "needs-text" | "needs-proofread" {
  return required === "proofread" ? "needs-proofread" : "needs-text";
}

/**
 * Translate `min_material_level` plus legacy `has_primary_pdf` and `text_levels`
 * into the intersected set of matching `MaterialLevel` values.
 * Returns `null` when none of those three filters is active.
 */
export function resolveQueryMaterialLevels(
  query: Pick<
    LibraryQuery,
    "min_material_level" | "has_primary_pdf" | "text_levels"
  >,
): readonly MaterialLevel[] | null {
  const hasMin =
    query.min_material_level !== undefined && query.min_material_level !== null;
  const hasPdf = typeof query.has_primary_pdf === "boolean";
  const hasText = Boolean(query.text_levels?.length);
  if (!hasMin && !hasPdf && !hasText) return null;
  let allowed: MaterialLevel[] = [...MATERIAL_LEVELS];
  if (hasMin) {
    const keep: readonly MaterialLevel[] =
      query.min_material_level === "proofread"
        ? ["proofread"]
        : query.min_material_level === "text"
          ? ["text", "proofread"]
          : ["original", "text", "proofread"];
    allowed = allowed.filter((level) => keep.includes(level));
  }
  if (hasPdf) {
    const keep: readonly MaterialLevel[] = query.has_primary_pdf
      ? ["original", "text", "proofread"]
      : ["none"];
    allowed = allowed.filter((level) => keep.includes(level));
  }
  if (hasText) {
    const keep: MaterialLevel[] = [];
    if (query.text_levels!.includes("draft")) keep.push("text");
    if (query.text_levels!.includes("proofread")) keep.push("proofread");
    allowed = allowed.filter((level) => keep.includes(level));
  }
  return allowed;
}

export const LIBRARY_COUNT_LIMIT = 10_000;
export const LIBRARY_COUNT_FLAGS = [
  "count_truncated",
  "counts_backfill_pending",
  "status_updating",
  "scan_incomplete",
  "match_index_stale",
  "match_index_unavailable",
] as const;

/** Whether the query's words are looked up beyond the bibliography. */
export function searchesFullText(
  query: Pick<LibraryQuery, "text" | "match_in">,
): boolean {
  return (
    query.text !== null && !!query.match_in && query.match_in !== "bibliography"
  );
}

export function globalLibraryCountScope(
  query: LibraryQuery,
  ignoreQuickFilters = false,
) {
  const unfiltered = Object.entries(query).every(
    ([key, value]) =>
      key === "collection_scope" ||
      value === null ||
      value === undefined ||
      (Array.isArray(value) && !value.length) ||
      (key === "recently_opened" && value === false) ||
      (key === "deleted" && value === false) ||
      (key === "tags" && !query.tags?.ids.length) ||
      (ignoreQuickFilters &&
        (key === "statuses" ||
          key === "needs_manual_pdf" ||
          key === "min_material_level")),
  );
  return unfiltered ? (query.collection_scope ?? "all") : null;
}

export interface LibraryCountFlags {
  /** The population was limited to LIBRARY_COUNT_LIMIT matching versions. */
  readonly count_truncated?: true;
  readonly counts_backfill_pending?: true;
  readonly status_updating?: true;
  /** There are earlier entries on the scan side outside the current window. */
  readonly scan_incomplete?: true;
  /** Of a `match_in` query: papers changed since the full text was indexed. */
  readonly match_index_stale?: true;
  /** Of a `match_in` query: an index could not be read, so nothing in it was found. */
  readonly match_index_unavailable?: true;
}

export interface LibrarySearchTotal extends LibraryCountFlags {
  readonly total_count: number;
}

const fail = (): never => {
  throw new ContractValidationError();
};
export type LibraryCollectionScope = NonNullable<
  LibraryQuery["collection_scope"]
>;
export function parseOptionalCollectionScope(r: Record<string, unknown>): {
  readonly collection_scope?: LibraryCollectionScope;
} {
  if (!Object.hasOwn(r, "collection_scope")) return {};
  const v = r.collection_scope;
  if (v !== "all" && v !== "collected" && v !== "candidates") return fail();
  return { collection_scope: v };
}
const count = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail();

function record(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail();
  const r = value as Record<string, unknown>;
  if (
    required.some((key) => !Object.hasOwn(r, key)) ||
    Object.keys(r).some(
      (key) => !required.includes(key) && !optional.includes(key),
    )
  )
    fail();
  return r;
}

export function parseLibraryCountFlags(
  r: Record<string, unknown>,
  total: number,
): LibraryCountFlags {
  const result: Partial<Record<(typeof LIBRARY_COUNT_FLAGS)[number], true>> =
    {};
  for (const key of LIBRARY_COUNT_FLAGS) {
    if (!Object.hasOwn(r, key)) continue;
    if (
      r[key] !== true ||
      (key === "count_truncated" && total !== LIBRARY_COUNT_LIMIT)
    )
      fail();
    result[key] = true;
  }
  return result;
}

export function parseLibrarySearchTotal(value: unknown): LibrarySearchTotal {
  const r = record(value, ["total_count"], LIBRARY_COUNT_FLAGS);
  const total_count = count(r.total_count);
  return { total_count, ...parseLibraryCountFlags(r, total_count) };
}

export interface FullTextCounts {
  readonly total: number;
  readonly obtained: number;
  readonly missing: number;
  readonly exhausted: number;
}
export function parseFullTextCounts(value: unknown): FullTextCounts {
  const r = record(value, ["exhausted", "missing", "obtained", "total"]);
  const result = {
    total: count(r.total),
    obtained: count(r.obtained),
    missing: count(r.missing),
    exhausted: count(r.exhausted),
  };
  if (
    result.total !== result.obtained + result.missing ||
    result.exhausted > result.missing
  )
    fail();
  return Object.freeze(result);
}

/**
 * The material categories the library counts by: the statuses, with
 * UNREVIEWED split into "metadata" (automatic routes not exhausted) and
 * "unavailable" (`unavailable_pdf`). They do not overlap.
 */
export const LIBRARY_MATERIAL_STATES = [
  "READY",
  "ASSET_READY",
  "metadata",
  "ARCHIVING",
  "ARCHIVE_FAILED",
  "unavailable",
  "EXCLUDED",
] as const;
export type LibraryMaterialState = (typeof LIBRARY_MATERIAL_STATES)[number];
export interface LibraryMaterialCount {
  /** Matching versions in this category, counted up to LIBRARY_COUNT_LIMIT. */
  readonly count: number;
  /** The category has more than LIBRARY_COUNT_LIMIT matching versions. */
  readonly truncated?: true;
}

export interface LibraryCounts extends LibraryCountFlags {
  readonly collection_scope?: LibraryCollectionScope;
  readonly total: number;
  readonly recently_opened: number;
  readonly statuses: Readonly<Record<LiteratureStatus, number>>;
  readonly unavailable_pdf: number;
  readonly with_primary_pdf: number;
  /** Overlapping counts of versions reaching at least each material tier. */
  readonly material_levels?: Readonly<Record<MinMaterialLevel, number>>;
  readonly full_text: FullTextCounts;
  /** Version counts for the unfiltered entire library. */
  readonly collection_counts?: {
    readonly collected: number;
    readonly discovered_only: number;
  };
  /**
   * Present only with `count_truncated`: each category counted on its own
   * over all matches (within the scan window when `scan_incomplete`), each
   * limited separately. The other fields still describe the limited sample.
   */
  readonly material_counts?: Readonly<
    Record<LibraryMaterialState, LibraryMaterialCount>
  >;
  /**
   * Present when the query has `match_in`: versions the same query finds with
   * each value. A number with a flag may be too low, also at 0.
   */
  readonly match_in_counts?: LibraryMatchCounts;
}
export type LibraryMatchCounts = Readonly<
  Record<LibraryMatchLocation, LibrarySearchTotal>
>;

function parseMaterialCounts(
  value: unknown,
): NonNullable<LibraryCounts["material_counts"]> {
  const r = record(value, LIBRARY_MATERIAL_STATES);
  return Object.freeze(
    Object.fromEntries(
      LIBRARY_MATERIAL_STATES.map((state) => {
        const entry = record(r[state], ["count"], ["truncated"]);
        const n = count(entry.count);
        if (n > LIBRARY_COUNT_LIMIT) fail();
        if (!Object.hasOwn(entry, "truncated"))
          return [state, Object.freeze({ count: n })];
        if (entry.truncated !== true || n !== LIBRARY_COUNT_LIMIT) fail();
        return [state, Object.freeze({ count: n, truncated: true as const })];
      }),
    ) as Record<LibraryMaterialState, LibraryMaterialCount>,
  );
}
function parseMaterialLevelsCounts(
  value: unknown,
  total: number,
): Readonly<Record<MinMaterialLevel, number>> {
  const r = record(value, MIN_MATERIAL_LEVELS);
  const original = count(r.original);
  const text = count(r.text);
  const proofread = count(r.proofread);
  if (proofread > text || text > original || original > total) fail();
  return Object.freeze({ original, text, proofread });
}
function parseMatchCounts(value: unknown): LibraryMatchCounts {
  const r = record(value, LIBRARY_MATCH_LOCATIONS);
  return Object.freeze(
    Object.fromEntries(
      LIBRARY_MATCH_LOCATIONS.map((at) => [at, parseLibrarySearchTotal(r[at])]),
    ) as Record<LibraryMatchLocation, LibrarySearchTotal>,
  );
}
export function parseLibraryCounts(value: unknown): LibraryCounts {
  const r = record(
    value,
    [
      "full_text",
      "recently_opened",
      "statuses",
      "total",
      "unavailable_pdf",
      "with_primary_pdf",
    ],
    [
      ...LIBRARY_COUNT_FLAGS,
      "collection_counts",
      "collection_scope",
      "material_counts",
      "material_levels",
      "match_in_counts",
    ],
  );
  const states = record(r.statuses, LITERATURE_STATUSES);
  const total = count(r.total),
    unavailable = count(r.unavailable_pdf);
  const statuses = Object.fromEntries(
    LITERATURE_STATUSES.map((s) => [s, count(states[s])]),
  ) as Record<LiteratureStatus, number>;
  if (
    Object.values(statuses).reduce((a, b) => a + b, 0) !== total ||
    unavailable > statuses.UNREVIEWED
  )
    fail();
  const recently_opened = count(r.recently_opened);
  if (recently_opened > Math.min(100, total)) fail();
  const with_primary_pdf = count(r.with_primary_pdf),
    full_text = parseFullTextCounts(r.full_text);
  if (with_primary_pdf > total || full_text.total > total) fail();
  const flags = parseLibraryCountFlags(r, total);
  const material_counts = Object.hasOwn(r, "material_counts")
    ? parseMaterialCounts(r.material_counts)
    : undefined;
  if (material_counts && !flags.count_truncated) fail();
  const material_levels = Object.hasOwn(r, "material_levels")
    ? parseMaterialLevelsCounts(r.material_levels, total)
    : undefined;
  return Object.freeze({
    ...flags,
    ...parseOptionalCollectionScope(r),
    ...(material_counts ? { material_counts } : {}),
    ...(material_levels ? { material_levels } : {}),
    ...(Object.hasOwn(r, "match_in_counts")
      ? { match_in_counts: parseMatchCounts(r.match_in_counts) }
      : {}),
    ...(Object.hasOwn(r, "collection_counts")
      ? {
          collection_counts: (() => {
            const scope = record(r.collection_counts, [
              "collected",
              "discovered_only",
            ]);
            const collected = count(scope.collected),
              discovered_only = count(scope.discovered_only);
            if (
              flags.count_truncated ||
              flags.scan_incomplete ||
              collected + discovered_only !== total
            )
              fail();
            return Object.freeze({ collected, discovered_only });
          })(),
        }
      : {}),
    recently_opened,
    total,
    statuses: Object.freeze(statuses),
    unavailable_pdf: unavailable,
    with_primary_pdf,
    full_text,
  });
}

const SELECTION_FLAGS = [
  "count_truncated",
  "scan_incomplete",
  "match_index_stale",
  "match_index_unavailable",
] as const;
type SelectionFlags = Pick<LibraryCountFlags, (typeof SELECTION_FLAGS)[number]>;
export interface AcquirePdfCounts extends SelectionFlags {
  readonly collection_scope?: LibraryCollectionScope;
  readonly matched: number;
  readonly process: number;
  readonly skipped_has_pdf: number;
  readonly skipped_unavailable: number;
  readonly over_limit: number;
  /** Preview hit the 10,000-match scan bound; every count is a lower bound over the scanned prefix, and `process === 0` does not prove the scope is empty. */
  readonly count_truncated?: true;
  /** Preview inspected only a bounded text-search window; earlier matches were not scanned. */
  readonly scan_incomplete?: true;
}
export interface ParseDocumentCounts extends SelectionFlags {
  readonly collection_scope?: LibraryCollectionScope;
  readonly matched: number;
  readonly process: number;
  readonly skipped_no_pdf: number;
  readonly skipped_parsed: number;
  readonly over_limit: number;
  /** Preview hit the 10,000-match scan bound; every count is a lower bound over the scanned prefix, and `process === 0` does not prove the scope is empty. */
  readonly count_truncated?: true;
  /** Preview inspected only a bounded text-search window; earlier matches were not scanned. */
  readonly scan_incomplete?: true;
}
function selectionBoundFlags(r: Record<string, unknown>): SelectionFlags {
  const given = SELECTION_FLAGS.filter((flag) => Object.hasOwn(r, flag));
  if (given.some((flag) => r[flag] !== true)) fail();
  return Object.fromEntries(given.map((flag) => [flag, true as const]));
}
export function parseAcquirePdfCounts(value: unknown): AcquirePdfCounts {
  const r = record(
    value,
    [
      "matched",
      "process",
      "skipped_has_pdf",
      "skipped_unavailable",
      "over_limit",
    ],
    ["collection_scope", ...SELECTION_FLAGS],
  );
  const counts: AcquirePdfCounts = {
    ...parseOptionalCollectionScope(r),
    matched: count(r.matched),
    process: count(r.process),
    skipped_has_pdf: count(r.skipped_has_pdf),
    skipped_unavailable: count(r.skipped_unavailable),
    over_limit: count(r.over_limit),
    ...selectionBoundFlags(r),
  };
  if (
    counts.matched !==
    counts.process +
      counts.skipped_has_pdf +
      counts.skipped_unavailable +
      counts.over_limit
  )
    fail();
  return counts;
}
export function parseParseDocumentCounts(value: unknown): ParseDocumentCounts {
  const r = record(
    value,
    ["matched", "process", "skipped_no_pdf", "skipped_parsed", "over_limit"],
    ["collection_scope", ...SELECTION_FLAGS],
  );
  const counts: ParseDocumentCounts = {
    ...parseOptionalCollectionScope(r),
    matched: count(r.matched),
    process: count(r.process),
    skipped_no_pdf: count(r.skipped_no_pdf),
    skipped_parsed: count(r.skipped_parsed),
    over_limit: count(r.over_limit),
    ...selectionBoundFlags(r),
  };
  if (
    counts.matched !==
    counts.process +
      counts.skipped_no_pdf +
      counts.skipped_parsed +
      counts.over_limit
  )
    fail();
  return counts;
}

export type LibraryExactCountRequest =
  | { readonly kind: "counts" | "search-total"; readonly query: LibraryQuery }
  | {
      readonly kind: "facets";
      readonly query: LibraryQuery;
      readonly limit: number;
    };

export function parseLibraryExactCountRequest(
  value: unknown,
): LibraryExactCountRequest {
  const r = record(value, ["kind", "query"], ["limit"]);
  if (r.kind === "facets")
    return {
      kind: r.kind,
      ...parseLibraryFacetsRequest({ query: r.query, limit: r.limit }),
    };
  if (
    (r.kind !== "counts" && r.kind !== "search-total") ||
    Object.hasOwn(r, "limit")
  )
    return fail();
  return {
    kind: r.kind,
    query: parseLibrarySearchRequest({ query: r.query }).query,
  };
}

export type LibraryExactCount = { readonly snapshot_at: string } & (
  | { readonly kind: "counts"; readonly counts: LibraryCounts }
  | { readonly kind: "facets"; readonly facets: LibraryFacets }
  | ({ readonly kind: "search-total"; readonly total_count: number } & Pick<
      LibraryCountFlags,
      "match_index_stale"
    >)
);

export function parseLibraryExactCount(value: unknown): LibraryExactCount {
  const r = record(
    value,
    ["kind", "snapshot_at"],
    ["counts", "facets", "total_count", "match_index_stale"],
  );
  const snapshot_at = parseUtcTimestamp(r.snapshot_at);
  switch (r.kind) {
    case "counts": {
      record(r, ["kind", "snapshot_at", "counts"]);
      const counts = parseLibraryCounts(r.counts);
      if (counts.count_truncated || counts.scan_incomplete) fail();
      return { kind: r.kind, snapshot_at, counts };
    }
    case "facets": {
      record(r, ["kind", "snapshot_at", "facets"]);
      const facets = parseLibraryFacets(r.facets);
      if (
        facets.count_truncated ||
        facets.facets_truncated ||
        facets.scan_incomplete
      )
        fail();
      return { kind: r.kind, snapshot_at, facets };
    }
    case "search-total":
      record(r, ["kind", "snapshot_at", "total_count"], ["match_index_stale"]);
      return {
        kind: r.kind,
        snapshot_at,
        total_count: count(r.total_count),
        ...selectionBoundFlags(r),
      };
    default:
      return fail();
  }
}
