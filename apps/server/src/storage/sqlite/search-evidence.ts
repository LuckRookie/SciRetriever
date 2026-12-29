import type { ProcessorJson, UnifiedSearchGap } from "@sciretriever/contracts";
import { DatabaseSync } from "node:sqlite";
import type { QueryWord } from "../../literature/query-words.js";
import type { PdfTextPart } from "./pdf-text-schema.js";
import type { RankedUnifiedRef } from "./unified-search-engine.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  needlesOf,
  weighWords,
}: typeof import("../../literature/phrase-match.js") = await import(
  new URL("../../literature/phrase-match" + suffix, import.meta.url).href
);
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(new URL("./intake-visibility" + suffix, import.meta.url).href);
const {
  hasDocuments,
  headingUnitSql,
  passageIndex,
  passageMatch,
}: typeof import("./unified-search-scope.js") = await import(
  new URL("./unified-search-scope" + suffix, import.meta.url).href
);
const { ownTextSql }: typeof import("./pdf-text-search.js") = await import(
  new URL("./pdf-text-search" + suffix, import.meta.url).href
);
const {
  entriesOfFile,
  partOf,
  PDF_TEXT,
}: typeof import("./pdf-text-schema.js") = await import(
  new URL("./pdf-text-schema" + suffix, import.meta.url).href
);
const {
  readShortProjectionStatus,
}: typeof import("./processor-projection-dirty.js") = await import(
  new URL("./processor-projection-dirty" + suffix, import.meta.url).href
);
const {
  extractProjectionFields,
}: typeof import("./unified-search-hydrate.js") = await import(
  new URL("./unified-search-hydrate" + suffix, import.meta.url).href
);

/** Passages of one paper looked at; beyond it the counts are "at least". */
const PAPER_PASSAGES = 1_000;
/** A translation of a passage already found takes none of them, but is read. */
const PAPER_ENTRIES = 2 * PAPER_PASSAGES;
const PAPER_RECORDS = 500;

export interface SearchEvidenceInput {
  readonly literature_ids: readonly string[];
  readonly ftsQuery: string;
  readonly words: readonly QueryWord[];
  /** Quoted FTS5 strings, all required; null leaves out results. */
  readonly resultTokens: readonly string[] | null;
}
export interface PassageMatch extends RankedUnifiedRef {
  readonly document_version_id: string;
  readonly unit_ordinal: number;
  readonly unit_start_utf8: number;
  /** Phrases of the query found within one excerpt. */
  readonly held: number;
  readonly relevance: number;
}
/** A page of a PDF that is not parsed, or its part in the reference list. */
export interface PageMatch
  extends PdfTextPart,
    Pick<PassageMatch, "held" | "relevance"> {
  readonly asset_id: string;
  readonly asset_sha256: string;
  readonly supplementary: boolean;
}
export interface ResultMatch {
  readonly result_id: string;
  readonly record_id: string;
  readonly processor_id: string;
  readonly freshness: "current" | "stale";
  readonly text: string;
}
export interface PaperMatches {
  readonly literature_id: string;
  readonly abstract: string | null;
  /** Without headings, in reading order: the primary PDF, then the supplementary ones. */
  readonly passages: readonly PassageMatch[];
  /** The same of its PDFs without a parsed text. */
  readonly pages: readonly PageMatch[];
  /** There are more of either. */
  readonly passages_truncated: boolean;
  readonly results: {
    readonly total: number;
    readonly truncated: boolean;
    readonly best: ResultMatch | null;
  } | null;
}
export interface SearchEvidenceMatches {
  /** Papers that are not there, or deleted, are left out. */
  readonly papers: readonly PaperMatches[];
  readonly passages_available: boolean;
  readonly gaps: readonly UnifiedSearchGap[];
}

interface DocumentPlace {
  readonly id: string;
  readonly supplementary?: number;
  readonly place?: number;
}
/**
 * Reads the matches of single papers out of the full-text index. A document's
 * entries are written together, the original before its translation, so their
 * rowids form unbroken runs, and a MATCH bounded to a run costs what the paper
 * holds, not what the library does. bm25() would count every match in it.
 */
function passageReader(
  db: DatabaseSync,
  { generationId, table }: NonNullable<ReturnType<typeof passageIndex>>,
  { ftsQuery, words }: SearchEvidenceInput,
) {
  const runs = db.prepare(
    `SELECT document_version_id,min(entry_id) AS first,max(entry_id) AS last
     FROM (SELECT document_version_id,entry_id,
                  entry_id-row_number() OVER (PARTITION BY document_version_id ORDER BY entry_id) AS run
           FROM retrieval_entries
           WHERE generation_id=? AND kind='document' AND literature_id=? AND is_default=1)
     GROUP BY document_version_id,run ORDER BY first`,
  );
  // FTS5 ignores a rowid bound that is not an integer, and node:sqlite binds
  // numbers as floating point. It would then read every match there is.
  runs.setReadBigInts(true);
  const matches = db.prepare(
    `SELECT e.entry_id,t.c1 AS body,e.unit_ordinal,e.unit_start_utf8
     FROM ${table} f CROSS JOIN ${table}_content t ON t.id=f.rowid
     CROSS JOIN retrieval_entries e ON e.entry_id=f.rowid
     WHERE ${table} MATCH ? AND sr_query_continue() AND f.rowid BETWEEN ? AND ? AND NOT ${headingUnitSql("e", "t")}
     ORDER BY f.rowid LIMIT ?`,
  );
  const place = db.prepare(
    `SELECT a.role<>'primary-pdf' AS supplementary,a.rowid AS place
     FROM document_versions v JOIN literature_assets a ON a.literature_id=v.literature_id AND a.asset_id=v.source_asset_id
     WHERE v.document_version_id=?`,
  );
  /** A paper's documents, the primary PDF first. */
  const ordered = (ids: readonly string[]) =>
    ids.length < 2
      ? ids
      : ids
          .map((id) => ({ id, ...place.get(id) }) as DocumentPlace)
          .sort(
            (a, b) =>
              (a.supplementary ?? 2) - (b.supplementary ?? 2) ||
              (a.place ?? 0) - (b.place ?? 0),
          )
          .map(({ id }) => id);
  const needles = needlesOf(words);
  return (
    id: string,
  ): Pick<PaperMatches, "passages" | "passages_truncated"> => {
    const ofPaper = runs.all(generationId, id);
    const documents = ordered([
      ...new Set(ofPaper.map((run) => String(run.document_version_id))),
    ]);
    const passages: PassageMatch[] = [];
    let entries = 0;
    let truncated = false;
    for (const document of documents) {
      const units = new Map<number, PassageMatch>();
      for (const run of ofPaper) {
        if (run.document_version_id !== document || truncated) continue;
        const rows = matches.all(
          passageMatch(ftsQuery),
          run.first!,
          run.last!,
          PAPER_ENTRIES + 1 - entries,
        );
        for (const row of rows) {
          const unit = Number(row.unit_ordinal);
          truncated =
            ++entries > PAPER_ENTRIES ||
            (!units.has(unit) &&
              passages.length + units.size === PAPER_PASSAGES);
          if (truncated) break;
          // Matched in both languages it counts once, in the original.
          if (units.has(unit)) continue;
          units.set(unit, {
            kind: "passage",
            rrf_score: 0,
            stable_key: `${document}\0${unit}`,
            literature_id: id,
            entry_id: Number(row.entry_id),
            document_version_id: document,
            unit_ordinal: unit,
            unit_start_utf8: Number(row.unit_start_utf8),
            ...weighWords(String(row.body), needles),
          });
        }
      }
      passages.push(
        ...[...units.values()].sort((a, b) => a.unit_ordinal - b.unit_ordinal),
      );
    }
    return { passages, passages_truncated: truncated };
  };
}

/** Reads the matching pages of single papers, each PDF within its own entries. */
function pageReader(
  db: DatabaseSync,
  { ftsQuery, words }: SearchEvidenceInput,
): (id: string) => { pages: readonly PageMatch[]; truncated: boolean } {
  const files = db.prepare(
    `SELECT t.file_id,la.asset_id,a.sha256,la.role<>'primary-pdf' AS supplementary
     FROM literature_assets la CROSS JOIN pdf_texts t ON t.asset_id=la.asset_id
     CROSS JOIN assets a ON a.asset_id=la.asset_id
     WHERE la.literature_id=? AND ${ownTextSql("la")} ORDER BY supplementary,la.rowid`,
  );
  const matches = db.prepare(
    `SELECT f.rowid AS entry,f.text FROM ${PDF_TEXT} f
     WHERE ${PDF_TEXT} MATCH ? AND sr_query_continue() AND f.rowid BETWEEN ? AND ?
     ORDER BY f.rowid LIMIT ?`,
  );
  const needles = needlesOf(words);
  return (id) => {
    const pages = files.all(id).flatMap((file) =>
      matches
        .all(
          ftsQuery,
          ...entriesOfFile(Number(file.file_id)),
          PAPER_PASSAGES + 1,
        )
        .map(
          (row): PageMatch => ({
            ...partOf(Number(row.entry)),
            ...weighWords(String(row.text), needles),
            asset_id: String(file.asset_id),
            asset_sha256: String(file.sha256),
            supplementary: file.supplementary === 1,
          }),
        ),
    );
    return {
      pages: pages.slice(0, PAPER_PASSAGES),
      truncated: pages.length > PAPER_PASSAGES,
    };
  };
}

/**
 * Matches in results made from one paper alone. `processor_result_fts` cannot
 * be read by result, so the paper's records are matched in a table of their
 * own with the same tokenizer; bm25() then also compares only them.
 */
function resultReader(
  db: DatabaseSync,
  tokens: readonly string[],
): (id: string) => NonNullable<PaperMatches["results"]> {
  const records = db.prepare(
    `SELECT l.result_id,r.record_id,r.payload_json,p.processor_id,c.state
     FROM processor_result_literatures l
     CROSS JOIN processor_results p ON p.result_id=l.result_id
     CROSS JOIN processor_record_projection r ON r.result_id=l.result_id
     LEFT JOIN processor_result_currentness c ON c.result_id=l.result_id
     WHERE l.literature_id=?
       AND NOT EXISTS(SELECT 1 FROM processor_result_literatures o WHERE o.result_id=l.result_id AND o.literature_id<>l.literature_id)
     ORDER BY c.state='stale',p.created_at DESC,l.result_id,r.ordinal LIMIT ${PAPER_RECORDS + 1}`,
  );
  return (id) => {
    const rows = records.all(id);
    const truncated = rows.length > PAPER_RECORDS;
    if (!rows.length || !tokens.length)
      return { total: 0, truncated, best: null };
    const scratch = new DatabaseSync(":memory:");
    try {
      scratch.exec(
        "CREATE VIRTUAL TABLE records USING fts5(body,tokenize='unicode61'); BEGIN",
      );
      const add = scratch.prepare(
        "INSERT INTO records(rowid,body) VALUES(?,?)",
      );
      for (const [i, row] of rows.slice(0, PAPER_RECORDS).entries())
        add.run(i, row.payload_json!);
      const matched = scratch
        .prepare(
          "SELECT rowid AS i FROM records WHERE records MATCH ? ORDER BY bm25(records),rowid",
        )
        .all(tokens.join(" AND "))
        .map((row) => rows[Number(row.i)]!);
      const best = matched.find((row) => row.state !== "stale") ?? matched[0];
      if (!best) return { total: 0, truncated, best: null };
      const payload = JSON.parse(String(best.payload_json)) as ProcessorJson;
      return {
        total: matched.length,
        truncated,
        best: {
          result_id: String(best.result_id),
          record_id: String(best.record_id),
          processor_id: String(best.processor_id),
          freshness: best.state === "stale" ? "stale" : "current",
          text: extractProjectionFields(payload).text,
        },
      };
    } finally {
      scratch.close();
    }
  };
}

/** The matches of a few given papers, whatever the size of the library. */
export function matchSearchEvidence(
  db: DatabaseSync,
  input: SearchEvidenceInput,
): SearchEvidenceMatches {
  const started = !db.isTransaction;
  if (started) db.exec("BEGIN DEFERRED");
  try {
    const visible = db.prepare(
      `SELECT 1 FROM literatures l WHERE l.literature_id=? AND ${visibleLiteratureSql("l.literature_id")}`,
    );
    const ids = input.literature_ids.filter((id) => visible.get(id));
    const gaps: UnifiedSearchGap[] = [];
    const index = passageIndex(db, gaps);
    const available = !!index || !hasDocuments(db);
    if (!index && available) gaps.length = 0;
    const passages =
      index && input.ftsQuery
        ? passageReader(db, index, input)
        : () => ({ passages: [], passages_truncated: false });
    const pages = input.ftsQuery
      ? pageReader(db, input)
      : () => ({ pages: [], truncated: false });
    const { resultTokens } = input;
    // Records are written with their index, so neither is read when it is behind.
    const behind = resultTokens && readShortProjectionStatus(db).stale;
    if (behind)
      gaps.push({ code: "result-index-unavailable", literature_id: null });
    const results =
      resultTokens && !behind ? resultReader(db, resultTokens) : () => null;
    const abstract = db.prepare(
      "SELECT abstract FROM literature_metadata WHERE literature_id=?",
    );
    const papers = ids.map((id) => {
      const text = passages(id),
        own = pages(id);
      return {
        literature_id: id,
        abstract: (abstract.get(id)?.abstract ?? null) as string | null,
        passages: text.passages,
        pages: own.pages,
        passages_truncated: text.passages_truncated || own.truncated,
        results: results(id),
      };
    });
    return { papers, passages_available: available, gaps };
  } finally {
    // Nothing was written.
    if (started) db.exec("ROLLBACK");
  }
}
