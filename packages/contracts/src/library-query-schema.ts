import { DRAFT_FACT_SORTS } from "./draft-facts.js";
import type { DiscoveryRunId, LibraryQuery } from "./index.js";
import type { IntakeBatchId } from "./intake.js";
import { LIBRARY_BASE_SORTS } from "./library-table.js";
import {
  markDocAnchorSchema,
  markPdfAnchorSchema,
} from "./marks-operation-schema.js";
import { ARTICLE_KINDS, PUBLICATION_FORMS } from "./metadata-types.js";
import {
  arr,
  bool,
  defaulted,
  discriminatedUnion,
  enumOf,
  int,
  lit,
  nullable,
  obj,
  optional,
  parseSchema,
  refine,
  str,
  union,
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
const QUERY_SORTS = [...LIBRARY_BASE_SORTS, ...DRAFT_FACT_SORTS] as const;
const LIBRARY_QUERY_STUB_KEY = "LibraryQuery";

export const LIBRARY_QUERY_STUBS: Readonly<Record<string, string>> =
  Object.freeze({
    [LIBRARY_QUERY_STUB_KEY]:
      "Same as search_library.query; fetch full definition with more_tools({tool}).",
  });

const contractNonblank = () => str({ noControl: "contract", min: 1 });
const nullableText = () => nullable(contractNonblank());
const yearBound = () => nullable(int({ min: 1, max: 9999 }));
const windowCursor = () =>
  str({ min: 1, max: 1024, pattern: /^[A-Za-z0-9_-]+$/u });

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

type BaseQueryFields = typeof headQueryFields &
  typeof midQueryFields & {
    readonly discovery_run_ids: typeof discoveryRunIdsField;
  };
type OptionalQueryFields = typeof leadingOptionalFields &
  typeof midOptionalFields &
  typeof trailingOptionalFields;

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

const partialQueryShape = {
  ...leadingOptionalFields,
  ...Object.fromEntries(
    Object.entries(headQueryFields).map(([k, v]) => [
      k,
      optional(v as Schema<unknown>),
    ]),
  ),
  intake_batch_ids: optional(intakeBatchIdsField),
  subject_terms: optional(arr(contractNonblank())),
  ...Object.fromEntries(
    Object.entries(midQueryFields).map(([k, v]) => [
      k,
      optional(v as Schema<unknown>),
    ]),
  ),
  ...midOptionalFields,
  discovery_run_ids: optional(discoveryRunIdsField),
  ...trailingOptionalFields,
} as {
  readonly [K in keyof BaseQueryFields]: Schema<
    BaseQueryFields[K] extends Schema<infer T> ? T : never
  > & { _presence: "optional" };
} & {
  readonly subject_terms: Schema<readonly string[]> & { _presence: "optional" };
  readonly intake_batch_ids: Schema<readonly IntakeBatchId[]> & {
    _presence: "optional";
  };
} & OptionalQueryFields;

export const LIBRARY_QUERY_PARTIAL_SCHEMA = refine(
  obj(partialQueryShape),
  checkYearOrder,
);
export const LIBRARY_QUERY_STUB_SCHEMA = refine(
  obj(partialQueryShape, { stubKey: LIBRARY_QUERY_STUB_KEY }),
  checkYearOrder,
);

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

const cursorSchema = nullable(str({ trim: true, min: 1 }));
const mcpLimit = int({ min: 1, max: 100 });

export const SEARCH_LIBRARY_TOOL_SCHEMA = union([
  obj({
    text: nullableText(),
    limit: optional(mcpLimit),
    cursor: optional(cursorSchema),
    window_cursor: optional(windowCursor()),
  }),
  obj({
    query: LIBRARY_QUERY_PARTIAL_SCHEMA,
    limit: optional(mcpLimit),
    cursor: optional(cursorSchema),
    window_cursor: optional(windowCursor()),
    sort: optional(
      enumOf(["deleted-desc", ...QUERY_SORTS], {
        description:
          "added-* uses scope added time; missing values sort last; >10,000 rows accept indexed sorts.",
      }),
    ),
  }),
]);

export const LIBRARY_COUNTS_TOOL_SCHEMA = obj({
  query: LIBRARY_QUERY_STUB_SCHEMA,
  window_cursor: optional(windowCursor()),
});

export const COLLECT_LITERATURES_TOOL_SCHEMA = obj({
  selector: discriminatedUnion("kind", [
    obj({
      kind: lit("literatures"),
      literature_ids: arr(uuid(), { min: 1 }),
    }),
    obj({
      kind: lit("query"),
      query: LIBRARY_QUERY_STUB_SCHEMA,
    }),
  ]),
});

export const ACQUIRE_PDF_PREVIEW_TOOL_SCHEMA = obj({
  selector: discriminatedUnion("kind", [
    obj({
      kind: lit("literatures"),
      literature_ids: arr(uuid(), { min: 1, max: 10000 }),
    }),
    obj({
      kind: lit("query"),
      query: LIBRARY_QUERY_STUB_SCHEMA,
      sort: enumOf(QUERY_SORTS),
      limit: nullable(int({ min: 1 })),
    }),
  ]),
});

export const SHARED_VIEW_SHOW_TOOL_SCHEMA = obj({
  target: union([
    obj({
      kind: lit("literature"),
      literature_id: uuid(),
      location: optional(
        union([
          obj({ mark_id: uuid() }),
          obj({ pdf: markPdfAnchorSchema }),
          obj({ document: markDocAnchorSchema }),
        ]),
      ),
    }),
    obj({ kind: lit("scope"), folder_id: uuid() }),
    obj({ kind: lit("scope"), batch_id: uuid() }),
    obj({ kind: lit("scope"), filter_id: uuid() }),
    obj({ kind: lit("scope"), query: LIBRARY_QUERY_STUB_SCHEMA }),
    obj({ kind: lit("address"), address: str({ min: 1, max: 2048 }) }),
  ]),
  note: str({
    noControl: "contract",
    min: 1,
    max: 200,
    description: "1-200 chars",
  }),
});
