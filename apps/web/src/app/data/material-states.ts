import type {
  LibraryCounts,
  LibraryQuery,
  MinMaterialLevel,
} from "@sciretriever/contracts";
import { statusLabels } from "../strings.js";

/**
 * The library's quick filters (page specs “快速筛选”, ADR 0086 §2): “全部”
 * and the three material levels, each “at least this level”, so they
 * overlap and their counts need not add up to the total. How organizing
 * stands, and the papers without a primary PDF, are kept in “更多状态”.
 */
export const MATERIAL_LEVEL_FILTERS: readonly MinMaterialLevel[] = [
  "original",
  "text",
  "proofread",
];
/** The categories of “更多状态”: a status, or no PDF split by the routes tried. */
export type MaterialState =
  | "READY"
  | "ASSET_READY"
  | "metadata"
  | "ARCHIVING"
  | "ARCHIVE_FAILED"
  | "unavailable"
  | "EXCLUDED";
export interface MaterialCategory {
  readonly id: MaterialState;
  readonly label: string;
  /** The status colour's state (rule 5). */
  readonly tone: string;
}
const category = (
  id: MaterialState,
  status: string,
  label = statusLabels[status]!,
): MaterialCategory => ({ id, label, tone: status });
/**
 * Kept in “更多状态”: how organizing stands (ADR 0086 §2: READY is
 * organizing done, ASSET_READY not yet), then the papers without a PDF.
 */
export const MORE_MATERIAL_STATES: readonly MaterialCategory[] = [
  category("ASSET_READY", "ASSET_READY", "整理未完成"),
  category("ARCHIVING", "ARCHIVING"),
  category("ARCHIVE_FAILED", "ARCHIVE_FAILED"),
  category("EXCLUDED", "EXCLUDED"),
  category("metadata", "UNREVIEWED"),
  category("unavailable", "UNAVAILABLE"),
];
/**
 * Read from an older address only: the former quick filter by READY shows
 * as a selected chip, in organizing's words, and offers nothing new.
 */
const FORMER_MATERIAL_STATES: readonly MaterialCategory[] = [
  category("READY", "READY", "整理完成"),
];
export const MATERIAL_STATES = [
  ...MORE_MATERIAL_STATES,
  ...FORMER_MATERIAL_STATES,
];

/** How many papers of the counted scope fall in one category. */
export function materialCount(
  counts: LibraryCounts,
  state: MaterialState,
): number {
  // Past 10,000 hits each category is counted on its own, up to 10,000.
  if (counts.material_counts) return counts.material_counts[state].count;
  switch (state) {
    case "metadata":
      return counts.statuses.UNREVIEWED - counts.unavailable_pdf;
    case "unavailable":
      return counts.unavailable_pdf;
    default:
      return counts.statuses[state];
  }
}
/**
 * Whether one category's number stopped at the 10,000 limit. Past the limit
 * every category says so for itself: one with twelve papers is twelve.
 */
function materialCountTruncated(
  counts: LibraryCounts,
  state: MaterialState,
): boolean {
  return counts.material_counts
    ? counts.material_counts[state].truncated === true
    : counts.count_truncated === true;
}
/** The query with one category selected, or none (“全部”); other conditions stay. */
export function materialQuery(
  query: LibraryQuery,
  state: MaterialState | "",
): LibraryQuery {
  return {
    ...query,
    statuses:
      state === "metadata"
        ? ["UNREVIEWED"]
        : state === "" || state === "unavailable"
          ? []
          : [state],
    needs_manual_pdf:
      state === "unavailable" ? true : state === "metadata" ? false : null,
    has_primary_pdf: null,
    min_material_level: null,
  };
}
/** The query with one material level selected; other conditions stay. */
export function levelQuery(
  query: LibraryQuery,
  level: MinMaterialLevel,
): LibraryQuery {
  return {
    ...query,
    statuses: [],
    needs_manual_pdf: null,
    has_primary_pdf: null,
    min_material_level: level,
  };
}
/** The level a query selects, if any. */
export const queryLevel = (query: LibraryQuery): MinMaterialLevel | null =>
  query.min_material_level ?? null;
/** The category a query selects; "" for none. */
export function queryMaterialState(query: LibraryQuery): MaterialState | "" {
  if (query.min_material_level) return "";
  if (query.needs_manual_pdf === true) return "unavailable";
  if (
    query.statuses.length === 1 &&
    query.statuses[0] === "UNREVIEWED" &&
    query.needs_manual_pdf === false
  )
    return "metadata";
  if (query.statuses.length === 1 && query.statuses[0] !== "UNREVIEWED")
    return query.statuses[0]!;
  return "";
}
/**
 * The scope the category counts describe: the query without its category,
 * so every category has its number and switching between them changes none.
 */
export function materialCountScope(query: LibraryQuery): LibraryQuery {
  const { min_material_level: _level, ...rest } = query;
  void _level;
  return {
    ...rest,
    statuses: [],
    needs_manual_pdf: null,
    has_primary_pdf: null,
  };
}
/**
 * How many of the counted scope reach a level (`material_levels`, counted
 * apart from the level selected); null from a service that does not count
 * levels.
 */
export function levelCount(
  counts: LibraryCounts,
  level: MinMaterialLevel,
): number | null {
  return counts.material_levels?.[level] ?? null;
}

/** A quick filter: “全部”, a material level, or a category of “更多状态”. */
export type QuickFilter = "" | MinMaterialLevel | MaterialState;
const isLevel = (filter: QuickFilter): filter is MinMaterialLevel =>
  (MATERIAL_LEVEL_FILTERS as readonly string[]).includes(filter);
/** The quick filter a query selects; an old address's “主 PDF” selects none. */
export function queryQuickFilter(query: LibraryQuery): QuickFilter | null {
  return (
    queryLevel(query) ??
    (typeof query.has_primary_pdf === "boolean"
      ? null
      : queryMaterialState(query))
  );
}
/** The query with one quick filter selected; the others go. */
export const quickQuery = (query: LibraryQuery, filter: QuickFilter) =>
  filter !== "" && isLevel(filter)
    ? levelQuery(query, filter)
    : materialQuery(query, filter);
/** A quick filter's number; null for a level an older service does not count. */
export function quickFilterCount(
  counts: LibraryCounts,
  filter: QuickFilter,
): number | null {
  if (filter === "") return counts.total;
  return isLevel(filter)
    ? levelCount(counts, filter)
    : materialCount(counts, filter);
}
/** Whether a quick filter's number stopped at the 10,000 limit. */
export const quickFilterTruncated = (
  counts: LibraryCounts,
  filter: QuickFilter,
) =>
  filter === "" || isLevel(filter)
    ? counts.count_truncated === true
    : materialCountTruncated(counts, filter);
/**
 * How many of the current results are in one category of “更多状态”: one
 * selected there selects only itself, so the others are empty; a level holds
 * a primary PDF, so none without one is there, and how the rest split is not
 * counted (null).
 */
export function resultsInCategory(
  counts: LibraryCounts,
  filter: QuickFilter | null,
  query: LibraryQuery,
  state: MaterialState,
  total: number,
): number | null {
  const noPdf = state === "metadata" || state === "unavailable";
  if (filter === "") return materialCount(counts, state);
  if (filter === null)
    return noPdf === !query.has_primary_pdf ? materialCount(counts, state) : 0;
  if (isLevel(filter)) return noPdf ? 0 : null;
  return filter === state ? total : 0;
}
/** How many of the current results have a full text; null when not counted. */
export function resultsWithText(
  counts: LibraryCounts,
  filter: QuickFilter | null,
  query: LibraryQuery,
): number | null {
  if (filter === "") return levelCount(counts, "text");
  if (filter === null)
    return query.has_primary_pdf ? levelCount(counts, "text") : 0;
  if (isLevel(filter))
    return levelCount(counts, filter === "proofread" ? "proofread" : "text");
  return filter === "metadata" || filter === "unavailable" ? 0 : null;
}
