import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PROCESSOR_METHOD_REVISION,
  parseKnowledgeContextBundle,
  parseKnowledgeContextRequest,
} from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { exportProcessorResult } from "../src/analysis/processor-export.js";
import { KnowledgeContextService } from "../src/retrieval/knowledge-query.js";
import {
  deriveProcessorTextLevel,
  extractStructuredFields,
} from "../src/storage/processor-context-projection.js";
import {
  clearNonLiveProjectionDirty,
  hasProjectionReconcile,
  readShortProjectionStatus,
  verifyFullProjections,
} from "../src/storage/sqlite/processor-projection-dirty.js";
import { PROCESSOR_PROJECTION_DIRTY_ADDITION } from "../src/storage/sqlite/schema.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import { SqliteProcessorStorage } from "../src/storage/processor-results.js";
import { archiveFixture } from "./archive-fixture.js";

const req = (
  query: string,
  literatureId: string | null = null,
  maxItems = 20,
  continuation: string | null = null,
) =>
  parseKnowledgeContextRequest({
    schema_version: 4,
    query,
    scope: literatureId
      ? { kind: "literatures", literature_ids: [literatureId] }
      : { kind: "library" },
    kinds: ["knowledge"],
    versions: { kind: "default" },
    budget: { max_items: maxItems, max_bytes: 32768, token_limit: null },
    continuation,
  });

describe("knowledge context freshness, structured fields, and short-read projection watermark", () => {
  it("carries freshness/text_level/coverage/structured fields, sorts current before stale, and separates missing/corrupt/stale/empty", async () => {
    const e = await archiveFixture();
    const store = new SqliteProcessorStorage(
      e.app.database,
      e.app.files,
      e.app.documentRead,
    );
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      e.setModel((input) => ({
        records: [
          {
            values: { method: "XRD spectroscopy", missing: null },
            evidence: {
              method: [input.segments![0]!.segment_id],
              missing: [],
            },
            missing: { method: null, missing: "not reported" },
          },
        ],
      }));
      const runExtract = async (key: string, meaning: string) => {
        const job = await e.app.processors!.submit({
          schema_version: 1,
          idempotency_key: key,
          name: key,
          processor: { id: "records", version: "2" },
          spec: {
            record_meaning: meaning,
            fields: [
              { name: "method", description: "Characterization method" },
              { name: "missing", description: "Optional omitted field" },
            ],
          },
          inputs: [{ kind: "literature", literature_id: e.id }],
        });
        await e.app.processingTasks!.run(job.job_id);
        const task = await e.app.processingTasks!.read(job.job_id);
        expect(task.failures).toEqual([]);
        const list = await store.list(50, "");
        return list.items.map((row) => String(row.result_id));
      };
      const ids1 = await runExtract("extract-1", "Extract method A");
      const ids2 = await runExtract("extract-2", "Extract method B");
      const ids3 = await runExtract("extract-3", "Extract method C");
      const allIds = [...new Set([...ids1, ...ids2, ...ids3])].sort();
      expect(allIds).toHaveLength(3);
      // Mark the lexicographically smallest result_id as stale so sorting by freshness
      // MUST move it after the two current results (not rely on ID order).
      const [staleId, currentIdA, currentIdB] = allIds as [
        string,
        string,
        string,
      ];
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
      try {
        db.prepare(
          "UPDATE processor_result_freshness SET state='stale' WHERE result_id=?",
        ).run(staleId);
        db.prepare(
          "INSERT OR REPLACE INTO processor_result_freshness_reasons(result_id,reason_key,event_sequence,literature_id,asset_id,kind,old_json,new_json,expected_version) VALUES(?,'test:stale',NULL,?,NULL,'content-version-changed',NULL,NULL,'old')",
        ).run(staleId, e.id);
      } finally {
        db.close();
      }

      const service = new KnowledgeContextService(null, store);
      // 1) All 3 hits: current results MUST sort before stale; structured fields preserve null; no JSON.stringify or r0.
      const full = await service.search(req("spectroscopy", e.id, 10));
      expect(full.schema_version).toBe(4);
      expect(full.score_rule).toBe("sources-then-current-results-v1");
      expect(full.coverage).toBe("complete");
      expect(full.gaps).toEqual([]);
      expect(full.items).toHaveLength(3);
      expect(
        parseKnowledgeContextBundle(full, req("spectroscopy", e.id, 10)),
      ).toEqual(full);
      const resultItems = full.items.map((item) => {
        if (item.kind !== "generated-result")
          throw new Error("expected generated-result");
        return item;
      });
      expect(resultItems.map((i) => i.reference.result_id)).toEqual([
        currentIdA,
        currentIdB,
        staleId,
      ]);
      expect(resultItems.map((i) => i.freshness)).toEqual([
        "current",
        "current",
        "stale",
      ]);
      expect(resultItems[0]!.freshness_reasons).toEqual([]);
      expect(resultItems[2]!.freshness_reasons).toEqual([
        "content-version-changed",
      ]);
      for (const hit of resultItems) {
        expect(hit.text_level).toBe("proofread");
        expect(hit.result_coverage).toEqual({
          status: "complete",
          scope: "literature",
          covered_inputs: 1,
          total_inputs: 1,
        });
        expect(hit.reference.record_id).toBe("r0");
        expect(hit.text).not.toContain('{"');
        expect(hit.text).not.toContain("r0");
        expect(hit.text).toContain("method: XRD spectroscopy");
        expect(hit.text).toContain("缺（not reported）");
        expect(hit.fields).toEqual([
          {
            key: "method",
            label: null,
            value: "XRD spectroscopy",
            missing_reason: null,
          },
          {
            key: "missing",
            label: null,
            value: null,
            missing_reason: "not reported",
          },
        ]);
      }

      // 2) Pagination keeps current-before-stale across continuation pages.
      const p1 = await service.search(req("spectroscopy", e.id, 1));
      const p2 = await service.search(
        req("spectroscopy", e.id, 1, p1.continuation),
      );
      const p3 = await service.search(
        req("spectroscopy", e.id, 1, p2.continuation),
      );
      expect(
        [p1.items[0]!, p2.items[0]!, p3.items[0]!].map((i) =>
          i.kind === "generated-result" ? i.reference.result_id : "",
        ),
      ).toEqual([currentIdA, currentIdB, staleId]);
      const p4 = await service.search(
        req("spectroscopy", e.id, 1, p3.continuation),
      );
      expect(p4.items).toEqual([]);
      expect(p4.continuation).toBeNull();

      // 3) Detail read (byId), export, and search share the exact same projection fields.
      const detail = (await store.byId(staleId))!;
      expect(detail.text_level).toBe("proofread");
      expect(detail.result_coverage).toEqual(resultItems[2]!.result_coverage);
      const mdExport = await exportProcessorResult(store, detail, "markdown");
      expect(mdExport.metadata).toMatchObject({
        freshness: "stale",
        freshness_reasons: ["content-version-changed"],
        text_level: "proofread",
        result_coverage: resultItems[2]!.result_coverage,
      });
      expect(mdExport.content).not.toContain('{"method"');
      expect(mdExport.content).toContain("method: XRD spectroscopy");

      // 4) Distinct empty (no hits), corrupt (tampered artifact), and missing (deleted artifact).
      const empty = await service.search(req("nonexistenttokenxyz", e.id, 10));
      expect(empty.items).toEqual([]);
      expect(empty.coverage).toBe("complete");
      expect(empty.gaps).toEqual([]);

      const rowA = await e.app.database.processor<{
        content_reference: string;
      }>("get", currentIdA);
      const rowB = await e.app.database.processor<{
        content_reference: string;
      }>("get", currentIdB);
      const pathA = join(e.app.files.root, rowA.content_reference);
      const pathB = join(e.app.files.root, rowB.content_reference);
      await writeFile(pathA, "corrupted-bytes");
      await rm(pathB);
      const mixedProblems = await service.search(req("spectroscopy", e.id, 10));
      expect(mixedProblems.coverage).toBe("partial");
      expect(mixedProblems.items).toHaveLength(1);
      expect(mixedProblems.items[0]!.kind).toBe("generated-result");
      if (mixedProblems.items[0]!.kind === "generated-result") {
        expect(mixedProblems.items[0]!.reference.result_id).toBe(staleId);
        expect(mixedProblems.items[0]!.freshness).toBe("stale");
      }
      expect(mixedProblems.gaps).toContainEqual({
        code: "result-source-corrupt",
        literature_id: null,
      });
      expect(mixedProblems.gaps).toContainEqual({
        code: "result-source-missing",
        literature_id: null,
      });
      await service.close();
    } finally {
      await store.close();
      await e.close();
    }
  }, 30000);

  it("derives draft/proofread/mixed/null text levels and formats numeric objects and nested structured fields cleanly", () => {
    expect(deriveProcessorTextLevel([])).toBeNull();
    expect(deriveProcessorTextLevel(["draft"])).toBe("draft");
    expect(deriveProcessorTextLevel(["proofread"])).toBe("proofread");
    expect(deriveProcessorTextLevel(["draft", "proofread"])).toBe("mixed");
    expect(deriveProcessorTextLevel(["mixed"])).toBe("mixed");

    const extracted = extractStructuredFields(
      {
        method: "SEM",
        temperature: { value: 400, raw: "400", unit: "K" },
        pressure: { value: 5, raw: "5", unit: null },
        melting: { value: 300, raw: "300 °C", unit: "°C" },
        empty: null,
      },
      null,
      { empty: "not specified" },
    );
    expect(extracted.fields).toHaveLength(5);
    expect(extracted.fields[4]!.value).toBeNull();
    expect(extracted.fields[4]!.missing_reason).toBe("not specified");
    expect(extracted.text).not.toContain('{"');
    expect(extracted.text).not.toContain("raw:");
    expect(extracted.text).not.toContain("unit:");
    expect(extracted.text).toContain("temperature: 400 K");
    expect(extracted.text).toContain("pressure: 5");
    expect(extracted.text).toContain("melting: 300 °C");
    expect(extracted.text).toContain("empty: 缺（not specified）");
  });

  it("maintains dirty markers via triggers for old writers, rejects unmigrated catalogs, reconciles in background without false gaps, and supports concurrent writable opens", async () => {
    const e = await archiveFixture();
    let store: SqliteProcessorStorage | null = new SqliteProcessorStorage(
      e.app.database,
      e.app.files,
      e.app.documentRead,
    );
    const catalogPath = join(e.home, "catalog.sqlite");
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      e.setModel((input) => ({
        answer: "dirtycheck",
        source_ids: [input.segments![0]!.segment_id],
        reason: null,
      }));
      const job = await e.app.processors!.submit({
        schema_version: 1,
        idempotency_key: "dirty-table-1",
        name: "dirty-table-1",
        processor: { id: "labels", version: "2" },
        spec: { question: "What is dirtycheck?", answer_type: "string" },
        inputs: [{ kind: "literature", literature_id: e.id }],
      });
      await e.app.processingTasks!.run(job.job_id);
      const list = await store.list(10, "");
      const resultId = String(list.items[0]!.result_id);

      // 1) Old-writer trigger test: direct SQL INSERT into processor_results without application code
      // inserts into processor_projection_dirty; INSERT/UPDATE on processor_projection_state clears it.
      const db = new DatabaseSync(catalogPath);
      try {
        expect(readShortProjectionStatus(db)).toEqual({
          stale: 0,
          collections: 0,
          unverified: false,
        });
        const template = db
          .prepare(
            "SELECT content_reference,content_sha256,content_size,content_media_type,created_at FROM processor_results WHERE result_id=?",
          )
          .get(resultId) as {
          content_reference: string;
          content_sha256: string;
          content_size: number;
          content_media_type: string;
          created_at: string;
        };
        const oldWriterId = "20000000-0000-4000-8000-000000000001";
        db.prepare(
          "INSERT INTO processor_results(result_id,comparison_sha256,processor_id,processor_version,complete,producer,content_reference,content_sha256,content_size,content_media_type,created_at) VALUES(?,?,?,?,1,'internal',?,?,?,?,?)",
        ).run(
          oldWriterId,
          "b".repeat(64),
          "labels",
          "2",
          template.content_reference,
          template.content_sha256,
          template.content_size,
          template.content_media_type,
          template.created_at,
        );
        expect(
          db
            .prepare(
              "SELECT result_id,kind FROM processor_projection_dirty WHERE result_id=?",
            )
            .get(oldWriterId),
        ).toEqual({ result_id: oldWriterId, kind: "result" });
        expect(readShortProjectionStatus(db)).toEqual({
          stale: 1,
          collections: 0,
          unverified: false,
        });

        // Full-rebuild cleanup deletes only non-live sentinels and orphan dirty rows;
        // live result dirty rows remain until cleared by projection triggers.
        db.exec(
          "INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES('__reconcile__','reconcile'),('__verify__','result'),('99999999-0000-4000-8000-000000000001','result')",
        );
        clearNonLiveProjectionDirty(db);
        expect(
          db
            .prepare(
              "SELECT result_id FROM processor_projection_dirty ORDER BY result_id",
            )
            .all(),
        ).toEqual([{ result_id: oldWriterId }]);

        // Projection INSERT trigger clears dirty row; collection triggers mirror the same rule.
        db.prepare(
          "INSERT INTO processor_projection_state(result_id,content_sha256,record_count) VALUES(?,?,0)",
        ).run(oldWriterId, template.content_sha256);
        const colId = "30000000-0000-4000-8000-000000000001";
        db.prepare(
          "INSERT INTO processor_collections(collection_id,run_id,name,processor_id,spec_json,content_reference,content_sha256,content_size,content_media_type,created_at) VALUES(?,'run-1','col','labels','{}',?,?,?,?,?)",
        ).run(
          colId,
          template.content_reference,
          template.content_sha256,
          template.content_size,
          template.content_media_type,
          template.created_at,
        );
        expect(
          db
            .prepare(
              "SELECT result_id,kind FROM processor_projection_dirty WHERE result_id=?",
            )
            .get(colId),
        ).toEqual({ result_id: colId, kind: "collection" });
        db.prepare(
          "INSERT INTO processor_collection_projection_state(collection_id) VALUES(?)",
        ).run(colId);
        expect(
          db.prepare("SELECT result_id FROM processor_projection_dirty").all(),
        ).toEqual([]);
        db.prepare(
          "DELETE FROM processor_collections WHERE collection_id=?",
        ).run(colId);
        db.prepare("DELETE FROM processor_results WHERE result_id=?").run(
          oldWriterId,
        );
        expect(readShortProjectionStatus(db)).toEqual({
          stale: 0,
          collections: 0,
          unverified: false,
        });
      } finally {
        db.close();
      }

      // 2) Conservative fallback when table is missing or DB handle fails: never reports complete.
      const dbMissing = new DatabaseSync(catalogPath);
      try {
        dbMissing.exec("DROP TABLE processor_projection_dirty");
        expect(readShortProjectionStatus(dbMissing)).toEqual({
          stale: 1,
          collections: 1,
          unverified: false,
        });
      } finally {
        dbMissing.close();
      }
      const svcMissing = new KnowledgeContextService(null, store);
      try {
        const conservative = await svcMissing.search(
          req("dirtycheck", e.id, 10),
        );
        expect(conservative.coverage).not.toBe("complete");
        expect(conservative.gaps).toContainEqual({
          code: "result-index-stale",
          literature_id: null,
        });
      } finally {
        await svcMissing.close();
      }
      const closedDb = new DatabaseSync(":memory:");
      closedDb.close();
      expect(readShortProjectionStatus(closedDb)).toEqual({
        stale: 1,
        collections: 1,
        unverified: false,
      });

      // 3) Old catalog missing processor-projection-dirty is refused on open;
      // after schema-apply it opens with __reconcile__, search works without false gaps,
      // and idle background reconciliation clears __reconcile__.
      await store.close();
      store = null;
      await e.app.close();
      const oldDb = new DatabaseSync(catalogPath);
      try {
        for (const row of oldDb
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'processor_projection_dirty_*'",
          )
          .all() as { name: string }[])
          oldDb.exec(`DROP TRIGGER ${row.name}`);
        oldDb.exec(
          "DROP TABLE IF EXISTS processor_collection_projection_state",
        );
        oldDb.exec("DROP TABLE IF EXISTS processor_projection_dirty");
        oldDb.exec(
          "DELETE FROM catalog_schema_additions WHERE name='processor-projection-dirty'",
        );
      } finally {
        oldDb.close();
      }
      const rejectedWorker = new SqliteWorker(catalogPath);
      await expect(rejectedWorker.schema()).rejects.toMatchObject({
        code: "catalog-addition-required",
        addition: PROCESSOR_PROJECTION_DIRTY_ADDITION.name,
      });
      await rejectedWorker.close();

      const applied = await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          PROCESSOR_PROJECTION_DIRTY_ADDITION.name,
        ],
        { home: e.home, stdout: () => {}, stderr: () => {} },
      );
      expect(applied.code).toBe(0);

      // Verify sentinel exists and short-read stays O(1) with unverified=true (not stale) before background clears it.
      const upgradedDb = new DatabaseSync(catalogPath);
      try {
        expect(hasProjectionReconcile(upgradedDb)).toBe(true);
        expect(readShortProjectionStatus(upgradedDb)).toEqual({
          stale: 0,
          collections: 0,
          unverified: true,
        });
      } finally {
        upgradedDb.close();
      }

      // Open with background reconciliation disabled first: hits return normally with result-index-unverified (not complete, not stale).
      const appNoBg = await createApplication(e.home, {
        autoStartIndexRefresh: false,
        indexRefreshIntervalMs: null,
      });
      const queryApp = await createQueryApplication(e.home);
      try {
        const res = await queryApp.knowledgeContext!.search(
          req("dirtycheck", e.id, 10),
        );
        expect(res.coverage).toBe("partial");
        expect(res.gaps).toEqual([
          { code: "result-index-unverified", literature_id: null },
        ]);
        expect(res.items).toHaveLength(1);
        const check1 = new DatabaseSync(catalogPath, { readOnly: true });
        try {
          expect(hasProjectionReconcile(check1)).toBe(true);
        } finally {
          check1.close();
        }
      } finally {
        await queryApp.close();
        await appNoBg.close();
      }

      // Open normally: idle background reconciliation clears __reconcile__ automatically.
      const appBg = await createApplication(e.home, {
        indexRefreshIntervalMs: null,
      });
      try {
        await vi.waitFor(() => {
          const check2 = new DatabaseSync(catalogPath, { readOnly: true });
          try {
            expect(hasProjectionReconcile(check2)).toBe(false);
          } finally {
            check2.close();
          }
        });
      } finally {
        await appBg.close();
      }
      const cliVerify = await runCli(["maintenance", "verify-projections"], {
        home: e.home,
        stdout: () => {},
        stderr: () => {},
      });
      expect(cliVerify.code).toBe(0);
      expect(cliVerify.value).toEqual({
        schema_version: 1,
        status: "verified",
        stale_results: 0,
        stale_collections: 0,
        reconcile_cleared: false,
      });

      // 3b) Background verification finding a mismatch clears __reconcile__, writes __verify__,
      // short-read switches to stale, and full rebuild restores clean status.
      const mismatchDb = new DatabaseSync(catalogPath);
      try {
        mismatchDb
          .prepare(
            "DELETE FROM processor_result_fts WHERE result_id=? AND record_id=''",
          )
          .run(resultId);
        mismatchDb.exec(
          "INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES('__reconcile__','reconcile')",
        );
        expect(verifyFullProjections(mismatchDb)).toEqual({
          stale: 1,
          collections: 0,
        });
      } finally {
        mismatchDb.close();
      }
      const appMismatch = await createApplication(e.home, {
        indexRefreshIntervalMs: null,
      });
      const queryMismatch = await createQueryApplication(e.home);
      try {
        await vi.waitFor(() => {
          const check3 = new DatabaseSync(catalogPath, { readOnly: true });
          try {
            expect(hasProjectionReconcile(check3)).toBe(false);
            expect(readShortProjectionStatus(check3)).toEqual({
              stale: 1,
              collections: 0,
              unverified: false,
            });
            expect(
              check3
                .prepare(
                  "SELECT result_id,kind FROM processor_projection_dirty WHERE result_id='__verify__'",
                )
                .get(),
            ).toEqual({ result_id: "__verify__", kind: "result" });
          } finally {
            check3.close();
          }
        });
        const staleRes = await queryMismatch.knowledgeContext!.search(
          req("dirtycheck", e.id, 10),
        );
        expect(staleRes.coverage).toBe("partial");
        expect(staleRes.gaps).toContainEqual({
          code: "result-index-stale",
          literature_id: null,
        });
        await appMismatch.processors!.rebuild();
        const check4 = new DatabaseSync(catalogPath, { readOnly: true });
        try {
          expect(readShortProjectionStatus(check4)).toEqual({
            stale: 0,
            collections: 0,
            unverified: false,
          });
        } finally {
          check4.close();
        }
        const cleanRes = await queryMismatch.knowledgeContext!.search(
          req("dirtycheck", e.id, 10),
        );
        expect(cleanRes.coverage).toBe("complete");
        expect(cleanRes.gaps).toEqual([]);
        expect(cleanRes.items).toHaveLength(1);
      } finally {
        await queryMismatch.close();
        await appMismatch.close();
      }

      // 4) Two concurrent writable opens succeed cleanly without false schema failures.
      const w1 = new SqliteWorker(catalogPath);
      const w2 = new SqliteWorker(catalogPath);
      try {
        const [s1, s2] = await Promise.all([w1.schema(), w2.schema()]);
        expect(s1?.schema_version).toBe(19);
        expect(s2?.schema_version).toBe(19);
      } finally {
        await Promise.all([w1.close(), w2.close()]);
      }
    } finally {
      await store?.close();
      await e.close();
    }
  }, 30000);

  it("checks projection watermark in O(1) once per search across 2,000 results with no FTS/result full scans on short read", async () => {
    const e = await archiveFixture();
    const store = new SqliteProcessorStorage(
      e.app.database,
      e.app.files,
      e.app.documentRead,
    );
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      e.setModel((input) => ({
        answer: "targetneedle",
        source_ids: [input.segments![0]!.segment_id],
        reason: null,
      }));
      const create = async (key: string) => {
        const job = await e.app.processors!.submit({
          schema_version: 1,
          idempotency_key: key,
          name: key,
          processor: { id: "labels", version: "2" },
          spec: { question: `Needle ${key}?`, answer_type: "string" },
          inputs: [{ kind: "literature", literature_id: e.id }],
        });
        await e.app.processingTasks!.run(job.job_id);
        expect(
          (await e.app.processingTasks!.read(job.job_id)).failures,
        ).toEqual([]);
      };
      await create("hit-1");
      await create("hit-2");
      await create("hit-3");

      // Populate 2,000 synthetic projected processor_results directly in catalog SQLite
      // (reusing the verified artifact object) to test scale invariants deterministically.
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
      try {
        const template = db
          .prepare(
            "SELECT content_reference,content_sha256,content_size,content_media_type,created_at FROM processor_results LIMIT 1",
          )
          .get() as {
          content_reference: string;
          content_sha256: string;
          content_size: number;
          content_media_type: string;
          created_at: string;
        };
        const insertResult = db.prepare(
          "INSERT INTO processor_results(result_id,comparison_sha256,processor_id,processor_version,complete,producer,content_reference,content_sha256,content_size,content_media_type,created_at) VALUES(?,?,?,?,1,'internal',?,?,?,?,?)",
        );
        const insertFresh = db.prepare(
          "INSERT INTO processor_result_freshness(result_id,state) VALUES(?,'current')",
        );
        const insertSummary = db.prepare(
          "INSERT INTO processor_result_summaries(result_id,usage_json,outcomes_json,method_revision) VALUES(?,NULL,'{}',?)",
        );
        const insertProjState = db.prepare(
          "INSERT INTO processor_projection_state(result_id,content_sha256,record_count) VALUES(?,?,1)",
        );
        const insertProjRec = db.prepare(
          "INSERT INTO processor_record_projection(result_id,record_id,ordinal,payload_json) VALUES(?,'answer',0,?)",
        );
        const insertFts = db.prepare(
          "INSERT INTO processor_result_fts(result_id,record_id,body) VALUES(?,?,?)",
        );
        db.exec("BEGIN IMMEDIATE");
        for (let i = 0; i < 2000; i++) {
          const id = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
          const cmp = String(i).padStart(64, "a");
          insertResult.run(
            id,
            cmp,
            "labels",
            "2",
            template.content_reference,
            template.content_sha256,
            template.content_size,
            template.content_media_type,
            template.created_at,
          );
          insertFresh.run(id);
          insertSummary.run(id, PROCESSOR_METHOD_REVISION);
          insertProjState.run(id, template.content_sha256);
          insertProjRec.run(id, `{"answer":"filler${i}"}`);
          insertFts.run(id, "answer", `{"answer":"filler${i}"}`);
          insertFts.run(id, "", `labels filler${i}`);
        }
        db.exec("COMMIT");
        db.exec(
          "INSERT OR REPLACE INTO processor_projection_dirty(result_id,kind) VALUES('__reconcile__','reconcile')",
        );

        // Verify query plans for short-read index-status and per-result projection do NOT full-scan
        // processor_results or processor_result_fts, even while __reconcile__ is present.
        const shortStatusPlan = db
          .prepare(
            `EXPLAIN QUERY PLAN SELECT
              EXISTS(SELECT 1 FROM processor_projection_dirty WHERE kind='result') AS dirty_results,
              EXISTS(SELECT 1 FROM processor_projection_dirty WHERE result_id='__reconcile__' AND kind='reconcile') AS has_reconcile,
              CASE
                WHEN NOT EXISTS(SELECT 1 FROM processor_results) THEN 0
                WHEN NOT EXISTS(SELECT 1 FROM processor_projection_state) THEN 1
                WHEN NOT EXISTS(SELECT 1 FROM processor_result_fts) THEN 1
                WHEN NOT EXISTS(
                  SELECT 1 FROM processor_projection_state s
                  WHERE s.result_id=(SELECT r.result_id FROM processor_results r ORDER BY r.rowid DESC LIMIT 1)
                ) THEN 1
                ELSE 0
              END AS result_probe_stale`,
          )
          .all()
          .map((row) => String((row as { detail?: unknown }).detail ?? ""));
        expect(
          shortStatusPlan.some((d) =>
            /SCAN processor_results\b(?! USING (?:INTEGER PRIMARY KEY|COVERING INDEX))/u.test(
              d,
            ),
          ),
        ).toBe(false);
        expect(readShortProjectionStatus(db)).toEqual({
          stale: 0,
          collections: 0,
          unverified: true,
        });

        // Verify grouped full-verification plan has NO correlated scalar subquery over FTS5.
        const verifyPlan = db
          .prepare(
            `EXPLAIN QUERY PLAN WITH
              rec_counts AS (SELECT result_id, count(*) AS cnt FROM processor_record_projection GROUP BY result_id),
              fts_counts AS (SELECT result_id, count(*) AS cnt FROM processor_result_fts GROUP BY result_id),
              col_fts_counts AS (SELECT collection_id, count(*) AS cnt FROM processor_collection_fts GROUP BY collection_id)
            SELECT
              (SELECT count(*) FROM processor_results r
               LEFT JOIN processor_projection_state s ON s.result_id=r.result_id
               LEFT JOIN rec_counts p ON p.result_id=r.result_id
               LEFT JOIN fts_counts f ON f.result_id=r.result_id
               WHERE s.result_id IS NULL OR s.content_sha256<>r.content_sha256
                  OR s.record_count<>COALESCE(p.cnt,0) OR s.record_count+1<>COALESCE(f.cnt,0)) AS stale,
              (SELECT count(*) FROM processor_collections c
               LEFT JOIN col_fts_counts cf ON cf.collection_id=c.collection_id
               WHERE COALESCE(cf.cnt,0)<>1) AS collections`,
          )
          .all()
          .map((row) => String((row as { detail?: unknown }).detail ?? ""));
        expect(
          verifyPlan.some((d) => /CORRELATED SCALAR SUBQUERY/u.test(d)),
        ).toBe(false);

        const singleProjPlan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT s.result_id,s.content_sha256,s.record_count,(SELECT count(*) FROM processor_record_projection r WHERE r.result_id=s.result_id) AS actual_count,EXISTS(SELECT 1 FROM processor_result_fts) AS has_fts FROM processor_projection_state s WHERE s.result_id=?",
          )
          .all("10000000-0000-4000-8000-000000000000")
          .map((row) => String((row as { detail?: unknown }).detail ?? ""));
        expect(
          singleProjPlan.some((d) =>
            /SCAN processor_record_projection\b/u.test(d),
          ),
        ).toBe(false);
        expect(verifyFullProjections(db)).toEqual({ stale: 0, collections: 0 });
      } finally {
        db.close();
      }

      // Spy on database.processor calls across a multi-hit knowledge search over 2,003 results
      // while __reconcile__ is present: short read MUST NOT trigger verify-projections.
      const calls: string[] = [];
      const spy = vi
        .spyOn(e.app.database, "processor")
        .mockImplementation(function (this: unknown, action, ...rest) {
          calls.push(action);
          return Object.getPrototypeOf(e.app.database).processor.call(
            this,
            action,
            ...rest,
          );
        });
      const service = new KnowledgeContextService(null, store);
      try {
        const result = await service.search(req("targetneedle", e.id, 10));
        expect(result.items).toHaveLength(3);
        expect(result.coverage).toBe("partial");
        expect(result.gaps).toEqual([
          { code: "result-index-unverified", literature_id: null },
        ]);
        // Short-read index-status MUST run at most ONCE per search (not once per candidate!),
        // maintenance full verification MUST NOT run at all during search (even with __reconcile__),
        // and freshness is read in the same snapshot as context-search (0 extra freshness IPCs).
        expect(calls.filter((a) => a === "index-status")).toHaveLength(1);
        expect(calls.filter((a) => a === "verify-projections")).toHaveLength(0);
        expect(calls.filter((a) => a === "freshness")).toHaveLength(0);
        // Per-candidate projection check runs once per hit (3), independent of the 2,000 filler results.
        expect(calls.filter((a) => a === "projection")).toHaveLength(3);
      } finally {
        spy.mockRestore();
        await service.close();
      }

      // Grouped full verification detects a single missing FTS row on one of 2,000+ results.
      const db2 = new DatabaseSync(join(e.home, "catalog.sqlite"));
      try {
        clearNonLiveProjectionDirty(db2);
        db2
          .prepare(
            "DELETE FROM processor_result_fts WHERE result_id=? AND record_id=''",
          )
          .run("10000000-0000-4000-8000-000000000500");
      } finally {
        db2.close();
      }
      expect(await store.verifyProjections()).toEqual({
        stale: 1,
        collections: 0,
      });

      // External deletion of FTS projection is caught in O(1) by short-read index-status.
      const db3 = new DatabaseSync(join(e.home, "catalog.sqlite"));
      try {
        db3.exec("DELETE FROM processor_result_fts;");
      } finally {
        db3.close();
      }
      await expect(store.search("targetneedle")).rejects.toMatchObject({
        code: "processor-index-stale",
      });
    } finally {
      await store.close();
      await e.close();
    }
  }, 30000);

  it("keeps deterministic keyset pagination without BM25 drift or 2-record cap across interleaved writes", async () => {
    const e = await archiveFixture();
    const store = new SqliteProcessorStorage(
      e.app.database,
      e.app.files,
      e.app.documentRead,
    );
    const service = new KnowledgeContextService(null, store);
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      e.setModel((input) => ({
        records: [0, 1, 2, 3].map((i) => ({
          values: { method: `keysetterm variant ${i}` },
          evidence: { method: [input.segments![0]!.segment_id] },
          missing: { method: null },
        })),
      }));
      const runExtract = async (key: string) => {
        const job = await e.app.processors!.submit({
          schema_version: 1,
          idempotency_key: key,
          name: key,
          processor: { id: "records", version: "2" },
          spec: {
            record_meaning: `Extract ${key}`,
            fields: [{ name: "method", description: "Method" }],
          },
          inputs: [{ kind: "literature", literature_id: e.id }],
        });
        await e.app.processingTasks!.run(job.job_id);
        expect(
          (await e.app.processingTasks!.read(job.job_id)).failures,
        ).toEqual([]);
      };
      await runExtract("ks-1");
      await runExtract("ks-2");

      const firstFull = await service.search(req("keysetterm", e.id, 20));
      expect(firstFull.items).toHaveLength(8);
      const expectedKeys = firstFull.items.map((item) =>
        item.kind === "generated-result"
          ? `${item.reference.result_id}\0${item.reference.record_id}`
          : "",
      );
      expect(expectedKeys).toEqual([...expectedKeys].sort());

      const seen: string[] = [];
      let continuation: string | null = null;
      let pageIndex = 0;
      do {
        const page = await service.search(
          req("keysetterm", e.id, 1, continuation),
        );
        for (const item of page.items) {
          if (item.kind !== "generated-result")
            throw new Error("expected generated-result");
          seen.push(`${item.reference.result_id}\0${item.reference.record_id}`);
        }
        continuation = page.continuation;
        if (pageIndex === 0) {
          // Insert a matching result between page 1 and page 2 so global BM25
          // statistics change while the watermark stays pinned to page 1.
          await runExtract("ks-interleaved");
        }
        pageIndex++;
      } while (continuation !== null);

      expect(seen).toEqual(expectedKeys);
      expect(new Set(seen).size).toBe(8);

      // Legacy cursor must reject injected bm25_score field even with a valid checksum.
      const p1 = await service.search(req("keysetterm", e.id, 1));
      const envelope = JSON.parse(
        Buffer.from(p1.continuation!, "base64url").toString("utf8"),
      ) as { payload: string; checksum: string };
      const inner = JSON.parse(envelope.payload) as {
        after: Record<string, unknown>;
      };
      inner.after.bm25_score = -1.25;
      const payload = JSON.stringify(inner);
      const checksum = createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex");
      const badCursor = Buffer.from(
        JSON.stringify({ payload, checksum }),
      ).toString("base64url");
      await expect(
        service.search(req("keysetterm", e.id, 1, badCursor)),
      ).rejects.toMatchObject({ code: "context-cursor-invalid" });
    } finally {
      await service.close();
      await store.close();
      await e.close();
    }
  }, 30000);
});
