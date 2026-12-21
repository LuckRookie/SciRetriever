import {
  isTranslationLanguage,
  UNIFIED_SEARCH_BRANCH_TOP_N,
  UNIFIED_SEARCH_FUSED_BIBLIOGRAPHY_WINDOW,
  UNIFIED_SEARCH_FUSION_CAP,
  UNIFIED_SEARCH_MAX_PASSAGES_PER_LITERATURE,
  UNIFIED_SEARCH_RRF_K,
  UNIFIED_SEARCH_SINGLE_BIBLIOGRAPHY_WINDOW,
  UNIFIED_SEARCH_STALE_RESULT_WEIGHT,
  type TranslationLanguage,
  type UnifiedSearchBranchSummary,
  type UnifiedSearchGap,
  type UnifiedSearchKind,
  type UnifiedSearchRequest,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  buildUnifiedScopePredicate,
  resolveSmallWorkset,
}: typeof import("./unified-search-scope.js") = await import(
  new URL("./unified-search-scope" + suffix, import.meta.url).href
);
const {
  retrievalDocumentFtsReady,
}: typeof import("./retrieval-document-fts-schema.js") = await import(
  new URL("./retrieval-document-fts-schema" + suffix, import.meta.url).href
);
const { rankLibraryMembers }: typeof import("./library-search-rank.js") =
  await import(new URL("./library-search-rank" + suffix, import.meta.url).href);
const {
  hydrateUnifiedSearchRefs,
  runUnifiedResultBranch,
}: typeof import("./unified-search-hydrate.js") = await import(
  new URL("./unified-search-hydrate" + suffix, import.meta.url).href
);
export { hydrateUnifiedSearchRefs };

export const UNIFIED_PASSAGE_BM25_WINDOW = 4_000;
export const UNIFIED_SINGLE_BRANCH_MAX = 1_000;

export interface RankedUnifiedRef {
  readonly kind: UnifiedSearchKind;
  readonly rrf_score: number;
  readonly stable_key: string;
  readonly literature_id?: string;
  readonly entry_id?: number;
  readonly matched_translation?: boolean;
  readonly translation_language?: TranslationLanguage;
  readonly result_id?: string;
  readonly record_id?: string;
  readonly freshness?: "current" | "stale";
}

export interface UnifiedSearchLimits {
  readonly singleBranchMax?: number;
  readonly singleBibliographyWindow?: number;
  readonly fusedBibliographyWindow?: number;
}

export interface UnifiedSearchPlanResult {
  readonly ranked: readonly RankedUnifiedRef[];
  readonly branch_summary: Readonly<
    Partial<Record<UnifiedSearchKind, UnifiedSearchBranchSummary>>
  >;
  readonly fusion_capped: boolean;
  readonly gaps: readonly UnifiedSearchGap[];
  readonly bibliography_oldest_rowid: string | null;
  readonly bibliography_has_more_in_window: boolean;
  readonly snapshot_tokens: {
    readonly retrieval_generation: string | null;
    readonly processor_watermark: number;
  };
}

export interface UnifiedSearchQueryInput {
  readonly request: UnifiedSearchRequest;
  readonly ftsQuery: string;
  readonly resultFtsQuery: string;
  readonly terms: readonly string[];
  readonly windowBeforeRowid: string | null;
  readonly windowOffset?: number;
  readonly limits?: UnifiedSearchLimits;
}

const KIND_ORDER: Record<UnifiedSearchKind, number> = {
  bibliography: 0,
  passage: 1,
  result: 2,
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function runBibliographySmallWorkset(
  db: DatabaseSync,
  scopePred: ReturnType<typeof buildUnifiedScopePredicate>,
  ids: readonly string[],
  ftsQuery: string,
  topN: number,
) {
  if (!ids.length) {
    return {
      refs: [] as { literature_id: string; score: number }[],
      summary: {
        matched_in_window: 0,
        window_truncated: false,
      } as UnifiedSearchBranchSummary,
      oldestRowid: null as string | null,
      hasMoreInWindow: false,
    };
  }
  const matches = {
    sql: `SELECT d.id AS doc, l.literature_id, NULL AS workset_at
          FROM json_each(?) w
          CROSS JOIN literatures l ON l.literature_id=w.value
          CROSS JOIN literature_search_fts_content d ON d.c0=l.literature_id
          WHERE ${scopePred.sql}
            AND EXISTS(SELECT 1 FROM literature_search_fts WHERE literature_search_fts.rowid=d.id AND literature_search_fts MATCH ?)`,
    args: [JSON.stringify(ids), ...scopePred.args, ftsQuery] as SQLInputValue[],
  };
  const ranked = rankLibraryMembers(db, matches, ftsQuery);
  const refs = ranked.rows.slice(0, topN).map((row, idx) => ({
    literature_id: row.literature_id,
    score: row.relevance ?? idx,
  }));
  return {
    refs,
    summary: {
      matched_in_window: ranked.total,
      window_truncated: false,
      ...(ranked.total > refs.length ? { capped: true } : {}),
    },
    oldestRowid: null,
    hasMoreInWindow: false,
  };
}

function runBibliographyBranch(
  db: DatabaseSync,
  request: UnifiedSearchRequest,
  ftsQuery: string,
  topN: number,
  windowLimit: number,
  windowBeforeRowid: string | null,
  windowOffset: number,
  singleBranch: boolean,
): {
  refs: { literature_id: string; score: number }[];
  summary: UnifiedSearchBranchSummary;
  oldestRowid: string | null;
  hasMoreInWindow: boolean;
} {
  if (!ftsQuery) {
    return {
      refs: [],
      summary: { matched_in_window: 0, window_truncated: false },
      oldestRowid: null,
      hasMoreInWindow: false,
    };
  }
  const scopePred = buildUnifiedScopePredicate(
    db,
    request.scope,
    "l.literature_id",
  );
  const small =
    windowBeforeRowid === null && windowOffset === 0
      ? resolveSmallWorkset(db, request.scope)
      : null;
  if (small)
    return runBibliographySmallWorkset(
      db,
      scopePred,
      small.ids,
      ftsQuery,
      topN,
    );

  const beforeClause =
    windowBeforeRowid !== null ? "AND literature_search_fts.rowid < ?" : "";
  const beforeArgs: SQLInputValue[] =
    windowBeforeRowid !== null ? [BigInt(windowBeforeRowid)] : [];

  const stmt = db.prepare(
    `WITH raw_hits AS MATERIALIZED (
       SELECT literature_search_fts.rowid AS doc,
              literature_search_fts.literature_id AS literature_id,
              bm25(literature_search_fts) AS score
       FROM literature_search_fts
       WHERE literature_search_fts MATCH ? ${beforeClause}
       ORDER BY literature_search_fts.rowid DESC
       LIMIT ?
     ),
     window_hits AS MATERIALIZED (
       SELECT doc, literature_id, score FROM raw_hits LIMIT ?
     ),
     edges AS (
       SELECT min(doc) AS oldest,
              (SELECT count(*) FROM raw_hits) AS raw_count
       FROM window_hits
     ),
     filtered AS MATERIALIZED (
       SELECT h.literature_id, h.score
       FROM window_hits h
       CROSS JOIN literatures l ON l.literature_id=h.literature_id
       WHERE ${scopePred.sql}
     ),
     ranked AS (
       SELECT f.literature_id, f.score,
              (SELECT count(*) FROM filtered) AS matched_count
       FROM filtered f
       ORDER BY f.score ASC, f.literature_id ASC
       LIMIT ? OFFSET ?
     )
     SELECT r.literature_id, r.score,
            COALESCE(r.matched_count, 0) AS matched_count,
            e.oldest, e.raw_count
     FROM edges e
     LEFT JOIN ranked r ON 1=1`,
  );
  stmt.setReadBigInts(true);
  const rows = stmt.all(
    ftsQuery,
    ...beforeArgs,
    windowLimit + 1,
    windowLimit,
    ...scopePred.args,
    topN,
    windowOffset,
  ) as {
    literature_id: string | null;
    score: number | null;
    matched_count: bigint | number;
    oldest: bigint | null;
    raw_count: bigint | number;
  }[];

  const first = rows[0];
  const rawCount = first ? Number(first.raw_count) : 0;
  const oldestRowid =
    first?.oldest !== null && first?.oldest !== undefined
      ? String(first.oldest)
      : null;
  const matchedInWindow = first ? Number(first.matched_count) : 0;
  const windowTruncated = rawCount > windowLimit;
  const refs = rows
    .filter((r): r is typeof r & { literature_id: string } =>
      Boolean(r.literature_id),
    )
    .map((r) => ({
      literature_id: String(r.literature_id),
      score: Number(r.score ?? 0),
    }));
  return {
    refs,
    summary: {
      matched_in_window: matchedInWindow,
      window_truncated: windowTruncated,
      ...(matchedInWindow > refs.length ? { capped: true } : {}),
    },
    oldestRowid: windowTruncated ? oldestRowid : null,
    hasMoreInWindow:
      singleBranch &&
      refs.length > 0 &&
      windowOffset + refs.length < matchedInWindow,
  };
}

interface PassageCandidate {
  readonly entry_id: number;
  readonly literature_id: string;
  readonly document_version_id: string;
  readonly unit_ordinal: number;
  readonly score: number;
  readonly translation_sha256: string | null;
  readonly translation_language: string | null;
}

function dedupeAndCapPassages(
  rawRows: readonly PassageCandidate[],
  topN: number,
): { refs: PassageCandidate[]; total: number } {
  const deduped = new Map<string, PassageCandidate>();
  for (const row of rawRows) {
    const key = `${row.literature_id}\0${row.document_version_id}\0${row.unit_ordinal}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, row);
      continue;
    }
    const prevTrans = Boolean(prev.translation_sha256);
    const curTrans = Boolean(row.translation_sha256);
    if (prevTrans !== curTrans) {
      const original = curTrans ? prev : row;
      deduped.set(key, { ...original, score: Math.min(prev.score, row.score) });
    } else if (
      row.score < prev.score ||
      (row.score === prev.score && row.entry_id < prev.entry_id)
    ) {
      deduped.set(key, row);
    }
  }
  const ordered = [...deduped.values()].sort(
    (a, b) =>
      a.score - b.score ||
      compareText(a.literature_id, b.literature_id) ||
      compareText(a.document_version_id, b.document_version_id) ||
      a.unit_ordinal - b.unit_ordinal,
  );
  const perPaper = new Map<string, number>();
  const capped: PassageCandidate[] = [];
  for (const item of ordered) {
    const count = perPaper.get(item.literature_id) ?? 0;
    if (count >= UNIFIED_SEARCH_MAX_PASSAGES_PER_LITERATURE) continue;
    perPaper.set(item.literature_id, count + 1);
    capped.push(item);
    if (capped.length >= topN) break;
  }
  return { refs: capped, total: ordered.length };
}

function runPassageBranch(
  db: DatabaseSync,
  request: UnifiedSearchRequest,
  ftsQuery: string,
  topN: number,
  gaps: UnifiedSearchGap[],
): {
  refs: PassageCandidate[];
  summary: UnifiedSearchBranchSummary;
  generationId: string | null;
} {
  const active = db
    .prepare(
      "SELECT g.generation_id, g.source_revision, g.status FROM retrieval_active_generation a JOIN retrieval_generations g ON g.generation_id=a.generation_id WHERE a.singleton=1",
    )
    .get() as
    | { generation_id: string; source_revision: number; status: string }
    | undefined;
  if (!active || active.status !== "ready") {
    gaps.push({ code: "passage-index-unavailable", literature_id: null });
    return {
      refs: [],
      summary: { matched_in_window: 0, window_truncated: false },
      generationId: null,
    };
  }
  const sourceRev = Number(
    (
      db
        .prepare(
          "SELECT revision FROM retrieval_source_revision WHERE singleton=1",
        )
        .get() as { revision?: number } | undefined
    )?.revision ?? 0,
  );
  if (active.source_revision < sourceRev)
    gaps.push({ code: "passage-index-stale", literature_id: null });
  if (!ftsQuery) {
    return {
      refs: [],
      summary: { matched_in_window: 0, window_truncated: false },
      generationId: active.generation_id,
    };
  }

  const docFtsReady = retrievalDocumentFtsReady(db, active.generation_id);
  if (!docFtsReady)
    gaps.push({ code: "passage-index-partial", literature_id: null });
  const ftsTable = docFtsReady ? "retrieval_document_fts" : "retrieval_fts";
  const scopePred = buildUnifiedScopePredicate(
    db,
    request.scope,
    "e.literature_id",
  );
  const small = resolveSmallWorkset(db, request.scope);

  let raw: PassageCandidate[];
  if (small) {
    if (!small.ids.length) {
      return {
        refs: [],
        summary: { matched_in_window: 0, window_truncated: false },
        generationId: active.generation_id,
      };
    }
    raw = db
      .prepare(
        `WITH scoped AS MATERIALIZED (
           SELECT e.entry_id, e.literature_id, e.document_version_id, e.unit_ordinal,
                  e.translation_sha256, e.translation_language
           FROM json_each(?) w
           CROSS JOIN retrieval_entries e
             ON e.generation_id=? AND e.kind='document' AND e.literature_id=w.value AND e.is_default=1
           WHERE ${scopePred.sql}
             AND EXISTS(SELECT 1 FROM ${ftsTable} WHERE rowid=e.entry_id AND ${ftsTable} MATCH ?)
           ORDER BY e.entry_id DESC
           LIMIT ${UNIFIED_PASSAGE_BM25_WINDOW + 1}
         )
         SELECT s.entry_id, s.literature_id, s.document_version_id, s.unit_ordinal,
                s.translation_sha256, s.translation_language,
                bm25(${ftsTable}, 4.0, 1.0) AS score
         FROM scoped s
         JOIN ${ftsTable} ON ${ftsTable}.rowid=s.entry_id
         WHERE ${ftsTable} MATCH ?
         ORDER BY score ASC, s.literature_id ASC, s.document_version_id ASC, s.unit_ordinal ASC`,
      )
      .all(
        JSON.stringify(small.ids),
        active.generation_id,
        ...scopePred.args,
        ftsQuery,
        ftsQuery,
      ) as unknown as PassageCandidate[];
  } else {
    raw = db
      .prepare(
        `WITH win AS MATERIALIZED (
           SELECT f.rowid AS entry_id,
                  bm25(${ftsTable}, 4.0, 1.0) AS score,
                  e.literature_id, e.document_version_id, e.unit_ordinal,
                  e.translation_sha256, e.translation_language
           FROM ${ftsTable} f
           CROSS JOIN retrieval_entries e ON e.entry_id=f.rowid
           WHERE ${ftsTable} MATCH ?
             AND e.generation_id=? AND e.kind='document' AND e.is_default=1
             AND ${scopePred.sql}
           ORDER BY f.rowid DESC
           LIMIT ${UNIFIED_PASSAGE_BM25_WINDOW + 1}
         )
         SELECT entry_id, literature_id, document_version_id, unit_ordinal,
                score, translation_sha256, translation_language
         FROM win
         ORDER BY score ASC, literature_id ASC, document_version_id ASC, unit_ordinal ASC`,
      )
      .all(
        ftsQuery,
        active.generation_id,
        ...scopePred.args,
      ) as unknown as PassageCandidate[];
  }

  const windowTruncated = raw.length > UNIFIED_PASSAGE_BM25_WINDOW;
  const bounded = windowTruncated
    ? raw.slice(0, UNIFIED_PASSAGE_BM25_WINDOW)
    : raw;
  const { refs, total } = dedupeAndCapPassages(bounded, topN);
  return {
    refs,
    summary: {
      matched_in_window: total,
      window_truncated: windowTruncated,
      ...(total > refs.length ? { capped: true } : {}),
    },
    generationId: active.generation_id,
  };
}

// Selected branches in one read snapshot; pure RRF (k=60, equal weights, stale × 0.7).
export function executeUnifiedSearchPlan(
  db: DatabaseSync,
  input: UnifiedSearchQueryInput,
): UnifiedSearchPlanResult {
  const {
    request,
    ftsQuery,
    resultFtsQuery,
    windowBeforeRowid,
    windowOffset = 0,
    limits,
  } = input;
  const singleBranch = request.kinds.length === 1;
  const branchTopN = singleBranch
    ? (limits?.singleBranchMax ?? UNIFIED_SINGLE_BRANCH_MAX)
    : UNIFIED_SEARCH_BRANCH_TOP_N;
  const bibWindow = singleBranch
    ? (limits?.singleBibliographyWindow ??
      UNIFIED_SEARCH_SINGLE_BIBLIOGRAPHY_WINDOW)
    : (limits?.fusedBibliographyWindow ??
      UNIFIED_SEARCH_FUSED_BIBLIOGRAPHY_WINDOW);

  const started = !db.isTransaction;
  if (started) db.exec("BEGIN DEFERRED");
  try {
    const gaps: UnifiedSearchGap[] = [];
    const branchSummary: Partial<
      Record<UnifiedSearchKind, UnifiedSearchBranchSummary>
    > = {};
    const merged: RankedUnifiedRef[] = [];
    let bibliographyOldestRowid: string | null = null;
    let bibliographyHasMoreInWindow = false;
    let retrievalGeneration: string | null = null;
    let processorWatermark = 0;

    if (request.kinds.includes("bibliography")) {
      const bib = runBibliographyBranch(
        db,
        request,
        ftsQuery,
        branchTopN,
        bibWindow,
        windowBeforeRowid,
        windowOffset,
        singleBranch,
      );
      branchSummary.bibliography = bib.summary;
      bibliographyOldestRowid = bib.oldestRowid;
      bibliographyHasMoreInWindow = bib.hasMoreInWindow;
      for (let i = 0; i < bib.refs.length; i++) {
        const hit = bib.refs[i]!;
        merged.push({
          kind: "bibliography",
          rrf_score: 1 / (UNIFIED_SEARCH_RRF_K + i + 1),
          stable_key: hit.literature_id,
          literature_id: hit.literature_id,
        });
      }
    }

    if (request.kinds.includes("passage")) {
      const pass = runPassageBranch(db, request, ftsQuery, branchTopN, gaps);
      branchSummary.passage = pass.summary;
      retrievalGeneration = pass.generationId;
      for (let i = 0; i < pass.refs.length; i++) {
        const hit = pass.refs[i]!;
        const isTrans = Boolean(hit.translation_sha256);
        merged.push({
          kind: "passage",
          rrf_score: 1 / (UNIFIED_SEARCH_RRF_K + i + 1),
          stable_key: `${hit.literature_id}\0${hit.document_version_id}\0${String(hit.unit_ordinal).padStart(10, "0")}`,
          literature_id: hit.literature_id,
          entry_id: Number(hit.entry_id),
          ...(isTrans ? { matched_translation: true } : {}),
          ...(isTrans && isTranslationLanguage(hit.translation_language)
            ? { translation_language: hit.translation_language }
            : {}),
        });
      }
    }

    if (request.kinds.includes("result")) {
      const res = runUnifiedResultBranch(
        db,
        request,
        resultFtsQuery,
        branchTopN,
        gaps,
      );
      branchSummary.result = res.summary;
      processorWatermark = res.watermark;
      for (let i = 0; i < res.refs.length; i++) {
        const hit = res.refs[i]!;
        const weight =
          hit.freshness === "stale" ? UNIFIED_SEARCH_STALE_RESULT_WEIGHT : 1;
        merged.push({
          kind: "result",
          rrf_score: weight / (UNIFIED_SEARCH_RRF_K + i + 1),
          stable_key: `${hit.result_id}\0${hit.record_id}`,
          result_id: hit.result_id,
          record_id: hit.record_id,
          freshness: hit.freshness,
        });
      }
    }

    merged.sort(
      (a, b) =>
        b.rrf_score - a.rrf_score ||
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
        compareText(a.stable_key, b.stable_key),
    );

    const fusionCapped =
      !singleBranch && merged.length > UNIFIED_SEARCH_FUSION_CAP;
    const ranked = fusionCapped
      ? merged.slice(0, UNIFIED_SEARCH_FUSION_CAP)
      : merged;

    if (started) db.exec("COMMIT");
    return {
      ranked,
      branch_summary: branchSummary,
      fusion_capped: fusionCapped,
      gaps,
      bibliography_oldest_rowid: bibliographyOldestRowid,
      bibliography_has_more_in_window: bibliographyHasMoreInWindow,
      snapshot_tokens: {
        retrieval_generation: retrievalGeneration,
        processor_watermark: processorWatermark,
      },
    };
  } catch (error) {
    if (started && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
