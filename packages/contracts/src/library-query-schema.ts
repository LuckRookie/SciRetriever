import type { DiscoveryRunId, LibraryQuery } from "./index.js";
import type { IntakeBatchId } from "./intake.js";
import { ARTICLE_KINDS, PUBLICATION_FORMS } from "./metadata-types.js";
import {
  arr,
  bool,
  defaulted,
  enumOf,
  int,
  nullable,
  obj,
  optional,
  parseSchema,
  refine,
  str,
  uuid,
  type Infer,
  type Schema,
} from "./schema.js";

export const LITERATURE_STATUSES = [
  "UNREVIEWED",
  "ASSET_READY",
  "ARCHIVING",
  "ARCHIVE_FAILED",
  "READY",
  "EXCLUDED",
] as const;
export type LiteratureStatus = (typeof LITERATURE_STATUSES)[number];
export const MISSING_STEPS = [
  "arrange",
  "render",
  "primary-pdf",
  "raw-parse",
  "proofread",
  "document",
  "structure",
  "metadata",
  "references",
  "tags",
] as const;
export type MissingStep = (typeof MISSING_STEPS)[number];
export const VERSION_ROLES = [
  "published",
  "accepted-manuscript",
  "preprint",
  "other",
] as const;
export type VersionRole = (typeof VERSION_ROLES)[number];
export const COLLECTION_SCOPES = ["collected", "all", "candidates"] as const;
export type CollectionScope = (typeof COLLECTION_SCOPES)[number];
export const MIN_MATERIAL_LEVELS = ["original", "text", "proofread"] as const;
export type MinMaterialLevel = (typeof MIN_MATERIAL_LEVELS)[number];
/** Where the words of `text` may match; without it, titles, abstracts and other metadata. */
export const LIBRARY_MATCH_LOCATIONS = [
  "all",
  "bibliography",
  "passage",
  "result",
] as const;
export type LibraryMatchLocation = (typeof LIBRARY_MATCH_LOCATIONS)[number];
export const TEXT_LEVELS = ["draft", "proofread"] as const;
export type TextLevel = (typeof TEXT_LEVELS)[number];
const contractNonblank = () => str({ noControl: "contract", min: 1 });
const nullableText = () => nullable(contractNonblank());
const yearBound = () => nullable(int({ min: 1, max: 9999 }));

const identifierSchema = obj({
  namespace: contractNonblank(),
  value: contractNonblank(),
});
const tagsFilterSchema = obj({
  ids: arr(str({ noControl: "contract", min: 1, max: 256 }), { max: 64 }),
  mode: enumOf(["primary", "any"]),
});
const folderFilterSchema = obj({
  id: uuid(),
  include_descendants: bool(),
});

// Exact key order matches legacy parseLibraryQuery JSON serialization
// (filter-engine.ts and worker-runtime.ts compare serialized query JSON).
const leadingOptionalFields = {
  collection_scope: optional(enumOf(COLLECTION_SCOPES)),
  needs_metadata: optional(bool()),
  has_primary_pdf: optional(nullable(bool())),
};
const headQueryFields = {
  text: nullableText(),
  title: nullableText(),
  author: nullableText(),
  author_orcids: arr(contractNonblank()),
  identifiers: arr(identifierSchema),
  publication_year_from: yearBound(),
  publication_year_to: yearBound(),
  venue: nullableText(),
  publisher: nullableText(),
  publication_forms: arr(enumOf(PUBLICATION_FORMS)),
  article_kinds: arr(enumOf(ARTICLE_KINDS)),
  languages: arr(contractNonblank()),
};
const midQueryFields = {
  keywords: arr(contractNonblank()),
  version_roles: arr(enumOf(VERSION_ROLES)),
  statuses: arr(enumOf(LITERATURE_STATUSES)),
  missing_steps: arr(enumOf(MISSING_STEPS)),
  needs_manual_pdf: nullable(bool()),
};
const midOptionalFields = {
  tags: optional(tagsFilterSchema),
  folder: optional(nullable(folderFilterSchema)),
  recently_opened: optional(bool()),
  deleted: optional(bool()),
};
const discoveryRunIdsField = arr(uuid() as Schema<DiscoveryRunId>);
const intakeBatchIdsField = arr(uuid() as Schema<IntakeBatchId>);
const trailingOptionalFields = {
  min_material_level: optional(nullable(enumOf(MIN_MATERIAL_LEVELS))),
  text_levels: optional(arr(enumOf(TEXT_LEVELS))),
  has_draft_differences: optional(nullable(bool())),
  has_image_only_pages: optional(nullable(bool())),
  cited_by_results: optional(nullable(bool())),
  has_unfound_citations: optional(nullable(bool())),
  match_in: optional(nullable(enumOf(LIBRARY_MATCH_LOCATIONS))),
};

const checkYearOrder = (v: {
  readonly publication_year_from?: number | null | undefined;
  readonly publication_year_to?: number | null | undefined;
}) =>
  v.publication_year_from != null &&
  v.publication_year_to != null &&
  v.publication_year_from > v.publication_year_to
    ? [{ path: "$", reason: "publication_year_from > publication_year_to" }]
    : [];

export const LIBRARY_QUERY_SCHEMA = refine(
  obj({
    ...leadingOptionalFields,
    ...headQueryFields,
    intake_batch_ids: defaulted(intakeBatchIdsField, []),
    subject_terms: defaulted(arr(contractNonblank()), []),
    ...midQueryFields,
    ...midOptionalFields,
    discovery_run_ids: discoveryRunIdsField,
    ...trailingOptionalFields,
  }),
  checkYearOrder,
);

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const _lockLibraryQuery: AssertEqual<
  Infer<typeof LIBRARY_QUERY_SCHEMA>,
  LibraryQuery
> = true;
void _lockLibraryQuery;

const STRIP_NULL_KEYS = [
  "min_material_level",
  "has_primary_pdf",
  "has_draft_differences",
  "has_image_only_pages",
  "cited_by_results",
  "has_unfound_citations",
  "match_in",
] as const;

export function parseLibraryQueryFromDsl(
  value: unknown,
  parseIdentifier: (item: unknown) => {
    readonly namespace: string;
    readonly value: string;
  },
  validOrcid: (candidate: string) => boolean,
  fail: (path: readonly string[]) => never,
): LibraryQuery {
  const parsed = parseSchema(LIBRARY_QUERY_SCHEMA, value);
  const orcids = parsed.author_orcids.map((item, idx) => {
    const upper = item.toUpperCase();
    if (!validOrcid(upper)) fail(["author_orcids", String(idx)]);
    return upper;
  });
  const identifiers = parsed.identifiers.map(parseIdentifier);
  const out: { -readonly [K in keyof LibraryQuery]: LibraryQuery[K] } = {
    ...parsed,
    author_orcids: Object.freeze(orcids),
    identifiers: Object.freeze(identifiers),
  };
  for (const key of STRIP_NULL_KEYS) if (out[key] === null) delete out[key];
  if (out.text === null) delete out.match_in;
  if (out.text_levels !== undefined) {
    if (out.text_levels.length === 0) delete out.text_levels;
    else out.text_levels = Object.freeze([...new Set(out.text_levels)].sort());
  }
  return Object.freeze(out);
}
