import { exactRecord, type ExactRecordIssue } from "./exact-keys.js";
import { parseTextLevel, type TextLevel } from "./draft-document.js";
import {
  MIN_MATERIAL_LEVELS,
  type MaterialLevel,
  type MinMaterialLevel,
} from "./library-counts.js";
import {
  ContractValidationError,
  LITERATURE_STATUSES,
  parseAssetId,
  parseLiteratureId,
  type EvidenceRef,
  type LiteratureStatus,
  type PageRegion,
} from "./index.js";
import type {
  KnowledgeContextResultField,
  KnowledgeContextResultTextLevel,
} from "./knowledge-context.js";
import type { TranslationLanguage } from "./translation.js";
export { parseUnifiedSearchResponse } from "./unified-search-response.js";

const utf8 = new TextEncoder();

export const UNIFIED_SEARCH_KINDS = [
  "bibliography",
  "passage",
  "result",
] as const;
export type UnifiedSearchKind = (typeof UNIFIED_SEARCH_KINDS)[number];

export const UNIFIED_SEARCH_SCORE_RULE = "rrf-v1" as const;
export const UNIFIED_SEARCH_RRF_K = 60;
export const UNIFIED_SEARCH_STALE_RESULT_WEIGHT = 0.7;
export const UNIFIED_SEARCH_FUSION_CAP = 300;
export const UNIFIED_SEARCH_BRANCH_TOP_N = 200;
export const UNIFIED_SEARCH_MAX_PASSAGES_PER_LITERATURE = 3;
export const UNIFIED_SEARCH_MAX_RECORDS_PER_RESULT = 2;
export const UNIFIED_SEARCH_FUSED_BIBLIOGRAPHY_WINDOW = 10_000;
export const UNIFIED_SEARCH_SINGLE_BIBLIOGRAPHY_WINDOW = 75_000;
export const UNIFIED_SEARCH_MAX_LIMIT = 50;
export const UNIFIED_SEARCH_DEFAULT_LIMIT = 20;

export interface UnifiedSearchScope {
  readonly collection_scope: "collected" | "all" | "candidates";
  readonly literature_ids: readonly string[];
  readonly folder: {
    readonly id: string;
    readonly include_descendants: boolean;
  } | null;
  readonly tags: {
    readonly ids: readonly string[];
    readonly mode: "any" | "primary";
  } | null;
  readonly min_material_level: MinMaterialLevel | null;
  readonly text_levels: readonly TextLevel[];
  readonly has_primary_pdf: boolean | null;
  readonly statuses: readonly LiteratureStatus[];
  readonly publication_year_from: number | null;
  readonly publication_year_to: number | null;
  readonly languages: readonly string[];
  readonly publication_forms: readonly string[];
  readonly article_kinds: readonly string[];
}

export interface UnifiedSearchRequest {
  readonly query: string;
  readonly kinds: readonly UnifiedSearchKind[];
  readonly scope: UnifiedSearchScope;
  readonly limit: number;
  readonly cursor: string | null;
}

export interface UnifiedSearchBibliographyHit {
  readonly kind: "bibliography";
  readonly rank: number;
  readonly rrf_score: number;
  readonly source_label: string;
  readonly snippet: string;
  readonly literature_id: string;
  readonly meta_literature_id: string;
  readonly document_version_id: string | null;
  readonly title: string | null;
  readonly authors: readonly string[];
  readonly publication_year: number | null;
  readonly venue: string | null;
  readonly material_level: MaterialLevel;
  readonly collected: boolean;
  readonly matched_fields: readonly string[];
}

export interface UnifiedSearchPassageHit {
  readonly kind: "passage";
  readonly rank: number;
  readonly rrf_score: number;
  readonly source_label: string;
  readonly snippet: string;
  readonly literature_id: string;
  readonly meta_literature_id: string;
  readonly literature_title: string | null;
  readonly document_version_id: string;
  readonly representation_sha256: string;
  readonly asset_id: string;
  readonly unit_start_utf8: number;
  readonly unit_end_utf8: number;
  readonly unit_ordinal: number;
  readonly section_id: string | null;
  readonly section_title: string | null;
  readonly page_region?: PageRegion;
  readonly text_level: TextLevel;
  readonly in_references?: true;
  readonly matched?: "translation";
  readonly language?: TranslationLanguage;
}

export interface UnifiedSearchResultHit {
  readonly kind: "result";
  readonly rank: number;
  readonly rrf_score: number;
  readonly source_label: string;
  readonly snippet: string;
  readonly result_id: string;
  readonly content_sha256: string;
  readonly record_id: string | null;
  readonly processor_id: string;
  readonly source_literature_ids: readonly string[];
  readonly freshness: "current" | "stale";
  readonly freshness_reasons: readonly string[];
  readonly text_level: KnowledgeContextResultTextLevel;
  readonly fields: readonly KnowledgeContextResultField[];
  readonly evidence: readonly EvidenceRef[];
}

export type UnifiedSearchHit =
  | UnifiedSearchBibliographyHit
  | UnifiedSearchPassageHit
  | UnifiedSearchResultHit;

export interface UnifiedSearchBranchSummary {
  readonly matched_in_window: number;
  readonly window_truncated: boolean;
  readonly capped?: boolean;
}

export interface UnifiedSearchGap {
  readonly code: string;
  readonly literature_id: string | null;
}

export interface UnifiedSearchResponse {
  readonly score_rule: typeof UNIFIED_SEARCH_SCORE_RULE;
  readonly items: readonly UnifiedSearchHit[];
  readonly branch_summary: Readonly<
    Partial<Record<UnifiedSearchKind, UnifiedSearchBranchSummary>>
  >;
  readonly fusion_capped: boolean;
  readonly coverage: "complete" | "partial" | "index-stale";
  readonly gaps: readonly UnifiedSearchGap[];
  readonly next_cursor: string | null;
}

const DEFAULT_SCOPE: UnifiedSearchScope = Object.freeze({
  collection_scope: "collected",
  literature_ids: Object.freeze([]),
  folder: null,
  tags: null,
  min_material_level: null,
  text_levels: Object.freeze([]),
  has_primary_pdf: null,
  statuses: Object.freeze([]),
  publication_year_from: null,
  publication_year_to: null,
  languages: Object.freeze([]),
  publication_forms: Object.freeze([]),
  article_kinds: Object.freeze([]),
});

function fail(issues: readonly ExactRecordIssue[] = []): never {
  throw new ContractValidationError(
    issues.map((i) => i.path),
    issues,
  );
}
function failField(path: string, reason: string): never {
  fail([{ path, reason }]);
}
function exact(value: unknown, keys: readonly string[], prefix = "") {
  return exactRecord(value, keys, (issues) => fail(issues ?? []), prefix);
}

function stringList(
  value: unknown,
  path: string,
  maxItems = 64,
  maxBytes = 128,
): readonly string[] {
  if (!Array.isArray(value) || value.length > maxItems)
    failField(path, `must be an array of at most ${maxItems} strings`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    if (typeof raw !== "string") failField(`${path}[${i}]`, "must be a string");
    const trimmed = raw.trim();
    if (!trimmed || utf8.encode(trimmed).length > maxBytes)
      failField(
        `${path}[${i}]`,
        `must be non-empty and <= ${maxBytes} UTF-8 bytes`,
      );
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}

function parseYear(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1000 ||
    value > 9999
  )
    failField(path, "must be a 4-digit year integer or null");
  return value;
}

function parseUnifiedSearchScope(value: unknown): UnifiedSearchScope {
  if (value === undefined || value === null) return DEFAULT_SCOPE;
  if (typeof value !== "object" || Array.isArray(value))
    failField("scope", "must be an object");
  const raw = exact(
    { ...DEFAULT_SCOPE, ...(value as Record<string, unknown>) },
    [
      "collection_scope",
      "literature_ids",
      "folder",
      "tags",
      "min_material_level",
      "text_levels",
      "has_primary_pdf",
      "statuses",
      "publication_year_from",
      "publication_year_to",
      "languages",
      "publication_forms",
      "article_kinds",
    ],
    "scope",
  );
  if (
    raw.collection_scope !== "collected" &&
    raw.collection_scope !== "all" &&
    raw.collection_scope !== "candidates"
  )
    failField(
      "scope.collection_scope",
      "must be 'collected', 'all', or 'candidates'",
    );
  const literatureIds = raw.literature_ids;
  if (!Array.isArray(literatureIds) || literatureIds.length > 1000)
    failField("scope.literature_ids", "must be an array of at most 1000 ids");
  const parsedIds = literatureIds.map((id, i) => {
    try {
      return String(parseLiteratureId(id));
    } catch {
      failField(`scope.literature_ids[${i}]`, "must be a valid uuid");
    }
  });
  if (new Set(parsedIds).size !== parsedIds.length)
    failField("scope.literature_ids", "must not contain duplicates");

  let folder: UnifiedSearchScope["folder"] = null;
  if (raw.folder !== null) {
    const f = exact(raw.folder, ["id", "include_descendants"], "scope.folder");
    let id: string;
    try {
      id = String(parseAssetId(f.id));
    } catch {
      failField("scope.folder.id", "must be a valid folder id");
    }
    if (typeof f.include_descendants !== "boolean")
      failField("scope.folder.include_descendants", "must be a boolean");
    folder = Object.freeze({
      id,
      include_descendants: f.include_descendants,
    });
  }

  let tags: UnifiedSearchScope["tags"] = null;
  if (raw.tags !== null) {
    const t = exact(raw.tags, ["ids", "mode"], "scope.tags");
    const ids = stringList(t.ids, "scope.tags.ids", 64, 128);
    if (!ids.length) failField("scope.tags.ids", "must not be empty");
    if (t.mode !== "any" && t.mode !== "primary")
      failField("scope.tags.mode", "must be 'any' or 'primary'");
    tags = Object.freeze({ ids, mode: t.mode });
  }

  let minMaterialLevel: MinMaterialLevel | null = null;
  if (raw.min_material_level !== null) {
    if (
      typeof raw.min_material_level !== "string" ||
      !(MIN_MATERIAL_LEVELS as readonly string[]).includes(
        raw.min_material_level,
      )
    )
      failField(
        "scope.min_material_level",
        "must be 'original', 'text', or 'proofread'",
      );
    minMaterialLevel = raw.min_material_level as MinMaterialLevel;
  }

  if (!Array.isArray(raw.text_levels) || raw.text_levels.length > 2)
    failField("scope.text_levels", "must be an array of text levels");
  const textLevels = raw.text_levels.map((v, i) => {
    try {
      return parseTextLevel(v);
    } catch {
      failField(`scope.text_levels[${i}]`, "must be 'draft' or 'proofread'");
    }
  });
  if (new Set(textLevels).size !== textLevels.length)
    failField("scope.text_levels", "must not contain duplicates");

  if (raw.has_primary_pdf !== null && typeof raw.has_primary_pdf !== "boolean")
    failField("scope.has_primary_pdf", "must be a boolean or null");

  if (!Array.isArray(raw.statuses) || raw.statuses.length > 16)
    failField("scope.statuses", "must be an array of literature statuses");
  const statuses = raw.statuses.map((s, i) => {
    if (
      typeof s !== "string" ||
      !(LITERATURE_STATUSES as readonly string[]).includes(s)
    )
      failField(`scope.statuses[${i}]`, "invalid literature status");
    return s as LiteratureStatus;
  });

  const yearFrom = parseYear(
    raw.publication_year_from,
    "scope.publication_year_from",
  );
  const yearTo = parseYear(
    raw.publication_year_to,
    "scope.publication_year_to",
  );
  if (yearFrom !== null && yearTo !== null && yearFrom > yearTo)
    failField("scope.publication_year_from", "must be <= publication_year_to");

  return Object.freeze({
    collection_scope: raw.collection_scope,
    literature_ids: Object.freeze(parsedIds),
    folder,
    tags,
    min_material_level: minMaterialLevel,
    text_levels: Object.freeze(textLevels),
    has_primary_pdf: raw.has_primary_pdf as boolean | null,
    statuses: Object.freeze([...new Set(statuses)]),
    publication_year_from: yearFrom,
    publication_year_to: yearTo,
    languages: stringList(raw.languages, "scope.languages", 32, 32),
    publication_forms: stringList(
      raw.publication_forms,
      "scope.publication_forms",
      32,
      64,
    ),
    article_kinds: stringList(raw.article_kinds, "scope.article_kinds", 32, 64),
  });
}

export function parseUnifiedSearchRequest(
  value: unknown,
): UnifiedSearchRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    failField("$", "must be an object");
  const r = exact(
    {
      kinds: UNIFIED_SEARCH_KINDS,
      scope: DEFAULT_SCOPE,
      limit: UNIFIED_SEARCH_DEFAULT_LIMIT,
      cursor: null,
      ...(value as Record<string, unknown>),
    },
    ["query", "kinds", "scope", "limit", "cursor"],
  );
  if (typeof r.query !== "string") failField("query", "must be a string");
  const query = r.query.trim();
  if (!query || utf8.encode(query).length > 512)
    failField("query", "must be non-empty and at most 512 UTF-8 bytes");
  if (
    !Array.isArray(r.kinds) ||
    r.kinds.length < 1 ||
    r.kinds.length > UNIFIED_SEARCH_KINDS.length ||
    new Set(r.kinds).size !== r.kinds.length ||
    r.kinds.some(
      (k) => !(UNIFIED_SEARCH_KINDS as readonly string[]).includes(String(k)),
    )
  )
    failField(
      "kinds",
      "must be a unique non-empty subset of ['bibliography', 'passage', 'result']",
    );
  const limit = r.limit;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > UNIFIED_SEARCH_MAX_LIMIT
  )
    failField(
      "limit",
      `must be an integer between 1 and ${UNIFIED_SEARCH_MAX_LIMIT}`,
    );
  const cursor = r.cursor;
  if (
    cursor !== null &&
    (typeof cursor !== "string" ||
      cursor.length === 0 ||
      cursor.length > 4096 ||
      !/^[A-Za-z0-9_-]+$/u.test(cursor))
  )
    failField("cursor", "must be a valid base64url cursor string or null");
  return Object.freeze({
    query,
    kinds: Object.freeze([...(r.kinds as UnifiedSearchKind[])]),
    scope: parseUnifiedSearchScope(r.scope),
    limit,
    cursor,
  });
}
