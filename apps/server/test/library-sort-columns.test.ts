import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LIBRARY_SORTS,
  type IntakeOrigin,
  type LibrarySort,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { LiteratureQueryService } from "../src/literature/query.js";
import { QUERY_TOOLS } from "../src/mcp/tools.js";
import {
  CURRENT_CATALOG_CONFIG,
  initializeCurrentCatalog,
} from "../src/storage/sqlite/catalog-layout.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import { applyDeclaredCatalogAddition } from "../src/storage/sqlite/catalog-schema.js";
import {
  libraryPagingReady,
  orderedMembersReady,
} from "../src/storage/sqlite/library-paging-state.js";
import { LIBRARY_ADDED_AT_ORDER_ADDITION } from "../src/storage/sqlite/schema.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import {
  expectCatalogAdditionRequired,
  expectedAdditionsFrom,
  initializeCatalogWithoutAddition,
} from "./catalog-schema-apply-fixture.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const day = (n: number) =>
  `2026-09-${String(n).padStart(2, "0")}T00:00:00.000Z`;

const FOLDER_PARENT = id(901);
const FOLDER_CHILD = id(902);
const BATCH_PAGE = id(911);
const BATCH_FILE = id(912);
const BATCH_IMPORT = id(913);
const BATCH_MANUAL = id(914);
const BATCH_TOPIC = id(915);
const BATCH_CITATION = id(916);
const BATCH_LEGACY = id(917);
const BATCH_WITHDRAWN = id(918);
const RUN_TOPIC = id(921);
const RUN_CITATION = id(922);

interface PaperSeed {
  readonly n: number;
  readonly title: string;
  readonly intakeAt: string;
  readonly collectedAt?: string;
  readonly openedAt?: string | undefined;
  readonly author?: { readonly display: string; readonly family?: string };
  readonly venue?: string | null;
  readonly publisher?: string | null;
}

function insertPaper(db: DatabaseSync, p: PaperSeed) {
  const lit = id(p.n);
  db.prepare("INSERT INTO meta_literatures VALUES(?,?)").run(lit, lit);
  db.prepare("INSERT INTO literatures VALUES(?,?,'published')").run(lit, lit);
  db.prepare(
    "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,venue,publisher) VALUES(?,1,?,?,?,?)",
  ).run(lit, "a".repeat(64), p.title, p.venue ?? null, p.publisher ?? null);
  if (p.author)
    db.prepare(
      "INSERT INTO literature_metadata_authors(literature_id,ordinal,kind,display_name,given_name,family_name,orcid) VALUES(?,0,'person',?,NULL,?,NULL)",
    ).run(lit, p.author.display, p.author.family ?? null);
  db.prepare(
    "UPDATE literature_intake SET intake_at=? WHERE literature_id=?",
  ).run(p.intakeAt, lit);
  if (p.collectedAt) {
    db.prepare(
      "INSERT INTO library_collected(literature_id,intake_at) VALUES(?,?)",
    ).run(lit, p.intakeAt);
    db.prepare(
      "INSERT OR REPLACE INTO library_collection_times(literature_id,collected_at) VALUES(?,?)",
    ).run(lit, p.collectedAt);
  }
  if (p.openedAt)
    db.prepare(
      "INSERT INTO reading_history(literature_id,last_opened_at,open_count) VALUES(?,?,1)",
    ).run(lit, p.openedAt);
}

function insertBatch(
  db: DatabaseSync,
  batchId: string,
  kind: "import" | "topic" | "citation" | "legacy",
  createdAt: string,
  opts: {
    readonly state?: "finished" | "withdrawn";
    readonly format?: string;
    readonly runId?: string;
  } = {},
) {
  const requestJson = opts.format
    ? JSON.stringify({ format: opts.format })
    : "{}";
  db.prepare(
    "INSERT INTO intake_batches(batch_id,kind,default_label,origin,discovery_run_id,created_at,state,result,initiated_by,request_json) VALUES(?,?,?,'cli',?,?,?,'completed','local:cli',?)",
  ).run(
    batchId,
    kind,
    `Batch ${kind}`,
    opts.runId ?? null,
    createdAt,
    opts.state ?? "finished",
    requestJson,
  );
}

async function allPages(
  library: LiteratureQueryService,
  query: Record<string, unknown>,
  sort: LibrarySort,
  limit = 2,
  maxPages = 50,
): Promise<LiteratureSearchItem[]> {
  const items: LiteratureSearchItem[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    if (++pages > maxPages)
      throw new Error(`allPages exceeded ${maxPages} pages (possible loop)`);
    const page = await library.search({ query, sort, limit, cursor });
    items.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor);
  return items;
}

async function drain(worker: SqliteWorker) {
  while (await worker.libraryStatePending()) {
    if (!(await worker.refreshLibraryState()).more) break;
  }
}

describe("library table sorts, row fields, >10k limits, and added-at migration", () => {
  it("sorts by added/author/venue/publisher/opened with normalized keys, nulls last, tie-breaker, and cursor pagination", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-sort-cols-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new DatabaseSync(catalogPath);
    const worker = new SqliteWorker(catalogPath);
    const library = new LiteratureQueryService(worker);
    try {
      initializeCurrentCatalog(db);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
      await worker.configureLibraryState(6, "vlm-engine");
      db.exec("BEGIN");
      const papers: readonly PaperSeed[] = [
        {
          n: 1,
          title: "Paper 1",
          intakeAt: day(1),
          collectedAt: day(10),
          openedAt: day(20),
          author: { display: "Alice The-Baker", family: "  the Baker " },
          venue: "The Journal of Optics",
          publisher: "An Elsevier Press",
        },
        {
          n: 2,
          title: "Paper 2",
          intakeAt: day(2),
          collectedAt: day(14),
          openedAt: day(18),
          author: { display: "  A   Alpha Org" },
          venue: "an Annual Review",
          publisher: "Springer",
        },
        {
          n: 3,
          title: "Paper 3",
          intakeAt: day(3),
          collectedAt: day(12),
          author: { display: "Charlie Baker", family: "baker" },
          venue: "A Nature Photonics",
          publisher: "the Elsevier Press",
        },
        {
          n: 4,
          title: "Paper 4",
          intakeAt: day(4),
          collectedAt: day(11),
          openedAt: day(22),
          venue: null,
          publisher: null,
        },
        {
          n: 5,
          title: "Paper 5",
          intakeAt: day(5),
          collectedAt: day(13),
          author: { display: "Zed Zhang", family: "Zhang" },
          venue: "Cell",
          publisher: "A A Balkema",
        },
      ];
      for (const p of papers) insertPaper(db, p);

      db.prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)").run(
        FOLDER_PARENT,
        null,
        "Parent",
        day(1),
        day(1),
      );
      db.prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)").run(
        FOLDER_CHILD,
        FOLDER_PARENT,
        "Child",
        day(1),
        day(1),
      );
      // Direct parent folder: added_at deliberately reverses intake_at.
      db.prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')").run(
        FOLDER_PARENT,
        id(1),
        day(25),
      );
      db.prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')").run(
        FOLDER_PARENT,
        id(2),
        day(21),
      );
      db.prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')").run(
        FOLDER_PARENT,
        id(3),
        day(23),
      );
      // Child folder adds paper 2 later (day 27) and paper 4 (day 24).
      db.prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')").run(
        FOLDER_CHILD,
        id(2),
        day(27),
      );
      db.prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')").run(
        FOLDER_CHILD,
        id(4),
        day(24),
      );

      // Intake batch with per-item timestamps distinct from intake_at & batch.created_at.
      insertBatch(db, BATCH_IMPORT, "import", day(6), { format: "bibtex" });
      for (const n of [1, 2, 3])
        db.prepare(
          "INSERT INTO intake_batch_members VALUES(?,?,'created')",
        ).run(BATCH_IMPORT, id(n));
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,external_id,disposition,literature_id,created_at) VALUES(?,?,'data','e1','created',?,?)",
      ).run(id(801), BATCH_IMPORT, id(1), day(15));
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,external_id,disposition,literature_id,created_at) VALUES(?,?,'data','e2','created',?,?)",
      ).run(id(802), BATCH_IMPORT, id(2), day(19));
      // Paper 3 has no intake_items row -> falls back to intake_at (day 3) before batch.created_at (day 6).
      db.exec("COMMIT");

      const cases: readonly [
        string,
        Record<string, unknown>,
        LibrarySort,
        number[],
      ][] = [
        // Collected library sorts (author/venue/publisher/opened/added)
        [
          "collected added-desc",
          { collection_scope: "collected" },
          "added-desc",
          [2, 5, 3, 4, 1],
        ],
        [
          "collected added-asc",
          { collection_scope: "collected" },
          "added-asc",
          [1, 4, 3, 5, 2],
        ],
        // Author: alpha org (2) < baker (1, 3 tie -> id ASC) < zhang (5) < null (4)
        [
          "author-asc",
          { collection_scope: "collected" },
          "author-asc",
          [2, 1, 3, 5, 4],
        ],
        [
          "author-desc",
          { collection_scope: "collected" },
          "author-desc",
          [5, 1, 3, 2, 4],
        ],
        // Venue: annual review (2) < cell (5) < journal of optics (1) < nature photonics (3) < null (4)
        [
          "venue-asc",
          { collection_scope: "collected" },
          "venue-asc",
          [2, 5, 1, 3, 4],
        ],
        [
          "venue-desc",
          { collection_scope: "collected" },
          "venue-desc",
          [3, 1, 5, 2, 4],
        ],
        // Publisher: academic press (5) < elsevier press (1, 3 tie -> id ASC) < springer (2) < null (4)
        [
          "publisher-asc",
          { collection_scope: "collected" },
          "publisher-asc",
          [5, 1, 3, 2, 4],
        ],
        [
          "publisher-desc",
          { collection_scope: "collected" },
          "publisher-desc",
          [2, 1, 3, 5, 4],
        ],
        // Opened: 2 (day 18) < 1 (day 20) < 4 (day 22); nulls 3, 5 last in id ASC
        [
          "opened-asc",
          { collection_scope: "collected" },
          "opened-asc",
          [2, 1, 4, 3, 5],
        ],
        [
          "opened-desc",
          { collection_scope: "collected" },
          "opened-desc",
          [4, 1, 2, 3, 5],
        ],
        // Direct folder: 1 (25), 3 (23), 2 (21)
        [
          "folder added-desc",
          { folder: { id: FOLDER_PARENT, include_descendants: false } },
          "added-desc",
          [1, 3, 2],
        ],
        [
          "folder added-asc",
          { folder: { id: FOLDER_PARENT, include_descendants: false } },
          "added-asc",
          [2, 3, 1],
        ],
        // Subtree folder: 2 (max(21,27)=27), 1 (25), 4 (24), 3 (23)
        [
          "folder-tree added-desc",
          { folder: { id: FOLDER_PARENT, include_descendants: true } },
          "added-desc",
          [2, 1, 4, 3],
        ],
        [
          "folder-tree added-asc",
          { folder: { id: FOLDER_PARENT, include_descendants: true } },
          "added-asc",
          [3, 4, 1, 2],
        ],
        // Batch: 2 (19), 1 (15), 3 (batch fallback 6)
        [
          "batch added-desc",
          { intake_batch_ids: [BATCH_IMPORT] },
          "added-desc",
          [2, 1, 3],
        ],
        [
          "batch added-asc",
          { intake_batch_ids: [BATCH_IMPORT] },
          "added-asc",
          [3, 1, 2],
        ],
      ];

      for (const [label, query, sort, expected] of cases) {
        const rows = await allPages(library, query, sort, 2);
        expect(
          rows.map((r) => r.literature.literature_id),
          label,
        ).toEqual(expected.map(id));
      }

      // M3: repeated leading articles ("A A Balkema") must be idempotent across limit=1 cursor pages.
      const singlePagePublishers = await allPages(
        library,
        { collection_scope: "collected" },
        "publisher-asc",
        1,
      );
      expect(
        singlePagePublishers.map((r) => r.literature.literature_id),
      ).toEqual([5, 1, 3, 2, 4].map(id));

      // M5: recently deleted + added-desc sorts by intake_at DESC via library_trash, not full-catalog intake scan.
      db.prepare("INSERT INTO library_trash VALUES(?,?,'local:cli')").run(
        id(1),
        day(28),
      );
      db.prepare("INSERT INTO library_trash VALUES(?,?,'local:cli')").run(
        id(4),
        day(27),
      );
      const deletedAdded = await allPages(
        library,
        { deleted: true },
        "added-desc",
        1,
      );
      expect(deletedAdded.map((r) => r.literature.literature_id)).toEqual([
        id(4),
        id(1),
      ]);
      expect(deletedAdded.map((r) => r.added_at)).toEqual([day(4), day(1)]);
      const trashPlan = db
        .prepare(
          "EXPLAIN QUERY PLAN WITH matches AS MATERIALIZED (SELECT l.literature_id,(SELECT intake_at FROM literature_intake WHERE literature_id=l.literature_id) AS sort_value FROM library_trash lt INDEXED BY library_trash_order CROSS JOIN literatures l ON l.literature_id=lt.literature_id CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id) SELECT literature_id FROM matches ORDER BY sort_value IS NULL,sort_value DESC,literature_id ASC LIMIT 10",
        )
        .all()
        .map((r) => String(r.detail));
      expect(
        trashPlan.some(
          (l) =>
            l.includes("SCAN lt USING COVERING INDEX library_trash_order") ||
            l.includes("library_trash_order"),
        ),
      ).toBe(true);
      expect(trashPlan.some((l) => l.includes("literature_intake_order"))).toBe(
        false,
      );
      db.exec("DELETE FROM library_trash");

      // Live trigger check: reparenting child out drops paper 2 back to day 21.
      db.prepare("UPDATE folders SET parent_id=NULL WHERE folder_id=?").run(
        FOLDER_CHILD,
      );
      const afterDetach = await allPages(
        library,
        { folder: { id: FOLDER_PARENT, include_descendants: true } },
        "added-desc",
        2,
      );
      expect(afterDetach.map((r) => r.literature.literature_id)).toEqual([
        id(1),
        id(3),
        id(2),
      ]);
      expect(afterDetach.map((r) => r.added_at)).toEqual([
        day(25),
        day(23),
        day(21),
      ]);
    } finally {
      db.close();
      await worker.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("populates added_at by scope priority, all 7 intake_origin values + null, last_opened_at, and conditional child_counts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-row-fields-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new DatabaseSync(catalogPath);
    const worker = new SqliteWorker(catalogPath);
    const library = new LiteratureQueryService(worker);
    try {
      initializeCurrentCatalog(db);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
      await worker.configureLibraryState(6, "vlm-engine");
      db.exec("BEGIN");
      for (let n = 1; n <= 8; n++)
        insertPaper(db, {
          n,
          title: `Origin Paper ${n}`,
          intakeAt: day(n),
          collectedAt: day(10 + n),
          openedAt: n === 1 ? day(28) : undefined,
        });

      db.prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)").run(
        FOLDER_PARENT,
        null,
        "Scope Folder",
        day(1),
        day(1),
      );
      db.prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')").run(
        FOLDER_PARENT,
        id(1),
        day(26),
      );

      // Earlier withdrawn batch for paper 1 must be ignored in favor of non-withdrawn page batch.
      insertBatch(db, BATCH_WITHDRAWN, "legacy", day(1), {
        state: "withdrawn",
      });
      db.prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')").run(
        BATCH_WITHDRAWN,
        id(1),
      );

      insertBatch(db, BATCH_PAGE, "import", day(20), { format: "web-page" });
      insertBatch(db, BATCH_FILE, "import", day(20), { format: "file" });
      insertBatch(db, BATCH_IMPORT, "import", day(20), { format: "ris" });
      insertBatch(db, BATCH_MANUAL, "import", day(20), { format: "lookup" });
      db.prepare(
        "INSERT INTO discovery_runs VALUES(?,'topic','COMPLETED',?)",
      ).run(RUN_TOPIC, day(20));
      insertBatch(db, BATCH_TOPIC, "topic", day(20), { runId: RUN_TOPIC });
      db.prepare(
        "INSERT INTO discovery_runs VALUES(?,'citation','COMPLETED',?)",
      ).run(RUN_CITATION, day(20));
      insertBatch(db, BATCH_CITATION, "citation", day(20), {
        runId: RUN_CITATION,
      });
      insertBatch(db, BATCH_LEGACY, "legacy", day(20));

      const originBatches: readonly [number, string, IntakeOrigin][] = [
        [1, BATCH_PAGE, "page"],
        [2, BATCH_FILE, "file"],
        [3, BATCH_IMPORT, "import"],
        [4, BATCH_MANUAL, "manual"],
        [5, BATCH_TOPIC, "topic"],
        [6, BATCH_CITATION, "citation"],
        [7, BATCH_LEGACY, "legacy"],
      ];
      for (const [n, batchId] of originBatches)
        db.prepare(
          "INSERT INTO intake_batch_members VALUES(?,?,'created')",
        ).run(batchId, id(n));
      // Later batch for paper 1 must not override earliest non-withdrawn batch.
      db.prepare("INSERT INTO intake_batch_members VALUES(?,?,'matched')").run(
        BATCH_IMPORT,
        id(1),
      );
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,external_id,disposition,literature_id,created_at) VALUES(?,?,'page','p1','created',?,?)",
      ).run(id(811), BATCH_PAGE, id(1), day(19));

      // Child items:
      // Paper 1: 2 active notes + 1 removed note, 1 active file + 1 removed file, 1 active link + 1 removed link.
      // Paper 2: primary PDF only -> has_children=true, child_counts={notes:0,files:0,links:0}.
      // Paper 3: only removed attachment -> has_children=false, child_counts omitted.
      db.prepare(
        "INSERT INTO artifact_objects(artifact_id,sha256,byte_size,media_type,relative_path) VALUES(?,?,100,'application/pdf','files/a.pdf')",
      ).run(id(701), "b".repeat(64));
      db.prepare(
        "INSERT INTO artifact_objects(artifact_id,sha256,byte_size,media_type,relative_path) VALUES(?,?,100,'application/pdf','files/b.pdf')",
      ).run(id(702), "c".repeat(64));
      db.prepare(
        "INSERT INTO assets(asset_id,sha256,size_bytes,media_type,relative_path) VALUES(?,?,100,'application/pdf','files/a.pdf')",
      ).run(id(701), "b".repeat(64));
      db.prepare(
        "INSERT INTO assets(asset_id,sha256,size_bytes,media_type,relative_path) VALUES(?,?,100,'application/pdf','files/b.pdf')",
      ).run(id(702), "c".repeat(64));
      db.prepare(
        "INSERT INTO provenances VALUES(?,'user','import','a1',?,NULL,NULL)",
      ).run(id(703), day(1));
      db.prepare(
        "INSERT INTO literature_assets(literature_asset_id,literature_id,asset_id,role,provenance_id,source_url) VALUES(?,?,?,'primary-pdf',?,NULL)",
      ).run(id(704), id(2), id(701), id(703));
      db.prepare(
        "INSERT INTO literature_notes(note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at) VALUES(?,?,?,'body',1,?,?,'local:web','local:web',NULL,NULL,NULL)",
      ).run(id(711), id(1), "N1", day(1), day(1));
      db.prepare(
        "INSERT INTO literature_notes(note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at) VALUES(?,?,?,'body',1,?,?,'local:web','local:web',NULL,NULL,NULL)",
      ).run(id(712), id(1), "N2", day(1), day(1));
      db.prepare(
        "INSERT INTO literature_notes(note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at) VALUES(?,?,?,'gone',1,?,?,'local:web','local:web',NULL,NULL,?)",
      ).run(id(713), id(1), "N3", day(1), day(1), day(2));
      db.prepare(
        "INSERT INTO literature_attachments(attachment_id,literature_id,asset_id,label,media_type,source_ref,added_at,removed_at) VALUES(?,?,?,'f1.pdf','application/pdf',NULL,?,NULL)",
      ).run(id(721), id(1), id(702), day(1));
      db.prepare(
        "INSERT INTO literature_attachments(attachment_id,literature_id,asset_id,label,media_type,source_ref,added_at,removed_at) VALUES(?,?,?,'f2.pdf','application/pdf',NULL,?,?)",
      ).run(id(722), id(1), id(701), day(1), day(2));
      db.prepare(
        "INSERT INTO literature_attachments(attachment_id,literature_id,asset_id,label,media_type,source_ref,added_at,removed_at) VALUES(?,?,?,'f3.pdf','application/pdf',NULL,?,?)",
      ).run(id(723), id(3), id(702), day(1), day(2));
      db.prepare(
        "INSERT INTO literature_links(link_id,literature_id,url,label,source_ref,added_at,removed_at) VALUES(?,?,'https://example.com/1','L1',NULL,?,NULL)",
      ).run(id(731), id(1), day(1));
      db.prepare(
        "INSERT INTO literature_links(link_id,literature_id,url,label,source_ref,added_at,removed_at) VALUES(?,?,'https://example.com/2','L2',NULL,?,?)",
      ).run(id(732), id(1), day(1), day(2));
      db.exec("COMMIT");

      const collected = await library.search({
        query: { collection_scope: "collected" },
        sort: "intake-desc",
        limit: 20,
      });
      const byId = new Map<string, LiteratureSearchItem>(
        collected.items.map((item) => [item.literature.literature_id, item]),
      );

      for (const [n, , expectedOrigin] of originBatches)
        expect(byId.get(id(n))?.intake_origin, `paper ${n}`).toBe(
          expectedOrigin,
        );
      expect(byId.get(id(8))?.intake_origin).toBeNull();

      expect(byId.get(id(1))?.last_opened_at).toBe(day(28));
      expect(byId.get(id(2))?.last_opened_at).toBeNull();

      // Recently opened rows carry no intake_at of their own; added_at is still the intake time.
      db.prepare(
        "UPDATE reading_history SET last_opened_at=? WHERE literature_id=?",
      ).run(new Date().toISOString(), id(1));
      const opened = await library.search({
        query: { recently_opened: true },
        limit: 20,
      });
      const openedFirst = opened.items.find(
        (item) => item.literature.literature_id === id(1),
      );
      expect(openedFirst?.added_at).toMatch(/^\d{4}-\d\d-\d\dT/);

      expect(byId.get(id(1))?.has_children).toBe(true);
      expect(byId.get(id(1))?.child_counts).toEqual({
        notes: 2,
        files: 1,
        links: 1,
      });
      expect(byId.get(id(2))?.has_children).toBe(true);
      expect(byId.get(id(2))?.child_counts).toEqual({
        notes: 0,
        files: 0,
        links: 0,
      });
      expect(byId.get(id(3))?.has_children).toBe(false);
      expect(byId.get(id(3))?.child_counts).toBeUndefined();

      // Scope priority for added_at on paper 1:
      // folder (day 26) > batch (day 19) > collected (day 11) > all/other (intake day 1).
      const scopePriority: readonly [
        string,
        Record<string, unknown>,
        string,
      ][] = [
        [
          "folder + batch + collected -> folder",
          {
            folder: { id: FOLDER_PARENT, include_descendants: false },
            intake_batch_ids: [BATCH_PAGE],
            collection_scope: "collected",
          },
          day(26),
        ],
        [
          "batch + collected -> batch",
          { intake_batch_ids: [BATCH_PAGE], collection_scope: "collected" },
          day(19),
        ],
        [
          "collected -> collected_at",
          { collection_scope: "collected" },
          day(11),
        ],
        ["all -> intake_at", { collection_scope: "all" }, day(1)],
      ];
      for (const [label, query, expectedAddedAt] of scopePriority) {
        const page = await library.search({
          query,
          sort: "added-desc",
          limit: 20,
        });
        const row = page.items.find(
          (item) => item.literature.literature_id === id(1),
        );
        expect(row?.added_at, label).toBe(expectedAddedAt);
      }

      // MCP search_library enum exposes every LibrarySort + deleted-desc.
      const searchTool = QUERY_TOOLS.find((t) => t.name === "search_library");
      const sortEnum = (
        searchTool?.inputSchema as {
          anyOf?: Array<{ properties?: { sort?: { enum?: string[] } } }>;
        }
      )?.anyOf?.[1]?.properties?.sort?.enum;
      expect(sortEnum).toEqual(["deleted-desc", ...LIBRARY_SORTS]);
    } finally {
      db.close();
      await worker.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("allows added-desc and rejects non-indexed sorts with library-sort-scope-limit above 10,000 rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-sort-10k-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new DatabaseSync(catalogPath);
    const worker = new SqliteWorker(catalogPath);
    const library = new LiteratureQueryService(worker);
    try {
      initializeCurrentCatalog(db);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
      await worker.configureLibraryState(6, "vlm-engine");
      db.exec("BEGIN");
      db.prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)").run(
        FOLDER_PARENT,
        null,
        "Large Folder",
        day(1),
        day(1),
      );
      const insMeta = db.prepare("INSERT INTO meta_literatures VALUES(?,?)");
      const insLit = db.prepare(
        "INSERT INTO literatures VALUES(?,?,'published')",
      );
      const insMd = db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title) VALUES(?,1,?,?)",
      );
      const insCol = db.prepare(
        "INSERT INTO library_collected(literature_id,intake_at) VALUES(?,?)",
      );
      const insColAt = db.prepare(
        "INSERT OR REPLACE INTO library_collection_times(literature_id,collected_at) VALUES(?,?)",
      );
      const insFm = db.prepare(
        "INSERT INTO folder_members VALUES(?,?,?,'local:cli')",
      );
      const hash = "d".repeat(64);
      const base = Date.parse("2026-01-01T00:00:00.000Z");
      for (let i = 1; i <= 10_001; i++) {
        const lit = id(i);
        const at = new Date(base + i * 1000).toISOString();
        insMeta.run(lit, lit);
        insLit.run(lit, lit);
        insMd.run(lit, hash, `Large ${i}`);
        insCol.run(lit, at);
        insColAt.run(lit, at);
        insFm.run(FOLDER_PARENT, lit, at);
      }
      db.exec("COMMIT");
      await drain(worker);

      const folderQuery: Record<string, unknown> = {
        folder: { id: FOLDER_PARENT, include_descendants: false },
      };
      const first = await library.search({
        query: folderQuery,
        sort: "added-desc",
        limit: 2,
      });
      expect(first.count_truncated).toBe(true);
      expect(first.items.map((r) => r.literature.literature_id)).toEqual([
        id(10_001),
        id(10_000),
      ]);
      const second = await library.search({
        query: folderQuery,
        sort: "added-desc",
        limit: 2,
        cursor: first.next_cursor,
      });
      expect(second.items.map((r) => r.literature.literature_id)).toEqual([
        id(9_999),
        id(9_998),
      ]);

      // Collected > 10,000 also accepts added-desc via library_collection_time_order.
      const colPage = await library.search({
        query: { collection_scope: "collected" },
        sort: "added-desc",
        limit: 2,
      });
      expect(colPage.items.map((r) => r.literature.literature_id)).toEqual([
        id(10_001),
        id(10_000),
      ]);

      for (const restricted of [
        "added-asc",
        "author-asc",
        "venue-asc",
        "publisher-asc",
        "opened-asc",
      ] as const) {
        await expect(
          library.search({ query: folderQuery, sort: restricted, limit: 2 }),
          `folder ${restricted}`,
        ).rejects.toMatchObject({ code: "library-sort-scope-limit" });
        await expect(
          library.search({
            query: { collection_scope: "collected" },
            sort: restricted,
            limit: 2,
          }),
          `collected ${restricted}`,
        ).rejects.toMatchObject({ code: "library-sort-scope-limit" });
      }
    } finally {
      db.close();
      await worker.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("migrates library-added-at-order, rebuilds library_ordered_members with added_at, and uses the index", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-added-mig-"));
    const catalogPath = join(dir, "catalog.sqlite");
    let worker: SqliteWorker | null = null;
    try {
      initializeCatalogWithoutAddition(
        catalogPath,
        LIBRARY_ADDED_AT_ORDER_ADDITION.name,
      );
      expectCatalogAdditionRequired(
        catalogPath,
        LIBRARY_ADDED_AT_ORDER_ADDITION.name,
      );

      // Seed old catalog where library_ordered_members still holds intake_at.
      const seedDb = new DatabaseSync(catalogPath);
      try {
        seedDb.exec("PRAGMA foreign_keys=ON; BEGIN");
        insertPaper(seedDb, {
          n: 1,
          title: "Mig 1",
          intakeAt: day(1),
          collectedAt: day(18),
        });
        insertPaper(seedDb, {
          n: 2,
          title: "Mig 2",
          intakeAt: day(9),
          collectedAt: day(17),
        });
        // Paper 3 has NULL intake_at to verify fallback to batch.created_at / run.started_at.
        seedDb
          .prepare("INSERT INTO meta_literatures VALUES(?,?)")
          .run(id(3), id(3));
        seedDb
          .prepare("INSERT INTO literatures VALUES(?,?,'published')")
          .run(id(3), id(3));
        seedDb
          .prepare(
            "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title) VALUES(?,1,?,?)",
          )
          .run(id(3), "a".repeat(64), "Mig 3");
        // Earlier provenance on Paper 1 keeps its intake_at at day(1) even after adding a day(16) topic observation.
        seedDb
          .prepare(
            "INSERT INTO provenances VALUES(?,'metadata-provider','crossref','r0',?,NULL,NULL)",
          )
          .run(id(829), day(1));
        seedDb
          .prepare(
            "INSERT INTO metadata_observations(observation_id,provenance_id) VALUES(?,?)",
          )
          .run(id(830), id(829));
        seedDb
          .prepare(
            "INSERT INTO literature_metadata_observations(literature_id,observation_id) VALUES(?,?)",
          )
          .run(id(1), id(830));

        seedDb
          .prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)")
          .run(FOLDER_PARENT, null, "Mig Folder", day(1), day(1));
        seedDb
          .prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)")
          .run(FOLDER_CHILD, FOLDER_PARENT, "Mig Child", day(1), day(1));
        // Paper 1 has earlier intake_at (day 1) but later folder added_at (non-ms format -> canonical .000Z).
        seedDb
          .prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')")
          .run(FOLDER_PARENT, id(1), "2026-09-20T00:00:00Z");
        seedDb
          .prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')")
          .run(FOLDER_CHILD, id(2), "2026-09-15T08:00:00+08:00");

        // Import batch: Paper 1 has intake_items (day 14), Paper 2 has no item (uses intake_at day 9), Paper 3 has NULL intake_at (uses batch.created_at day 12).
        insertBatch(seedDb, BATCH_IMPORT, "import", "2026-09-12T00:00:00Z", {
          format: "bibtex",
        });
        for (const n of [1, 2, 3])
          seedDb
            .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
            .run(BATCH_IMPORT, id(n));
        seedDb
          .prepare(
            "INSERT INTO intake_items(item_id,batch_id,origin,external_id,disposition,literature_id,created_at) VALUES(?,?,'data','m1','created',?,?)",
          )
          .run(id(821), BATCH_IMPORT, id(1), "2026-09-14T00:00:00Z");

        // Legacy batch without per-item timestamps: Paper 2 uses intake_at (day 9), Paper 3 falls back to batch.created_at (day 12).
        insertBatch(seedDb, BATCH_LEGACY, "legacy", "2026-09-12T00:00:00Z");
        seedDb
          .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
          .run(BATCH_LEGACY, id(2));
        seedDb
          .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
          .run(BATCH_LEGACY, id(3));

        // Topic discovery run + linked intake batch with non-millisecond observed_at ("2026-09-16T00:00:00Z").
        seedDb
          .prepare("INSERT INTO discovery_runs VALUES(?,'topic','COMPLETED',?)")
          .run(RUN_TOPIC, "2026-09-11T00:00:00Z");
        seedDb
          .prepare(
            "INSERT INTO topic_discovery_inputs(discovery_run_id,kind,query,year_from,year_to) VALUES(?,'topic','optics',NULL,NULL)",
          )
          .run(RUN_TOPIC);
        seedDb
          .prepare(
            "INSERT INTO provenances VALUES(?,'metadata-provider','crossref','r1',?,NULL,NULL)",
          )
          .run(id(831), "2026-09-16T00:00:00Z");
        seedDb
          .prepare(
            "INSERT INTO metadata_observations(observation_id,provenance_id) VALUES(?,?)",
          )
          .run(id(832), id(831));
        seedDb
          .prepare(
            "INSERT INTO literature_metadata_observations(literature_id,observation_id) VALUES(?,?)",
          )
          .run(id(1), id(832));
        seedDb
          .prepare("INSERT INTO discovery_results VALUES(?,?)")
          .run(RUN_TOPIC, id(1));
        seedDb
          .prepare("INSERT INTO topic_discovery_causes VALUES(?,?,?,?)")
          .run(RUN_TOPIC, id(1), id(832), id(1));
        insertBatch(seedDb, BATCH_TOPIC, "topic", "2026-09-11T00:00:00Z", {
          runId: RUN_TOPIC,
        });
        seedDb
          .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
          .run(BATCH_TOPIC, id(1));

        // Citation discovery run + linked intake batch: Paper 2 uses intake_at (day 9), Paper 3 uses run.started_at (day 11).
        seedDb
          .prepare(
            "INSERT INTO discovery_runs VALUES(?,'citation','COMPLETED',?)",
          )
          .run(RUN_CITATION, "2026-09-11T00:00:00Z");
        seedDb
          .prepare(
            "INSERT INTO citation_discovery_inputs VALUES(?,'citation','references',1,10)",
          )
          .run(RUN_CITATION);
        for (const n of [2, 3]) {
          seedDb
            .prepare("INSERT INTO discovery_results VALUES(?,?)")
            .run(RUN_CITATION, id(n));
          seedDb
            .prepare(
              "INSERT INTO citation_discovery_causes VALUES(?,?,?,?,?,1)",
            )
            .run(RUN_CITATION, id(n), id(1), id(n), id(n));
        }
        insertBatch(
          seedDb,
          BATCH_CITATION,
          "citation",
          "2026-09-10T00:00:00Z",
          {
            runId: RUN_CITATION,
          },
        );
        seedDb
          .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
          .run(BATCH_CITATION, id(2));
        seedDb
          .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
          .run(BATCH_CITATION, id(3));
        seedDb.exec("COMMIT");

        // Confirm pre-migration column is intake_at (day 1 for Paper 1).
        expect(
          seedDb
            .prepare(
              "SELECT intake_at FROM library_ordered_members WHERE kind='folder' AND scope_id=? AND literature_id=?",
            )
            .get(FOLDER_PARENT, id(1))?.intake_at,
        ).toBe(day(1));
      } finally {
        seedDb.close();
      }

      const applied = await applyDeclaredCatalogAddition(
        catalogPath,
        LIBRARY_ADDED_AT_ORDER_ADDITION.name,
      );
      expect(applied).toMatchObject({ name: "library-added-at-order" });
      await expect(
        applyDeclaredCatalogAddition(
          catalogPath,
          LIBRARY_ADDED_AT_ORDER_ADDITION.name,
        ),
      ).rejects.toMatchObject({ code: "catalog-schema-refused" });

      // Mark library_paging_progress as already ready (simulating an upgraded live DB)
      // to verify C1: libraryPagingReady stays true while orderedMembersReady is false,
      // and dirty state rows are repaired alongside library-added-at-order backfill.
      const preDrainDb = new DatabaseSync(catalogPath);
      try {
        preDrainDb
          .prepare(
            "INSERT OR REPLACE INTO library_paging_progress(singleton,stage,after_rowid) VALUES(1,6,NULL)",
          )
          .run();
        expect(libraryPagingReady(preDrainDb)).toBe(true);
        expect(orderedMembersReady(preDrainDb)).toBe(false);
      } finally {
        preDrainDb.close();
      }

      for (const addition of expectedAdditionsFrom(
        "processor-projection-dirty",
      ))
        await applyDeclaredCatalogAddition(catalogPath, addition);

      worker = new SqliteWorker(catalogPath);
      const library = new LiteratureQueryService(worker);
      await worker.configureLibraryState(6, "vlm-engine");
      expect(await worker.libraryStatePending()).toBe(true);

      // Before draining library-added-at-order, collected-desc still works and folder fallback formats UTC ms.
      // Paper 3 is also collected by library_collect_intake_insert via BATCH_IMPORT (kind='import', created_at=2026-09-12T00:00:00Z).
      const preCollected = await allPages(
        library,
        { collection_scope: "collected" },
        "collected-desc",
        1,
      );
      expect(preCollected.map((r) => r.literature.literature_id)).toEqual([
        id(1),
        id(2),
        id(3),
      ]);
      expect(preCollected.map((r) => r.added_at)).toEqual([
        day(18),
        day(17),
        day(12),
      ]);
      const preFolder = await allPages(
        library,
        { folder: { id: FOLDER_PARENT, include_descendants: true } },
        "added-desc",
        1,
      );
      expect(preFolder.map((r) => r.added_at)).toEqual([day(20), day(15)]);

      // Seed a dirty row and confirm the first library-added-at-order backfill slice repairs it immediately.
      const dirtyDb = new DatabaseSync(catalogPath);
      try {
        dirtyDb
          .prepare(
            "INSERT OR IGNORE INTO library_state_dirty(literature_id) VALUES(?)",
          )
          .run(id(1));
      } finally {
        dirtyDb.close();
      }
      const firstSlice = await worker.refreshLibraryState();
      expect(firstSlice.repaired).toBeGreaterThanOrEqual(1);
      await drain(worker);
      expect(await worker.libraryStatePending()).toBe(false);

      const checkDb = new DatabaseSync(catalogPath);
      try {
        expect(
          readCatalogLayout(checkDb, CURRENT_CATALOG_CONFIG),
        ).not.toBeNull();
        expect(checkDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(orderedMembersReady(checkDb)).toBe(true);

        const readAdded = (kind: string, scopeId: string, lit: string) =>
          checkDb
            .prepare(
              "SELECT added_at FROM library_ordered_members WHERE kind=? AND scope_id=? AND literature_id=?",
            )
            .get(kind, scopeId, lit)?.added_at;
        // M4: all timestamps normalized to canonical ISO-8601 UTC milliseconds (.000Z).
        expect(readAdded("folder", FOLDER_PARENT, id(1))).toBe(day(20));
        expect(readAdded("folder-tree", FOLDER_PARENT, id(1))).toBe(day(20));
        expect(readAdded("folder-tree", FOLDER_PARENT, id(2))).toBe(day(15));
        // M2: import with item -> item time; without item -> intake_at; null intake_at -> batch.created_at.
        expect(readAdded("intake", BATCH_IMPORT, id(1))).toBe(day(14));
        expect(readAdded("intake", BATCH_IMPORT, id(2))).toBe(day(9));
        expect(readAdded("intake", BATCH_IMPORT, id(3))).toBe(day(12));
        // M2: legacy -> intake_at, else batch.created_at.
        expect(readAdded("intake", BATCH_LEGACY, id(2))).toBe(day(9));
        expect(readAdded("intake", BATCH_LEGACY, id(3))).toBe(day(12));
        // M2: topic discovery run & linked batch -> observed_at (canonical ms).
        expect(readAdded("discovery", RUN_TOPIC, id(1))).toBe(day(16));
        expect(readAdded("intake", BATCH_TOPIC, id(1))).toBe(day(16));
        // M2: citation discovery run & linked batch -> intake_at, else run.started_at.
        expect(readAdded("discovery", RUN_CITATION, id(2))).toBe(day(9));
        expect(readAdded("discovery", RUN_CITATION, id(3))).toBe(day(11));
        expect(readAdded("intake", BATCH_CITATION, id(2))).toBe(day(9));
        expect(readAdded("intake", BATCH_CITATION, id(3))).toBe(day(11));

        // Mutating literature_intake refreshes citation/legacy fallback without touching folder or per-item import.
        checkDb
          .prepare(
            "UPDATE literature_intake SET intake_at=? WHERE literature_id=?",
          )
          .run(day(29), id(2));
        expect(readAdded("folder-tree", FOLDER_PARENT, id(2))).toBe(day(15));
        expect(readAdded("intake", BATCH_LEGACY, id(2))).toBe(day(29));
        expect(readAdded("discovery", RUN_CITATION, id(2))).toBe(day(29));
        checkDb
          .prepare(
            "UPDATE literature_intake SET intake_at=? WHERE literature_id=?",
          )
          .run(day(29), id(1));
        expect(readAdded("intake", BATCH_IMPORT, id(1))).toBe(day(14));
        expect(readAdded("folder", FOLDER_PARENT, id(1))).toBe(day(20));

        // EXPLAIN QUERY PLAN verifies indexed scan on library_ordered_members_order.
        const plan = checkDb
          .prepare(
            "EXPLAIN QUERY PLAN SELECT literature_id,added_at FROM library_ordered_members INDEXED BY library_ordered_members_order WHERE kind=? AND scope_id=? ORDER BY added_at DESC,literature_id ASC LIMIT 50",
          )
          .all("folder-tree", FOLDER_PARENT)
          .map((r) => String(r.detail));
        expect(
          plan.some((line) => line.includes("library_ordered_members_order")),
        ).toBe(true);
      } finally {
        checkDb.close();
      }

      const ordered = await allPages(
        library,
        { folder: { id: FOLDER_PARENT, include_descendants: true } },
        "added-desc",
        1,
      );
      expect(ordered.map((r) => r.literature.literature_id)).toEqual([
        id(1),
        id(2),
      ]);
      expect(ordered.map((r) => r.added_at)).toEqual([day(20), day(15)]);
    } finally {
      if (worker) await worker.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("M01: paginates multi-scope added-desc across overlapping intake batches and discovery runs without duplicates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-m01-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new DatabaseSync(catalogPath);
    const worker = new SqliteWorker(catalogPath);
    const library = new LiteratureQueryService(worker);
    try {
      initializeCurrentCatalog(db);
      db.exec("PRAGMA foreign_keys=ON; BEGIN");
      for (const n of [1, 2, 3, 4])
        insertPaper(db, { n, title: `Overlap ${n}`, intakeAt: day(n) });
      const batchX = id(931),
        batchY = id(932),
        run1 = id(933),
        run2 = id(934);
      insertBatch(db, batchX, "import", day(25), { format: "bibtex" });
      insertBatch(db, batchY, "import", day(5), { format: "bibtex" });
      // X: A(1)@25, B(2)@20, D(4)@20; Y: A(1)@5, D(4)@20 (tie), C(3)@4.
      for (const [b, n, itemId, at] of [
        [batchX, 1, id(941), day(25)],
        [batchX, 2, id(942), day(20)],
        [batchX, 4, id(943), day(20)],
        [batchY, 1, id(944), day(5)],
        [batchY, 4, id(945), day(20)],
        [batchY, 3, id(946), day(4)],
      ] as const) {
        db.prepare(
          "INSERT INTO intake_batch_members VALUES(?,?,'created')",
        ).run(b, id(n));
        db.prepare(
          "INSERT INTO intake_items(item_id,batch_id,origin,external_id,disposition,literature_id,created_at) VALUES(?,?,'data',?,'created',?,?)",
        ).run(itemId, b, itemId, id(n), at);
      }
      // Two overlapping topic discovery runs: R1 has A(1)@25, B(2)@20; R2 has A(1)@6, C(3)@4.
      for (const [runId, started] of [
        [run1, day(25)],
        [run2, day(6)],
      ] as const) {
        db.prepare(
          "INSERT INTO discovery_runs VALUES(?,'topic','COMPLETED',?)",
        ).run(runId, started);
        db.prepare(
          "INSERT INTO topic_discovery_inputs(discovery_run_id,kind,query,year_from,year_to) VALUES(?,'topic','q',NULL,NULL)",
        ).run(runId);
      }
      for (const [runId, n, provId, obsId, at] of [
        [run1, 1, id(951), id(961), day(25)],
        [run1, 2, id(952), id(962), day(20)],
        [run2, 1, id(953), id(963), day(6)],
        [run2, 3, id(954), id(964), day(4)],
      ] as const) {
        db.prepare(
          "INSERT INTO provenances VALUES(?,'metadata-provider','crossref',?,?,NULL,NULL)",
        ).run(provId, provId, at);
        db.prepare(
          "INSERT INTO metadata_observations(observation_id,provenance_id) VALUES(?,?)",
        ).run(obsId, provId);
        db.prepare(
          "INSERT INTO literature_metadata_observations(literature_id,observation_id) VALUES(?,?)",
        ).run(id(n), obsId);
        db.prepare("INSERT INTO discovery_results VALUES(?,?)").run(
          runId,
          id(n),
        );
        db.prepare("INSERT INTO topic_discovery_causes VALUES(?,?,?,?)").run(
          runId,
          id(n),
          obsId,
          id(n),
        );
      }
      db.exec("COMMIT");
      await worker.configureLibraryState(6, "vlm-engine");
      await drain(worker);

      for (const pair of [
        [batchX, batchY],
        [batchY, batchX],
      ]) {
        const rows = await allPages(
          library,
          { intake_batch_ids: pair },
          "added-desc",
          1,
          10,
        );
        expect(rows.map((r) => r.literature.literature_id)).toEqual([
          id(1),
          id(2),
          id(4),
          id(3),
        ]);
        expect(rows.map((r) => r.added_at)).toEqual([
          day(25),
          day(20),
          day(20),
          day(4),
        ]);
      }
      for (const pair of [
        [run1, run2],
        [run2, run1],
      ]) {
        const rows = await allPages(
          library,
          { discovery_run_ids: pair },
          "added-desc",
          1,
          10,
        );
        expect(rows.map((r) => r.literature.literature_id)).toEqual([
          id(1),
          id(2),
          id(3),
        ]);
        expect(rows.map((r) => r.added_at)).toEqual([day(25), day(20), day(4)]);
      }
    } finally {
      db.close();
      await worker.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("M02: uses scope added_at expression instead of library_collection_times during library-added-at-order backfill", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-m02-"));
    const catalogPath = join(dir, "catalog.sqlite");
    let worker: SqliteWorker | null = null;
    try {
      initializeCatalogWithoutAddition(
        catalogPath,
        LIBRARY_ADDED_AT_ORDER_ADDITION.name,
      );
      const seedDb = new DatabaseSync(catalogPath);
      try {
        seedDb.exec("PRAGMA foreign_keys=ON; BEGIN");
        // Collected order (1, 2, 3 -> C, B, A) is opposite to folder/batch added_at order (24, 23, 22 -> A, B, C).
        insertPaper(seedDb, {
          n: 1,
          title: "Folder A",
          intakeAt: day(1),
          collectedAt: day(1),
        });
        insertPaper(seedDb, {
          n: 2,
          title: "Folder B",
          intakeAt: day(2),
          collectedAt: day(2),
        });
        insertPaper(seedDb, {
          n: 3,
          title: "Folder C",
          intakeAt: day(3),
          collectedAt: day(3),
        });
        seedDb
          .prepare("INSERT INTO folders VALUES(?,?,?,0,?,?)")
          .run(FOLDER_PARENT, null, "Backfill Folder", day(1), day(1));
        seedDb
          .prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')")
          .run(FOLDER_PARENT, id(1), day(24));
        seedDb
          .prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')")
          .run(FOLDER_PARENT, id(2), day(23));
        seedDb
          .prepare("INSERT INTO folder_members VALUES(?,?,?,'local:cli')")
          .run(FOLDER_PARENT, id(3), day(22));
        insertBatch(seedDb, BATCH_IMPORT, "import", day(10), {
          format: "bibtex",
        });
        for (const [n, itemId, at] of [
          [1, id(971), day(24)],
          [2, id(972), day(23)],
          [3, id(973), day(22)],
        ] as const) {
          seedDb
            .prepare("INSERT INTO intake_batch_members VALUES(?,?,'created')")
            .run(BATCH_IMPORT, id(n));
          seedDb
            .prepare(
              "INSERT INTO intake_items(item_id,batch_id,origin,external_id,disposition,literature_id,created_at) VALUES(?,?,'data',?,'created',?,?)",
            )
            .run(itemId, BATCH_IMPORT, itemId, id(n), at);
        }
        seedDb
          .prepare(
            "INSERT OR REPLACE INTO library_state_progress(singleton,generation,max_tags,archive_profile,after_id,ready,collection_ready) VALUES(1,1,6,'vlm-engine','',1,1)",
          )
          .run();
        seedDb
          .prepare(
            "INSERT OR REPLACE INTO library_paging_progress(singleton,stage,after_rowid) VALUES(1,6,NULL)",
          )
          .run();
        seedDb.exec("COMMIT");
      } finally {
        seedDb.close();
      }
      await applyDeclaredCatalogAddition(
        catalogPath,
        LIBRARY_ADDED_AT_ORDER_ADDITION.name,
      );
      for (const addition of expectedAdditionsFrom(
        "processor-projection-dirty",
      ))
        await applyDeclaredCatalogAddition(catalogPath, addition);
      worker = new SqliteWorker(catalogPath);
      const library = new LiteratureQueryService(worker);
      await worker.configureLibraryState(6, "vlm-engine");

      const folderQuery = {
        folder: { id: FOLDER_PARENT, include_descendants: false },
      };
      // 1) Backfill = 0 slices (orderedMembersReady === false): folder browse (implicit collected) & explicit collected+batch.
      const zeroFolder = await allPages(
        library,
        folderQuery,
        "added-desc",
        1,
        8,
      );
      expect(zeroFolder.map((r) => r.literature.literature_id)).toEqual([
        id(1),
        id(2),
        id(3),
      ]);
      expect(zeroFolder.map((r) => r.added_at)).toEqual([
        day(24),
        day(23),
        day(22),
      ]);
      const zeroBatch = await allPages(
        library,
        { collection_scope: "collected", intake_batch_ids: [BATCH_IMPORT] },
        "added-desc",
        1,
        8,
      );
      expect(zeroBatch.map((r) => r.literature.literature_id)).toEqual([
        id(1),
        id(2),
        id(3),
      ]);

      // 2) Backfill = 1 slice (partially filled, still not ready).
      const slice = await worker.refreshLibraryState();
      expect(slice.more).toBe(true);
      const oneSlice = await allPages(library, folderQuery, "added-desc", 1, 8);
      expect(oneSlice.map((r) => r.literature.literature_id)).toEqual([
        id(1),
        id(2),
        id(3),
      ]);

      // 3) Cross backfill completion mid-pagination: page 1 before ready, drain, continue with cursor.
      const p1 = await library.search({
        query: folderQuery,
        sort: "added-desc",
        limit: 1,
      });
      expect(p1.items.map((r) => r.literature.literature_id)).toEqual([id(1)]);
      expect(p1.next_cursor).toBeTruthy();
      await drain(worker);
      const p2 = await library.search({
        query: folderQuery,
        sort: "added-desc",
        limit: 1,
        cursor: p1.next_cursor,
      });
      expect(p2.items.map((r) => r.literature.literature_id)).toEqual([id(2)]);
      const p3 = await library.search({
        query: folderQuery,
        sort: "added-desc",
        limit: 1,
        cursor: p2.next_cursor,
      });
      expect(p3.items.map((r) => r.literature.literature_id)).toEqual([id(3)]);
      expect(p3.next_cursor).toBeNull();
    } finally {
      if (worker) await worker.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
