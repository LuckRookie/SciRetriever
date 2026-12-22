import type { ProcessorJson, UnifiedSearchGap } from "@sciretriever/contracts";
import { DatabaseSync } from "node:sqlite";
import type { PhraseHit } from "../../literature/phrase-match.js";
import type { QueryWord } from "../../literature/query-words.js";
import type { RankedUnifiedRef } from "./unified-search-engine.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  densest,
  EXCERPT_LENGTH,
  withoutDiacritics,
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
/** Characters below which a passage explains little. */
const SHORT = EXCERPT_LENGTH / 2;

export interface SearchEvidenceInput {
  readonly literature_ids: readonly string[];
  readonly ftsQuery: string;
  readonly words: readonly QueryWord[];
  /** Quoted FTS5 strings, all required; null leaves out results and abstract. */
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
export interface ResultMatch {
  readonly result_id: string;
  readonly record_id: string;
  readonly processor_id: string;
  readonly freshness: "current" | "stale";
  /** One line, and where the query stands in it. */
  readonly text: string;
  readonly found: readonly (PhraseHit & { readonly end: number })[];
}
export interface PaperMatches {
  readonly literature_id: string;
  readonly abstract: string | null;
  /** Without headings, in reading order: the primary PDF, then the supplementary ones. */
  readonly passages: readonly PassageMatch[];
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

/**
 * How much of a passage is the query: term frequency levelled off as in BM25,
 * without the weight of rare words, which would read every match in the
 * library. Being short earns nothing, and a label of a few words loses to a
 * sentence that says as much.
 */
function weigh(body: string, words: readonly (readonly string[])[]) {
  const text = ` ${withoutDiacritics(body)} `;
  const found: PhraseHit[] = [];
  let relevance = 0;
  for (const [phrase, word] of words.entries()) {
    let times = 0;
    for (const needle of word)
      for (
        let at = text.indexOf(needle);
        at >= 0;
        at = text.indexOf(needle, at + needle.length - 1)
      ) {
        found.push({ at, phrase });
        times++;
      }
    relevance +=
      times / (times + 1.2 * Math.max(1, text.length / (2 * EXCERPT_LENGTH)));
  }
  found.sort((a, b) => a.at - b.at);
  return {
    held: densest(found).held,
    relevance: relevance * Math.min(1, text.length / SHORT),
  };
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
  const needles = words.map((word) =>
    word.map((phrase) => ` ${withoutDiacritics(phrase.join(" "))} `),
  );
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
            ...weigh(String(row.body), needles),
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

const START = "\u0001";
const END = "\u0002";
/** The ranges `highlight()` marked, and the text without the marks. */
function markedText(marked: string): Pick<ResultMatch, "text" | "found"> {
  const found: (PhraseHit & { readonly end: number })[] = [];
  let text = "";
  for (const [i, part] of marked.split(START).entries()) {
    const [match, rest] = i ? part.split(END) : ["", part];
    if (i)
      found.push({
        at: text.length,
        phrase: match!.toLowerCase(),
        end: text.length + match!.length,
      });
    text += match! + (rest ?? "");
  }
  return { text, found };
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
        "CREATE VIRTUAL TABLE records USING fts5(body,tokenize='unicode61'); CREATE VIRTUAL TABLE shown USING fts5(body,tokenize='unicode61'); BEGIN",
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
      const text = extractProjectionFields(payload)
        .text.replace(/\s+/gu, " ")
        .trim();
      scratch.prepare("INSERT INTO shown(body) VALUES(?)").run(text);
      const shown = scratch
        .prepare(
          "SELECT highlight(shown,0,?,?) AS text FROM shown WHERE shown MATCH ?",
        )
        .get(START, END, tokens.join(" OR "));
      return {
        total: matched.length,
        truncated,
        best: {
          result_id: String(best.result_id),
          record_id: String(best.record_id),
          processor_id: String(best.processor_id),
          freshness: best.state === "stale" ? "stale" : "current",
          ...markedText(String(shown?.text ?? text)),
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
    const papers = ids.map((id) => ({
      literature_id: id,
      abstract: resultTokens
        ? ((abstract.get(id)?.abstract ?? null) as string | null)
        : null,
      ...passages(id),
      results: results(id),
    }));
    return { papers, passages_available: available, gaps };
  } finally {
    // Nothing was written.
    if (started) db.exec("ROLLBACK");
  }
}
