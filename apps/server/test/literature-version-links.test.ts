import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { LiteratureId } from "@sciretriever/contracts";
import { applyCatalogAddition } from "../src/storage/sqlite/catalog-additions.js";
import { initializeCurrentCatalog } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import { runDuplicateStorage } from "../src/storage/sqlite/duplicates-engine.js";
import {
  findVersionLinkPair,
  formatVersionLinkPairId,
  readLiteraturePossibleDuplicates,
  VERSION_LINKS_BY_PK_SQL,
  VERSION_LINKS_DETAIL_FORWARD_SQL,
  VERSION_LINKS_DETAIL_REVERSE_SQL,
  VERSION_LINKS_PAGE_FIRST_SQL,
  VERSION_LINKS_PAGE_NEXT_SQL,
} from "../src/storage/sqlite/intake-duplicate-pairs.js";
import { visibleLiteratureSql } from "../src/storage/sqlite/intake-visibility.js";
import {
  backfillLiteratureVersionLinksInlineIfSmall,
  LITERATURE_VERSION_LINKS_ADDITION,
} from "../src/storage/sqlite/literature-version-links-schema.js";
import { PDF_TEXT_ADDITION } from "../src/storage/sqlite/pdf-text-schema.js";
import { RETRIEVAL_DOCUMENT_FTS_ADDITION } from "../src/storage/sqlite/retrieval-document-fts-schema.js";
import { CatalogWriteAdmission } from "../src/storage/write-admission.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import { importInterface } from "../src/workbench/import-http.js";
import { initializeCatalogWithoutAddition } from "./catalog-schema-apply-fixture.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempCatalog(withAddition = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-version-links-"));
  tempDirs.push(dir);
  const path = join(dir, "catalog.sqlite");
  if (withAddition) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      initializeCurrentCatalog(db);
    } finally {
      db.close();
    }
  } else {
    initializeCatalogWithoutAddition(
      path,
      LITERATURE_VERSION_LINKS_ADDITION.name,
    );
  }
  return path;
}

function seedPaper(
  db: DatabaseSync,
  literatureId: string,
  title: string,
  opts: {
    metaId?: string;
    author?: string;
    year?: number;
  } = {},
) {
  const metaId = opts.metaId ?? randomUUID();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT OR IGNORE INTO meta_literatures(meta_literature_id,representative_literature_id) VALUES(?,?)",
    ).run(metaId, literatureId);
    db.prepare(
      "INSERT INTO literatures(literature_id,meta_literature_id,version_role) VALUES(?,?,'published')",
    ).run(literatureId, metaId);
    db.prepare(
      `INSERT INTO literature_metadata(
         literature_id,metadata_revision,metadata_sha256,title,publication_year
       ) VALUES(?,1,?,?,?)`,
    ).run(literatureId, "a".repeat(64), title, opts.year ?? 2025);
    if (opts.author) {
      db.prepare(
        `INSERT INTO literature_metadata_authors(
           literature_id,ordinal,kind,display_name
         ) VALUES(?,0,'person',?)`,
      ).run(literatureId, opts.author);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
  return metaId;
}

/**
 * A title of 50 letters and spaces with its last ones changed: two of them
 * are 1 − (difference of the counts) / 50 alike.
 */
const alike = (changed: number) =>
  "oxide cathodes that store sodium in layers abcdefg".slice(0, 50 - changed) +
  "x".repeat(changed);

function seedBatch(db: DatabaseSync, batchId: string) {
  const at = "2026-12-20T00:00:00.000Z";
  db.prepare(
    `INSERT INTO intake_batches(
       batch_id,kind,default_label,origin,created_at,finished_at,state,result,
       confirmation,initiated_by,request_json
     ) VALUES(?,'import','test','web',?,?,'finished','completed','after-recognition','web-key','{}')`,
  ).run(batchId, at, at);
}

function seedCompletedScan(
  db: DatabaseSync,
  at: string,
  pairs: readonly {
    readonly pair_id: string;
    readonly literature_ids: readonly [LiteratureId, LiteratureId];
    readonly similarity: number;
    readonly reasons: readonly string[];
  }[],
) {
  const jobId = randomUUID();
  db.prepare(
    `INSERT INTO execution_jobs(
       job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at
     ) VALUES(?,'selector',?,'v1','completed',?,?,?)`,
  ).run(
    jobId,
    JSON.stringify({
      schema_version: 3,
      request: { operations: [{ operation: "duplicate-scan" }] },
    }),
    `scan:${jobId}`,
    at,
    at,
  );
  db.prepare(
    `INSERT INTO execution_events(
       event_id,job_id,sequence,kind,payload_json,created_at
     ) VALUES(?,?,1,'processing-result',?,?)`,
  ).run(randomUUID(), jobId, JSON.stringify({ result: { pairs } }), at);
}

describe("literature_version_links catalog addition and indexed reads", () => {
  it("populates links via triggers and resolves both directions with live filtering", async () => {
    const path = await makeTempCatalog(true);
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const litA = "00000000-0000-4000-8000-000000000001" as LiteratureId;
      const litB = "00000000-0000-4000-8000-000000000002" as LiteratureId;
      const litC = "00000000-0000-4000-8000-000000000003" as LiteratureId;
      const litSameMeta =
        "00000000-0000-4000-8000-000000000004" as LiteratureId;
      const metaA = seedPaper(db, litA, alike(0), {
        author: "Ann Alder",
        year: 2024,
      });
      const metaB = seedPaper(db, litB, alike(3), {
        author: "Bea Alder",
        year: 2025,
      });
      const metaC = seedPaper(db, litC, alike(5), {
        author: "Cy Alder",
        year: 2023,
      });
      seedPaper(db, litSameMeta, alike(7), { metaId: metaA });
      seedBatch(db, "batch-1");

      // Two-step web-capture write: possible_duplicates_json written before literature_id.
      const at = "2026-12-20T01:00:00.000Z";
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,created_at) VALUES(?,'batch-1','page','[]',NULL,?)",
      ).run("item-page", at);
      db.prepare(
        "UPDATE intake_items SET possible_duplicates_json=? WHERE item_id=?",
      ).run(
        JSON.stringify([
          { literature_id: litA, similarity: 0.88 },
          { literature_id: litSameMeta, similarity: 0.92 },
        ]),
        "item-page",
      );
      expect(
        db.prepare("SELECT * FROM literature_version_links").all(),
      ).toEqual([]);
      db.prepare(
        "UPDATE intake_items SET literature_id=?,disposition='created' WHERE item_id=?",
      ).run(litB, "item-page");

      // Single-step batch-import write: higher similarity upgrades (litA, litB) and inserts (litA, litC).
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'batch-1','data',?,?,'created',?)",
      ).run(
        "item-data",
        JSON.stringify([
          { literature_id: litB, similarity: 0.94 },
          { literature_id: litC, similarity: 0.9 },
          { literature_id: "missing-id", similarity: 0.99 },
        ]),
        litA,
        at,
      );

      const stored = db
        .prepare(
          "SELECT left_id,right_id,similarity,source,intake_item_id FROM literature_version_links ORDER BY left_id,right_id",
        )
        .all();
      expect(stored).toEqual([
        {
          left_id: litA,
          right_id: litB,
          similarity: 0.94,
          source: "batch-import",
          intake_item_id: "item-data",
        },
        {
          left_id: litA,
          right_id: litC,
          similarity: 0.9,
          source: "batch-import",
          intake_item_id: "item-data",
        },
        {
          left_id: litB,
          right_id: litSameMeta,
          similarity: 0.92,
          source: "web-capture",
          intake_item_id: "item-page",
        },
      ]);

      // Bidirectional detail reads find the link from both sides.
      expect(
        readLiteraturePossibleDuplicates(db, litA, metaA, visibleLiteratureSql),
      ).toEqual([
        {
          literature_id: litB,
          title: alike(3),
          first_author: "Bea Alder",
          publication_year: 2025,
          similarity: 0.94,
        },
        {
          literature_id: litC,
          title: alike(5),
          first_author: "Cy Alder",
          publication_year: 2023,
          similarity: 0.9,
        },
      ]);
      expect(
        readLiteraturePossibleDuplicates(db, litB, metaB, visibleLiteratureSql),
      ).toEqual([
        {
          literature_id: litA,
          title: alike(0),
          first_author: "Ann Alder",
          publication_year: 2024,
          similarity: 0.94,
        },
        {
          literature_id: litSameMeta,
          title: alike(7),
          first_author: null,
          publication_year: 2025,
          similarity: 0.92,
        },
      ]);
      expect(
        readLiteraturePossibleDuplicates(db, litC, metaC, visibleLiteratureSql),
      ).toEqual([
        {
          literature_id: litA,
          title: alike(0),
          first_author: "Ann Alder",
          publication_year: 2024,
          similarity: 0.9,
        },
      ]);

      // Trashing litC hides it from detail(litA); same-meta link (litA, litSameMeta) is filtered out.
      db.prepare(
        "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,?,?)",
      ).run(litC, at, "test");
      expect(
        readLiteraturePossibleDuplicates(db, litA, metaA, visibleLiteratureSql),
      ).toEqual([
        {
          literature_id: litB,
          title: alike(3),
          first_author: "Bea Alder",
          publication_year: 2025,
          similarity: 0.94,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("backfills existing intake_items on catalog addition apply (inline and chunked) with exact parity", async () => {
    const path = await makeTempCatalog(false);
    const lit1 = "00000000-0000-4000-8000-000000000011" as LiteratureId;
    const lit2 = "00000000-0000-4000-8000-000000000012" as LiteratureId;
    const lit3 = "00000000-0000-4000-8000-000000000013" as LiteratureId;
    const lit4 = "00000000-0000-4000-8000-000000000014" as LiteratureId;
    const at = "2026-12-20T02:00:00.000Z";

    const seed = new DatabaseSync(path);
    try {
      seed.exec("PRAGMA foreign_keys=ON");
      seedPaper(seed, lit1, alike(0));
      seedPaper(seed, lit2, alike(1));
      seedPaper(seed, lit3, alike(2));
      seedPaper(seed, lit4, alike(3));
      seedBatch(seed, "b-old");
      const insertItem = seed.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-old',?,?,?,'created',?)",
      );
      insertItem.run(
        "old-1",
        "page",
        JSON.stringify([{ literature_id: lit1, similarity: 0.87 }]),
        lit2,
        at,
      );
      insertItem.run(
        "old-2",
        "data",
        JSON.stringify([
          { literature_id: lit2, similarity: 0.93 },
          { literature_id: lit4, similarity: 0.78 },
        ]),
        lit1,
        at,
      );
      insertItem.run("old-3", "data", "[]", lit3, at);
      insertItem.run(
        "old-4",
        "page",
        JSON.stringify([{ literature_id: lit3, similarity: 0.85 }]),
        lit4,
        at,
      );
    } finally {
      seed.close();
    }

    await expect(inspectCatalogSchema(path)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: LITERATURE_VERSION_LINKS_ADDITION.name,
    });

    await applyCatalogAddition(path, LITERATURE_VERSION_LINKS_ADDITION);
    await expect(inspectCatalogSchema(path)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: RETRIEVAL_DOCUMENT_FTS_ADDITION.name,
    });
    await applyCatalogAddition(path, RETRIEVAL_DOCUMENT_FTS_ADDITION);
    await applyCatalogAddition(path, PDF_TEXT_ADDITION);
    await expect(inspectCatalogSchema(path)).resolves.toMatchObject({
      status: "ready",
    });

    const expected = [
      {
        left_id: lit1,
        right_id: lit2,
        similarity: 0.93,
        source: "batch-import",
        intake_item_id: "old-2",
      },
      {
        left_id: lit1,
        right_id: lit4,
        similarity: 0.78,
        source: "batch-import",
        intake_item_id: "old-2",
      },
      {
        left_id: lit3,
        right_id: lit4,
        similarity: 0.85,
        source: "web-capture",
        intake_item_id: "old-4",
      },
    ];

    const check = new DatabaseSync(path);
    try {
      expect(
        check
          .prepare(
            "SELECT left_id,right_id,similarity,source,intake_item_id FROM literature_version_links ORDER BY left_id,right_id",
          )
          .all(),
      ).toEqual(expected);
      expect(
        check
          .prepare(
            "SELECT backfill_step,backfill_cursor_json FROM catalog_schema_additions WHERE name=?",
          )
          .get(LITERATURE_VERSION_LINKS_ADDITION.name),
      ).toEqual({ backfill_step: 1, backfill_cursor_json: "null" });

      // Simulate large-table background backfill path (inline limit 2 < 4 rows):
      // schema-apply leaves backfill_step=0 so reads report possible_duplicates_updating: true
      // until library-state.ts refreshBatch finishes in the background.
      check.exec("DELETE FROM literature_version_links");
      check
        .prepare(
          "UPDATE catalog_schema_additions SET backfill_step=0,backfill_cursor_json='null' WHERE name=?",
        )
        .run(LITERATURE_VERSION_LINKS_ADDITION.name);
      expect(backfillLiteratureVersionLinksInlineIfSmall(check, 2)).toBe(false);
    } finally {
      check.close();
    }

    const writes = new CatalogWriteAdmission(path, { waitMs: 5_000 });
    const worker = new SqliteWorker(path, writes);
    try {
      const pendingList = (await worker.duplicates({
        kind: "query",
        cursor: null,
        limit: 50,
      })) as {
        readonly items: readonly unknown[];
        readonly possible_duplicates_updating?: true;
      };
      expect(pendingList.items).toEqual([]);
      expect(pendingList.possible_duplicates_updating).toBe(true);

      const pendingDetail = (await worker.literatureDetailSnapshot(lit1)) as {
        readonly detail: {
          readonly possible_duplicates?: readonly unknown[];
          readonly possible_duplicates_updating?: true;
        };
      } | null;
      expect(pendingDetail?.detail.possible_duplicates).toEqual([]);
      expect(pendingDetail?.detail.possible_duplicates_updating).toBe(true);

      await worker.refreshLibraryStateInBackground();

      const readyList = (await worker.duplicates({
        kind: "query",
        cursor: null,
        limit: 50,
      })) as {
        readonly items: readonly { readonly pair_id: string }[];
        readonly possible_duplicates_updating?: true;
      };
      expect(readyList.possible_duplicates_updating).toBeUndefined();
      expect(readyList.items.map((i) => i.pair_id)).toEqual([
        formatVersionLinkPairId(lit1, lit2),
        formatVersionLinkPairId(lit3, lit4),
        formatVersionLinkPairId(lit1, lit4),
      ]);

      const readyDetail = (await worker.literatureDetailSnapshot(lit1)) as {
        readonly detail: {
          readonly possible_duplicates?: readonly {
            readonly literature_id: string;
          }[];
          readonly possible_duplicates_updating?: true;
        };
      } | null;
      expect(readyDetail?.detail.possible_duplicates_updating).toBeUndefined();
      expect(
        readyDetail?.detail.possible_duplicates?.map((d) => d.literature_id),
      ).toEqual([lit2, lit4]);
    } finally {
      await worker.close();
      await writes.close();
    }

    const verify = new DatabaseSync(path, { readOnly: true });
    try {
      expect(
        verify
          .prepare(
            "SELECT left_id,right_id,similarity,source,intake_item_id FROM literature_version_links ORDER BY left_id,right_id",
          )
          .all(),
      ).toEqual(expected);
      expect(
        verify
          .prepare(
            "SELECT backfill_step,backfill_cursor_json FROM catalog_schema_additions WHERE name=?",
          )
          .get(LITERATURE_VERSION_LINKS_ADDITION.name),
      ).toEqual({ backfill_step: 1, backfill_cursor_json: "null" });
    } finally {
      verify.close();
    }
  });

  it("reclaims version links when intake_items candidates are cleared, shrunk, or deleted without harming other owners", async () => {
    const path = await makeTempCatalog(true);
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const litA = "00000000-0000-4000-8000-000000000201" as LiteratureId;
      const litB = "00000000-0000-4000-8000-000000000202" as LiteratureId;
      const litC = "00000000-0000-4000-8000-000000000203" as LiteratureId;
      seedPaper(db, litA, "Alpha");
      seedPaper(db, litB, "Beta");
      seedPaper(db, litC, "Gamma");
      seedBatch(db, "b-reclaim");
      const at = "2026-12-20T04:00:00.000Z";

      // item-1 writes (litA, litB) 0.85 and (litB, litC) 0.80.
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-reclaim','page',?,?,'created',?)",
      ).run(
        "item-1",
        JSON.stringify([
          { literature_id: litA, similarity: 0.85 },
          { literature_id: litC, similarity: 0.8 },
        ]),
        litB,
        at,
      );
      // item-2 upgrades (litA, litB) to 0.93 and becomes its owner.
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-reclaim','data',?,?,'created',?)",
      ).run(
        "item-2",
        JSON.stringify([{ literature_id: litB, similarity: 0.93 }]),
        litA,
        at,
      );

      // Clearing item-1 reclaims (litB, litC) owned by item-1, but keeps (litA, litB) owned by item-2.
      db.prepare(
        "UPDATE intake_items SET possible_duplicates_json='[]' WHERE item_id='item-1'",
      ).run();
      expect(
        db
          .prepare(
            "SELECT left_id,right_id,similarity,intake_item_id FROM literature_version_links ORDER BY left_id,right_id",
          )
          .all(),
      ).toEqual([
        {
          left_id: litA,
          right_id: litB,
          similarity: 0.93,
          intake_item_id: "item-2",
        },
      ]);

      // Deleting item-2 reclaims (litA, litB).
      db.prepare("DELETE FROM intake_items WHERE item_id='item-2'").run();
      expect(
        db.prepare("SELECT * FROM literature_version_links").all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does not hide a scan pair when its version-link row is hidden by same-Meta filtering", async () => {
    const path = await makeTempCatalog(true);
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const lit1 = "00000000-0000-4000-8000-000000000301" as LiteratureId;
      const lit2 = "00000000-0000-4000-8000-000000000302" as LiteratureId;
      const sharedMeta = seedPaper(db, lit1, "Shared Meta A");
      seedPaper(db, lit2, "Shared Meta B", { metaId: sharedMeta });
      seedBatch(db, "b-same-meta");
      const at = "2026-12-20T05:00:00.000Z";

      // Version link exists between lit1 and lit2, but Segment 1 hides it because both share sharedMeta.
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-same-meta','page',?,?,'created',?)",
      ).run(
        "i-same-meta",
        JSON.stringify([{ literature_id: lit1, similarity: 0.92 }]),
        lit2,
        at,
      );
      expect(
        db.prepare("SELECT count(*) AS n FROM literature_version_links").get(),
      ).toEqual({ n: 1 });

      // Completed scan also reports (lit1, lit2); Segment 2 must still return it because Segment 1 hid the link.
      seedCompletedScan(db, at, [
        {
          pair_id: "scan-same-meta",
          literature_ids: [lit1, lit2],
          similarity: 0.91,
          reasons: ["title-similarity"],
        },
      ]);

      const res = runDuplicateStorage(db, {
        kind: "query",
        cursor: null,
        limit: 50,
      }) as { items: readonly { pair_id: string }[] };
      expect(res.items.map((i) => i.pair_id)).toEqual(["scan-same-meta"]);
    } finally {
      db.close();
    }
  });

  it("paginates version links then scan pairs without duplicates and hides merged pairs", async () => {
    const path = await makeTempCatalog(true);
    const lit1 = "00000000-0000-4000-8000-000000000101" as LiteratureId;
    const lit2 = "00000000-0000-4000-8000-000000000102" as LiteratureId;
    const lit3 = "00000000-0000-4000-8000-000000000103" as LiteratureId;
    const lit4 = "00000000-0000-4000-8000-000000000104" as LiteratureId;
    const at = "2026-12-20T03:00:00.000Z";
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      seedPaper(db, lit1, alike(0));
      seedPaper(db, lit2, alike(2));
      seedPaper(db, lit3, alike(5));
      seedPaper(db, lit4, alike(6));
      seedBatch(db, "b-dup");

      // Insert 2 version-link pairs via intake_items trigger: (lit1, lit2) 0.96, (lit2, lit3) 0.89.
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-dup','page',?,?,'created',?)",
      ).run(
        "i-1",
        JSON.stringify([{ literature_id: lit1, similarity: 0.96 }]),
        lit2,
        at,
      );
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-dup','data',?,?,'created',?)",
      ).run(
        "i-2",
        JSON.stringify([{ literature_id: lit2, similarity: 0.89 }]),
        lit3,
        at,
      );

      // Seed a completed duplicate scan containing overlapping (lit1, lit2) + distinct (lit3, lit4).
      seedCompletedScan(db, at, [
        {
          pair_id: "scan-overlap",
          literature_ids: [lit1, lit2],
          similarity: 0.95,
          reasons: ["title-similarity"],
        },
        {
          pair_id: "scan-only",
          literature_ids: [lit3, lit4],
          similarity: 0.99,
          reasons: ["title-similarity"],
        },
      ]);

      // Paginate 1 pair per page across Segment 1 -> Segment 2 boundary.
      const seenPairIds: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const res = runDuplicateStorage(db, {
          kind: "query",
          cursor,
          limit: 1,
        }) as {
          items: readonly { pair_id: string }[];
          next_cursor: string | null;
        };
        for (const item of res.items) seenPairIds.push(item.pair_id);
        cursor = res.next_cursor;
        if (cursor === null) break;
      }
      expect(seenPairIds).toEqual([
        formatVersionLinkPairId(lit1, lit2),
        formatVersionLinkPairId(lit2, lit3),
        "scan-only",
      ]);

      // PK lookup finds the intake pair directly.
      const pairId = formatVersionLinkPairId(lit1, lit2);
      expect(findVersionLinkPair(db, pairId)).toMatchObject({
        pair_id: pairId,
        literature_ids: [lit1, lit2],
        similarity: 0.96,
      });
    } finally {
      db.close();
    }

    // Merging (lit1, lit2) via SqliteWorker moves lit2 to library_trash and hides the pair from both list and detail.
    const admission = new CatalogWriteAdmission(path, { waitMs: 5_000 });
    const worker = new SqliteWorker(path, admission);
    try {
      const beforeDetail = (await worker.literatureDetailSnapshot(lit1)) as {
        readonly detail: {
          readonly possible_duplicates?: readonly {
            readonly literature_id: string;
          }[];
        };
      } | null;
      expect(
        beforeDetail?.detail.possible_duplicates?.map((d) => d.literature_id),
      ).toEqual([lit2]);

      const pairId = formatVersionLinkPairId(lit1, lit2);
      await worker.duplicates({
        kind: "merge-commit",
        pair_id: pairId,
        keep: lit1,
        actor: "test",
        at,
        metadata_update: null,
        observations: [],
      });

      const afterMerge = (await worker.duplicates({
        kind: "query",
        cursor: null,
        limit: 50,
      })) as { items: readonly { pair_id: string }[] };
      expect(afterMerge.items.map((i) => i.pair_id)).toEqual(["scan-only"]);
      const afterDetail = (await worker.literatureDetailSnapshot(lit1)) as {
        readonly detail: { readonly possible_duplicates?: readonly unknown[] };
      } | null;
      expect(afterDetail?.detail.possible_duplicates).toEqual([]);
    } finally {
      await worker.close();
      await admission.close();
    }
  });

  it("judges a stored pair by the records of now: a corrected title, author or year takes it off the list", async () => {
    const path = await makeTempCatalog(true);
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const id = (n: number) =>
        `00000000-0000-4000-8000-0000000004${String(n).padStart(2, "0")}` as LiteratureId;
      // Two PDFs whose own title field said “标题”, as their maker left it.
      const metaOne = seedPaper(db, id(1), "标题");
      seedPaper(db, id(2), "标题");
      const same = "Layered oxide cathodes for sodium storage";
      for (const n of [3, 4, 5, 6])
        seedPaper(db, id(n), same, { author: "Ada Lovelace", year: 2024 });
      seedBatch(db, "b-now");
      const at = "2026-12-20T06:00:00.000Z";
      db.prepare(
        "INSERT INTO intake_items(item_id,batch_id,origin,possible_duplicates_json,literature_id,disposition,created_at) VALUES(?,'b-now','file',?,?,'created',?)",
      ).run(
        "i-now",
        JSON.stringify([{ literature_id: id(1), similarity: 1 }]),
        id(2),
        at,
      );
      seedCompletedScan(
        db,
        at,
        [
          [3, 4],
          [3, 5],
          [3, 6],
          [5, 6],
        ].map(([a, b]) => ({
          pair_id: `scan-${a}-${b}`,
          literature_ids: [id(a!), id(b!)] as const,
          similarity: 1,
          reasons: ["title-similarity", "first-author", "year"],
        })),
      );
      const listed = () =>
        (
          runDuplicateStorage(db, {
            kind: "query",
            cursor: null,
            limit: 50,
          }) as {
            items: readonly {
              pair_id: string;
              similarity: number;
              reasons: readonly string[];
            }[];
          }
        ).items.map((i) => [i.pair_id, i.similarity, i.reasons.join()]);
      const all = "title-similarity,first-author,year";
      expect(listed()).toEqual([
        [formatVersionLinkPairId(id(1), id(2)), 1, "title-similarity"],
        ["scan-3-4", 1, all],
        ["scan-3-5", 1, all],
        ["scan-3-6", 1, all],
        ["scan-5-6", 1, all],
      ]);
      const set = (n: number, sql: string) =>
        db
          .prepare(
            `UPDATE literature_metadata SET ${sql} WHERE literature_id=?`,
          )
          .run(id(n));
      set(1, "title='基于人工智能的描述符预测合金催化材料形成能'");
      set(2, "title='Novel Neural Network for Pseudoconvex Optimization'");
      // Still alike, no longer the same: the number follows the titles.
      set(4, `title='${same}s',publication_year=NULL`);
      set(5, "publication_year=2020");
      db.prepare(
        "UPDATE literature_metadata_authors SET display_name='Grace Hopper' WHERE literature_id=?",
      ).run(id(6));
      expect(listed()).toEqual([
        ["scan-3-4", 1 - 1 / 42, "title-similarity,first-author"],
      ]);
      expect(
        readLiteraturePossibleDuplicates(
          db,
          id(1),
          metaOne,
          visibleLiteratureSql,
        ),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("proves index usage via EXPLAIN QUERY PLAN for detail queries and duplicates page 1/next", async () => {
    const path = await makeTempCatalog(true);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const planText = (sql: string, ...params: (string | number)[]) =>
        (
          db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
            detail: string;
          }[]
        )
          .map((r) => String(r.detail))
          .join(" | ");

      const fwd = planText(
        VERSION_LINKS_DETAIL_FORWARD_SQL,
        "00000000-0000-4000-8000-000000000001",
      );
      expect(fwd).toContain(
        "SEARCH literature_version_links USING PRIMARY KEY",
      );
      expect(fwd).not.toContain("intake_items");

      const rev = planText(
        VERSION_LINKS_DETAIL_REVERSE_SQL,
        "00000000-0000-4000-8000-000000000002",
      );
      expect(rev).toContain(
        "SEARCH literature_version_links USING COVERING INDEX literature_version_links_right",
      );
      expect(rev).not.toContain("intake_items");

      const page1 = planText(VERSION_LINKS_PAGE_FIRST_SQL, 50);
      expect(page1).toContain(
        "USING COVERING INDEX literature_version_links_order",
      );
      expect(page1).not.toContain("TEMP B-TREE");
      expect(page1).not.toContain("intake_items");

      const page2 = planText(
        VERSION_LINKS_PAGE_NEXT_SQL,
        0.95,
        0.95,
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
        50,
      );
      expect(page2).toContain(
        "SEARCH literature_version_links USING COVERING INDEX literature_version_links_order",
      );
      expect(page2).not.toContain("TEMP B-TREE");

      const byPk = planText(
        VERSION_LINKS_BY_PK_SQL,
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
      );
      expect(byPk).toContain(
        "SEARCH literature_version_links USING PRIMARY KEY",
      );
    } finally {
      db.close();
    }
  });

  it("documents 2-D4 capture semantics in importInterface without stale similarity match wording", () => {
    const text = importInterface(["records"]).semantics.join("\n");
    expect(text).not.toContain("identity or similarity");
    expect(text).toContain("matched_by (identity or null)");
    expect(text).toContain("literature_version_links");
  });
});
