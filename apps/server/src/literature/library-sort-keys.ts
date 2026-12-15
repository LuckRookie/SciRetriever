import type {
  LiteratureMetadata,
  LiteratureSearchItem,
} from "@sciretriever/contracts";
const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { normalizeQueryText }: typeof import("./unicode-casefold.js") =
  await import(new URL("./unicode-casefold" + suffix, import.meta.url).href);

/** Case-folded, trimmed sort key with leading English articles stripped idempotently. */
export function normalizeSortKey(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const normalized = normalizeQueryText(value);
  if (!normalized) return null;
  return normalized.replace(/^(?:(?:the|an|a)\s+)+/u, "") || normalized;
}

export function firstAuthorSortKey(
  metadata: LiteratureMetadata,
): string | null {
  const first = metadata.authors[0];
  if (!first) return null;
  const raw = first.family_name?.trim()
    ? first.family_name
    : first.display_name;
  return normalizeSortKey(raw);
}

export interface SortCursorSpec {
  readonly field: string;
  readonly flag: string | null;
  readonly kind: "utc" | "year" | "title" | "sort-key" | "bm25" | "workset";
}

export function sortCursorSpec(
  sort: string,
  unscored: boolean,
): SortCursorSpec {
  if (sort === "deleted-desc")
    return { field: "deleted_at", flag: "deleted_is_null", kind: "utc" };
  if (sort.startsWith("opened-"))
    return { field: "last_opened_at", flag: "opened_is_null", kind: "utc" };
  if (sort === "intake-desc")
    return { field: "intake_at", flag: "intake_is_null", kind: "utc" };
  if (sort === "collected-desc")
    return { field: "collected_at", flag: "collected_is_null", kind: "utc" };
  if (sort.startsWith("added-"))
    return { field: "added_at", flag: "added_is_null", kind: "utc" };
  if (sort.startsWith("publication-year"))
    return {
      field: "publication_year",
      flag: "year_is_null",
      kind: "year",
    };
  if (sort.startsWith("title"))
    return {
      field: "normalized_title",
      flag: "title_is_null",
      kind: "title",
    };
  if (sort.startsWith("author-"))
    return {
      field: "normalized_author",
      flag: "author_is_null",
      kind: "sort-key",
    };
  if (sort.startsWith("venue-"))
    return {
      field: "normalized_venue",
      flag: "venue_is_null",
      kind: "sort-key",
    };
  if (sort.startsWith("publisher-"))
    return {
      field: "normalized_publisher",
      flag: "publisher_is_null",
      kind: "sort-key",
    };
  return unscored
    ? { field: "workset_at", flag: null, kind: "workset" }
    : { field: "bm25", flag: null, kind: "bm25" };
}

export function sortItemValue(
  item: LiteratureSearchItem,
  relevance: number | null,
  sort: string,
): string | number | null {
  const m = item.literature.metadata;
  if (sort === "deleted-desc") return item.deleted_at ?? null;
  if (sort.startsWith("opened-")) return item.last_opened_at ?? null;
  if (sort === "intake-desc") return item.intake_at ?? null;
  if (sort === "collected-desc") return item.collected_at ?? null;
  if (sort.startsWith("added-")) return item.added_at ?? null;
  if (sort.startsWith("publication-year")) return m.publication_year;
  if (sort.startsWith("title"))
    return m.title === null ? null : normalizeQueryText(m.title);
  if (sort.startsWith("author-")) return firstAuthorSortKey(m);
  if (sort.startsWith("venue-")) return normalizeSortKey(m.venue);
  if (sort.startsWith("publisher-")) return normalizeSortKey(m.publisher);
  return relevance;
}

export function sortPositionPayload(
  literatureId: string,
  value: string | number | null,
  worksetAt: string | null | undefined,
  sort: string,
): object {
  const spec = sortCursorSpec(sort, worksetAt !== undefined);
  if (spec.kind === "workset")
    return { literature_id: literatureId, workset_at: worksetAt };
  if (spec.kind === "bm25") return { literature_id: literatureId, bm25: value };
  return {
    literature_id: literatureId,
    [spec.field]: value,
    [spec.flag!]: value === null,
  };
}

export function validSortCursorValue(
  kind: SortCursorSpec["kind"],
  value: unknown,
  parseUtc: (v: unknown) => string,
): boolean {
  if (kind === "utc") {
    return (
      value === null ||
      (typeof value === "string" &&
        Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString() === value)
    );
  }
  if (kind === "workset") {
    if (value === null) return true;
    try {
      parseUtc(value);
      return true;
    } catch {
      return false;
    }
  }
  if (kind === "year")
    return (
      value === null ||
      (typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 1 &&
        value <= 9999)
    );
  if (kind === "title")
    return (
      value === null ||
      (typeof value === "string" &&
        Boolean(value) &&
        normalizeQueryText(value) === value)
    );
  if (kind === "sort-key")
    return (
      value === null ||
      (typeof value === "string" &&
        Boolean(value) &&
        normalizeSortKey(value) === value)
    );
  return typeof value === "number" && Number.isFinite(value);
}
