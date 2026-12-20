import {
  ContractValidationError,
  parseLibrarySearchRequest,
  parseLiteratureId,
  type LibraryQuery,
  type LibrarySort,
  type LiteratureId,
} from "./index.js";
import { parseFormDraftsCounts } from "./form-drafts.js";
import {
  parseAcquirePdfCounts,
  parseParseDocumentCounts,
  type AcquirePdfCounts,
  type ParseDocumentCounts,
} from "./library-counts.js";
import { tagInteger } from "./tags.js";

function fail(): never {
  throw new ContractValidationError(["intake"]);
}

function record(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const r = value as Record<string, unknown>;
  if (
    required.some((k) => !Object.hasOwn(r, k)) ||
    Object.keys(r).some((k) => !required.includes(k) && !optional.includes(k))
  )
    fail();
  return r;
}

/**
 * Query scopes skip existing PDFs/exhaustion/software; explicit Literature IDs retain all targets.
 * When `kind === "query"` and `limit === null`, indexed sorts (such as `intake-desc`,
 * scoped `added-desc`, and collected `collected-desc`) keep their keyset order across
 * pages, while `relevance`, non-indexed sorts, and text queries exhaust all eligible hits
 * in primary-key (`literature_id`) or FTS `rowid` order.
 */
export type AcquirePdfSelector =
  | {
      readonly kind: "query";
      readonly query: LibraryQuery;
      readonly sort: LibrarySort;
      readonly limit: number | null;
    }
  | {
      readonly kind: "literatures";
      readonly literature_ids: readonly LiteratureId[];
    };

export interface AcquirePdfScope {
  readonly selector: AcquirePdfSelector;
  readonly counts: AcquirePdfCounts;
}

export interface ParseDocumentScope {
  readonly selector: AcquirePdfSelector;
  readonly counts: ParseDocumentCounts;
}

export type IntakeTaskScope =
  | AcquirePdfScope
  | ParseDocumentScope
  | import("./form-drafts.js").FormDraftsScope;

export function parseAcquirePdfSelector(value: unknown): AcquirePdfSelector {
  const r = record(
    value,
    ["kind"],
    ["query", "sort", "limit", "literature_ids"],
  );
  if (r.kind === "literatures") {
    record(value, ["kind", "literature_ids"]);
    if (
      !Array.isArray(r.literature_ids) ||
      !r.literature_ids.length ||
      r.literature_ids.length > 10000
    )
      fail();
    return {
      kind: "literatures",
      literature_ids: [...new Set(r.literature_ids.map(parseLiteratureId))],
    };
  }
  if (r.kind !== "query") fail();
  record(value, ["kind", "query", "sort", "limit"]);
  const parsed = parseLibrarySearchRequest({ query: r.query, sort: r.sort });
  return {
    kind: "query",
    query: parsed.query,
    sort: parsed.sort,
    limit: r.limit === null ? null : tagInteger(r.limit, 1),
  };
}

export function parseAcquirePdfScope(value: unknown): AcquirePdfScope {
  const r = record(value, ["selector", "counts"]);
  return {
    selector: parseAcquirePdfSelector(r.selector),
    counts: parseAcquirePdfCounts(r.counts),
  };
}

export function parseIntakeTaskScope(value: unknown): IntakeTaskScope {
  const r = record(value, ["selector", "counts"]);
  if (
    r.counts &&
    typeof r.counts === "object" &&
    "skipped_no_raw_parse" in r.counts
  )
    return {
      selector: parseAcquirePdfSelector(r.selector),
      counts: parseFormDraftsCounts(r.counts),
    };
  if (r.counts && typeof r.counts === "object" && "skipped_no_pdf" in r.counts)
    return {
      selector: parseAcquirePdfSelector(r.selector),
      counts: parseParseDocumentCounts(r.counts),
    };
  return parseAcquirePdfScope(value);
}
