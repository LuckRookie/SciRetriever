import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  isPeerReview,
  PEER_REVIEW_TITLES,
}: typeof import("../../literature/peer-review.js") = await import(
  new URL("../../literature/peer-review" + suffix, import.meta.url).href
);
const { FTS, FTS_OWNER }: typeof import("./library-search-window.js") =
  await import(
    new URL("./library-search-window" + suffix, import.meta.url).href
  );

/**
 * The candidates that are records of a peer review. There are few, so a search
 * that leaves them out looks them up once and does without them.
 */
export class PeerReviews {
  private readonly ids: ReadonlySet<string>;
  /** How many a search had found. */
  found = 0;
  constructor(db: DatabaseSync, notCollected: (id: string) => string) {
    this.ids = new Set(
      db
        .prepare(
          `SELECT m.literature_id,m.title FROM ${FTS}
           CROSS JOIN ${FTS_OWNER} document ON document.id=${FTS}.rowid
           CROSS JOIN literature_metadata m ON m.literature_id=document.c0
           WHERE ${FTS} MATCH ? AND sr_query_continue() AND ${notCollected("m.literature_id")}`,
        )
        .all(`{title} : (${PEER_REVIEW_TITLES})`)
        .filter(({ title }) => isPeerReview(String(title)))
        .map(({ literature_id }) => String(literature_id)),
    );
  }

  leaveOut(papers: readonly string[]): readonly string[] {
    const others = papers.filter((id) => !this.ids.has(id));
    this.found += papers.length - others.length;
    return others;
  }
  /** Those whose bibliographies match. */
  matching(db: DatabaseSync, ftsQuery: string): readonly string[] {
    return db
      .prepare(
        `SELECT document.c0 AS id FROM ${FTS}
         CROSS JOIN ${FTS_OWNER} document ON document.id=${FTS}.rowid
         WHERE ${FTS} MATCH ? AND sr_query_continue() AND +${FTS}.rowid IN (
           SELECT id FROM ${FTS_OWNER} WHERE c0 IN (SELECT value FROM json_each(?)))`,
      )
      .all(ftsQuery, JSON.stringify([...this.ids]))
      .map(({ id }) => String(id));
  }
  /** For the filter of a list. */
  readonly predicate = () => ({
    sql: "l.literature_id NOT IN (SELECT value FROM json_each(?))",
    args: [JSON.stringify([...this.ids])],
  });
}
