import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseLibraryQuery,
  parseLibrarySearchRequest,
  type LibraryMatchLocation,
  type LibraryQuery,
} from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import {
  ftsMatchQuery,
  queryFingerprint,
  type LibraryPageQuery,
  type PdfSelectionRequest,
  type Position,
} from "../src/literature/query.js";
import {
  runDraftTextRead,
  type DraftBackfillCandidates,
} from "../src/storage/sqlite/draft-text-engine.js";
import {
  acquirePdfSelection,
  libraryCollectionTargets,
  libraryCounts,
  libraryFacets,
  libraryPageIds,
  librarySelectionFilter,
  parseDocumentSelection,
} from "../src/storage/sqlite/library-page.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import {
  applyJudged,
  fuseRoutes,
  matchRanking,
} from "../src/storage/sqlite/library-text-matches.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  failAnnotationReads,
  finalizeSeededDb,
  insertPassageRow,
  makeBibSeeder,
} from "./unified-search-fixture.js";

const TEXT = [
  "# Abstract",
  "Fixture Author studies quenching in films.",
  "# Capture of CO<sub>2</sub> by Zeolites",
  "The adsorption of water was measured first.",
  "# References",
  "[1] Quenching of dyes. Synthetic Journal (2025), 12(3), 45-67.",
  "",
].join("\n\n");

/** The rows added above are in the index, so it is up to date. */
const indexed = (db: DatabaseSync) =>
  db.exec(
    "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision)",
  );

describe("library search by where the words match", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let query: Awaited<ReturnType<typeof createQueryApplication>>;
  const paper = Object.fromEntries(
    ["title", "body", "second", "referenced", "candidate", "trashed"].map(
      (name) => [name, randomUUID()],
    ),
  ) as Record<string, string>;
  const names = (ids: readonly string[]) =>
    ids.map(
      (id) =>
        (id === e.id
          ? "real"
          : Object.keys(paper).find((name) => paper[name] === id)) ?? id,
    );
  const catalog = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const search = async (
    query_: Partial<LibraryQuery>,
    rest: Record<string, unknown> = {},
  ) => {
    const page = await query.query!.search(
      {
        query: { collection_scope: "collected", ...query_ },
        sort: "relevance",
        ...rest,
      },
      undefined,
    );
    return {
      ...page,
      found: names(page.items.map((i) => i.literature.literature_id)),
    };
  };
  const at = (match_in: LibraryMatchLocation, text = "quenching") => ({
    text,
    match_in,
  });

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText(TEXT);
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("match-in");
    await e.app.maintenance!.rebuildIndex();
    e.setModel((input) => ({
      records: [
        {
          values: { method: "luminol" },
          evidence: { method: [input.segments![0]!.segment_id] },
          missing: { method: null },
        },
      ],
    }));
    const job = await e.app.processors!.submit({
      schema_version: 1,
      idempotency_key: "result",
      name: "result",
      processor: { id: "records", version: "2" },
      spec: {
        record_meaning: "Extract methods",
        fields: [{ name: "method", description: "method" }],
      },
      inputs: [{ kind: "literature", literature_id: e.id }],
    });
    await e.app.processingTasks!.run(job.job_id);
    catalog((db) => {
      const rows = db
        .prepare(
          "SELECT e.*,f.body FROM retrieval_entries e JOIN retrieval_fts f ON f.rowid=e.entry_id WHERE e.kind='document' AND e.literature_id=? ORDER BY e.unit_ordinal",
        )
        .all(e.id) as Record<string, SQLInputValue>[];
      const reference = rows.find((r) => String(r.body).includes("dyes"))!;
      const seed = makeBibSeeder(db);
      db.exec("BEGIN IMMEDIATE");
      const add = (name: string, title: string, collected = true) =>
        seed(paper[name]!, "f".repeat(64), title, "Nothing else.", collected);
      add("title", "Quenching in the title");
      add("trashed", "Quenching thrown away");
      add("candidate", "Quenching nobody chose", false);
      for (const [name, body] of [
        ["body", "strong quenching quenching here"],
        ["second", "one quenching among many other words of a long passage"],
      ] as const)
        insertPassageRow(
          db,
          {
            ...reference,
            literature_id: paper[name]!,
            meta_literature_id: add(name, `Paper ${name}`),
            document_version_id: randomUUID(),
          },
          { ordinal: 7, title: "discussion", body },
        );
      // Its own title, set outside any titled section, is no passage.
      insertPassageRow(
        db,
        {
          ...reference,
          literature_id: paper.title!,
          document_version_id: randomUUID(),
          section_id: null,
        },
        { ordinal: 0, title: "", body: "quenching in the title" },
      );
      // Its only hit is the reference of the real document's annotation.
      insertPassageRow(
        db,
        {
          ...reference,
          literature_id: paper.referenced!,
          meta_literature_id: add("referenced", "Paper referenced"),
        },
        {
          ordinal: Number(reference.unit_ordinal),
          title: "references",
          body: "quenching quenching",
        },
      );
      db.prepare(
        "INSERT OR IGNORE INTO library_collected(literature_id,intake_at) VALUES(?,'2025-01-01T00:00:00.000Z')",
      ).run(e.id);
      db.prepare(
        "UPDATE literature_metadata SET publication_year=2020 WHERE literature_id=?",
      ).run(paper.title!);
      db.prepare(
        "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,'2026-01-01T00:00:00.000Z','test')",
      ).run(paper.trashed!);
      finalizeSeededDb(db);
      indexed(db);
    });
    query = await createQueryApplication(e.home);
  }, 60_000);
  afterAll(async () => {
    await query?.close();
    await e?.close();
  });

  it("keeps a query without the field as it was, and drops the field without words", () => {
    const plain = parseLibrarySearchRequest({ query: { text: "x" } }).query;
    expect(JSON.stringify(plain)).not.toContain("match_in");
    const wordless = parseLibraryQuery({ ...plain, text: null });
    expect(
      JSON.stringify(
        parseLibraryQuery({ ...plain, text: null, match_in: "all" }),
      ),
    ).toBe(JSON.stringify(wordless));
    expect(queryFingerprint({ ...plain, match_in: "all" })).not.toBe(
      queryFingerprint(plain),
    );
    expect(() => parseLibraryQuery({ ...plain, match_in: "title" })).toThrow();
  });

  it("finds each paper once, by title, passage or result, and says how many each finds", async () => {
    expect((await search({ text: "quenching" })).found).toEqual(["title"]);
    expect((await search(at("bibliography"))).found).toEqual(["title"]);
    expect((await search(at("all"))).found.sort()).toEqual(
      ["title", "real", "body", "second", "referenced"].sort(),
    );
    expect((await search(at("passage"))).found.sort()).toEqual(
      ["real", "body", "second", "referenced"].sort(),
    );
    expect((await search(at("result", "luminol"))).found).toEqual(["real"]);
    expect((await search({ text: "luminol" })).found).toEqual([]);

    const counts = await query.query!.counts({
      collection_scope: "collected",
      ...at("all"),
    });
    expect(counts.total).toBe(5);
    expect(counts.match_in_counts).toEqual({
      all: { total_count: 5 },
      bibliography: { total_count: 1 },
      passage: { total_count: 4 },
      result: { total_count: 0 },
    });
    const plain = await query.query!.counts({ text: "quenching" });
    expect(plain).not.toHaveProperty("match_in_counts");
    expect((await search({ ...at("all"), collection_scope: "all" })).found)
      // A trashed paper is found nowhere but in the trash.
      .not.toContain("trashed");
    expect(
      (await search({ ...at("all"), collection_scope: "all", deleted: true }))
        .found,
    ).toEqual(["trashed"]);
  });

  it("leaves a result about several papers out", async () => {
    const other = paper.body!;
    const [result] = catalog((db) =>
      db
        .prepare("SELECT result_id FROM processor_result_literatures")
        .all()
        .map((row) => String(row.result_id)),
    );
    const write = (sql: string) =>
      catalog((db) => db.prepare(sql).run(result!, other));
    write("INSERT INTO processor_result_literatures VALUES(?,?)");
    try {
      expect((await search(at("result", "luminol"))).found).toEqual([]);
    } finally {
      write(
        "DELETE FROM processor_result_literatures WHERE result_id=? AND literature_id=?",
      );
    }
  });

  it("leaves a result without records out, which only its processor's name matches", async () => {
    const withoutRecords = (sql: string) => catalog((db) => db.exec(sql));
    const processor = catalog((db) =>
      String(
        db.prepare("SELECT processor_id FROM processor_results").get()!
          .processor_id,
      ),
    );
    withoutRecords(
      "CREATE TABLE kept AS SELECT * FROM processor_record_projection; DELETE FROM processor_record_projection",
    );
    try {
      expect((await search(at("result", processor))).found).toEqual([]);
    } finally {
      withoutRecords(
        "INSERT INTO processor_record_projection SELECT * FROM kept; DROP TABLE kept",
      );
    }
    expect((await search(at("result", "luminol"))).found).not.toEqual([]);
  });

  it("ranks by RRF, puts papers matched only in their references last, and pages without repeats", async () => {
    const whole = (await search(at("all"))).found;
    // One route each at rank 1 ties; the reference-only paper is not first.
    expect(whole.at(-1)).toBe("referenced");
    expect(whole.indexOf("body")).toBeLessThan(whole.indexOf("second"));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof search>> = await search(at("all"), {
        limit: 1,
        cursor,
      });
      seen.push(...page.found);
      expect(page.total_count).toBe(5);
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual(whole);
  });

  it.each([1, 2, 3])(
    "neither repeats nor skips a paper when page %i cannot read an annotation",
    async (failing) => {
      let page = 0;
      const spy = failAnnotationReads(() => page === failing);
      try {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          page++;
          const found: Awaited<ReturnType<typeof search>> = await search(
            at("passage"),
            { limit: 1, cursor },
          );
          seen.push(...found.found);
          cursor = found.next_cursor;
        } while (cursor);
        expect(seen.sort()).toEqual(
          ["real", "body", "second", "referenced"].sort(),
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("applies the other filters and sorts to the same papers", async () => {
    expect(
      (await search({ ...at("all"), min_material_level: "proofread" })).found,
    ).toEqual(["real"]);
    expect(
      (await search({ ...at("all"), has_primary_pdf: false })).found.sort(),
    ).toEqual(["title", "body", "second", "referenced"].sort());
    expect(
      (await search({ ...at("all"), publication_year_to: 2020 })).found,
    ).toEqual(["title"]);
    const byYear = await search(at("all"), { sort: "publication-year-asc" });
    expect(byYear.found[0]).toBe("title");
    expect(byYear.found).toHaveLength(5);
    const facets = await query.query!.facets({
      query: { collection_scope: "collected", ...at("all") },
      limit: 5,
    });
    expect(facets.total).toBe(5);
  });

  it("gives selections, exports and collecting the papers the list shows", async () => {
    const listed = (await search(at("all"))).found.sort();
    const selector = {
      kind: "query",
      query: parseLibrarySearchRequest({
        query: { collection_scope: "collected", ...at("all") },
      }).query,
      sort: "relevance",
      limit: null,
    };
    const pdfs = await query.query!.pdfSelection(selector);
    expect(names(pdfs.items.map((i) => i.literature_id)).sort()).toEqual(
      listed.filter((name) => name !== "real"),
    );
    expect(pdfs.counts).toMatchObject({ matched: 5, process: 4 });
    // Frozen page by page, the selection stays the same.
    const paged: string[] = [];
    let after: Position | null = null;
    do {
      const page: typeof pdfs = await query.query!.pdfSelection(
        selector,
        undefined,
        { pageSize: 1, after },
      );
      paged.push(...page.items.map((i) => i.literature_id));
      after = page.next_cursor ?? null;
    } while (after);
    expect(names(paged).sort()).toEqual(
      listed.filter((name) => name !== "real"),
    );
    expect((await e.app.library.parseSelection(selector)).counts.matched).toBe(
      5,
    );

    const streamed: string[] = [];
    await query.query!.forEachSelectionPage(selector.query, (items) => {
      streamed.push(...items.map((i) => i.literature.literature_id));
    });
    expect(names(streamed).sort()).toEqual(listed);
    const { matches } = await e.app.library.selectionSnapshot(selector.query);
    expect(matches).toHaveLength(5);
    const exact = await query.query!.exactCount({
      kind: "search-total",
      query: selector.query,
    });
    expect(exact).toMatchObject({ total_count: 5 });

    const candidates = { ...selector.query, collection_scope: "candidates" };
    const collected = await e.app.database.collectLiteratures({
      selector: { kind: "query", query: parseLibraryQuery(candidates) },
      ftsQuery: ftsMatchQuery("quenching"),
    });
    expect(collected).toEqual({ target_count: 1, newly_collected: 1 });
    catalog((db) =>
      db
        .prepare("DELETE FROM library_collected WHERE literature_id=?")
        .run(paper.candidate!),
    );
  });

  it("does not take a heading for a passage, whatever its markup", async () => {
    for (const text of ["capture", "zeolites", "co2 capture"])
      expect((await search(at("passage", text))).found).toEqual([]);
    expect((await search(at("passage", "adsorption"))).found).toEqual(["real"]);
  });

  /** Changes the catalog, asks storage, and takes the changes back. */
  const changed = <T>(use: (db: DatabaseSync) => T): T =>
    catalog((db) => {
      db.function("sr_query_continue", () => 1);
      db.function("sr_normalize", (v) => (v === null ? null : String(v)));
      new StoredLibraryState(db, {
        max_tags: 6,
        archive_profile: "vlm-engine",
      });
      db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
      try {
        return use(db);
      } finally {
        db.exec("ROLLBACK");
      }
    });
  const quenching = ftsMatchQuery("quenching");
  const scoped = (extra: Partial<LibraryQuery> = {}) =>
    parseLibrarySearchRequest({
      query: { collection_scope: "collected", ...at("all"), ...extra },
    }).query;
  const list = (
    db: DatabaseSync,
    query: LibraryQuery,
    rest: Partial<LibraryPageQuery> = {},
  ) => {
    const page = libraryPageIds(db, {
      query,
      sort: "relevance",
      ftsQuery: quenching,
      after: null,
      limit: 1000,
      ...rest,
    });
    return {
      ...page,
      found: names(page.rows.map((row) => String(row.literature_id))).sort(),
    };
  };
  const selection = (
    query: LibraryQuery,
    limit: number | null = null,
  ): PdfSelectionRequest => ({
    selector: { kind: "query", query, sort: "relevance", limit },
    ftsQuery: quenching,
  });
  /** Every way storage finds the papers somebody then acts on. */
  const acting: Record<
    string,
    (db: DatabaseSync, query: LibraryQuery) => readonly unknown[]
  > = {
    "snapshots, archiving and estimates": (db, query) =>
      list(db, query, { sort: "title-asc", fullRelevance: true }).rows,
    "collecting and removing": (db, query) => {
      const { sql, parameters } = libraryCollectionTargets(db, {
        selector: { kind: "query", query },
        ftsQuery: quenching,
      });
      return db.prepare(sql).all(...parameters);
    },
    "exports, completion and selections": (db, query) => {
      const { from, where, args } = librarySelectionFilter(
        db,
        query,
        quenching,
      );
      return db.prepare(`SELECT l.literature_id ${from} ${where}`).all(...args);
    },
    "getting and parsing PDFs": (db, query) => [
      ...acquirePdfSelection(db, selection(query)).items,
      ...parseDocumentSelection(db, selection(query), "other").items,
    ],
    "forming drafts": (db, query) =>
      (
        runDraftTextRead(db, {
          kind: "backfill-candidates",
          profile: "vlm-engine",
          ...selection(query),
        }) as DraftBackfillCandidates
      ).candidates,
  };

  it("reads a window for lists and counts, and everything for whoever acts on the papers", () => {
    changed((db) => {
      const row = db
        .prepare(
          "SELECT * FROM retrieval_entries WHERE literature_id=? AND kind='document'",
        )
        .get(paper.body!) as Record<string, SQLInputValue>;
      // More passages than one window, all later than those of other papers.
      for (let ordinal = 100; ordinal <= 20_100; ordinal++)
        insertPassageRow(db, row, { ordinal, title: "", body: "quenching" });
      indexed(db);
      const everywhere = (extra: Partial<LibraryQuery> = {}) =>
        scoped({ collection_scope: "all", ...extra });
      const found = list(db, everywhere());
      expect(found.scan_incomplete).toBe(true);
      expect(found.found).toEqual(["body", "candidate", "title"]);
      expect(() => list(db, everywhere(), { sort: "title-asc" })).toThrow(
        /smaller scope/u,
      );
      const { match_in_counts: counts } = libraryCounts(
        db,
        everywhere(),
        quenching,
      );
      expect(counts).toEqual({
        all: { total_count: 3, scan_incomplete: true },
        bibliography: { total_count: 2 },
        passage: { total_count: 1, scan_incomplete: true },
        result: { total_count: 0 },
      });
      expect(
        libraryCounts(db, everywhere({ publication_year_to: 1900 }), quenching),
      ).toMatchObject({ total: 0, scan_incomplete: true });

      for (const [way, papers] of Object.entries(acting))
        expect(
          names(
            papers(db, everywhere()).map((r) =>
              String((r as { literature_id: string }).literature_id),
            ),
          ).sort(),
          way,
        ).toEqual([
          "body",
          "candidate",
          "real",
          "referenced",
          "second",
          "title",
        ]);
      const exact = libraryCounts(db, everywhere(), quenching, true);
      expect(exact.total).toBe(6);
      expect(exact).not.toHaveProperty("scan_incomplete");

      // A small library or folder is read whole, however many hits there are.
      const small = list(db, scoped());
      expect(small.found).toHaveLength(5);
      expect(small).not.toHaveProperty("scan_incomplete");
      const folder = { id: randomUUID(), include_descendants: false };
      const at = "2026-01-01T00:00:00.000Z";
      db.prepare("INSERT INTO folders VALUES(?,NULL,'f',0,?,?)").run(
        folder.id,
        at,
        at,
      );
      for (const name of ["second", "title"])
        db.prepare("INSERT INTO folder_members VALUES(?,?,?,'t')").run(
          folder.id,
          paper[name]!,
          at,
        );
      const inside = list(db, scoped({ folder } as Partial<LibraryQuery>), {
        sort: "title-asc",
      });
      expect(inside.found).toEqual(["second", "title"]);
      expect(inside).not.toHaveProperty("scan_incomplete");
    });
  });

  it("goes on to the earlier entries of each place, a window at a time", async () => {
    // More passages and more results than one window, later than all others.
    catalog((db) => {
      const row = db
        .prepare(
          "SELECT * FROM retrieval_entries WHERE literature_id=? AND kind='document'",
        )
        .get(paper.body!) as Record<string, SQLInputValue>;
      db.exec("BEGIN");
      for (let ordinal = 100; ordinal <= 20_100; ordinal++)
        insertPassageRow(db, row, { ordinal, title: "", body: "quenching" });
      db.exec("COMMIT");
      indexed(db);
    });
    const everywhere = { ...at("all"), collection_scope: "all" as const };
    try {
      const first = await search(everywhere, { limit: 2 });
      expect(first.scan_incomplete).toBe(true);
      expect(first).not.toHaveProperty("scan_limit");
      const later = { window_cursor: first.next_window_cursor };
      const second = await search(everywhere, { ...later, limit: 2 });
      expect(second).not.toHaveProperty("scan_incomplete");
      expect(second).not.toHaveProperty("next_window_cursor");
      expect(second.total_count).toBe(4);
      // Titles were read through at once; "body" has earlier passages, too.
      const rest = await search(everywhere, {
        limit: 5,
        cursor: second.next_cursor,
      });
      expect(rest.total_count).toBe(4);
      const window = ["body", "real", "referenced", "second"];
      expect([...second.found, ...rest.found].sort()).toEqual(window);
      // The page and its window belong together.
      const [inside, window_] = second.next_cursor!.split(".") as [
        string,
        string,
      ];
      const { next_cursor: other } = await search(everywhere, { limit: 2 });
      for (const cursor of [
        inside,
        `${inside}.`,
        `${inside}.${window_}.${window_}`,
        `${other!}.${window_}`,
      ])
        await expect(
          search(everywhere, { limit: 5, cursor }),
          cursor,
        ).rejects.toMatchObject({ code: "literature-query" });
      // Read again without what the server keeps in between.
      const again = await createQueryApplication(e.home);
      try {
        const page = await again.query!.search({
          query: everywhere,
          sort: "relevance",
          limit: 5,
          cursor: second.next_cursor,
        });
        expect(
          names(page.items.map((i) => i.literature.literature_id)),
        ).toEqual(rest.found);
      } finally {
        await again.close();
      }

      const query_ = parseLibrarySearchRequest({ query: everywhere }).query;
      const counts = await query.query!.counts(
        query_,
        undefined,
        first.next_window_cursor,
      );
      expect(counts).toMatchObject({
        total: 4,
        match_in_counts: {
          all: { total_count: 4 },
          bibliography: { total_count: 0 },
          passage: { total_count: 4 },
        },
      });
      expect(counts).not.toHaveProperty("scan_incomplete");
      const facets = { query: query_, limit: 5, ...later };
      expect(await query.query!.facets(facets)).toMatchObject({ total: 4 });
      // Filters may change, not the words, the place or the workset.
      expect(
        (await search({ ...everywhere, has_primary_pdf: true }, later)).found,
      ).toEqual(["real"]);
      for (const other of [
        { ...everywhere, ...at("passage") },
        { ...everywhere, text: "luminol" },
        { ...everywhere, text: "quenching", match_in: "bibliography" as const },
        at("all"),
      ])
        await expect(search(other, later)).rejects.toMatchObject({
          code: "literature-query",
        });
      // Nor does a place of the old index tell anything about a rebuilt one.
      changed((db) => {
        const routes = {
          bibliography: null,
          passage: "5",
          passage_index: "rebuilt since",
          result: null,
        };
        expect(() => list(db, query_, { windowStart: { routes } })).toThrow(
          expect.objectContaining({ code: "literature-query" }),
        );
        expect(() =>
          list(db, query_, {
            windowStart: { routes: { ...routes, passage: null } },
          }),
        ).not.toThrow();
      });
      expect((await search(at("all"))).found).toHaveLength(5);
    } finally {
      catalog((db) => {
        db.exec("PRAGMA foreign_keys=OFF; BEGIN");
        for (const table of ["retrieval_fts", "retrieval_document_fts"])
          db.exec(
            `DELETE FROM ${table} WHERE rowid IN (SELECT entry_id FROM retrieval_entries WHERE literature_id='${paper.body!}' AND unit_ordinal>=100)`,
          );
        db.prepare(
          "DELETE FROM retrieval_entries WHERE literature_id=? AND unit_ordinal>=100",
        ).run(paper.body!);
        db.exec("COMMIT");
        indexed(db);
      });
    }
  });

  it("tells an outdated index from a missing one, and neither from a window", () => {
    changed((db) => {
      db.exec("UPDATE retrieval_source_revision SET revision=revision+1");
      const found = list(db, scoped(), { sort: "title-asc" });
      expect(found.found).toHaveLength(5);
      expect(found.match_index_stale).toBe(true);
      expect(found).not.toHaveProperty("scan_incomplete");
      expect(libraryCounts(db, scoped(), quenching)).toMatchObject({
        total: 5,
        match_index_stale: true,
        match_in_counts: { passage: { match_index_stale: true } },
      });
      expect(acquirePdfSelection(db, selection(scoped())).counts).toMatchObject(
        { match_index_stale: true },
      );
    });
    changed((db) => {
      db.exec("DELETE FROM retrieval_active_generation");
      const found = list(db, scoped(), { sort: "title-asc" });
      expect(found.found).toEqual(["title"]);
      expect(found.match_index_unavailable).toBe(true);
      expect(found).not.toHaveProperty("scan_incomplete");
      const { match_in_counts: counts } = libraryCounts(
        db,
        scoped(),
        quenching,
      );
      expect(counts!.bibliography).toEqual({ total_count: 1 });
      expect(counts!.passage).toEqual({
        total_count: 0,
        match_index_unavailable: true,
      });
      // Nobody acts on a selection that could not be read.
      for (const [way, papers] of Object.entries(acting))
        expect(() => papers(db, scoped()), way).toThrow(
          expect.objectContaining({ code: "index-unavailable" }),
        );
    });
  });

  it("refuses to act without the index with a code the caller sees", async () => {
    const generation = catalog((db) => {
      const row = db
        .prepare("SELECT * FROM retrieval_active_generation")
        .get()!;
      db.exec("DELETE FROM retrieval_active_generation");
      return row;
    });
    try {
      const refused = { code: "index-unavailable" };
      const query_ = scoped();
      await expect(
        query.query!.search({ query: query_ }, undefined, "selection"),
      ).rejects.toMatchObject(refused);
      await expect(
        query.query!.forEachSelectionPage(query_, () => undefined),
      ).rejects.toMatchObject(refused);
      await expect(
        e.app.database.collectLiteratures({
          selector: { kind: "query", query: query_ },
          ftsQuery: quenching,
        }),
      ).rejects.toMatchObject(refused);
      await expect(
        query.formDraftsPreview!({
          selector: {
            kind: "query",
            query: query_,
            sort: "relevance",
            limit: null,
          },
          include_older_method: false,
        }),
      ).rejects.toMatchObject(refused);
    } finally {
      catalog((db) =>
        db
          .prepare(
            `INSERT INTO retrieval_active_generation(${Object.keys(generation).join()}) VALUES(${Object.keys(
              generation,
            )
              .map(() => "?")
              .join()})`,
          )
          .run(...Object.values(generation)),
      );
    }
    expect((await search(at("passage"))).found).toHaveLength(4);
  });

  it("selects no PDFs to get or parse without the index, few or all", () => {
    changed((db) => {
      db.exec("DELETE FROM retrieval_active_generation");
      const refused = expect.objectContaining({
        code: "index-unavailable",
      }) as Error;
      for (const match_in of ["passage", "all"] as const)
        for (const limit of [null, 10])
          for (const extra of [{}, { pageSize: 5 }]) {
            const request = {
              ...selection(scoped({ match_in }), limit),
              ...extra,
            };
            expect(() => acquirePdfSelection(db, request)).toThrow(refused);
            expect(() => parseDocumentSelection(db, request, "other")).toThrow(
              refused,
            );
            expect(
              acquirePdfSelection(db, { ...request, previewOnly: true }).counts,
            ).toMatchObject({ match_index_unavailable: true });
          }
      const elsewhere = selection(scoped({ match_in: "bibliography" }), 10);
      expect(acquirePdfSelection(db, elsewhere).items).toHaveLength(1);
    });
  });

  it("counts exactly in the places it can read, and orders what it does not rank by ID", () => {
    changed((db) => {
      const ids = acting["exports, completion and selections"]!(
        db,
        scoped(),
      ).map((r) => String((r as { literature_id: string }).literature_id));
      const { found, relevance } = librarySelectionFilter(
        db,
        scoped(),
        quenching,
      );
      expect(relevance).toBe("hit.key");
      expect(found!.rows.map((row) => row.literature_id)).toEqual(
        [...ids].sort(),
      );
      db.exec("DELETE FROM retrieval_active_generation");
      const exact = (match_in: LibraryMatchLocation) =>
        libraryCounts(db, scoped({ match_in }), quenching, true);
      expect(exact("bibliography")).toMatchObject({
        total: 1,
        match_in_counts: {
          bibliography: { total_count: 1 },
          passage: { total_count: 0, match_index_unavailable: true },
        },
      });
      expect(exact("result").total).toBe(0);
      for (const place of ["passage", "all"] as const)
        expect(() => exact(place)).toThrow(
          expect.objectContaining({ code: "index-unavailable" }),
        );
    });
  });

  it("says so when an exact total comes from an outdated index", async () => {
    const revision = (by: number) =>
      catalog((db) =>
        db
          .prepare("UPDATE retrieval_source_revision SET revision=revision+?")
          .run(by),
      );
    const total = () =>
      query.query!.exactCount({ kind: "search-total", query: scoped() });
    expect(await total()).not.toHaveProperty("match_index_stale");
    revision(1);
    try {
      expect(await total()).toMatchObject({
        total_count: 5,
        match_index_stale: true,
      });
    } finally {
      revision(-1);
    }
  });

  it("takes the first few papers in the order of the list", async () => {
    const listed = (await search(at("all"))).found;
    expect(listed.at(-1)).toBe("referenced");
    const usable = listed.filter((name) => name !== "real");
    for (const limit of [1, 3, 4]) {
      const { selector } = selection(scoped(), limit);
      const { items } = await query.query!.pdfSelection(selector);
      expect(names(items.map((i) => i.literature_id))).toEqual(
        usable.slice(0, limit),
      );
    }
    const { selector } = selection(scoped(), 1);
    const preview = await query.formDraftsPreview!({
      selector,
      include_older_method: false,
    });
    // Drafts look at every match, also beyond the few they take.
    expect(preview).toMatchObject({ matched: 5 });
  });

  it("counts for each place its own recently read papers", () => {
    changed((db) => {
      const seed = makeBibSeeder(db);
      const read = db.prepare(
        "INSERT INTO reading_history(literature_id,last_opened_at,open_count) VALUES(?,?,1)",
      );
      const at = (minutes: number) =>
        new Date(Date.now() - minutes * 60_000).toISOString();
      for (let i = 0; i < 101; i++) {
        const id = randomUUID();
        seed(id, "f".repeat(64), `Quenching ${i}`, "Nothing else.", true);
        read.run(id, at(i));
      }
      for (const name of ["body", "second"]) read.run(paper[name]!, at(500));
      indexed(db);
      const recent = (match_in: LibraryMatchLocation) =>
        scoped({ match_in, recently_opened: true });
      const counts = libraryCounts(
        db,
        recent("all"),
        quenching,
      ).match_in_counts!;
      expect(counts).toEqual({
        all: { total_count: 100 },
        bibliography: { total_count: 100 },
        passage: { total_count: 2 },
        result: { total_count: 0 },
      });
      for (const place of ["all", "bibliography", "passage"] as const)
        expect(list(db, recent(place)).total_count).toBe(
          counts[place].total_count,
        );
    });
  });

  it("does not trip over punctuation in a search for results", async () => {
    for (const text of ["luminol (", "luminol,", "(luminol) -"]) {
      expect((await search(at("result", text))).found).toEqual(["real"]);
      expect((await search(at("all", text))).found).toEqual(["real"]);
    }
  });

  it("previews and counts a word among recently read papers", () => {
    changed((db) => {
      db.prepare(
        "INSERT INTO reading_history(literature_id,last_opened_at,open_count) VALUES(?,?,1)",
      ).run(paper.title!, new Date().toISOString());
      for (const query_ of [
        parseLibraryQuery({
          ...scoped(),
          match_in: null,
          recently_opened: true,
        }),
        scoped({ recently_opened: true }),
      ]) {
        expect(libraryFacets(db, query_, quenching, 5).total).toBe(1);
        const pdf = acquirePdfSelection(db, selection(query_));
        expect(pdf.counts).toMatchObject({ matched: 1, process: 1 });
        expect(names(pdf.items.map((i) => i.literature_id))).toEqual(["title"]);
        expect(
          parseDocumentSelection(db, selection(query_), "other").counts,
        ).toMatchObject({ matched: 1, skipped_no_pdf: 1 });
      }
    });
  });

  it("adds ranks once per route, and looks up the references of at most 200 papers", () => {
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `p${String(i).padStart(3, "0")}`);
    const routes = {
      bibliography: { ids: ["p002"], flags: {} },
      passage: {
        ids: ids(250),
        flags: {},
        passages: new Map(ids(250).map((id) => [id, []])),
      },
      pdf: { ids: [], flags: {} },
      result: { ids: ["p009"], flags: {}, stale: new Set(["p009"]) },
    };
    const { rows } = fuseRoutes(routes, "all");
    expect(rows.slice(0, 3)).toEqual([
      { literature_id: "p002", relevance: -(1 / 61 + 1 / 63) },
      { literature_id: "p009", relevance: -(1 / 70 + 0.7 / 61) },
      { literature_id: "p000", relevance: -1 / 61 },
    ]);
    const ranking = matchRanking(routes, fuseRoutes(routes, "all"));
    expect(ranking.unjudged!.size).toBe(200);
    expect(ranking.unjudged!.has("p002")).toBe(false);
    applyJudged(ranking, [
      { literature_id: "p000", references_only: true },
      { literature_id: "p001", references_only: false },
      { literature_id: "p003", references_only: true },
      { literature_id: "p249", references_only: true },
    ]);
    expect(ranking.rows.slice(-3).map((r) => r.literature_id)).toEqual([
      "p249",
      "p000",
      "p003",
    ]);
    expect(ranking.unjudged!.size).toBe(197);
  });
});
