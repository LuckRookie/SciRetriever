import {
  LIBRARY_COUNT_LIMIT,
  LIBRARY_SORT_SCOPE_LIMIT,
  type LibrarySearchTotal,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  LibraryHitWindow,
  PassageOnlyPaper,
  Position,
} from "../../literature/query.js";
import type { LibraryRelevanceRow } from "./library-search-rank.js";
import type { MatchFlags } from "./library-text-matches.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  readableLiteratureSql,
  visibleLiteratureSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);
const {
  LIBRARY_MEMBER_SCORE_BUDGET,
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
  const bounds = previous
    ? {
        sql: `AND ${FTS_ROWID} BETWEEN ? AND ?`,
        args: [BigInt(previous.oldest_rowid), BigInt(previous.newest_rowid)],
      }
    : beforeRowid !== undefined
      ? { sql: `AND ${FTS_ROWID} < ?`, args: [BigInt(beforeRowid)] }
      : legacyNewestRowid !== undefined
        ? { sql: `AND ${FTS_ROWID} <= ?`, args: [BigInt(legacyNewestRowid)] }
        : { sql: "", args: [] };
  const earlier = previous
    ? previous.scan_incomplete
      ? "1"
      : "0"
    : `CASE WHEN raw_count=? THEN EXISTS(
        SELECT 1 FROM ${FTS} WHERE ${FTS} MATCH ? AND ${FTS_ROWID}<oldest AND sr_query_continue()
        ORDER BY ${FTS_ROWID} DESC LIMIT 1
      ) ELSE 0 END`;
  return {
    sql: `raw_hits AS MATERIALIZED (
      SELECT ${FTS_ROWID} AS doc ${projection.sql}
      WHERE ${FTS} MATCH ? ${bounds.sql} AND sr_query_continue()
      ORDER BY ${FTS_ROWID} DESC LIMIT ?
    ), raw_edges AS (
      SELECT min(doc) AS oldest,max(doc) AS newest,count(*) AS raw_count FROM raw_hits
    ), scan AS (
      SELECT oldest,newest,${earlier} AS incomplete FROM raw_edges
    )`,
    args: [
      ...projection.args,
      ftsQuery,
      ...bounds.args,
      limit,
      ...(previous ? [] : [limit, ftsQuery]),
    ],
  };
}

export function rawHitSubquery(
  ftsQuery: string,
  limit: number,
  before?: string,
  previous?: LibraryHitWindow,
  legacyNewest?: string,
): Sql {
  const bounds = previous
    ? {
        sql: `AND ${FTS_ROWID} BETWEEN ? AND ?`,
        args: [BigInt(previous.oldest_rowid), BigInt(previous.newest_rowid)],
      }
    : before !== undefined
      ? { sql: `AND ${FTS_ROWID}<?`, args: [BigInt(before)] }
      : legacyNewest !== undefined
        ? { sql: `AND ${FTS_ROWID}<=?`, args: [BigInt(legacyNewest)] }
        : { sql: "", args: [] };
  return {
    sql: `(SELECT ${FTS_ROWID} AS doc FROM ${FTS}
      WHERE ${FTS} MATCH ? ${bounds.sql} AND sr_query_continue()
      ORDER BY ${FTS_ROWID} DESC LIMIT ?) raw_hits`,
    args: [ftsQuery, ...bounds.args, limit],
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
  unjudged?: Map<string, PassageOnlyPaper>;
  flags?: MatchFlags;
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
    this.windows.set(id, { key, ranking });
    if (this.windows.size > 16)
      this.windows.delete(this.windows.keys().next().value!);
    return id;
  }

  clear() {
    this.windows.clear();
  }
}

export function relevancePage(
  db: DatabaseSync,
  ranked: LibraryRelevanceRow[],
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
  const rows: LibraryRelevanceRow[] = [];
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

export function indexedTitleMatch(ftsQuery: string): Sql | undefined {
  const terms = ftsQuery.split(" AND ");
  if (terms.length > 8 || terms.some((term) => !/^"[a-z0-9]+"$/u.test(term)))
    return undefined;
  // Spaces delimit ASCII tokens in unicode61. A positive title check
  // proves the match. Other titles still need the complete FTS lookup.
  return {
    sql: `CASE WHEN instr(document.c1,char(0))=0 AND ${terms
      .map(() => "instr(' '||document.c1||' ',?)>0")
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
