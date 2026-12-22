import { exactRecord, type ExactRecordIssue } from "./exact-keys.js";
import { parseTextLevel } from "./draft-document.js";
import { MATERIAL_LEVELS, type MaterialLevel } from "./library-counts.js";
import {
  ContractValidationError,
  parseAssetId,
  parseEvidenceRef,
  parseLiteratureId,
  type PageRegion,
} from "./index.js";
import type {
  KnowledgeContextResultField,
  KnowledgeContextResultTextLevel,
} from "./knowledge-context.js";
import {
  isTranslationLanguage,
  type TranslationLanguage,
} from "./translation.js";
import {
  UNIFIED_SEARCH_KINDS,
  UNIFIED_SEARCH_SCORE_RULE,
  type UnifiedSearchBibliographyHit,
  type UnifiedSearchBranchSummary,
  type UnifiedSearchHit,
  type UnifiedSearchKind,
  type UnifiedSearchPassageHit,
  type UnifiedSearchResponse,
  type UnifiedSearchResultHit,
} from "./unified-search.js";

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
function parseSha256(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value))
    failField(path, "must be a 64-character lowercase hex sha256");
  return value;
}

function assertHitBase(
  item: Record<string, unknown>,
  index: number,
  prevRank: number,
) {
  if (
    typeof item.rank !== "number" ||
    !Number.isSafeInteger(item.rank) ||
    item.rank < 1 ||
    item.rank <= prevRank ||
    typeof item.rrf_score !== "number" ||
    !Number.isFinite(item.rrf_score) ||
    item.rrf_score < 0 ||
    typeof item.source_label !== "string" ||
    !item.source_label.length ||
    typeof item.snippet !== "string"
  )
    failField(`items[${index}]`, "invalid hit base fields");
}

function parseBibliographyHit(
  raw: unknown,
  index: number,
  prevRank: number,
): UnifiedSearchBibliographyHit {
  const item = exact(
    raw,
    [
      "kind",
      "rank",
      "rrf_score",
      "source_label",
      "snippet",
      "literature_id",
      "meta_literature_id",
      "document_version_id",
      "title",
      "authors",
      "publication_year",
      "venue",
      "material_level",
      "collected",
      "matched_fields",
    ],
    `items[${index}]`,
  );
  assertHitBase(item, index, prevRank);
  if (
    !(MATERIAL_LEVELS as readonly string[]).includes(
      String(item.material_level),
    ) ||
    typeof item.collected !== "boolean" ||
    !Array.isArray(item.authors) ||
    !Array.isArray(item.matched_fields)
  )
    failField(`items[${index}]`, "invalid bibliography hit");
  return Object.freeze({
    kind: "bibliography",
    rank: item.rank as number,
    rrf_score: item.rrf_score as number,
    source_label: item.source_label as string,
    snippet: item.snippet as string,
    literature_id: String(parseLiteratureId(item.literature_id)),
    meta_literature_id: String(parseLiteratureId(item.meta_literature_id)),
    document_version_id:
      item.document_version_id === null
        ? null
        : String(parseAssetId(item.document_version_id)),
    title: item.title === null ? null : String(item.title),
    authors: Object.freeze((item.authors as unknown[]).map(String)),
    publication_year:
      item.publication_year === null ? null : Number(item.publication_year),
    venue: item.venue === null ? null : String(item.venue),
    material_level: item.material_level as MaterialLevel,
    collected: item.collected,
    matched_fields: Object.freeze(
      (item.matched_fields as unknown[]).map(String),
    ),
  });
}

function parsePassageHit(
  raw: object,
  index: number,
  prevRank: number,
): UnifiedSearchPassageHit {
  const optKeys = [
    ...(Object.hasOwn(raw, "page_region") ? ["page_region"] : []),
    ...(Object.hasOwn(raw, "in_references") ? ["in_references"] : []),
    ...(Object.hasOwn(raw, "matched") ? ["matched"] : []),
    ...(Object.hasOwn(raw, "language") ? ["language"] : []),
  ];
  const item = exact(
    raw,
    [
      "kind",
      "rank",
      "rrf_score",
      "source_label",
      "snippet",
      "literature_id",
      "meta_literature_id",
      "literature_title",
      "document_version_id",
      "representation_sha256",
      "asset_id",
      "unit_start_utf8",
      "unit_end_utf8",
      "unit_ordinal",
      "section_id",
      "section_title",
      "text_level",
      ...optKeys,
    ],
    `items[${index}]`,
  );
  assertHitBase(item, index, prevRank);
  if (
    typeof item.unit_start_utf8 !== "number" ||
    typeof item.unit_end_utf8 !== "number" ||
    typeof item.unit_ordinal !== "number" ||
    item.unit_start_utf8 < 0 ||
    item.unit_end_utf8 <= item.unit_start_utf8 ||
    item.unit_ordinal < 0
  )
    failField(`items[${index}]`, "invalid passage range");
  if (item.in_references !== undefined && item.in_references !== true)
    failField(`items[${index}].in_references`, "must be true");
  if (item.matched !== undefined && item.matched !== "translation")
    failField(`items[${index}].matched`, "must be 'translation'");
  if (item.language !== undefined && !isTranslationLanguage(item.language))
    failField(`items[${index}].language`, "invalid translation language");
  return Object.freeze({
    kind: "passage",
    rank: item.rank as number,
    rrf_score: item.rrf_score as number,
    source_label: item.source_label as string,
    snippet: item.snippet as string,
    literature_id: String(parseLiteratureId(item.literature_id)),
    meta_literature_id: String(parseLiteratureId(item.meta_literature_id)),
    literature_title:
      item.literature_title === null ? null : String(item.literature_title),
    document_version_id: String(parseAssetId(item.document_version_id)),
    representation_sha256: parseSha256(
      item.representation_sha256,
      `items[${index}].representation_sha256`,
    ),
    asset_id: String(parseAssetId(item.asset_id)),
    unit_start_utf8: item.unit_start_utf8,
    unit_end_utf8: item.unit_end_utf8,
    unit_ordinal: item.unit_ordinal,
    section_id: item.section_id === null ? null : String(item.section_id),
    section_title:
      item.section_title === null ? null : String(item.section_title),
    ...(item.page_region !== undefined
      ? { page_region: item.page_region as PageRegion }
      : {}),
    text_level: parseTextLevel(item.text_level),
    ...(item.in_references ? { in_references: true as const } : {}),
    ...(item.matched ? { matched: "translation" as const } : {}),
    ...(item.language
      ? { language: item.language as TranslationLanguage }
      : {}),
  });
}

function parseResultHit(
  raw: unknown,
  index: number,
  prevRank: number,
): UnifiedSearchResultHit {
  const item = exact(
    raw,
    [
      "kind",
      "rank",
      "rrf_score",
      "source_label",
      "snippet",
      "result_id",
      "content_sha256",
      "record_id",
      "processor_id",
      "source_literature_ids",
      "freshness",
      "freshness_reasons",
      "text_level",
      "fields",
      "evidence",
    ],
    `items[${index}]`,
  );
  assertHitBase(item, index, prevRank);
  if (
    (item.freshness !== "current" && item.freshness !== "stale") ||
    !Array.isArray(item.source_literature_ids) ||
    !Array.isArray(item.freshness_reasons) ||
    !Array.isArray(item.fields) ||
    !Array.isArray(item.evidence)
  )
    failField(`items[${index}]`, "invalid result hit");
  return Object.freeze({
    kind: "result",
    rank: item.rank as number,
    rrf_score: item.rrf_score as number,
    source_label: item.source_label as string,
    snippet: item.snippet as string,
    result_id: String(parseAssetId(item.result_id)),
    content_sha256: parseSha256(
      item.content_sha256,
      `items[${index}].content_sha256`,
    ),
    record_id: item.record_id === null ? null : String(item.record_id),
    processor_id: String(item.processor_id),
    source_literature_ids: Object.freeze(
      (item.source_literature_ids as unknown[]).map((id) =>
        String(parseLiteratureId(id)),
      ),
    ),
    freshness: item.freshness,
    freshness_reasons: Object.freeze(
      (item.freshness_reasons as unknown[]).map(String),
    ),
    text_level: item.text_level as KnowledgeContextResultTextLevel,
    fields: Object.freeze(
      item.fields as readonly KnowledgeContextResultField[],
    ),
    evidence: Object.freeze((item.evidence as unknown[]).map(parseEvidenceRef)),
  });
}

function parseUnifiedSearchHit(
  raw: unknown,
  index: number,
  prevRank: number,
): UnifiedSearchHit {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    failField(`items[${index}]`, "must be an object");
  const kind = (raw as Record<string, unknown>).kind;
  if (kind === "bibliography")
    return parseBibliographyHit(raw, index, prevRank);
  if (kind === "passage") return parsePassageHit(raw, index, prevRank);
  if (kind === "result") return parseResultHit(raw, index, prevRank);
  failField(`items[${index}].kind`, "invalid unified search hit kind");
}

export function parseUnifiedSearchResponse(
  value: unknown,
): UnifiedSearchResponse {
  const r = exact(value, [
    "score_rule",
    "items",
    "branch_summary",
    "fusion_capped",
    "coverage",
    "gaps",
    "next_cursor",
  ]);
  if (
    r.score_rule !== UNIFIED_SEARCH_SCORE_RULE ||
    !Array.isArray(r.items) ||
    typeof r.fusion_capped !== "boolean" ||
    !["complete", "partial", "index-stale"].includes(String(r.coverage)) ||
    !Array.isArray(r.gaps) ||
    (r.next_cursor !== null && typeof r.next_cursor !== "string")
  )
    failField("$", "invalid unified search response");
  const summaryObj = r.branch_summary as Record<string, unknown>;
  if (
    !summaryObj ||
    typeof summaryObj !== "object" ||
    Array.isArray(summaryObj)
  )
    failField("branch_summary", "must be an object");
  const branchSummary: Partial<
    Record<UnifiedSearchKind, UnifiedSearchBranchSummary>
  > = {};
  for (const [k, v] of Object.entries(summaryObj)) {
    if (!(UNIFIED_SEARCH_KINDS as readonly string[]).includes(k))
      failField(`branch_summary.${k}`, "unknown search kind");
    const optKeys =
      v && typeof v === "object" && Object.hasOwn(v, "capped")
        ? ["capped"]
        : [];
    const entry = exact(
      v,
      ["matched_in_window", "window_truncated", ...optKeys],
      `branch_summary.${k}`,
    );
    if (
      typeof entry.matched_in_window !== "number" ||
      !Number.isSafeInteger(entry.matched_in_window) ||
      entry.matched_in_window < 0 ||
      typeof entry.window_truncated !== "boolean" ||
      (entry.capped !== undefined && typeof entry.capped !== "boolean")
    )
      failField(`branch_summary.${k}`, "invalid branch summary");
    branchSummary[k as UnifiedSearchKind] = Object.freeze({
      matched_in_window: entry.matched_in_window,
      window_truncated: entry.window_truncated,
      ...(entry.capped === true ? { capped: true } : {}),
    });
  }
  const gaps = (r.gaps as unknown[]).map((raw, i) => {
    const g = exact(raw, ["code", "literature_id"], `gaps[${i}]`);
    if (typeof g.code !== "string" || !g.code.length)
      failField(`gaps[${i}].code`, "must be a non-empty string");
    return Object.freeze({
      code: g.code,
      literature_id:
        g.literature_id === null
          ? null
          : String(parseLiteratureId(g.literature_id)),
    });
  });
  let prevRank = 0;
  const parsedItems = (r.items as unknown[]).map((item, i) => {
    const parsed = parseUnifiedSearchHit(item, i, prevRank);
    prevRank = parsed.rank;
    return parsed;
  });
  return Object.freeze({
    score_rule: UNIFIED_SEARCH_SCORE_RULE,
    items: Object.freeze(parsedItems),
    branch_summary: Object.freeze(branchSummary),
    fusion_capped: r.fusion_capped,
    coverage: r.coverage as UnifiedSearchResponse["coverage"],
    gaps: Object.freeze(gaps),
    next_cursor: r.next_cursor,
  });
}
