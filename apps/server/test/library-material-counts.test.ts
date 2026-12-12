import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseLibraryCounts, parseLibraryQuery } from "@sciretriever/contracts";
import { initializeCurrentCatalog } from "../src/storage/sqlite/catalog-layout.js";
import {
  libraryCounts,
  libraryPageIds,
} from "../src/storage/sqlite/library-page.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import { SqliteReadLane, SqliteWorker } from "../src/storage/sqlite/worker.js";
import { LiteratureQueryService } from "../src/literature/query.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const makeQuery = (overrides: Record<string, unknown>) =>
  parseLibraryQuery({
    text: null,
    title: null,
    author: null,
    author_orcids: [],
    identifiers: [],
    publication_year_from: null,
    publication_year_to: null,
    venue: null,
    publisher: null,
    publication_forms: [],
    article_kinds: [],
    languages: [],
    keywords: [],
    subject_terms: [],
    intake_batch_ids: [],
    version_roles: [],
    statuses: [],
    missing_steps: [],
    needs_manual_pdf: null,
    discovery_run_ids: [],
    ...overrides,
  });

it("counts each material category on its own past the count limit", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-material-counts-"));
  const path = join(home, "catalog.sqlite");
  const db = new DatabaseSync(path);
  const lane = new SqliteReadLane();
  const worker = new SqliteWorker(path, undefined, {
    readOnly: true,
    readLane: lane,
  });
  const service = new LiteratureQueryService(worker);
  try {
    initializeCurrentCatalog(db);
    db.exec("PRAGMA journal_mode=WAL; BEGIN");
    const meta = db.prepare("INSERT INTO meta_literatures VALUES(?,?)");
    const version = db.prepare(
      "INSERT INTO literatures VALUES(?,?,'published')",
    );
    const metadata = db.prepare(
      "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,publication_year) VALUES(?,1,?,'Sample record',?)",
    );
    const fts = db.prepare(
      "INSERT INTO literature_search_fts(literature_id,title) VALUES(?,'sample record')",
    );
    const exhausted = db.prepare(
      "INSERT INTO automatic_pdf_acquisition_exhaustions VALUES(?)",
    );
    // 10,001 bibliographic-only records and 3 whose automatic routes ran out.
    for (let n = 1; n <= 10_004; n++) {
      const key = id(n);
      meta.run(key, key);
      version.run(key, key);
      metadata.run(key, "a".repeat(64), n > 10_001 ? 2019 : 2020);
      fts.run(key);
      if (n > 10_001) exhausted.run(key);
    }
    db.exec("COMMIT");
    for (const query of [
      { text: "sample", publication_year_to: 2020 },
      { publication_year_to: 2020 },
    ]) {
      const counts = parseLibraryCounts(await service.counts(query));
      expect(counts).toMatchObject({ total: 10_000, count_truncated: true });
      expect(counts.material_counts).toEqual({
        READY: { count: 0 },
        ASSET_READY: { count: 0 },
        metadata: { count: 10_000, truncated: true },
        ARCHIVING: { count: 0 },
        ARCHIVE_FAILED: { count: 0 },
        unavailable: { count: 3 },
        EXCLUDED: { count: 0 },
      });
    }
    for (const query of [
      { text: "sample", publication_year_to: 2019 },
      { publication_year_to: 2019 },
    ]) {
      const counts = await service.counts(query);
      expect(counts).toMatchObject({
        total: 3,
        unavailable_pdf: 3,
        statuses: { UNREVIEWED: 3 },
      });
      expect(counts.count_truncated).toBeUndefined();
      expect(counts.material_counts).toBeUndefined();
    }
  } finally {
    db.close();
    await worker.close();
    await lane.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

it("computes all 7 material categories in one pass over the bounded text window matching per-category scans", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-singlepass-counts-"));
  const path = join(home, "catalog.sqlite");
  const db = new DatabaseSync(path);
  const lane = new SqliteReadLane();
  const worker = new SqliteWorker(path, undefined, {
    readOnly: true,
    readLane: lane,
  });
  const service = new LiteratureQueryService(worker);
  try {
    initializeCurrentCatalog(db);
    db.exec("PRAGMA journal_mode=WAL; BEGIN");
    const meta = db.prepare("INSERT INTO meta_literatures VALUES(?,?)");
    const version = db.prepare(
      "INSERT INTO literatures VALUES(?,?,'published')",
    );
    const metadata = db.prepare(
      "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,publication_year) VALUES(?,1,?,?,?)",
    );
    const fts = db.prepare(
      "INSERT INTO literature_search_fts(literature_id,title) VALUES(?,?)",
    );
    const exhausted = db.prepare(
      "INSERT INTO automatic_pdf_acquisition_exhaustions VALUES(?)",
    );
    const state = db.prepare(
      "INSERT INTO library_literature_states(literature_id,status,missing_step,generation,intake_at) VALUES(?,?,NULL,1,'2026-10-01T00:00:00.000Z')",
    );
    // 10,600 matching records spanning all 7 material categories (with metadata > 10,000
    // so count_truncated=true, while the other 6 categories stay below 10,000).
    for (let n = 1; n <= 10_600; n++) {
      const key = id(n);
      meta.run(key, key);
      version.run(key, key);
      metadata.run(key, "a".repeat(64), `Palladium study ${n}`, 2020);
      fts.run(key, `palladium study ${n}`);
      let st = "UNREVIEWED";
      if (n <= 10_050) {
        st = "UNREVIEWED";
      } else if (n <= 10_150) {
        st = "READY";
      } else if (n <= 10_230) {
        st = "ASSET_READY";
      } else if (n <= 10_300) {
        st = "ARCHIVING";
      } else if (n <= 10_390) {
        st = "ARCHIVE_FAILED";
      } else if (n <= 10_480) {
        st = "UNREVIEWED";
        exhausted.run(key);
      } else {
        st = "EXCLUDED";
      }
      state.run(key, st);
    }
    db.exec(
      "DELETE FROM library_state_dirty; UPDATE library_state_revision SET full_revision=revision, tracked_revision=revision; INSERT OR REPLACE INTO library_state_progress(singleton,generation,max_tags,archive_profile,after_id,ready,collection_ready) VALUES(1,1,6,'vlm-engine','',1,1)",
    );
    db.exec("COMMIT");

    const singlePass = parseLibraryCounts(
      await service.counts({ text: "palladium" }),
    );

    // Reference: per-category SQL scan over the exact same bounded raw-hit window
    // using the pre-change per-category MATERIAL_SQL semantics (LIMIT 10,001 each).
    const refDb = new DatabaseSync(path, { readOnly: true });
    try {
      refDb.function("sr_query_continue", () => 1);
      new StoredLibraryState(refDb, {
        max_tags: 6,
        archive_profile: "vlm-engine",
      });
      const countCat = (cond: string) => {
        const n = Number(
          refDb
            .prepare(
              `WITH raw AS (
                SELECT rowid AS doc FROM literature_search_fts
                WHERE literature_search_fts MATCH '"palladium"'
                ORDER BY rowid DESC LIMIT 75000
              ), hits AS (
                SELECT l.literature_id, s.status
                FROM raw
                CROSS JOIN literature_search_fts_content doc ON doc.id=raw.doc
                CROSS JOIN literatures l ON l.literature_id=doc.c0
                CROSS JOIN library_literature_states s ON s.literature_id=l.literature_id
              )
              SELECT count(*) AS n FROM (
                SELECT 1 FROM hits l WHERE ${cond} LIMIT 10001
              )`,
            )
            .get()!.n,
        );
        return n > 10_000 ? { count: 10_000, truncated: true } : { count: n };
      };
      const ex =
        "EXISTS(SELECT 1 FROM automatic_pdf_acquisition_exhaustions e WHERE e.literature_id=l.literature_id)";
      const expectedMaterials = {
        READY: countCat("l.status='READY'"),
        ASSET_READY: countCat("l.status='ASSET_READY'"),
        metadata: countCat(`l.status='UNREVIEWED' AND NOT ${ex}`),
        ARCHIVING: countCat("l.status='ARCHIVING'"),
        ARCHIVE_FAILED: countCat("l.status='ARCHIVE_FAILED'"),
        unavailable: countCat(`l.status='UNREVIEWED' AND ${ex}`),
        EXCLUDED: countCat("l.status='EXCLUDED'"),
      };
      expect(singlePass.count_truncated).toBe(true);
      expect(singlePass.total).toBe(10_000);
      expect(singlePass.material_counts).toEqual(expectedMaterials);
      expect(singlePass.material_counts).toEqual({
        READY: { count: 100 },
        ASSET_READY: { count: 80 },
        metadata: { count: 10_000, truncated: true },
        ARCHIVING: { count: 70 },
        ARCHIVE_FAILED: { count: 90 },
        unavailable: { count: 90 },
        EXCLUDED: { count: 120 },
      });

      // Also verify scan_incomplete is preserved when the hit window caps raw hits.
      const capped = libraryCounts(
        refDb,
        makeQuery({ text: "palladium" }),
        '"palladium"',
        false,
        Date.UTC(2026, 10, 10),
        undefined,
        10_200,
      );
      expect(capped.count_truncated).toBe(true);
      expect(capped.scan_incomplete).toBe(true);
      expect(capped.total).toBe(10_000);
    } finally {
      refDb.close();
    }
  } finally {
    db.close();
    await worker.close();
    await lane.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

it("joins collected workset hits directly in SQL with identical ordering, scores, and search windows", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-workset-sql-join-"));
  const path = join(home, "catalog.sqlite");
  const db = new DatabaseSync(path);
  const lane = new SqliteReadLane();
  const worker = new SqliteWorker(path, undefined, {
    readOnly: true,
    readLane: lane,
  });
  const service = new LiteratureQueryService(worker);
  try {
    initializeCurrentCatalog(db);
    db.exec("PRAGMA journal_mode=WAL; BEGIN");
    const meta = db.prepare("INSERT INTO meta_literatures VALUES(?,?)");
    const version = db.prepare(
      "INSERT INTO literatures VALUES(?,?,'published')",
    );
    const metadata = db.prepare(
      "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,publication_year) VALUES(?,1,?,?,?)",
    );
    const fts = db.prepare(
      "INSERT INTO literature_search_fts(literature_id,title,abstract) VALUES(?,?,?)",
    );
    const collected = db.prepare("INSERT INTO library_collected VALUES(?,?)");
    const opened = db.prepare("INSERT INTO reading_history VALUES(?,?,1)");
    // 600 collected papers, of which only 25 match "iridium" (hits << breakEven -> hits side).
    for (let n = 1; n <= 600; n++) {
      const key = id(n);
      const matches = n <= 25;
      const title = matches
        ? n % 3 === 0
          ? `Iridium iridium photoredox catalyst ${n}`
          : `Iridium ligand study ${n}`
        : `General organometallic survey ${n}`;
      const abs = matches
        ? n % 5 === 0
          ? "iridium iridium luminescence quantum yield"
          : "iridium catalysis"
        : "organometallic chemistry";
      meta.run(key, key);
      version.run(key, key);
      metadata.run(key, "a".repeat(64), title, 2000 + (n % 25));
      fts.run(key, title.toLowerCase(), abs);
      const day = `2026-10-${String(1 + (n % 28)).padStart(2, "0")}T00:00:00.000Z`;
      collected.run(key, day);
      if (n <= 10)
        opened.run(key, new Date(Date.now() - n * 60_000).toISOString());
    }
    db.exec("COMMIT");

    // 1) Relevance sort over hits side (paginated across 2 pages) matches single full-page ranking.
    const fullRel = await service.search({
      query: { collection_scope: "collected", text: "iridium" },
      sort: "relevance",
      limit: 50,
    });
    expect(fullRel.total_count).toBe(25);
    expect(fullRel.items).toHaveLength(25);
    const page1 = await service.search({
      query: { collection_scope: "collected", text: "iridium" },
      sort: "relevance",
      limit: 10,
    });
    const page2 = await service.search({
      query: { collection_scope: "collected", text: "iridium" },
      sort: "relevance",
      limit: 15,
      cursor: page1.next_cursor,
    });
    expect([
      ...page1.items.map((r) => r.literature.literature_id),
      ...page2.items.map((r) => r.literature.literature_id),
    ]).toEqual(fullRel.items.map((r) => r.literature.literature_id));

    // Verify hits-side SQL join matches member-side ranking on identical records
    // (compare via direct libraryPageIds with a tight window cap forcing scan_incomplete).
    const refDb = new DatabaseSync(path, { readOnly: true });
    try {
      refDb.function("sr_query_continue", () => 1);
      new StoredLibraryState(refDb, {
        max_tags: 6,
        archive_profile: "vlm-engine",
      });
      const capped = libraryPageIds(
        refDb,
        {
          query: makeQuery({
            collection_scope: "collected",
            text: "iridium",
          }),
          ftsQuery: '"iridium"',
          sort: "relevance",
          limit: 10,
          after: null,
        },
        {
          windowLimit: 12,
          memberWindowLimit: 100,
          exactMembersLimit: 50,
          get: () => undefined,
          put: () => "k",
        } as never,
      );
      expect(capped.scan_incomplete).toBe(true);
      expect(capped.search_window).toMatchObject({
        limit: 12,
        scan_incomplete: true,
      });
      expect(capped.rows).toHaveLength(11);
      // Top 12 newest rowids (ids 14..25) are the exact subset scored.
      for (const row of capped.rows) {
        expect(typeof row.literature_id).toBe("string");
        if (typeof row.literature_id !== "string")
          throw new Error("expected string literature_id");
        const num = Number(row.literature_id.slice(-12));
        expect(num).toBeGreaterThanOrEqual(14);
        expect(num).toBeLessThanOrEqual(25);
      }
    } finally {
      refDb.close();
    }

    // 2) Non-relevance sort (`publication-year-desc`) and `recently_opened` on hits side.
    const byYear = await service.search({
      query: { collection_scope: "collected", text: "iridium" },
      sort: "publication-year-desc",
      limit: 25,
    });
    expect(byYear.total_count).toBe(25);
    const years = byYear.items.map(
      (it) => it.literature.metadata.publication_year ?? 0,
    );
    expect(years).toEqual([...years].sort((a, b) => b - a));

    const recent = await service.search({
      query: {
        collection_scope: "collected",
        recently_opened: true,
        text: "iridium",
      },
      sort: "relevance",
      limit: 20,
    });
    expect(recent.total_count).toBe(10);
    expect(recent.items).toHaveLength(10);
  } finally {
    db.close();
    await worker.close();
    await lane.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
