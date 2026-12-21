import {
  isTranslationLanguage,
  UNIFIED_SEARCH_MAX_RECORDS_PER_RESULT,
  type KnowledgeContextResultField,
  type KnowledgeContextResultTextLevel,
  type MaterialLevel,
  type ProcessorJson,
  type TextLevel,
  type UnifiedSearchBibliographyHit,
  type UnifiedSearchBranchSummary,
  type UnifiedSearchGap,
  type UnifiedSearchHit,
  type UnifiedSearchPassageHit,
  type UnifiedSearchRequest,
  type UnifiedSearchResultHit,
} from "@sciretriever/contracts";
import type { DatabaseSync } from "node:sqlite";
import type { RankedUnifiedRef } from "./unified-search-engine.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  buildUnifiedScopePredicate,
}: typeof import("./unified-search-scope.js") = await import(
  new URL("./unified-search-scope" + suffix, import.meta.url).href
);
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(new URL("./intake-visibility" + suffix, import.meta.url).href);
const {
  readShortProjectionStatus,
}: typeof import("./processor-projection-dirty.js") = await import(
  new URL("./processor-projection-dirty" + suffix, import.meta.url).href
);
const { readProcessorFreshness }: typeof import("./processor-freshness.js") =
  await import(new URL("./processor-freshness" + suffix, import.meta.url).href);
const { storedLibraryState }: typeof import("./library-state.js") =
  await import(new URL("./library-state" + suffix, import.meta.url).href);

export const UNIFIED_RESULT_BM25_WINDOW = 4_000;

function persistedTextLevel(value: unknown): KnowledgeContextResultTextLevel {
  return value === "draft" || value === "proofread" || value === "mixed"
    ? value
    : null;
}

function summarizeFreshness(raw: ReturnType<typeof readProcessorFreshness>): {
  readonly freshness: "current" | "stale";
  readonly freshness_reasons: readonly string[];
} {
  const reasons = [
    ...new Set(
      raw.reasons
        .map((r) =>
          r && typeof r === "object" && "kind" in r ? String(r.kind) : "",
        )
        .filter(Boolean),
    ),
  ];
  return {
    freshness: raw.state === "stale" ? "stale" : "current",
    freshness_reasons: reasons,
  };
}

function formatReadableJson(value: ProcessorJson, depth = 0): string {
  if (value === null) return "缺";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value))
    return value.length === 0
      ? "无"
      : value.map((v) => formatReadableJson(v, depth + 1)).join("；");
  if (depth >= 4) return "…";
  const entries = Object.entries(value);
  return entries.length === 0
    ? "无"
    : entries
        .map(([k, v]) => `${k}: ${formatReadableJson(v, depth + 1)}`)
        .join("；");
}

function extractProjectionFields(value: unknown): {
  readonly fields: readonly KnowledgeContextResultField[];
  readonly text: string;
} {
  if (value === null || value === undefined) return { fields: [], text: "" };
  if (typeof value !== "object") return { fields: [], text: String(value) };
  if (Array.isArray(value))
    return { fields: [], text: formatReadableJson(value as ProcessorJson) };
  const obj = value as Record<string, ProcessorJson>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === "text" && typeof obj.text === "string")
    return { fields: [], text: obj.text };
  const fields: KnowledgeContextResultField[] = keys.map((key) => ({
    key,
    label: null,
    value: obj[key] ?? null,
    missing_reason: null,
  }));
  return {
    fields,
    text: fields
      .map((f) => `${f.key}: ${formatReadableJson(f.value)}`)
      .join("\n"),
  };
}

const FTS_BIB_COLUMNS = [
  "title",
  "abstract",
  "authors",
  "affiliations",
  "identifiers",
  "keywords",
  "venue",
  "publisher",
  "volume",
  "issue",
  "pages",
  "content_body",
] as const;

function makeSnippet(
  text: string,
  terms: readonly string[],
  maxChars = 300,
): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxChars) return clean;
  const lower = clean.toLowerCase();
  let hitPos = -1;
  for (const term of terms) {
    if (!term) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (hitPos < 0 || idx < hitPos)) hitPos = idx;
  }
  if (hitPos < 0 || hitPos < Math.floor(maxChars * 0.4))
    return clean.slice(0, maxChars).trimEnd() + "…";
  const start = Math.max(0, hitPos - Math.floor(maxChars * 0.3));
  const slice = clean.slice(start, start + maxChars).trim();
  return `${start > 0 ? "…" : ""}${slice}${start + maxChars < clean.length ? "…" : ""}`;
}

function hydrateBibliographyHit(
  db: DatabaseSync,
  ref: RankedUnifiedRef,
  rank: number,
  terms: readonly string[],
): UnifiedSearchBibliographyHit | null {
  const id = ref.literature_id!;
  const row = db
    .prepare(
      `SELECT l.literature_id, l.meta_literature_id,
              m.title, m.abstract, m.publication_year, m.venue,
              (SELECT d.document_version_id FROM document_defaults d
               JOIN document_versions v ON v.document_version_id=d.document_version_id
               WHERE v.literature_id=l.literature_id
               ORDER BY d.document_version_id LIMIT 1) AS document_version_id
       FROM literatures l
       JOIN literature_metadata m ON m.literature_id=l.literature_id
       WHERE l.literature_id=? AND ${visibleLiteratureSql("l.literature_id")}`,
    )
    .get(id) as
    | {
        literature_id: string;
        meta_literature_id: string;
        title: string | null;
        abstract: string | null;
        publication_year: number | null;
        venue: string | null;
        document_version_id: string | null;
      }
    | undefined;
  if (!row) return null;

  const authors = (
    db
      .prepare(
        "SELECT display_name FROM literature_metadata_authors WHERE literature_id=? ORDER BY ordinal",
      )
      .all(id) as { display_name: string }[]
  ).map((a) => a.display_name);

  const state = storedLibraryState(db);
  const materialLevel: MaterialLevel = state.get(id)?.material_level ?? "none";
  const collected = state.collected(id);

  const ftsContent = db
    .prepare(
      "SELECT c1,c2,c3,c4,c5,c6,c7,c8,c9,c10,c11,c12 FROM literature_search_fts_content WHERE c0=? LIMIT 1",
    )
    .get(id) as Record<string, string | null> | undefined;

  const matchedFields: string[] = [];
  if (ftsContent && terms.length > 0) {
    const lowerTerms = terms.map((t) => t.toLowerCase());
    for (let i = 0; i < FTS_BIB_COLUMNS.length; i++) {
      const val = ftsContent[`c${i + 1}`];
      if (!val) continue;
      const low = val.toLowerCase();
      if (lowerTerms.some((t) => low.includes(t)))
        matchedFields.push(FTS_BIB_COLUMNS[i]!);
    }
  }
  const snippetSource =
    row.abstract && row.abstract.trim().length > 0
      ? row.abstract
      : (row.title ?? "");

  return {
    kind: "bibliography",
    rank,
    rrf_score: ref.rrf_score,
    source_label: "书目",
    snippet: makeSnippet(snippetSource, terms),
    literature_id: row.literature_id,
    meta_literature_id: row.meta_literature_id,
    document_version_id: row.document_version_id ?? null,
    title: row.title ?? null,
    authors,
    publication_year: row.publication_year ?? null,
    venue: row.venue ?? null,
    material_level: materialLevel,
    collected,
    matched_fields: matchedFields,
  };
}

function hydratePassageHit(
  db: DatabaseSync,
  ref: RankedUnifiedRef,
  rank: number,
  terms: readonly string[],
): UnifiedSearchPassageHit | null {
  const row = db
    .prepare(
      `SELECT e.literature_id, e.meta_literature_id, e.document_version_id,
              e.representation_sha256, e.source_asset_id,
              e.unit_start_utf8, e.unit_end_utf8, e.unit_ordinal,
              e.section_id, e.translation_language, e.translation_sha256,
              m.title AS literature_title,
              v.schema_version AS doc_schema_version,
              f.title AS fts_title,
              f.body AS fts_body
       FROM retrieval_entries e
       JOIN retrieval_fts f ON f.rowid=e.entry_id
       LEFT JOIN literature_metadata m ON m.literature_id=e.literature_id
       LEFT JOIN document_versions v ON v.document_version_id=e.document_version_id
       WHERE e.entry_id=? AND ${visibleLiteratureSql("e.literature_id")}`,
    )
    .get(ref.entry_id!) as
    | {
        literature_id: string;
        meta_literature_id: string;
        document_version_id: string;
        representation_sha256: string;
        source_asset_id: string;
        unit_start_utf8: number;
        unit_end_utf8: number;
        unit_ordinal: number;
        section_id: string | null;
        translation_language: string | null;
        translation_sha256: string | null;
        literature_title: string | null;
        doc_schema_version: number | null;
        fts_title: string | null;
        fts_body: string | null;
      }
    | undefined;
  if (!row) return null;

  const textLevel: TextLevel =
    row.doc_schema_version === 3 ? "draft" : "proofread";
  const isTranslation = Boolean(
    ref.matched_translation || row.translation_sha256,
  );
  const lang =
    ref.translation_language ??
    (isTranslationLanguage(row.translation_language)
      ? row.translation_language
      : undefined);
  const sectionTitle =
    row.fts_title &&
    row.fts_title.trim().length > 0 &&
    row.fts_title.trim() !== (row.literature_title ?? "").trim()
      ? row.fts_title.trim()
      : null;

  return {
    kind: "passage",
    rank,
    rrf_score: ref.rrf_score,
    source_label: isTranslation ? "正文译文" : "正文",
    snippet: makeSnippet(row.fts_body ?? "", terms),
    literature_id: row.literature_id,
    meta_literature_id: row.meta_literature_id,
    literature_title: row.literature_title ?? null,
    document_version_id: row.document_version_id,
    representation_sha256: row.representation_sha256,
    asset_id: row.source_asset_id,
    unit_start_utf8: Number(row.unit_start_utf8),
    unit_end_utf8: Number(row.unit_end_utf8),
    unit_ordinal: Number(row.unit_ordinal),
    section_id: row.section_id ?? null,
    section_title: sectionTitle,
    text_level: textLevel,
    ...(isTranslation ? { matched: "translation" as const } : {}),
    ...(isTranslation && lang ? { language: lang } : {}),
  };
}

function hydrateResultHit(
  db: DatabaseSync,
  ref: RankedUnifiedRef,
  rank: number,
  terms: readonly string[],
): UnifiedSearchResultHit | null {
  const resultId = ref.result_id!;
  const recordId = ref.record_id ?? "";
  const row = db
    .prepare(
      `SELECT result_id, content_sha256, processor_id, input_text_level
       FROM processor_results
       WHERE result_id=?
         AND EXISTS(SELECT 1 FROM processor_result_literatures prl WHERE prl.result_id=processor_results.result_id AND ${visibleLiteratureSql("prl.literature_id")})`,
    )
    .get(resultId) as
    | {
        result_id: string;
        content_sha256: string;
        processor_id: string;
        input_text_level: string | null;
      }
    | undefined;
  if (!row) return null;

  const sourceLiteratures = (
    db
      .prepare(
        "SELECT literature_id FROM processor_result_literatures WHERE result_id=? ORDER BY literature_id",
      )
      .all(resultId) as { literature_id: string }[]
  ).map((r) => r.literature_id);

  const freshness = summarizeFreshness(readProcessorFreshness(db, resultId));

  let fields: UnifiedSearchResultHit["fields"] = [];
  let snippetText = "";
  if (recordId) {
    const rec = db
      .prepare(
        "SELECT payload_json FROM processor_record_projection WHERE result_id=? AND record_id=?",
      )
      .get(resultId, recordId) as { payload_json: string } | undefined;
    if (rec?.payload_json) {
      try {
        const extracted = extractProjectionFields(JSON.parse(rec.payload_json));
        fields = extracted.fields;
        snippetText = extracted.text;
      } catch {
        snippetText = rec.payload_json;
      }
    }
  }
  if (!snippetText) {
    const fts = db
      .prepare(
        "SELECT body FROM processor_result_fts WHERE result_id=? AND record_id=? LIMIT 1",
      )
      .get(resultId, recordId) as { body: string } | undefined;
    snippetText = fts?.body ?? row.processor_id;
  }

  return {
    kind: "result",
    rank,
    rrf_score: ref.rrf_score,
    source_label: `加工结果 · ${row.processor_id}`,
    snippet: makeSnippet(snippetText, terms),
    result_id: row.result_id,
    content_sha256: row.content_sha256,
    record_id: recordId || null,
    processor_id: row.processor_id,
    source_literature_ids: sourceLiteratures,
    freshness: freshness.freshness,
    freshness_reasons: freshness.freshness_reasons,
    text_level: persistedTextLevel(row.input_text_level),
    fields,
    evidence: [],
  };
}

/**
 * Hydrate only the current page (<= 50 items) directly from SQLite projections,
 * without reading full markdown or processor JSON files from disk.
 */
export function hydrateUnifiedSearchRefs(
  db: DatabaseSync,
  refs: readonly RankedUnifiedRef[],
  baseRank: number,
  terms: readonly string[],
): readonly UnifiedSearchHit[] {
  if (!refs.length) return [];
  const started = !db.isTransaction;
  if (started) db.exec("BEGIN DEFERRED");
  try {
    const hits: UnifiedSearchHit[] = [];
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i]!;
      const rank = baseRank + i + 1;
      const hit =
        ref.kind === "bibliography"
          ? hydrateBibliographyHit(db, ref, rank, terms)
          : ref.kind === "passage"
            ? hydratePassageHit(db, ref, rank, terms)
            : hydrateResultHit(db, ref, rank, terms);
      if (hit) hits.push(hit);
    }
    if (started) db.exec("COMMIT");
    return hits;
  } catch (error) {
    if (started && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export interface ResultCandidate {
  readonly freshness_rank: number;
  readonly score: number;
  readonly result_id: string;
  readonly record_id: string;
  readonly freshness: "current" | "stale";
}

export function runUnifiedResultBranch(
  db: DatabaseSync,
  request: UnifiedSearchRequest,
  resultFtsQuery: string,
  topN: number,
  gaps: UnifiedSearchGap[],
): {
  refs: ResultCandidate[];
  summary: UnifiedSearchBranchSummary;
  watermark: number;
} {
  const watermark = Number(
    (
      db
        .prepare("SELECT coalesce(max(rowid),0) AS n FROM processor_results")
        .get() as { n?: number } | undefined
    )?.n ?? 0,
  );
  const status = readShortProjectionStatus(db);
  if (status.stale) {
    gaps.push({ code: "result-index-stale", literature_id: null });
    return {
      refs: [],
      summary: { matched_in_window: 0, window_truncated: false },
      watermark,
    };
  }
  if (status.unverified)
    gaps.push({ code: "result-index-unverified", literature_id: null });
  if (!resultFtsQuery || watermark === 0) {
    return {
      refs: [],
      summary: { matched_in_window: 0, window_truncated: false },
      watermark,
    };
  }

  const scopePred = buildUnifiedScopePredicate(
    db,
    request.scope,
    "prl.literature_id",
  );
  const scopeSql = ` AND EXISTS(SELECT 1 FROM processor_result_literatures prl WHERE prl.result_id=f.result_id AND ${scopePred.sql})`;
  const scopeArgs = scopePred.args;

  const raw = db
    .prepare(
      `WITH win AS MATERIALIZED (
         SELECT CASE WHEN c.state='current' THEN 0 ELSE 1 END AS freshness_rank,
                bm25(processor_result_fts) AS score,
                f.result_id,
                f.record_id
         FROM processor_result_fts f
         JOIN processor_results r ON r.result_id=f.result_id
         JOIN processor_result_currentness c ON c.result_id=r.result_id
         WHERE processor_result_fts MATCH ?
           AND r.rowid<=?
           AND (f.record_id<>'' OR NOT EXISTS(SELECT 1 FROM processor_record_projection p WHERE p.result_id=f.result_id))${scopeSql}
         ORDER BY f.rowid DESC
         LIMIT ${UNIFIED_RESULT_BM25_WINDOW + 1}
       )
       SELECT freshness_rank, score, result_id, record_id
       FROM win
       ORDER BY freshness_rank ASC, score ASC, result_id ASC, record_id ASC`,
    )
    .all(resultFtsQuery, watermark, ...scopeArgs) as unknown as {
    freshness_rank: number;
    score: number;
    result_id: string;
    record_id: string;
  }[];

  const windowTruncated = raw.length > UNIFIED_RESULT_BM25_WINDOW;
  const bounded = windowTruncated
    ? raw.slice(0, UNIFIED_RESULT_BM25_WINDOW)
    : raw;
  const perResult = new Map<string, number>();
  const capped: ResultCandidate[] = [];
  for (const row of bounded) {
    const count = perResult.get(row.result_id) ?? 0;
    if (count >= UNIFIED_SEARCH_MAX_RECORDS_PER_RESULT) continue;
    perResult.set(row.result_id, count + 1);
    capped.push({
      freshness_rank: Number(row.freshness_rank),
      score: Number(row.score),
      result_id: String(row.result_id),
      record_id: String(row.record_id),
      freshness: Number(row.freshness_rank) === 0 ? "current" : "stale",
    });
    if (capped.length >= topN) break;
  }

  return {
    refs: capped,
    summary: {
      matched_in_window: bounded.length,
      window_truncated: windowTruncated,
      ...(bounded.length > capped.length ? { capped: true } : {}),
    },
    watermark,
  };
}
