import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Phrasing } from "../../literature/partial-search.js";
import type { Extent } from "./library-text-matches.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { hitsSql }: typeof import("./library-text-matches.js") = await import(
  new URL("./library-text-matches" + suffix, import.meta.url).href
);
const { entryCount, evenWays }: typeof import("./library-search-rank.js") =
  await import(new URL("./library-search-rank" + suffix, import.meta.url).href);
const { FTS, probeHits }: typeof import("./library-search-window.js") =
  await import(
    new URL("./library-search-window" + suffix, import.meta.url).href
  );

/**
 * Entries whose words weigh less than this share of the query are left out:
 * below it nearly everything is beside the point (25 questions, 2026-12-24).
 */
export const LEAST_SHARE = 0.3;
/** An entry of an index: the words it holds, a bit each, and its bm25 score, smaller is better. */
export interface Entry {
  mask: number;
  /** The words in the title of a bibliography. */
  title: number;
  score: number;
}
export interface Weighed {
  /** What each word weighs, 0 for one that does not take part. */
  readonly weight: readonly number[];
  /** All words that take part. */
  readonly all: number;
  share(mask: number): number;
}

const bit = (word: number) => 2 ** word;
export const bitsOf = (mask: number, words: readonly unknown[]) =>
  [...words.keys()].filter((i) => mask & bit(i));

/** An index, and how to read it for a phrasing. */
export interface Place {
  readonly table: string;
  readonly words: readonly string[];
  readonly score: string;
  readonly wrap: (match: string) => string;
  /** Keeps the entries of given papers; `args` stand before the papers. */
  readonly within: string;
  readonly args: readonly SQLInputValue[];
}

/** How many entries hold a word, up to one more than `limit`; phrasings share words. */
export class WordCounts {
  private readonly counted = new Map<string, ReturnType<typeof probeHits>>();
  // Node runs the sources of a worker as they are, without parameter properties.
  private readonly db: DatabaseSync;
  private readonly limit: number;
  constructor(db: DatabaseSync, limit: number) {
    this.db = db;
    this.limit = limit;
  }

  /** In the bibliographies; `about` goes beyond the limit. */
  papers(word: string) {
    return this.once(FTS, word, () => probeHits(this.db, word, this.limit));
  }
  hits({ table, words, wrap }: Place, i: number): number {
    if (table === FTS) return this.papers(words[i]!).hits;
    return this.once(table, words[i]!, () => {
      const hits = Number(
        this.db
          .prepare(
            `SELECT count(*) AS n FROM (SELECT 1 FROM ${table} WHERE ${table} MATCH ? AND sr_query_continue() LIMIT ?)`,
          )
          .get(wrap(words[i]!), this.limit + 1)!.n,
      );
      return { hits, about: hits };
    }).hits;
  }
  private once(
    table: string,
    word: string,
    count: () => ReturnType<typeof probeHits>,
  ) {
    const key = `${table}\0${word}`,
      counted = this.counted.get(key) ?? count();
    this.counted.set(key, counted);
    return counted;
  }
}

/**
 * A word weighs as much as it is rare in the library's bibliographies,
 * wherever it is then looked for, so that shares compare between places. One
 * that is nowhere is no paper's fault and weighs nothing.
 */
export function weigh(
  db: DatabaseSync,
  counts: WordCounts,
  { words }: Phrasing,
  places: readonly Place[],
): Weighed {
  const papers = entryCount(db, FTS);
  const weight = words.map((word, i) =>
    places.some((place) => counts.hits(place, i))
      ? Math.log(1 + papers / Math.max(counts.papers(word).about, 0.5))
      : 0,
  );
  const total = weight.reduce((sum, w) => sum + w, 0);
  const shares = new Map<number, number>();
  return {
    weight,
    all: weight.reduce((mask, w, i) => (w ? mask + bit(i) : mask), 0),
    share(mask) {
      let share = shares.get(mask);
      if (share === undefined) {
        share =
          weight.reduce((sum, w, i) => (mask & bit(i) ? sum + w : sum), 0) /
          total;
        shares.set(mask, share);
      }
      return share;
    },
  };
}

/** How the entries of a place are found that may hold enough of the words. */
export interface Way {
  readonly place: Place;
  readonly weighed: Weighed;
  /** Words the place has, the rarest first, and in how many entries. */
  readonly known: readonly { readonly word: number; readonly hits: number }[];
  /** How many of these lead to entries, and how many entries that reads. */
  readonly lead: number;
  readonly read: number;
}
/**
 * An entry without any of the rarest words, whose others together weigh too
 * little, cannot hold enough; so only entries with one of the rarest are
 * read, and the common words are looked for in these alone.
 */
export function wayTo(place: Place, weighed: Weighed, counts: WordCounts): Way {
  const { weight } = weighed;
  const known = [...weight.keys()]
    .filter((word) => weight[word])
    .map((word) => ({ word, hits: counts.hits(place, word) }))
    .filter(({ hits }) => hits)
    .sort((a, b) => weight[b.word]! - weight[a.word]! || a.word - b.word);
  const enough = LEAST_SHARE * weight.reduce((sum, w) => sum + w, 0);
  let rest = known.reduce((sum, { word }) => sum + weight[word]!, 0);
  let lead = 0;
  let read = 0;
  while (lead < known.length && rest >= enough) {
    const { word, hits } = known[lead++]!;
    read += hits;
    rest -= weight[word]!;
  }
  return { place, weighed, known, lead, read };
}
/** Shares out what one search may read: those that need less leave the rest. */
export function readsOf(ways: readonly Way[], limit: number) {
  const reads = new Map<Way, number>();
  let left = limit;
  for (const way of [...ways].sort((a, b) => a.read - b.read)) {
    const read = Math.min(
      way.read,
      Math.floor(left / (ways.length - reads.size)),
    );
    reads.set(way, read);
    left -= read;
  }
  return reads;
}

const docsIn = (row: Record<string, unknown> | undefined) =>
  JSON.parse(String(row!.docs)) as number[];
const edges = (docs: readonly number[]): readonly [number, number] =>
  docs.reduce(
    ([oldest, newest], doc) => [Math.min(oldest, doc), Math.max(newest, doc)],
    [Infinity, 0],
  );
/** Matches among entries between two, given as JSON. */
const amongSql = (table: string, score: string) =>
  `SELECT ${table}.rowid AS doc,${score} AS score FROM ${table}
   WHERE ${table} MATCH ? AND ${table}.rowid BETWEEN ? AND ? AND sr_query_continue()
     AND +${table}.rowid IN (SELECT value FROM json_each(?))`;

/** Marks, in the entries, which of them hold a word, also in a title. */
function mark(
  db: DatabaseSync,
  { place: { table, words, wrap }, known }: Pick<Way, "place" | "known">,
  entries: ReadonlyMap<number, Entry>,
  docs: readonly number[],
  key: "mask" | "title",
  narrowed: (hits: number) => string = () => "",
) {
  if (!docs.length) return;
  // Reading every hit between the entries is quicker than a look for each.
  const read = db.prepare(
    `SELECT json_group_array(doc) AS docs FROM (${amongSql(table, "0")})`,
  );
  const [between, json] = [edges(docs), JSON.stringify(docs)];
  const inTitle = key === "title";
  const column = inTitle ? "{title} : " : "";
  const held = [...entries.values()].reduce((all, { mask }) => all | mask, 0);
  for (const { word, hits } of known) {
    // No title has a word that is not in its bibliography.
    if (inTitle && !(held & bit(word))) continue;
    const match = wrap(narrowed(hits) + column + words[word]!);
    for (const doc of docsIn(read.get(match, ...between, json)))
      entries.get(doc)![key] |= bit(word);
  }
}

/** What given bibliographies hold of the words, however little. */
export function wordsIn(
  db: DatabaseSync,
  way: Way,
  docs: readonly number[],
): ReadonlyMap<number, Entry> {
  const entries = new Map(
    docs.map((doc) => [doc, { mask: 0, title: 0, score: 0 }]),
  );
  mark(db, way, entries, docs, "mask");
  mark(db, way, entries, docs, "title");
  return entries;
}

/**
 * Entries that hold enough of the words, read `limit` at most. When their way
 * leads to more, a small workset is read whole, and otherwise fewer words lead
 * to an entry. If the rarest word alone is that common, its latest entries are
 * read, and the latest with all words.
 */
export function entriesOf(
  db: DatabaseSync,
  way: Way,
  limit: number,
  members: () => string | undefined,
): { readonly entries: ReadonlyMap<number, Entry>; readonly cut: boolean } {
  const { place, known, weighed } = way;
  const { table, words, score, wrap, within, args } = place;
  const { all, share } = weighed;
  const entries = new Map<number, Entry>();
  if (!way.lead) return { entries, cut: false };
  const papers = way.read > limit ? members() : undefined;
  let { lead, read } = way;
  while (!papers && read > limit && lead > 1) read -= known[--lead]!.hits;
  const latest = !papers && read > limit;
  const extent: Extent = papers ? { within: papers } : { window: limit };
  const first = known.slice(0, lead);
  const found = (match: string, held: number) => {
    // Aggregated, a hit costs a fraction of what a row of its own does.
    const docs = db
      .prepare(
        `SELECT json_group_array(doc) AS docs FROM (${hitsSql(table, "0", extent, within)})`,
      )
      .get(wrap(match), ...(papers ? [...args, papers] : []));
    for (const doc of docsIn(docs)) {
      const entry = entries.get(doc);
      if (entry) entry.mask |= held;
      else entries.set(doc, { mask: held, title: 0, score: 0 });
    }
  };
  for (const { word } of first) found(words[word]!, bit(word));
  if (latest && known.length > 1 && known.length === bitsOf(all, words).length)
    found(known.map(({ word }) => words[word]!).join(" AND "), all);
  const any = first.map(({ word }) => words[word]!);
  /** A common word is read only where a rare one is. */
  const narrowed = (hits: number) =>
    latest || hits > read ? `(${any.join(" OR ")}) AND ` : "";
  const rest = { place, known: known.slice(lead) };
  mark(db, rest, entries, [...entries.keys()], "mask", narrowed);
  // Only what may be listed is looked at closer.
  for (const [doc, { mask }] of entries)
    if (share(mask) < LEAST_SHARE) entries.delete(doc);
  const docs = [...entries.keys()];
  if (!docs.length) return { entries, cut: way.read > limit && !papers };
  if (table === FTS) mark(db, way, entries, docs, "title", narrowed);
  // The rarest words, which led to them, also tell them apart best.
  const { match, join, less } = evenWays(
    db,
    table,
    any.join(" AND "),
    "raw",
    wrap,
    score,
    "OR",
  );
  for (const row of db
    .prepare(
      `WITH raw AS MATERIALIZED (${amongSql(table, score)})
       SELECT raw.doc,score${less} AS score FROM raw${join}`,
    )
    .iterate(match, ...edges(docs), JSON.stringify(docs)))
    entries.get(Number(row.doc))!.score = Number(row.score);
  return { entries, cut: way.read > limit && !papers };
}
