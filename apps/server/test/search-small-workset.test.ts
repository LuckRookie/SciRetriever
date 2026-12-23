import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  parseLibrarySearchRequest,
  parseUnifiedSearchRequest,
  type UnifiedSearchKind,
} from "@sciretriever/contracts";
import { ftsMatchQuery } from "../src/literature/query.js";
import {
  libraryCounts,
  libraryPageIds,
} from "../src/storage/sqlite/library-page.js";
import {
  membersPlan,
  probeHits,
} from "../src/storage/sqlite/library-search-window.js";
import { evenWays } from "../src/storage/sqlite/library-search-rank.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import { executeUnifiedSearchPlan } from "../src/storage/sqlite/unified-search-engine.js";
import { headingUnitSql } from "../src/storage/sqlite/unified-search-scope.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  finalizeSeededDb,
  insertPassageRow,
  makeBibSeeder,
} from "./unified-search-fixture.js";

const PAPERS = 60;
const QUERIES = [
  "H2",
  "N2",
  "CO2",
  "C60",
  "H 2",
  "energy",
  "energy H2",
  "催化",
];
const WORDS =
  "energy surface film h h n n 2 2 3 60 c co sub mathrm ml h2 co2 c60 催 化 剂 results".split(
    " ",
  );
/** The same text in every run. */
let seed = 3;
const text = (length: number) =>
  Array.from({ length }, () => {
    seed = (seed * 48271) % 2147483647;
    return WORDS[seed % WORDS.length];
  }).join(" ");
const FTS = "retrieval_document_fts";

describe("a search in a small workset reads the hits once", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let checkpoint = () => {};
  const catalog = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      db.function("sr_query_continue", () => {
        checkpoint();
        return 1;
      });
      new StoredLibraryState(db, {
        max_tags: 6,
        archive_profile: "vlm-engine",
      });
      return use(db);
    } finally {
      db.close();
    }
  };
  const input = (query: string, kind: UnifiedSearchKind) => ({
    request: parseUnifiedSearchRequest({ query, kinds: [kind] }),
    ftsQuery: ftsMatchQuery(query),
    resultFtsQuery: '"energy"',
    terms: [],
    windowBeforeRowid: null,
    windowOffset: 0,
  });
  const library = (db: DatabaseSync, query: string) => {
    const parsed = parseLibrarySearchRequest({
      query: { text: query, collection_scope: "collected" },
    }).query;
    const ftsQuery = ftsMatchQuery(query);
    return {
      counts: libraryCounts(db, parsed, ftsQuery),
      page: libraryPageIds(db, {
        query: parsed,
        sort: "publication-year-desc",
        ftsQuery,
        after: null,
        limit: 200,
        rankingKey: query,
      }),
    };
  };

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText("# Abstract\n\nPlain words.\n\n# Conclusion\n\nMore of them.\n");
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("small-workset");
    await e.app.maintenance!.rebuildIndex();
    catalog((db) => {
      const row = db
        .prepare(
          "SELECT * FROM retrieval_entries WHERE kind='document' AND is_default=1 LIMIT 1",
        )
        .get() as Record<string, SQLInputValue>;
      const add = makeBibSeeder(db);
      db.exec("BEGIN IMMEDIATE");
      const papers = Array.from({ length: PAPERS }, (_, i) => {
        const id = randomUUID();
        return {
          literature_id: id,
          meta_literature_id: add(
            id,
            String(i).padStart(64, "0"),
            `Paper ${i}`,
            text(40),
            i % 3 > 0,
          ),
          document_version_id: randomUUID(),
        };
      });
      // The papers' passages take turns, so that no two of one stand together.
      for (let unit = 0; unit < 5; unit++)
        for (const paper of papers)
          insertPassageRow(
            db,
            { ...row, ...paper },
            {
              ordinal: unit,
              title: "results",
              body: unit ? text(30) : "results",
            },
          );
      finalizeSeededDb(db);
      db.exec(
        "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision)",
      );
    });
  }, 60_000);
  afterAll(() => e?.close());

  it.each(QUERIES)("finds and orders what matching each row did: %s", (query) =>
    catalog((db) => {
      const body = evenWays(
        ...([db, FTS, ftsMatchQuery(query), undefined] as const),
        (match) => `body : (${match})`,
        `bm25(${FTS},4.0,1.0)`,
      );
      const passages = db
        .prepare(
          `SELECT e.entry_id,bm25(${FTS},4.0,1.0)${body.less} AS score
           FROM library_collected w
           JOIN retrieval_entries e ON e.literature_id=w.literature_id AND e.kind='document' AND e.is_default=1
           JOIN ${FTS}_content t ON t.id=e.entry_id
           CROSS JOIN ${FTS} ON ${FTS}.rowid=e.entry_id${body.join}
           WHERE ${FTS} MATCH ? AND NOT ${headingUnitSql("e", "t")}
           ORDER BY score,e.literature_id,e.document_version_id,e.unit_ordinal`,
        )
        .all(body.match)
        .map((hit) => hit.entry_id);
      const plan = executeUnifiedSearchPlan(db, input(query, "passage"));
      const found = [...plan.ranked, ...plan.spare_passages].map(
        (ref) => ref.entry_id,
      );
      expect(passages.length).toBeGreaterThan(0);
      expect(plan.branch_summary.passage!.matched_in_window).toBe(
        passages.length,
      );
      // At most three of a paper are ranked, the best first.
      expect([...found].sort()).toEqual([...passages].sort());
      expect(plan.ranked.map((ref) => ref.entry_id)).toEqual(
        passages.filter((id) => plan.ranked.some((ref) => ref.entry_id === id)),
      );

      const table = "literature_search_fts";
      const even = evenWays(db, table, ftsMatchQuery(query));
      const papers = db
        .prepare(
          `SELECT ${table}.literature_id,bm25(${table})${even.less} AS score
           FROM library_collected w JOIN ${table}_content d ON d.c0=w.literature_id
           CROSS JOIN ${table} ON ${table}.rowid=d.id${even.join}
           WHERE ${table} MATCH ? ORDER BY score,${table}.literature_id`,
        )
        .all(even.match);
      // Equal but for the last bit, two scores may come either way round.
      const score = new Map(
        papers.map((hit) => [
          hit.literature_id,
          Number(Number(hit.score).toFixed(10)),
        ]),
      );
      expect(papers.length).toBeGreaterThan(0);
      const { ranked } = executeUnifiedSearchPlan(
        db,
        input(query, "bibliography"),
      );
      expect(ranked.map((ref) => score.get(ref.literature_id!))).toEqual(
        papers.map((hit) => score.get(hit.literature_id!)),
      );
      expect(new Set(ranked.map((ref) => ref.literature_id)).size).toBe(
        papers.length,
      );
      const { counts, page } = library(db, query);
      expect(counts.total).toBe(papers.length);
      expect(page.rows.map((r) => r.literature_id).sort()).toEqual(
        [...score.keys()].sort(),
      );
    }),
  );

  /** The statements that `use` prepares. */
  const prepared = (db: DatabaseSync, use: () => void) => {
    const statements = new Set<string>();
    const prepare = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      statements.add(sql);
      return Reflect.apply(DatabaseSync.prototype.prepare, db, [sql]);
    });
    try {
      use();
    } finally {
      prepare.mockRestore();
    }
    return [...statements];
  };

  it("never matches a unified search row by row", () =>
    catalog((db) => {
      const scans = prepared(db, () => {
        executeUnifiedSearchPlan(db, input("H2", "passage"));
        executeUnifiedSearchPlan(db, input("H2", "bibliography"));
      })
        .filter((sql) => / MATCH \?/u.test(sql))
        // Reads the text around the hits of a row already known to match.
        .filter((sql) => !sql.includes("highlight("))
        .flatMap((sql) => {
          const values = Array<null>(sql.split("?").length - 1).fill(null);
          return db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...values)
            .map((step) => String(step.detail))
            .filter((step) => step.includes("VIRTUAL TABLE"));
        });
      expect(scans.length).toBeGreaterThanOrEqual(3);
      // FTS5 writes "=" for a scan that is asked for one rowid.
      expect(scans.filter((step) => /INDEX \d+:.*=/u.test(step))).toEqual([]);
    }));

  it("reads the hits when asking each member for every way of writing a word costs more", () =>
    catalog((db) => {
      db.exec("BEGIN");
      try {
        db.exec(
          "DELETE FROM library_collected WHERE literature_id NOT IN (SELECT literature_id FROM library_collected ORDER BY literature_id LIMIT 5)",
        );
        const readsHits = (query: string) => {
          const hits = Number(
            db
              .prepare(
                "SELECT count(*) AS n FROM literature_search_fts WHERE literature_search_fts MATCH ?",
              )
              .get(ftsMatchQuery(query))!.n,
          );
          // 10 µs a hit; five members at 77 µs, or 200 µs for several ways.
          expect(hits * 10).toBeGreaterThan(5 * 77);
          expect(hits * 10).toBeLessThan(5 * 200);
          return prepared(db, () => library(db, query)).some((sql) =>
            sql.includes("JOIN literatures l ON l.literature_id=document.c0"),
          );
        };
        expect(readsHits("H2")).toBe(true);
        // Two letters have no plural, so this is one way of writing.
        expect(readsHits("co")).toBe(false);
      } finally {
        db.exec("ROLLBACK");
      }
    }));

  it("reads all hits once for many members, and asks for each of a few", () =>
    catalog((db) => {
      const plan = (hits: number, members: number, query = "H2") =>
        membersPlan(hits, ftsMatchQuery(query), members, true).once;
      // 350,000 papers: every hit costs about 1 µs, a member 77 or 200 µs.
      expect(plan(250_000, 3_600)).toBe(true);
      expect(plan(250_000, 10)).toBe(false);
      expect(plan(210_000, 1_000, "co")).toBe(false);
      const ftsQuery = ftsMatchQuery("energy");
      const all = probeHits(db, ftsQuery, 1_000);
      expect(all.about).toBe(all.hits);
      expect(probeHits(db, ftsQuery, 20).about / all.hits).toBeCloseTo(1, 0);
      db.exec("BEGIN");
      try {
        db.exec(
          "DELETE FROM library_collected WHERE literature_id NOT IN (SELECT literature_id FROM library_collected ORDER BY literature_id LIMIT 2)",
        );
        const expected = db
          .prepare(
            `SELECT count(*) AS n FROM library_collected w
             JOIN literature_search_fts_content d ON d.c0=w.literature_id
             CROSS JOIN literature_search_fts f ON f.rowid=d.id WHERE literature_search_fts MATCH ?`,
          )
          .get(ftsMatchQuery("H2"))!.n;
        let found: ReturnType<typeof library> | undefined;
        const statements = prepared(db, () => {
          found = library(db, "H2");
        });
        expect(statements.some((sql) => sql.includes("+document.id IN"))).toBe(
          true,
        );
        expect(found!.counts.total).toBe(expected);
        expect(found!.page.rows).toHaveLength(Number(expected));
      } finally {
        db.exec("ROLLBACK");
      }
    }));

  it.each(["passage", "bibliography"] as const)(
    "stops within the statement when the %s search is cancelled",
    (kind) =>
      catalog((db) => {
        let calls = 0;
        checkpoint = () => {
          if (++calls === 3) throw new Error("library-query-cancelled");
        };
        try {
          expect(() => executeUnifiedSearchPlan(db, input("H2", kind))).toThrow(
            "library-query-cancelled",
          );
          expect(calls).toBe(3);
          expect(db.isTransaction).toBe(false);
        } finally {
          checkpoint = () => {};
        }
      }),
  );

  it("tells the read worker that nobody waits for a search any more", async () => {
    const replies: Promise<{ cancelled?: boolean }>[] = [];
    const post = Worker.prototype.postMessage;
    const spy = vi
      .spyOn(Worker.prototype, "postMessage")
      .mockImplementation(function (this: Worker, message: unknown) {
        const { id, command } = message as {
          id: number;
          command?: { kind: string };
        };
        if (/^(?:unified_search|search_evidence)/u.test(command?.kind ?? ""))
          replies.push(
            new Promise((resolve) => {
              const listener = (reply: { id: number; cancelled?: boolean }) => {
                if (reply.id !== id) return;
                this.off("message", listener);
                resolve(reply);
              };
              this.on("message", listener);
            }),
          );
        return Reflect.apply(post, this, [message]);
      });
    const worker = new SqliteWorker(join(e.home, "catalog.sqlite"), undefined, {
      readOnly: true,
    });
    try {
      await worker.queryPreflight();
      const { signal, abort } = (() => {
        const controller = new AbortController();
        return { signal: controller.signal, abort: () => controller.abort() };
      })();
      const searches = [
        worker.unifiedSearchPlan(input("H2", "passage"), signal),
        worker.unifiedSearchHydrate({ refs: [], terms: [] }, signal),
        worker.searchEvidence(
          {
            literature_ids: [e.id],
            ftsQuery: '"h"',
            words: [],
            resultTokens: [],
          },
          signal,
        ),
      ];
      abort();
      for (const search of await Promise.allSettled(searches))
        expect(search.status).toBe("rejected");
      const answers = await Promise.all(replies);
      expect(answers).toHaveLength(3);
      expect(answers.every((reply) => reply.cancelled === true)).toBe(true);
      // The worker is free for the next one.
      const next = await worker.unifiedSearchPlan(input("H2", "passage"));
      expect(next.ranked.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
      await worker.close();
    }
  });
});
