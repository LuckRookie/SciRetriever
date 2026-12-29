import {
  LIBRARY_COUNT_LIMIT,
  LIBRARY_MATCH_LOCATIONS,
  RELEVANCE_RESULT_LIMIT,
  type LibraryCountFlags,
  type LibraryMatchCounts,
  type LibraryMatchLocation,
  type UnifiedSearchGap,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  LibraryPageQuery,
  PassageOnlyPaper,
} from "../../literature/query.js";
import type {
  LibraryRoutesWindow,
  LibraryRouteStarts,
  LibraryWindowStart,
} from "../../literature/library-workset-order.js";
import type { Ranking } from "./library-search-window.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  hasDocuments,
  headingUnitSql,
  passageIndex,
  passageMatch,
  passageScoreSql,
  rrfScore,
}: typeof import("./unified-search-scope.js") = await import(
  new URL("./unified-search-scope" + suffix, import.meta.url).href
);
const {
  readShortProjectionStatus,
}: typeof import("./processor-projection-dirty.js") = await import(
  new URL("./processor-projection-dirty" + suffix, import.meta.url).href
);
const { evenWays }: typeof import("./library-search-rank.js") = await import(
  new URL("./library-search-rank" + suffix, import.meta.url).href
);
const {
  PAGES_OF_PAPERS,
  papersOfEntries,
  PDF_TEXT_SCORE,
}: typeof import("./pdf-text-search.js") = await import(
  new URL("./pdf-text-search" + suffix, import.meta.url).href
);
const { partOf, PDF_TEXT }: typeof import("./pdf-text-schema.js") =
  await import(new URL("./pdf-text-schema" + suffix, import.meta.url).href);
const { invalidWindow }: typeof import("./library-search-window.js") =
  await import(
    new URL("./library-search-window" + suffix, import.meta.url).href
  );
const {
  queryWords,
  wordMatches,
}: typeof import("../../literature/query-words.js") = await import(
  new URL("../../literature/query-words" + suffix, import.meta.url).href
);
/** Index entries one list or count reads, before any filter. */
export const LIBRARY_PASSAGE_WINDOW = 20_000;
const RESULT_WINDOW = 4_000;
/** The papers of "recently read", as `libraryFilter` limits them. */
const RECENT_PAPERS = 100;
const FTS = "literature_search_fts";

/** What a search could not read: three different things. */
export type MatchFlags = Pick<
  LibraryCountFlags,
  "scan_incomplete" | "match_index_stale" | "match_index_unavailable"
>;
export interface Route {
  /** Papers found this way, best first; a repeated one counts once. */
  readonly ids: readonly string[];
  readonly flags: MatchFlags;
  /** Papers whose results here are all out of date. */
  readonly stale?: ReadonlySet<string>;
  /** Papers whose hits here are all in their reference lists. */
  readonly last?: ReadonlySet<string>;
  /** Where the entries earlier than its window begin, if there are any. */
  readonly next?: LibraryWindowStart | undefined;
}
export interface TextRoutes {
  readonly bibliography: Route;
  readonly passage: Route & {
    readonly passages: ReadonlyMap<string, PassageOnlyPaper["passages"]>;
    readonly index?: string;
  };
  /** Passages as well, in PDFs without a parsed text. */
  readonly pdf: Route;
  readonly result: Route;
  /** Only the latest of these are asked for, latest first. */
  readonly recent?: readonly string[];
  /** Everything was read and nothing scored: the papers go by ID. */
  readonly unranked?: true;
  readonly window?: LibraryRoutesWindow;
}
type PassageRoute = TextRoutes["passage"];
export interface TextMatches {
  /** Every paper found and kept by the query's filters, best first. */
  readonly rows: readonly {
    readonly literature_id: string;
    readonly relevance: number;
  }[];
  readonly flags: MatchFlags;
  readonly window?: LibraryRoutesWindow;
}

/**
 * How much of an index to read: its latest `window` entries, or the latest
 * `before` one of them, best first; all entries of the papers `within`, best
 * first; or, without both, every entry, which only tells the papers and needs
 * no score.
 */
export interface Extent {
  readonly window?: number | undefined;
  readonly before?: string | undefined;
  readonly within?: string;
}

/** Nobody acts on papers, or counts them exactly, where an index is missing. */
export function requireIndex(flags: MatchFlags | undefined) {
  if (flags?.match_index_unavailable)
    throw Object.assign(new Error("full-text index unavailable"), {
      code: "index-unavailable",
    });
}

const NOTHING: PassageRoute = { ids: [], flags: {}, passages: new Map() };

/** The entries of `table` that match, as `doc` and `score`. */
export const hitsSql = (
  table: string,
  score: string,
  extent: Extent,
  within = "",
) =>
  `SELECT ${table}.rowid AS doc,${extent.window || extent.within ? score : "0"} AS score
   FROM ${table} WHERE ${table} MATCH ? AND sr_query_continue()
   ${extent.within ? `AND ${within}` : ""}
   ${extent.before ? `AND ${table}.rowid<CAST(? AS INTEGER)` : ""}
   ${extent.window ? `ORDER BY ${table}.rowid DESC LIMIT ${extent.window + 1}` : ""}`;

/** Entries of the active index that are text of papers, as `within` picks them. */
const PASSAGE_ENTRY = "generation_id=? AND kind='document' AND is_default=1";
/** Those of given papers; of the generation, then the papers as JSON. */
export const passagesOfPapers = (table: string) =>
  // Looking each entry up by rowid instead would start the MATCH anew.
  `+${table}.rowid IN (SELECT entry_id FROM retrieval_entries WHERE ${PASSAGE_ENTRY} AND literature_id IN (SELECT value FROM json_each(?)))`;
/** The passages, headings left out, of hits `raw`; of the generation. */
export const passageRowsSql = (table: string) => `FROM raw
    CROSS JOIN ${table}_content t ON t.id=raw.doc
    LEFT JOIN retrieval_entries e ON e.entry_id=raw.doc AND e.generation_id=?
      AND e.kind='document' AND e.is_default=1 AND NOT ${headingUnitSql("e", "t")}`;
/** Results made from given papers, as JSON. */
export const RESULTS_OF_PAPERS =
  "processor_result_fts.result_id IN (SELECT result_id FROM processor_result_literatures WHERE literature_id IN (SELECT value FROM json_each(?)))";
const OWN_RESULT = "FROM processor_result_literatures p WHERE p.result_id=f.c0";
/** Of a record `f` of a result: the one paper it is about, if there is one. */
export const RESULT_PAPER = `CASE WHEN f.c1<>'' AND (SELECT count(*) FROM (SELECT 1 ${OWN_RESULT} LIMIT 2))=1
           THEN (SELECT p.literature_id ${OWN_RESULT}) END AS id,
         c.state='stale' AS stale`;

/** What evens the scores of hits that are to come best first. */
const evenly = (
  db: DatabaseSync,
  table: string,
  ftsQuery: string,
  { window, within }: Extent,
  wrap = (match: string) => match,
  score?: string,
) =>
  window || within
    ? evenWays(db, table, ftsQuery, "raw", wrap, score)
    : { match: wrap(ftsQuery), join: "", less: "" };

/** The earliest entry read; the next window begins before it. */
const OLDEST = "(SELECT CAST(min(doc) AS TEXT) FROM raw) AS oldest";
const cut = (
  rows: readonly { readonly oldest?: unknown }[],
  { window }: Extent,
): Pick<Route, "flags" | "next"> =>
  window && rows.length > window
    ? { flags: { scan_incomplete: true }, next: String(rows[0]!.oldest) }
    : { flags: {} };

/** A small workset is read whole when its library has more hits than a window. */
function extentOf(
  db: DatabaseSync,
  table: string,
  match: string,
  window: number | undefined,
  before: string | undefined,
  members: () => string | undefined,
): Extent {
  if (!window) return {};
  if (before) return { window, before };
  const { n } = db
    .prepare(
      `SELECT count(*) AS n FROM (SELECT 1 FROM ${table} WHERE ${table} MATCH ? AND sr_query_continue() LIMIT ?)`,
    )
    .get(match, window + 1)!;
  const within = Number(n) > window ? members() : undefined;
  return within === undefined ? { window } : { within };
}

function bibliographyHits(
  db: DatabaseSync,
  ftsQuery: string,
  window: number | undefined,
  before: string | undefined,
): Route {
  const extent = { window, before };
  const { match, join, less } = evenly(db, FTS, ftsQuery, extent);
  const rows = db
    .prepare(
      `WITH raw AS MATERIALIZED (${hitsSql(FTS, `bm25(${FTS})`, extent)})
       SELECT document.c0 AS id,${OLDEST} FROM raw
       CROSS JOIN ${FTS}_content document ON document.id=raw.doc${join}
       ORDER BY score${less},document.c0`,
    )
    .all(match, ...(before ? [before] : []));
  return { ids: rows.map((row) => String(row.id)), ...cut(rows, extent) };
}

/** The passages' index, and what a search in it has to tell. */
export function readablePassages(db: DatabaseSync): {
  readonly index: ReturnType<typeof passageIndex>;
  readonly flags: MatchFlags;
} {
  const gaps: UnifiedSearchGap[] = [];
  const index = passageIndex(db, gaps);
  if (!index)
    return {
      index,
      flags: hasDocuments(db) ? { match_index_unavailable: true } : {},
    };
  const stale = gaps.some((gap) => gap.code === "passage-index-stale");
  return { index, flags: stale ? { match_index_stale: true } : {} };
}

function passageHits(
  db: DatabaseSync,
  ftsQuery: string,
  window: number | undefined,
  { passage: before, passage_index }: LibraryRouteStarts,
  members: () => string | undefined,
): PassageRoute {
  const { index, flags } = readablePassages(db);
  if (!index) return { ...NOTHING, flags };
  const { table, generationId } = index;
  if (before === null) return { ...NOTHING, flags };
  if (before && passage_index !== generationId) invalidWindow();
  const body = passageMatch(ftsQuery);
  const extent = extentOf(db, table, body, window, before, members);
  const score = passageScoreSql(table);
  const { match, join, less } = evenly(
    db,
    table,
    ftsQuery,
    extent,
    passageMatch,
    score,
  );
  const args: SQLInputValue[] = [
    match,
    ...(extent.within ? [generationId, extent.within] : []),
    ...(before ? [before] : []),
    generationId,
  ];
  const raw = `WITH raw AS MATERIALIZED (${hitsSql(
    table,
    score,
    extent,
    passagesOfPapers(table),
  )})`;
  const from = passageRowsSql(table);
  if (!extent.window && !extent.within)
    return {
      ...NOTHING,
      ids: db
        .prepare(
          `${raw} SELECT DISTINCT e.literature_id AS id ${from} WHERE e.literature_id IS NOT NULL`,
        )
        .all(...args)
        .map((row) => String(row.id)),
      flags,
    };
  const rows = db
    .prepare(
      `${raw} SELECT e.literature_id,e.document_version_id,e.unit_ordinal,${OLDEST} ${from}${join}
       ORDER BY score${less},e.literature_id,e.document_version_id,e.unit_ordinal`,
    )
    .all(...args);
  const read = cut(rows, extent);
  const passages = new Map<
    string,
    { document_version_id: string; unit_ordinal: number }[]
  >();
  for (const row of rows) {
    if (row.literature_id === null) continue;
    const id = String(row.literature_id);
    const hits = passages.get(id) ?? [];
    passages.set(id, hits);
    hits.push({
      document_version_id: String(row.document_version_id),
      unit_ordinal: Number(row.unit_ordinal),
    });
  }
  return {
    ids: [...passages.keys()],
    next: read.next,
    flags: { ...flags, ...read.flags },
    index: generationId,
    passages,
  };
}

/**
 * Pages of PDFs that are not parsed. Their scores do not compare with those of
 * passages, so they are ranked apart and fused as a place of their own.
 */
function pdfHits(
  db: DatabaseSync,
  ftsQuery: string,
  window: number | undefined,
  before: string | null | undefined,
  members: () => string | undefined,
): Route {
  if (before === null) return NOTHING;
  const extent = extentOf(db, PDF_TEXT, ftsQuery, window, before, members);
  const { match, join, less } = evenly(db, PDF_TEXT, ftsQuery, extent);
  const rows = db
    .prepare(
      `WITH raw AS MATERIALIZED (${hitsSql(PDF_TEXT, PDF_TEXT_SCORE, extent, PAGES_OF_PAPERS)})
       SELECT raw.doc,${OLDEST} FROM raw${join} ORDER BY score${less},raw.doc`,
    )
    .all(
      match,
      ...(extent.within ? [extent.within] : []),
      ...(before ? [before] : []),
    );
  const entries = rows.map((row) => Number(row.doc));
  const papers = papersOfEntries(db, entries);
  const [body, last] = [new Set<string>(), new Set<string>()];
  for (const entry of entries)
    for (const { literature_id } of papers(entry))
      (partOf(entry).references ? last : body).add(literature_id);
  for (const id of body) last.delete(id);
  return { ids: [...body, ...last], last, ...cut(rows, extent) };
}

/**
 * Results about one paper; what a synthesis says belongs to no single one.
 * Only records count: the index names a result without any by its processor
 * and settings, which are no words about the paper.
 */
function resultHits(
  db: DatabaseSync,
  text: string,
  window: number | undefined,
  before: string | null | undefined,
  members: () => string | undefined,
): Route {
  if (readShortProjectionStatus(db).stale)
    return { ids: [], flags: { match_index_unavailable: true } };
  const table = "processor_result_fts";
  const words = wordMatches(queryWords(text), true).join(" AND ");
  if (!words || before === null) return NOTHING;
  const extent = extentOf(db, table, words, window, before, members);
  const { match, join, less } = evenly(db, table, words, extent);
  const rows = db
    .prepare(
      `WITH raw AS MATERIALIZED (${hitsSql(
        table,
        `bm25(${table})`,
        extent,
        RESULTS_OF_PAPERS,
      )})
       SELECT ${RESULT_PAPER},${OLDEST}
       FROM raw
       CROSS JOIN ${table}_content f ON f.id=raw.doc
       LEFT JOIN processor_result_currentness c ON c.result_id=f.c0${join}
       ORDER BY stale,score${less},f.c0,f.c1`,
    )
    .all(
      match,
      ...(extent.within ? [extent.within] : []),
      ...(before ? [before] : []),
    );
  // Current results come first, so a paper's first hit tells its freshness.
  const freshness = new Map<string, boolean>();
  for (const { id, stale } of rows)
    if (id !== null && !freshness.has(String(id)))
      freshness.set(String(id), stale === 1);
  return {
    ids: [...freshness.keys()],
    ...cut(rows, extent),
    stale: new Set([...freshness].filter(([, old]) => old).map(([id]) => id)),
  };
}

/**
 * The papers each route finds, kept by the query's own filters. With a
 * `window` (lists and counts) a search reads a bounded number of entries
 * whatever the library holds. Without one it reads them all, for whoever acts
 * on the papers and needs every one.
 */
export function textRoutes(
  db: DatabaseSync,
  query: { readonly text: string; readonly ftsQuery: string },
  wanted: LibraryMatchLocation,
  window: number | undefined,
  starts: LibraryRouteStarts,
  scope: {
    keep(papers: readonly string[]): readonly string[];
    /** The bibliography's own reading of a workset by its members. */
    bibliography(start?: LibraryWindowStart): Route | undefined;
    /** The papers of a small workset, as JSON. */
    members(): string | undefined;
    readonly recent: boolean;
  },
): TextRoutes {
  const wants = (at: LibraryMatchLocation) => wanted === "all" || wanted === at;
  let bibliography: Route = NOTHING;
  const { bibliography: start } = starts;
  if (wants("bibliography") && start !== null) {
    if (typeof start !== "object")
      bibliography = bibliographyHits(db, query.ftsQuery, window, start);
    if (typeof start === "object" || (!start && bibliography.next))
      bibliography = scope.bibliography(start) ?? bibliography;
  }
  const passage = wants("passage")
    ? passageHits(
        db,
        query.ftsQuery,
        window && LIBRARY_PASSAGE_WINDOW,
        starts,
        scope.members,
      )
    : NOTHING;
  const result = wants("result")
    ? resultHits(
        db,
        query.text,
        window && RESULT_WINDOW,
        starts.result,
        scope.members,
      )
    : NOTHING;
  const pdf = wants("passage")
    ? pdfHits(
        db,
        query.ftsQuery,
        window && LIBRARY_PASSAGE_WINDOW,
        starts.pdf,
        scope.members,
      )
    : NOTHING;
  const all = { bibliography, passage, pdf, result };
  const kept = scope.keep([
    ...new Set(Object.values(all).flatMap((route) => route.ids)),
  ]);
  const found = new Set(kept);
  const keep = <R extends Route>(route: R): R => ({
    ...route,
    ids: [...new Set(route.ids)].filter((id) => found.has(id)),
  });
  const places = Object.entries(all)
    .filter(([at]) =>
      wants(at === "pdf" ? "passage" : (at as LibraryMatchLocation)),
    )
    .map(([at, { next = null }]) => [at, next] as const);
  const next: LibraryRouteStarts = {
    ...(Object.fromEntries(places) as LibraryRouteStarts),
    ...(passage.next ? { passage_index: passage.index! } : {}),
  };
  return {
    ...(places.some(([, start]) => start)
      ? { window: { side: "routes", next, scan_incomplete: true } }
      : {}),
    bibliography: keep(bibliography),
    passage: keep(passage),
    pdf: keep(pdf),
    result: keep(result),
    ...(scope.recent ? { recent: kept } : {}),
    ...(window ? {} : { unranked: true }),
  };
}

/** Relevance is negative, so adding 1 puts a paper behind every other row. */
const behind = (relevance: number, last: boolean) =>
  last ? relevance + 1 : relevance;

/** One row per paper: each route adds its rank of the paper once (RRF). */
export function fuseRoutes(
  routes: TextRoutes,
  at: LibraryMatchLocation,
): TextMatches {
  const { recent, unranked, window, ...places } = routes;
  const chosen: readonly Route[] =
    at === "all"
      ? Object.values(places)
      : [places[at], ...(at === "passage" ? [places.pdf] : [])];
  const scores = new Map<string, number>();
  /** Found otherwise than in a reference list that is known already. */
  const first = new Set<string>();
  for (const { ids, stale, last } of chosen)
    for (const [i, id] of ids.entries()) {
      scores.set(
        id,
        unranked ? 0 : (scores.get(id) ?? 0) + rrfScore(i + 1, stale?.has(id)),
      );
      if (unranked || !last?.has(id)) first.add(id);
    }
  const latest =
    recent &&
    new Set(recent.filter((id) => scores.has(id)).slice(0, RECENT_PAPERS));
  return {
    // Smaller is better, as in every relevance the library orders by.
    rows: [...scores]
      .filter(([id]) => !latest || latest.has(id))
      .map(([literature_id, score]) => ({
        literature_id,
        relevance: behind(-score, !first.has(literature_id)),
      }))
      .sort(
        (a, b) =>
          a.relevance - b.relevance ||
          (a.literature_id < b.literature_id ? -1 : 1),
      ),
    flags: Object.assign(
      {},
      ...chosen.map((route) => route.flags),
    ) as MatchFlags,
    ...(window ? { window } : {}),
  };
}

/** Papers of one search whose passages are looked up in the reference list. */
export const JUDGED_PAPERS_LIMIT = 200;

export function matchRanking(
  { bibliography, passage, pdf, result }: TextRoutes,
  { rows, flags, window }: TextMatches,
): Ranking {
  const elsewhere = new Set([
    ...[...bibliography.ids, ...result.ids],
    ...pdf.ids.filter((id) => !pdf.last?.has(id)),
  ]);
  const ranked = rows.slice(0, RELEVANCE_RESULT_LIMIT);
  const unjudged = ranked
    .map(({ literature_id: id }) => id)
    .filter((id) => !elsewhere.has(id) && passage.passages.has(id))
    .slice(0, JUDGED_PAPERS_LIMIT)
    .map((literature_id) => ({
      literature_id,
      passages: passage.passages.get(literature_id)!,
    }));
  return {
    rows: ranked,
    flags,
    ...(window ? { window } : {}),
    unjudged: new Map(unjudged.map((paper) => [paper.literature_id, paper])),
  };
}

/** Moves papers that match only in their references behind all others. */
export function applyJudged(
  { rows, unjudged }: Ranking,
  papers: NonNullable<LibraryPageQuery["judged"]>["papers"],
) {
  for (const { literature_id, references_only } of papers) {
    if (!unjudged!.delete(literature_id) || !references_only) continue;
    const at = rows.findIndex((row) => row.literature_id === literature_id);
    const [row] = rows.splice(at, 1);
    rows.push({ literature_id, relevance: behind(row!.relevance!, true) });
  }
}

export function matchCounts(routes: TextRoutes): LibraryMatchCounts {
  const counts = LIBRARY_MATCH_LOCATIONS.map((at) => {
    const { rows, flags } = fuseRoutes(routes, at);
    return [
      at,
      {
        total_count: Math.min(rows.length, LIBRARY_COUNT_LIMIT),
        ...(rows.length > LIBRARY_COUNT_LIMIT
          ? { count_truncated: true as const }
          : {}),
        ...flags,
      },
    ];
  });
  return Object.fromEntries(counts) as LibraryMatchCounts;
}
