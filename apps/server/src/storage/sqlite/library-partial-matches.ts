import {
  RELEVANCE_RESULT_LIMIT,
  type LibraryMatchLocation,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  FoundBy,
  PartialMatches,
  Phrasing,
} from "../../literature/partial-search.js";
import type {
  LibraryPageQuery,
  PassageOnlyPaper,
} from "../../literature/query.js";
import type { LibraryRelevanceCache } from "./library-search-window.js";
import type { Entry, Place, Way, Weighed } from "./library-word-shares.js";
import type { MatchFlags } from "./library-text-matches.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  JUDGED_PAPERS_LIMIT,
  passageRowsSql,
  passagesOfPapers,
  readablePassages,
  RESULT_PAPER,
  RESULTS_OF_PAPERS,
}: typeof import("./library-text-matches.js") = await import(
  new URL("./library-text-matches" + suffix, import.meta.url).href
);
const {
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
const {
  PAGES_OF_PAPERS,
  papersOfEntries,
  PDF_TEXT_SCORE,
}: typeof import("./pdf-text-search.js") = await import(
  new URL("./pdf-text-search" + suffix, import.meta.url).href
);
const { partOf, PDF_TEXT }: typeof import("./pdf-text-schema.js") =
  await import(new URL("./pdf-text-schema" + suffix, import.meta.url).href);
const {
  bitsOf,
  entriesOf,
  LEAST_SHARE,
  readsOf,
  wayTo,
  weigh,
  WordCounts,
  wordsIn,
}: typeof import("./library-word-shares.js") = await import(
  new URL("./library-word-shares" + suffix, import.meta.url).href
);
const { firstPapers }: typeof import("./library-same-paper.js") = await import(
  new URL("./library-same-paper" + suffix, import.meta.url).href
);
const {
  FTS,
  LIBRARY_SEARCH_WINDOW_LIMIT,
  relevancePage,
}: typeof import("./library-search-window.js") = await import(
  new URL("./library-search-window" + suffix, import.meta.url).href
);

/** What a word outside the title counts for the order, next to one in it. */
const BEYOND_TITLE = 0.6;
interface Passage extends Entry {
  readonly document_version_id: string;
  readonly unit_ordinal: number;
}
interface Page extends Entry {
  readonly references: boolean;
}
/** What one phrasing found in the places looked at. */
interface Found extends Weighed {
  /** By paper, also what those found elsewhere hold, however little. */
  readonly bibliography: Map<string, Entry>;
  readonly passages: Map<string, Passage[]>;
  /** The best page of a PDF that is not parsed. */
  readonly pages: Map<string, Page>;
  readonly results: Map<string, Entry & { readonly stale: boolean }>;
}
interface Gathered {
  readonly found: readonly Found[];
  /** Papers the query's other conditions let through. */
  readonly kept: ReadonlySet<string>;
  readonly flags: MatchFlags;
  readonly incomplete: boolean;
  readonly peer_reviews: number | undefined;
}
/** What the pages of a ranking show. */
export interface PartialRanking
  extends Pick<Gathered, "flags" | "incomplete" | "peer_reviews">,
    Pick<PartialMatches, "full_count" | "full_records" | "absent"> {
  readonly rows: readonly (FoundBy & { readonly relevance: number })[];
  /** What to rank again, while the reader judges its references. */
  gathered?: Gathered;
}
export interface PartialScope {
  keep(papers: readonly string[]): readonly string[];
  /** The papers of a small workset, as JSON. */
  members(): string | undefined;
  /** Counts what `keep` left out. */
  readonly peerReviews: { readonly found: number } | undefined;
}

/** Hits out of date come last, then those with more of the words come first. */
const bestFirst =
  ({ share }: Pick<Weighed, "share">) =>
  (a: Entry & { stale?: boolean }, b: Entry & { stale?: boolean }) =>
    Number(!!a.stale) - Number(!!b.stale) ||
    share(b.mask) - share(a.mask) ||
    a.score - b.score;

/** A page of the reference list tells of the paper only when no other does. */
const inBodyFirst = (weighed: Pick<Weighed, "share">) => (a: Page, b: Page) =>
  Number(a.references) - Number(b.references) || bestFirst(weighed)(a, b);

const passageKey = (p: PassageOnlyPaper["passages"][number]) =>
  `${p.document_version_id}\0${p.unit_ordinal}`;

/** The own texts of PDFs are passages in an index of their own. */
const PLACES = ["bibliography", "passage", "pdf", "result"] as const;
type By<T> = Partial<Record<(typeof PLACES)[number], T>>;

/** Where a phrasing is looked for. */
function placesOf(
  db: DatabaseSync,
  at: LibraryMatchLocation,
): { of(phrasing: Phrasing): By<Place>; flags: MatchFlags } {
  const wants = (place: LibraryMatchLocation) => at === "all" || at === place;
  const text = wants("passage") ? readablePassages(db) : undefined;
  const behind = wants("result") && readShortProjectionStatus(db).stale;
  const asIs = { wrap: (match: string) => match, args: [] };
  return {
    flags: {
      ...text?.flags,
      ...(behind ? { match_index_unavailable: true } : {}),
    },
    of: ({ words, joined }) => ({
      ...(wants("bibliography") && {
        bibliography: {
          ...{ table: FTS, words, score: `bm25(${FTS})`, ...asIs },
          within: `+${FTS}.rowid IN (SELECT id FROM ${FTS}_content WHERE c0 IN (SELECT value FROM json_each(?)))`,
        },
      }),
      ...(text?.index && {
        passage: {
          ...{ table: text.index.table, words, wrap: passageMatch },
          score: passageScoreSql(text.index.table),
          within: passagesOfPapers(text.index.table),
          args: [text.index.generationId],
        },
      }),
      ...(wants("passage") && {
        pdf: {
          ...{ table: PDF_TEXT, words, score: PDF_TEXT_SCORE, ...asIs },
          within: PAGES_OF_PAPERS,
        },
      }),
      ...(wants("result") &&
        !behind && {
          result: {
            ...{ table: "processor_result_fts", words: joined, ...asIs },
            ...{ score: "bm25(processor_result_fts)" },
            within: RESULTS_OF_PAPERS,
          },
        }),
    }),
  };
}

/** The papers that hold some of a phrasing's words, by place. */
function foundBy(
  db: DatabaseSync,
  weighed: Weighed,
  { bibliography, passage, pdf, result }: By<Way>,
  read: (way: Way) => ReadonlyMap<number, Entry>,
): Found {
  /** What `sql` says of each entry. */
  const telling = (
    entries: ReadonlyMap<number, Entry>,
    sql: string,
    ...args: SQLInputValue[]
  ) =>
    db
      .prepare(`WITH raw AS (SELECT value AS doc FROM json_each(?)) ${sql}`)
      .all(JSON.stringify([...entries.keys()]), ...args)
      .filter(({ id }) => id !== null)
      .map((row) => ({
        row,
        id: String(row.id),
        entry: entries.get(Number(row.doc))!,
      }));

  const passages: Found["passages"] = new Map();
  if (passage)
    for (const { row, id, entry } of telling(
      read(passage),
      `SELECT raw.doc,e.literature_id AS id,e.document_version_id,e.unit_ordinal ${passageRowsSql(passage.place.table)}`,
      ...passage.place.args,
    )) {
      const hit = {
        ...entry,
        document_version_id: String(row.document_version_id),
        unit_ordinal: Number(row.unit_ordinal),
      };
      passages.set(id, [...(passages.get(id) ?? []), hit]);
    }
  const pages: Found["pages"] = new Map();
  if (pdf) {
    const entries = read(pdf),
      papers = papersOfEntries(db, entries.keys());
    for (const [doc, entry] of entries)
      for (const { literature_id: id } of papers(doc)) {
        const hit = { ...entry, references: partOf(doc).references },
          known = pages.get(id);
        if (!known || inBodyFirst(weighed)(hit, known) < 0) pages.set(id, hit);
      }
  }
  const results: Found["results"] = new Map();
  if (result)
    for (const { row, id, entry } of telling(
      read(result),
      `SELECT raw.doc,${RESULT_PAPER} FROM raw
       CROSS JOIN processor_result_fts_content f ON f.id=raw.doc
       LEFT JOIN processor_result_currentness c ON c.result_id=f.c0`,
    )) {
      const hit = { ...entry, stale: row.stale === 1 },
        known = results.get(id);
      if (!known || bestFirst(weighed)(hit, known) < 0) results.set(id, hit);
    }
  const papers: Found["bibliography"] = new Map();
  if (bibliography) {
    for (const { id, entry } of telling(
      read(bibliography),
      `SELECT raw.doc,c0 AS id FROM raw CROSS JOIN ${FTS}_content ON id=raw.doc`,
    ))
      papers.set(id, entry);
    // Papers found elsewhere may hold the other words here.
    const elsewhere = new Map(
      db
        .prepare(
          `SELECT id AS doc,c0 AS id FROM ${FTS}_content WHERE c0 IN (SELECT value FROM json_each(?))`,
        )
        .all(
          JSON.stringify(
            [...passages.keys(), ...pages.keys(), ...results.keys()].filter(
              (id) => !papers.has(id),
            ),
          ),
        )
        .map(({ doc, id }) => [Number(doc), String(id)]),
    );
    for (const [doc, entry] of wordsIn(db, bibliography, [...elsewhere.keys()]))
      if (entry.mask) papers.set(elsewhere.get(doc)!, entry);
  }
  return { ...weighed, bibliography: papers, passages, pages, results };
}

/** Reads what a search needs, `limit` entries of an index at most. */
function gather(
  db: DatabaseSync,
  { query, phrasings }: LibraryPageQuery,
  scope: PartialScope,
  limit: number,
): Gathered {
  const { of, flags } = placesOf(
    db,
    query.deleted ? "bibliography" : (query.match_in ?? "bibliography"),
  );
  const counts = new WordCounts(db, limit);
  const asked = phrasings!.map((phrasing) => {
    const places = of(phrasing);
    const weighed = weigh(db, counts, phrasing, Object.values(places));
    const ways = Object.fromEntries(
      Object.entries(places).map(([name, place]) => [
        name,
        wayTo(place, weighed, counts),
      ]),
    ) as By<Way>;
    return { weighed, ways };
  });
  const reads = new Map(
    PLACES.flatMap((name) => [
      ...readsOf(
        asked.flatMap(({ ways }) => ways[name] ?? []),
        limit,
      ),
    ]),
  );
  let incomplete = false;
  const found = asked.map(({ weighed, ways }) =>
    foundBy(db, weighed, ways, (way) => {
      const { entries, cut } = entriesOf(
        db,
        way,
        reads.get(way)!,
        scope.members,
      );
      incomplete ||= cut;
      return entries;
    }),
  );
  const ids = found.flatMap((one) => [
    ...one.bibliography.keys(),
    ...one.passages.keys(),
    ...one.pages.keys(),
    ...one.results.keys(),
  ]);
  const kept = new Set(scope.keep([...new Set(ids)]));
  return {
    ...{ found, flags, incomplete, kept },
    peer_reviews: scope.peerReviews?.found,
  };
}

/** What a paper holds of the words, by the best hit of each place. */
interface Holding {
  readonly id: string;
  readonly mask: number;
  /** The words of the passage, or else the result. */
  readonly held: number | null;
  readonly referencesOnly: boolean;
  /** How much of the query the paper is about. */
  readonly bearing: number;
  readonly score: number;
}

/** The best of a paper's text: a passage, or a page of a PDF that is not parsed. */
function textOf(
  passage: Passage | undefined,
  page: Page | undefined,
  references: ReadonlySet<string>,
  share: Weighed["share"],
): Page | undefined {
  const parsed = passage && {
    ...passage,
    references: references.has(passageKey(passage)),
  };
  if (!parsed || !page) return parsed ?? page;
  return inBodyFirst({ share })(page, parsed) < 0 ? page : parsed;
}

/**
 * The papers of a phrasing, best first: those with all words, then by the
 * share of the words, which count less outside the title because an abstract
 * or a page holds many words in passing, then by the places' ranks (RRF).
 */
function rankPhrasing(
  found: Found,
  kept: ReadonlySet<string>,
  references: ReadonlySet<string>,
): readonly Holding[] {
  const { bibliography, passages, pages, results, all, share } = found;
  const order = bestFirst(found);
  const best = new Map<string, Passage>();
  for (const [id, hits] of passages) {
    const body = hits.filter((p) => !references.has(passageKey(p)));
    best.set(id, (body.length ? body : hits).sort(order)[0]!);
  }
  const scores = new Map<string, number>();
  for (const place of [bibliography, best, pages, results] as const)
    [...place]
      .filter(([id]) => kept.has(id))
      .sort(([a, x], [b, y]) => order(x, y) || (a < b ? -1 : 1))
      .forEach(([id, hit], i) =>
        scores.set(
          id,
          (scores.get(id) ?? 0) +
            rrfScore(i + 1, "stale" in hit && !!hit.stale),
        ),
      );
  return [...scores]
    .map(([id, score]): Holding => {
      const passage = textOf(best.get(id), pages.get(id), references, share),
        result = results.get(id),
        elsewhere = (bibliography.get(id)?.mask ?? 0) | (result?.mask ?? 0),
        referencesOnly =
          !!passage?.references && share(elsewhere) < LEAST_SHARE,
        read =
          passage && (!passage.references || referencesOnly)
            ? passage
            : undefined,
        mask = elsewhere | (read?.mask ?? 0),
        title = share(bibliography.get(id)?.title ?? 0);
      return {
        ...{ id, mask, score, referencesOnly },
        bearing: title + BEYOND_TITLE * (share(mask) - title),
        held: read?.mask ?? result?.mask ?? null,
      };
    })
    .filter(({ mask }) => share(mask) >= LEAST_SHARE)
    .sort(
      (a, b) =>
        Number(a.referencesOnly) - Number(b.referencesOnly) ||
        Number(b.mask === all) - Number(a.mask === all) ||
        b.bearing - a.bearing ||
        b.score - a.score ||
        (a.id < b.id ? -1 : 1),
    );
}

/**
 * One list of the papers of all phrasings: each adds its rank of a paper
 * (RRF), which counts as much as the paper bears on that phrasing.
 */
function rank(
  { found, kept }: Gathered,
  references: ReadonlySet<string> = new Set(),
) {
  const papers = new Map<
    string,
    Holding & {
      relevance: number;
      readonly phrasings: number[];
      phrasing: number;
      share: number;
      full: boolean;
    }
  >();
  const absent = found.map(({ weight }) =>
    weight.flatMap((w, i) => (w ? [] : [i])),
  );
  for (const [phrasing, one] of found.entries())
    for (const [i, holding] of rankPhrasing(one, kept, references).entries()) {
      const relevance =
          -rrfScore(i + 1) * (found.length > 1 ? holding.bearing : 1),
        share = one.share(holding.mask),
        full = holding.mask === one.all && !absent[phrasing]!.length,
        known = papers.get(holding.id);
      if (!known) {
        const phrasings = [phrasing];
        papers.set(holding.id, {
          ...holding,
          ...{ relevance, phrasings, phrasing, share, full },
        });
        continue;
      }
      known.phrasings.push(phrasing);
      if (share > known.share)
        Object.assign(known, { ...holding, phrasing, share });
      known.relevance += relevance;
      known.full ||= full;
    }
  const ranked = [...papers.values()].sort(
    (a, b) =>
      a.relevance - b.relevance || b.share - a.share || (a.id < b.id ? -1 : 1),
  );
  return { absent, ranked };
}

/** What the pages show: a row for each paper, where its first record stood. */
function listed(
  db: DatabaseSync,
  { found, flags, incomplete, peer_reviews }: Gathered,
  { absent, ranked }: ReturnType<typeof rank>,
): PartialRanking {
  const { papers, read } = firstPapers(db, ranked, RELEVANCE_RESULT_LIMIT),
    records = new Map(ranked.slice(0, read).map((r) => [r.id, r])),
    beyond = ranked.slice(read).filter(({ full }) => full).length;
  return {
    ...{ flags, incomplete, absent, peer_reviews },
    rows: papers.slice(0, RELEVANCE_RESULT_LIMIT).map((paper) => {
      const { literature_id, place, kind, others } = paper;
      const { phrasings, phrasing, mask, held } = records.get(literature_id)!;
      const { all, weight } = found[phrasing]!;
      return {
        ...{ literature_id, phrasings, phrasing },
        relevance: records.get(place)!.relevance,
        lacks: bitsOf(all & ~mask, weight),
        held: held === null ? null : bitsOf(held, weight),
        ...(others.length ? { same_paper: { kind, others } } : {}),
      };
    }),
    full_count:
      papers.filter((p) => records.get(p.literature_id)!.full).length + beyond,
    ...(beyond ? { full_records: true as const } : {}),
  };
}

/** The passages of the first papers that would move without them. */
const toJudge = (
  { ranked }: ReturnType<typeof rank>,
  { found }: Gathered,
): PassageOnlyPaper[] =>
  ranked.slice(0, JUDGED_PAPERS_LIMIT).flatMap(({ id: literature_id }) => {
    const passages = new Map(
      found
        .flatMap((one) => one.passages.get(literature_id) ?? [])
        .map((p) => [passageKey(p), p]),
    );
    return passages.size
      ? { literature_id, passages: [...passages.values()] }
      : [];
  });

/**
 * One page of the papers that hold enough of the words of any phrasing
 * (retrieval 4.13). The order is settled once, with the references judged,
 * and kept; a page reads on in it.
 */
export function partialPage(
  db: DatabaseSync,
  request: LibraryPageQuery,
  scope: PartialScope,
  cache?: LibraryRelevanceCache,
) {
  const { query, after, limit, rankingKey, judged } = request;
  const read = () =>
    gather(
      db,
      request,
      scope,
      cache?.windowLimit ?? LIBRARY_SEARCH_WINDOW_LIMIT,
    );
  const put = (partial: PartialRanking) =>
    rankingKey ? cache?.put(rankingKey, { rows: [], partial }) : undefined;
  let id = judged?.ranking_id ?? after?.ranking_id;
  let ranking = id && rankingKey ? cache?.get(id, rankingKey)?.partial : null;
  if (judged?.papers.length) {
    const gathered = ranking?.gathered ?? read();
    const references = new Set(
      judged.papers.flatMap((p) => (p.in_references ?? []).map(passageKey)),
    );
    ranking = listed(db, gathered, rank(gathered, references));
    id = put(ranking);
  } else if (!ranking) {
    const gathered = read();
    const order = rank(gathered);
    const unjudged = judged ? toJudge(order, gathered) : [];
    const { flags, incomplete, peer_reviews } = gathered;
    ranking = unjudged.length
      ? {
          ...{ flags, incomplete, peer_reviews, gathered },
          ...{ rows: [], full_count: 0, absent: [] },
        }
      : listed(db, gathered, order);
    id = put(ranking);
    if (unjudged.length)
      return {
        ...{ total_count: 0, rows: [], unjudged },
        ...(id ? { ranking_id: id } : {}),
      };
  }
  const papers = relevancePage(
    db,
    ranking.rows,
    after,
    limit,
    true,
    query.deleted === true,
  );
  const { full_count, full_records, absent, incomplete, flags, peer_reviews } =
    ranking;
  return {
    total_count: ranking.rows.length,
    ...flags,
    ...(id ? { ranking_id: id } : {}),
    rows: papers.map(({ literature_id, relevance }) => ({
      literature_id,
      relevance,
    })),
    partial: {
      ...{ full_count, absent, papers },
      ...(full_records ? { full_records } : {}),
      ...(incomplete ? { incomplete } : {}),
      ...(peer_reviews === undefined ? {} : { peer_reviews }),
    } satisfies PartialMatches,
  };
}
