import {
  LIBRARY_COUNT_LIMIT,
  LIBRARY_SORT_SCOPE_LIMIT,
  RELEVANCE_RESULT_LIMIT,
  type LibrarySearchTotal,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  LibraryHitWindow,
  LibraryPageQuery,
  PassageOnlyPaper,
  Position,
} from "../../literature/query.js";
import type {
  LibraryPageStart,
  LibraryRoutesWindow,
} from "../../literature/library-workset-order.js";
import type { LibraryRelevanceRow } from "./library-search-rank.js";
import type { PartialRanking } from "./library-partial-matches.js";
import type { MatchFlags } from "./library-text-matches.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  readableLiteratureSql,
  visibleLiteratureSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);
const {
  evenWays,
  LIBRARY_MEMBER_SCORE_BUDGET,
  waysOf,
}: typeof import("./library-search-rank.js") = await import(
  new URL("./library-search-rank" + suffix, import.meta.url).href
);

/** Which index entries one library search reads, however many match. */
export type Sql = { sql: string; args: SQLInputValue[] };
export const FTS = "literature_search_fts";
export const FTS_ROWID = FTS + ".rowid";
export const FTS_OWNER = "literature_search_fts_content";
export const LIBRARY_SEARCH_WINDOW_LIMIT = 75_000;
export const LIBRARY_MEMBER_WINDOW_LIMIT = 8_000;
export type WindowLimits = {
  readonly windowLimit: number;
  readonly memberWindowLimit: number;
  readonly exactMembersLimit: number;
};
export const defaultWindowLimits: WindowLimits = {
  windowLimit: LIBRARY_SEARCH_WINDOW_LIMIT,
  memberWindowLimit: LIBRARY_MEMBER_WINDOW_LIMIT,
  exactMembersLimit: LIBRARY_COUNT_LIMIT,
};
export function resolvedWindowLimits(
  limits?: number | WindowLimits,
): WindowLimits {
  return typeof limits === "number"
    ? { ...defaultWindowLimits, windowLimit: limits }
    : (limits ?? defaultWindowLimits);
}

/** The latest hits of a window, or those before or up to an entry. */
export function rawHits(
  ftsQuery: string,
  limit: number,
  before?: string,
  previous?: LibraryHitWindow,
  legacyNewest?: string,
  projection: Sql = { sql: `FROM ${FTS}`, args: [] },
): Sql {
  const [bounds, ...edges] = previous
    ? [" BETWEEN ? AND ?", previous.oldest_rowid, previous.newest_rowid]
    : before !== undefined
      ? ["<?", before]
      : legacyNewest !== undefined
        ? ["<=?", legacyNewest]
        : [];
  return {
    sql: `SELECT ${FTS_ROWID} AS doc ${projection.sql}
      WHERE ${FTS} MATCH ? ${bounds ? `AND ${FTS_ROWID}${bounds}` : ""} AND sr_query_continue()
      ORDER BY ${FTS_ROWID} DESC LIMIT ?`,
    args: [...projection.args, ftsQuery, ...edges.map(BigInt), limit],
  };
}

/** The limit is applied to raw FTS hits. A separate rowid seek tests one
 * earlier hit without evaluating the filters or scoring the sentinel. */
export function rawSearchWindow(
  ftsQuery: string,
  limit: number,
  projection: Sql,
  beforeRowid?: string,
  previous?: LibraryHitWindow,
  legacyNewestRowid?: string,
) {
  const hits = rawHits(
    ftsQuery,
    limit,
    beforeRowid,
    previous,
    legacyNewestRowid,
    projection,
  );
  const earlier = previous
    ? previous.scan_incomplete
      ? "1"
      : "0"
    : `CASE WHEN raw_count=? THEN EXISTS(
        SELECT 1 FROM ${FTS} WHERE ${FTS} MATCH ? AND ${FTS_ROWID}<oldest AND sr_query_continue()
        ORDER BY ${FTS_ROWID} DESC LIMIT 1
      ) ELSE 0 END`;
  return {
    sql: `raw_hits AS MATERIALIZED (${hits.sql}), raw_edges AS (
      SELECT min(doc) AS oldest,max(doc) AS newest,count(*) AS raw_count FROM raw_hits
    ), scan AS (
      SELECT oldest,newest,${earlier} AS incomplete FROM raw_edges
    )`,
    args: [...hits.args, ...(previous ? [] : [limit, ftsQuery])],
  };
}

export function buildHitWindowFromScan(
  oldest: unknown,
  newest: unknown,
  incomplete: boolean,
  limit: number,
  before?: string,
  legacyNewest?: string,
): LibraryHitWindow | undefined {
  if (
    typeof oldest === "string" &&
    typeof newest === "string" &&
    (incomplete || before !== undefined || legacyNewest !== undefined)
  ) {
    return {
      oldest_rowid: oldest,
      newest_rowid: newest,
      limit,
      ...(incomplete ? { scan_incomplete: true as const } : {}),
    };
  }
  return undefined;
}

export function hitWindowBounds(
  db: DatabaseSync,
  ftsQuery: string,
  limit: number,
  before?: string,
  legacyNewest?: string,
): LibraryHitWindow | undefined {
  const raw = rawSearchWindow(
    ftsQuery,
    limit,
    { sql: `FROM ${FTS}`, args: [] },
    before,
    undefined,
    legacyNewest,
  );
  const meta = db
    .prepare(
      `WITH ${raw.sql}
      SELECT CAST(oldest AS TEXT) AS oldest_rowid,
        CAST(newest AS TEXT) AS newest_rowid,
        incomplete
      FROM scan`,
    )
    .get(...raw.args)!;
  return buildHitWindowFromScan(
    meta.oldest_rowid,
    meta.newest_rowid,
    Number(meta.incomplete) === 1,
    limit,
    before,
    legacyNewest,
  );
}

export type Ranking = {
  rows: LibraryRelevanceRow[];
  relevance_scored_count?: number;
  /** Of a `match_in` search: its count, papers not judged yet, what it could not read. */
  counted?: LibrarySearchTotal;
  /** Records of peer reviews it left out. */
  peer_reviews?: number | undefined;
  unjudged?: Map<string, PassageOnlyPaper>;
  flags?: MatchFlags;
  window?: LibraryRoutesWindow;
  /** Of a search that does without some of the words. */
  partial?: PartialRanking;
};

/** One worker owns each text page and its continuation. Same-file reconnects keep this cache. */
export class LibraryRelevanceCache {
  private readonly windows = new Map<
    string,
    { key: string; ranking: Ranking }
  >();

  readonly windowLimit: number;
  readonly memberScoreBudget: number;
  readonly memberWindowLimit: number;
  readonly exactMembersLimit: number;

  constructor(
    windowLimit = LIBRARY_SEARCH_WINDOW_LIMIT,
    memberScoreBudget = LIBRARY_MEMBER_SCORE_BUDGET,
    memberWindowLimit = LIBRARY_MEMBER_WINDOW_LIMIT,
    exactMembersLimit = LIBRARY_COUNT_LIMIT,
  ) {
    this.windowLimit = windowLimit;
    this.memberScoreBudget = memberScoreBudget;
    this.memberWindowLimit = memberWindowLimit;
    this.exactMembersLimit = exactMembersLimit;
  }

  get(id: string, key: string) {
    const window = this.windows.get(id);
    if (!window || window.key !== key) return undefined;
    this.windows.delete(id);
    this.windows.set(id, window);
    return window.ranking;
  }

  put(key: string, ranking: Ranking) {
    const id = randomUUID();
    // Large, and wanted once more at most: the last one stays.
    for (const { ranking } of this.windows.values())
      delete ranking.partial?.gathered;
    this.windows.set(id, { key, ranking });
    if (this.windows.size > 16)
      this.windows.delete(this.windows.keys().next().value!);
    return id;
  }

  clear() {
    this.windows.clear();
  }
}

export function relevancePage<Row extends LibraryRelevanceRow>(
  db: DatabaseSync,
  ranked: readonly Row[],
  after: Position | null,
  limit: number,
  cached: boolean,
  deleted = false,
) {
  if (
    !cached &&
    new Set(ranked.map((row) => row.literature_id)).size !== ranked.length
  )
    throw new Error("duplicate library search rows");
  let start = 0;
  if (after) {
    const at = after.workset_at;
    if (at !== undefined) {
      const next = ranked.findIndex(
        (row) =>
          row.relevance === null &&
          (row.workset_at === at
            ? row.literature_id > after.literature_id
            : at !== null && (row.workset_at === null || row.workset_at < at)),
      );
      start = next < 0 ? ranked.length : next;
    } else {
      const anchor = ranked.findIndex(
        (row) => row.literature_id === after.literature_id,
      );
      if (anchor >= 0) start = anchor + 1;
      else {
        const next = ranked.findIndex(
          (row) =>
            row.relevance === null ||
            row.relevance > Number(after.value) ||
            (row.relevance === after.value &&
              row.literature_id > after.literature_id),
        );
        start = next < 0 ? ranked.length : next;
      }
    }
  }
  const visible = cached
    ? db.prepare(
        deleted
          ? `SELECT 1 FROM library_trash t JOIN literatures l USING(literature_id) JOIN literature_metadata m USING(literature_id)
        WHERE l.literature_id=? AND sr_query_continue() AND ${readableLiteratureSql("l.literature_id")}`
          : `SELECT 1 FROM literatures l JOIN literature_metadata m USING(literature_id)
        WHERE l.literature_id=? AND sr_query_continue() AND ${visibleLiteratureSql("l.literature_id")}`,
      )
    : undefined;
  const rows: Row[] = [];
  for (let i = start; i < ranked.length && rows.length <= limit; i++) {
    const row = ranked[i]!;
    if (!visible || visible.get(row.literature_id)) rows.push(row);
  }
  return rows;
}

/** The work of a workset search, in microseconds: for a hit, and for a member.
 * Asked for one row, FTS5 looks for the next match of every way a word may be
 * written, and the rare ways are far apart. */
export const HIT_COST_US = 10;
export const memberCostUs = (ftsQuery = "") =>
  ftsQuery.includes(" OR ") ? 200 : 77;

/** Counts hits up to one more than `limit`; `about` is how many there are,
 * going by how far into the index the counted ones reach. */
export function probeHits(db: DatabaseSync, ftsQuery: string, limit: number) {
  const { n, reached, last } = db
    .prepare(
      `SELECT count(*) AS n,max(doc) AS reached,(SELECT max(id) FROM ${FTS}_docsize) AS last FROM (
        SELECT rowid AS doc FROM ${FTS} WHERE ${FTS} MATCH ? AND sr_query_continue() LIMIT ?
      )`,
    )
    .get(ftsQuery, limit + 1)!;
  const hits = Number(n);
  return {
    hits,
    about: hits > limit ? (hits * Number(last)) / Number(reached) : hits,
  };
}

/** A search from the member side: of `all` members of a set, or its latest ones.
 * Reading every hit once takes about 1 µs each, and the members are then looked
 * up among them; `once` when that beats asking the index for each member. */
export const membersPlan = (
  hits: number,
  ftsQuery: string,
  members: number,
  all = false,
) => ({
  side: "members" as const,
  limit: all ? undefined : members,
  once: hits < members * memberCostUs(ftsQuery),
});

export function indexedTitleMatch(ftsQuery: string): Sql | undefined {
  const words = ftsQuery.split(" AND ").map(waysOf);
  const terms = words.flat();
  if (words.length > 8 || terms.some((term) => !/^"[a-z0-9]+"$/u.test(term)))
    return undefined;
  // Spaces delimit ASCII tokens in unicode61. A positive title check
  // proves the match. Other titles still need the complete FTS lookup.
  return {
    sql: `CASE WHEN instr(document.c1,char(0))=0 AND ${words
      .map(
        (any) =>
          `(${any.map(() => "instr(' '||document.c1||' ',?)>0").join(" OR ")})`,
      )
      .join(" AND ")}
      THEN 1 ELSE EXISTS(
        SELECT 1 FROM ${FTS} WHERE ${FTS_ROWID}=document.id AND ${FTS} MATCH ?
      ) END`,
    args: [...terms.map((term) => ` ${term.slice(1, -1)} `), ftsQuery],
  };
}

export function invalidWindow(): never {
  throw Object.assign(new Error("invalid library search window"), {
    code: "literature-query",
  });
}

/** A search in the bibliography alone has one place to go on from. */
export const indexStart = (start?: LibraryPageStart) =>
  typeof start === "object" && "routes" in start ? invalidWindow() : start;

export function sortScopeLimit(): never {
  throw Object.assign(new Error("library sort requires a smaller scope"), {
    code: LIBRARY_SORT_SCOPE_LIMIT,
  });
}

export function countFromSample(total: number): LibrarySearchTotal {
  return total > LIBRARY_COUNT_LIMIT
    ? { total_count: LIBRARY_COUNT_LIMIT, count_truncated: true }
    : { total_count: total };
}

export function searchWindowRows(
  db: DatabaseSync,
  filter: {
    readonly criteria: string;
    readonly criteriaArgs: SQLInputValue[];
    readonly optionalJoins: string;
  },
  request: LibraryPageQuery,
  cap: number,
) {
  const { after, ftsQuery, windowStart: beforeRowid, sort } = request;
  const previous = after?.search_window;
  if (previous && "side" in previous) return invalidWindow();
  if (beforeRowid !== undefined && typeof beforeRowid !== "string")
    return invalidWindow();
  const limit = Math.min(cap, previous?.limit ?? cap);
  const maySwitch = !!request.relevanceForLargeScope && !after;
  const canRank = sort === "relevance" || maySwitch;
  const tooManyMatches = after?.total
    ? Number(
        !!after.total.count_truncated ||
          after.total.total_count > LIBRARY_COUNT_LIMIT,
      )
    : `total>${LIBRARY_COUNT_LIMIT}`;
  // A page cursor keeps its first count, even though its eligible rows are
  // read again and may have changed since that count.
  const nonRankedLimit = after?.total
    ? "(SELECT count(*) FROM raw_hits WHERE score IS NOT NULL)"
    : "total";
  const { match, join, less } = canRank
    ? evenWays(db, FTS, ftsQuery!, "raw_hits")
    : { match: ftsQuery!, join: "", less: "" };
  // One-to-one LEFT JOINs retain every raw hit through LIMIT. A null score
  // marks an excluded hit, and BM25 runs only for matches in the FTS cursor.
  const bounded = rawSearchWindow(
    match,
    limit,
    {
      sql: `, l.literature_id,
      CASE WHEN ${filter.criteria}
        THEN ${canRank ? `bm25(${FTS})` : "0"} END AS score
      FROM ${FTS}
      LEFT JOIN literatures l ON l.literature_id=${FTS}.literature_id
      ${filter.optionalJoins}`,
      args: filter.criteriaArgs,
    },
    beforeRowid,
    previous,
    after?.legacy_newest_rowid,
  );
  const rows = db
    .prepare(
      `WITH ${bounded.sql},
      counted AS (
        SELECT count(*) AS total,count(DISTINCT literature_id) AS unique_count
        FROM (SELECT literature_id FROM raw_hits WHERE score IS NOT NULL LIMIT ${LIBRARY_COUNT_LIMIT + 1})
      ), ranked AS (
        SELECT literature_id,score${less} AS score FROM raw_hits${join} WHERE raw_hits.score IS NOT NULL
        ORDER BY score,literature_id LIMIT (
          SELECT CASE WHEN ${sort === "relevance" ? "1" : "0"} THEN ${RELEVANCE_RESULT_LIMIT}
            WHEN incomplete OR ${tooManyMatches}
              THEN ${maySwitch ? RELEVANCE_RESULT_LIMIT : 0}
            ELSE ${nonRankedLimit} END FROM counted CROSS JOIN scan
        )
      )
      SELECT 0 AS type,NULL AS literature_id,NULL AS relevance,total,unique_count,
        CAST(oldest AS TEXT) AS oldest_rowid,CAST(newest AS TEXT) AS newest_rowid,incomplete
        FROM counted CROSS JOIN scan
      UNION ALL
      SELECT 1,literature_id,score,NULL,NULL,NULL,NULL,NULL FROM ranked
      ORDER BY type,relevance,literature_id`,
    )
    .all(...bounded.args);
  const meta = rows.shift()!;
  if (meta.total !== meta.unique_count)
    throw new Error("duplicate library search rows");
  const total = Number(meta.total);
  const incomplete = meta.incomplete === 1;
  const window =
    previous ??
    buildHitWindowFromScan(
      meta.oldest_rowid,
      meta.newest_rowid,
      incomplete,
      limit,
      beforeRowid,
      after?.legacy_newest_rowid,
    );
  return {
    total,
    window,
    rows: rows.map(({ literature_id, relevance }) => ({
      literature_id: String(literature_id),
      relevance: Number(relevance),
    })),
  };
}
