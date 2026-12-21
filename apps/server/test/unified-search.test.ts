import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  parseKnowledgeContextRequest,
  parseUnifiedSearchRequest,
  parseUnifiedSearchResponse,
  UNIFIED_SEARCH_FUSION_CAP,
  UNIFIED_SEARCH_RRF_K,
  UNIFIED_SEARCH_STALE_RESULT_WEIGHT,
  type UnifiedSearchHit,
} from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { KnowledgeContextService } from "../src/retrieval/knowledge-query.js";
import {
  UnifiedSearchError,
  UnifiedSearchService,
} from "../src/retrieval/unified-search.js";
import { SqliteProcessorStorage } from "../src/storage/processor-results.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import {
  hasRetrievalDocumentFtsPending,
  hasRetrievalDocumentFtsTable,
  RETRIEVAL_DOCUMENT_FTS_ADDITION,
  retrievalDocumentFtsReady,
  runRetrievalDocumentFtsBackfillStep,
} from "../src/storage/sqlite/retrieval-document-fts-schema.js";
import { RetrievalStorageEngine } from "../src/storage/sqlite/retrieval-engine.js";
import { CURRENT_CATALOG_CONFIG } from "../src/storage/sqlite/catalog-layout.js";
import {
  executeUnifiedSearchPlan,
  hydrateUnifiedSearchRefs,
} from "../src/storage/sqlite/unified-search-engine.js";
import {
  HTTP_CORE_TOOL_NAMES,
  HTTP_ON_DEMAND_TOPICS,
  QUERY_TOOLS,
} from "../src/mcp/tools.js";
import { classifyMcpToolCall } from "../src/mcp/access-classification.js";
import { createMcpServer } from "../src/mcp/server.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { archiveFixture } from "./archive-fixture.js";

async function runUnifiedRecordsExtract(
  e: Awaited<ReturnType<typeof archiveFixture>>,
  key: string,
  field = "method",
) {
  const job = await e.app.processors!.submit({
    schema_version: 1,
    idempotency_key: key,
    name: key,
    processor: { id: "records", version: "2" },
    spec: {
      record_meaning: `Extract ${key}`,
      fields: [{ name: field, description: field }],
    },
    inputs: [{ kind: "literature", literature_id: e.id }],
  });
  await e.app.processingTasks!.run(job.job_id);
  expect((await e.app.processingTasks!.read(job.job_id)).failures).toEqual([]);
}

function finalizeSeededDb(db: DatabaseSync) {
  db.prepare(
    "UPDATE library_state_progress SET ready=1, collection_ready=1 WHERE singleton=1",
  ).run();
  db.exec("COMMIT");
  drainPendingDocFts(db);
}

function drainPendingDocFts(db: DatabaseSync) {
  const state = new StoredLibraryState(db, {
    max_tags: 6,
    archive_profile: "vlm-engine",
  });
  let more = true;
  while (more) {
    db.exec("BEGIN IMMEDIATE");
    try {
      more = state.refreshBatch().more;
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
}

function makeBibSeeder(db: DatabaseSync) {
  const insMeta = db.prepare(
    "INSERT INTO meta_literatures(meta_literature_id,representative_literature_id) VALUES(?,?)",
  );
  const insLit = db.prepare(
    "INSERT INTO literatures(literature_id,meta_literature_id,version_role) VALUES(?,?,'published')",
  );
  const insLitMeta = db.prepare(
    "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,abstract,publication_year) VALUES(?,1,?,?,?,2024)",
  );
  const insCollected = db.prepare(
    "INSERT INTO library_collected(literature_id,intake_at) VALUES(?,'2025-01-01T00:00:00.000Z')",
  );
  const insFts = db.prepare(
    "INSERT INTO literature_search_fts(literature_id,title,abstract,authors,affiliations,identifiers,keywords,venue,publisher,volume,issue,pages,content_body) VALUES(?,?,?,'','','','','','','','','','')",
  );
  const insState = db.prepare(
    "INSERT OR REPLACE INTO library_literature_states(literature_id,status,missing_step,material_level,generation,intake_at) VALUES(?,'UNREVIEWED','primary-pdf','none',(SELECT generation FROM library_state_progress WHERE singleton=1),'2025-01-01T00:00:00.000Z')",
  );
  return (
    litId: string,
    hash: string,
    title: string,
    abstract: string,
    collected: boolean,
  ) => {
    const metaId = randomUUID();
    insMeta.run(metaId, litId);
    insLit.run(litId, metaId);
    insLitMeta.run(litId, hash, title, abstract);
    if (collected) insCollected.run(litId);
    insFts.run(litId, title.toLowerCase(), abstract.toLowerCase());
    insState.run(litId);
    return metaId;
  };
}

describe("unified search contract, RRF fusion, scope overlay, backfill fallback, HTTP & MCP", () => {
  it("validates UnifiedSearchRequest defaults and rejects malformed inputs", () => {
    const parsed = parseUnifiedSearchRequest({ query: "  catalysis  " });
    expect(parsed.query).toBe("catalysis");
    expect(parsed.kinds).toEqual(["bibliography", "passage", "result"]);
    expect(parsed.scope.collection_scope).toBe("collected");
    expect(parsed.limit).toBe(20);
    expect(parsed.cursor).toBeNull();

    expect(() => parseUnifiedSearchRequest({ query: "   " })).toThrow();
    expect(() =>
      parseUnifiedSearchRequest({ query: "a", kinds: [] }),
    ).toThrow();
    expect(() =>
      parseUnifiedSearchRequest({
        query: "a",
        kinds: ["bibliography", "bibliography"],
      }),
    ).toThrow();
    expect(() =>
      parseUnifiedSearchRequest({ query: "a", limit: 51 }),
    ).toThrow();
    expect(() =>
      parseUnifiedSearchRequest({
        query: "a",
        scope: { publication_year_from: 2025, publication_year_to: 2020 },
      }),
    ).toThrow();
    expect(() =>
      parseUnifiedSearchRequest({ query: "a", extra_field: true }),
    ).toThrow();
  });

  it("recalls all 3 branches with pure RRF (k=60, stale x0.7, no cross-branch boost), tie-break, per-paper/result caps, scope overlay, backfill fallback, HTTP and MCP parity", async () => {
    const e = await archiveFixture();
    let query: Awaited<ReturnType<typeof createQueryApplication>> | undefined;
    let http: Awaited<ReturnType<typeof startQueryOnlyHttp>> | undefined;
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");

      // Create two processor results: one current (with 4 matching records to verify max 2 cap)
      // and one stale (to verify 0.7 stale discount).
      e.setModel((input) => ({
        records: [
          {
            values: { method: "spectroscopy alpha" },
            evidence: { method: [input.segments![0]!.segment_id] },
            missing: { method: null },
          },
          {
            values: { method: "spectroscopy beta" },
            evidence: { method: [input.segments![0]!.segment_id] },
            missing: { method: null },
          },
          {
            values: { method: "spectroscopy gamma" },
            evidence: { method: [input.segments![0]!.segment_id] },
            missing: { method: null },
          },
          {
            values: { method: "spectroscopy delta" },
            evidence: { method: [input.segments![0]!.segment_id] },
            missing: { method: null },
          },
        ],
      }));
      await runUnifiedRecordsExtract(e, "u-res-1");
      await runUnifiedRecordsExtract(e, "u-res-2");

      // Rebuild retrieval index FIRST while metadata_sha256 is genuine, so
      // retrieval_document_fts is populated cleanly by RetrievalIndexService.
      await e.app.maintenance!.rebuildIndex();

      // Update literature title/abstract so bibliography ALSO matches "spectroscopy".
      const catalogPath = join(e.home, "catalog.sqlite");
      const db = new DatabaseSync(catalogPath);
      let currentResId = "";
      let staleResId = "";
      let genId = "";
      try {
        // Ensure paper is collected, has matching bibliography text & 5 matching passages.
        db.prepare(
          "INSERT OR IGNORE INTO library_collected(literature_id,intake_at) VALUES(?,'2025-01-01T00:00:00.000Z')",
        ).run(e.id);
        db.prepare(
          "UPDATE literature_metadata SET title='Spectroscopy Benchmark Study', publication_year=2024 WHERE literature_id=?",
        ).run(e.id);
        db.exec(
          "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision WHERE singleton=1)",
        );
        db.prepare(
          "DELETE FROM literature_search_fts WHERE literature_id=?",
        ).run(e.id);
        db.prepare(
          "INSERT INTO literature_search_fts(literature_id,title,abstract,authors,affiliations,identifiers,keywords,venue,publisher,volume,issue,pages,content_body) VALUES(?,'spectroscopy benchmark study','spectroscopy abstract','','','','','','','','','','')",
        ).run(e.id);

        const resIds = (
          db
            .prepare(
              "SELECT result_id FROM processor_results ORDER BY result_id",
            )
            .all() as { result_id: string }[]
        ).map((r) => r.result_id);
        expect(resIds).toHaveLength(2);
        currentResId = resIds[0]!;
        staleResId = resIds[1]!;
        db.prepare(
          "UPDATE processor_result_freshness SET state='stale' WHERE result_id=?",
        ).run(staleResId);
        db.prepare(
          "INSERT OR REPLACE INTO processor_result_freshness_reasons(result_id,reason_key,event_sequence,literature_id,asset_id,kind,old_json,new_json,expected_version) VALUES(?,'test:stale',NULL,?,NULL,'content-version-changed',NULL,NULL,'old')",
        ).run(staleResId, e.id);
      } finally {
        db.close();
      }

      // Add 4 extra default document entries for the same paper so total matching passages = 5 (tests max 3 cap).
      const db2 = new DatabaseSync(catalogPath);
      try {
        expect(hasRetrievalDocumentFtsTable(db2)).toBe(true);
        expect(retrievalDocumentFtsReady(db2)).toBe(true);
        const existing = db2
          .prepare(
            "SELECT * FROM retrieval_entries WHERE kind='document' AND is_default=1 AND literature_id=? LIMIT 1",
          )
          .get(e.id) as Record<string, SQLInputValue>;
        expect(existing).toBeTruthy();
        genId = String(existing.generation_id);
        const insEntry = db2.prepare(
          "INSERT INTO retrieval_entries(generation_id,kind,literature_id,meta_literature_id,metadata_revision,metadata_sha256,document_version_id,representation_sha256,source_asset_id,source_asset_sha256,unit_start_utf8,unit_end_utf8,unit_sha256,section_id,unit_ordinal,is_default,translation_language,translation_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
        );
        const insFts = db2.prepare(
          "INSERT INTO retrieval_fts(rowid,title,body) VALUES(?,?,?)",
        );
        for (let ord = 10; ord < 15; ord++) {
          const { lastInsertRowid } = insEntry.run(
            genId,
            "document",
            existing.literature_id!,
            existing.meta_literature_id!,
            existing.metadata_revision!,
            existing.metadata_sha256!,
            existing.document_version_id!,
            existing.representation_sha256!,
            existing.source_asset_id!,
            existing.source_asset_sha256!,
            ord * 10,
            ord * 10 + 9,
            "a".repeat(64),
            "sec-1",
            ord,
            1,
          );
          const body = `spectroscopy passage unit ${ord} with details`;
          insFts.run(lastInsertRowid, "Section One", body);
        }
        db2
          .prepare(
            "UPDATE retrieval_generations SET entry_count=entry_count+5, fts_count=fts_count+5 WHERE generation_id=?",
          )
          .run(genId);
        expect(hasRetrievalDocumentFtsPending(db2)).toBe(true);
        drainPendingDocFts(db2);
        expect(hasRetrievalDocumentFtsPending(db2)).toBe(false);
        expect(retrievalDocumentFtsReady(db2, genId)).toBe(true);
      } finally {
        db2.close();
      }

      query = await createQueryApplication(e.home, {
        catalog_path: catalogPath,
        artifact_root: join(e.home, "artifacts"),
      });

      // 1) All 3 branches recall + pure RRF + tie-break + per-paper/result caps.
      const res = await query.unifiedSearch!.search({
        query: "spectroscopy",
        limit: 20,
      });
      expect(parseUnifiedSearchResponse(res)).toEqual(res);
      expect(res.score_rule).toBe("rrf-v1");
      expect(res.fusion_capped).toBe(false);
      expect(res.coverage).toBe("partial");
      expect(res.branch_summary.bibliography).toBeDefined();
      expect(res.branch_summary.bibliography?.capped).toBeUndefined();
      expect(res.branch_summary.passage?.capped).toBe(true);
      expect(res.branch_summary.result?.capped).toBe(true);

      const bibHits = res.items.filter((i) => i.kind === "bibliography");
      const passHits = res.items.filter((i) => i.kind === "passage");
      const resHits = res.items.filter((i) => i.kind === "result");
      expect(bibHits).toHaveLength(1);
      expect(passHits).toHaveLength(3); // capped at 3 per literature_id!
      expect(resHits.filter((r) => r.result_id === currentResId)).toHaveLength(
        2,
      ); // capped at 2 per result_id!
      expect(resHits.filter((r) => r.result_id === staleResId)).toHaveLength(2);

      // Exact pure RRF scores (no cross-branch boost) and tie-break order:
      // rank 1 in bibliography, passage, and current result all score 1/(60+1),
      // so tie-break places bibliography < passage < result!
      const topScore = 1 / (UNIFIED_SEARCH_RRF_K + 1);
      expect(res.items[0]!.kind).toBe("bibliography");
      expect(res.items[0]!.rrf_score).toBeCloseTo(topScore, 12);
      expect(res.items[1]!.kind).toBe("passage");
      expect(res.items[1]!.rrf_score).toBeCloseTo(topScore, 12);
      expect(res.items[2]!.kind).toBe("result");
      expect(res.items[2]!.rrf_score).toBeCloseTo(topScore, 12);

      // Stale result hits (ranks 3 and 4 in result branch) are discounted by 0.7.
      const staleHits = resHits.filter((r) => r.freshness === "stale");
      expect(staleHits[0]!.rrf_score).toBeCloseTo(
        UNIFIED_SEARCH_STALE_RESULT_WEIGHT / (UNIFIED_SEARCH_RRF_K + 3),
        12,
      );
      expect(staleHits[1]!.rrf_score).toBeCloseTo(
        UNIFIED_SEARCH_STALE_RESULT_WEIGHT / (UNIFIED_SEARCH_RRF_K + 4),
        12,
      );

      // 2) Kinds subset runs ONLY selected branch.
      const onlyPass = await query.unifiedSearch!.search({
        query: "spectroscopy",
        kinds: ["passage"],
      });
      expect(Object.keys(onlyPass.branch_summary)).toEqual(["passage"]);
      expect(onlyPass.items.every((i) => i.kind === "passage")).toBe(true);

      // 3) Existing KnowledgeContextService keeps its original behavior (no 2-record-per-result cap).
      const procStore = new SqliteProcessorStorage(
        e.app.database,
        e.app.files,
        e.app.documentRead,
      );
      const kSvc = new KnowledgeContextService(null, procStore);
      try {
        const kRes = await kSvc.search(
          parseKnowledgeContextRequest({
            schema_version: 4,
            query: "spectroscopy",
            scope: { kind: "literatures", literature_ids: [e.id] },
            kinds: ["knowledge"],
            versions: { kind: "default" },
            budget: { max_items: 20, max_bytes: 32768, token_limit: null },
            continuation: null,
          }),
        );
        expect(kRes.items).toHaveLength(8); // 4 current + 4 stale (uncapped)
      } finally {
        await kSvc.close();
        await procStore.close();
      }

      // 4) Scope overlay: folder (+ descendants), tags, min_material_level, collection_scope.
      const parentFolder = (await e.app.folders!.manage({
        operation: "create",
        request: { name: "Parent", parent_id: null },
      })) as { folder_id: string };
      const childFolder = (await e.app.folders!.manage({
        operation: "create",
        request: { name: "Child", parent_id: parentFolder.folder_id },
      })) as { folder_id: string };
      await e.app.folders!.manage({
        operation: "add",
        request: { folder_id: childFolder.folder_id, literature_ids: [e.id] },
      });
      const addedTag = await e.app.tags!.addManual({
        literature_id: e.id,
        name: "SpectroscopyTag",
      });
      const tagId = addedTag.items[0]!.tag_id;

      const inParentNoDesc = await query.unifiedSearch!.search({
        query: "spectroscopy",
        scope: {
          folder: { id: parentFolder.folder_id, include_descendants: false },
        },
      });
      expect(inParentNoDesc.items).toEqual([]);

      const inParentDescTagLevel = await query.unifiedSearch!.search({
        query: "spectroscopy",
        scope: {
          folder: { id: parentFolder.folder_id, include_descendants: true },
          tags: { ids: [tagId], mode: "primary" },
          min_material_level: "proofread",
          publication_year_from: 2020,
          publication_year_to: 2025,
        },
      });
      expect(inParentDescTagLevel.items.length).toBeGreaterThan(0);

      const wrongYear = await query.unifiedSearch!.search({
        query: "spectroscopy",
        scope: { publication_year_from: 2025 },
      });
      expect(wrongYear.items).toEqual([]);

      // 5) Backfill pending -> emits `passage-index-partial` and falls back to `retrieval_fts`;
      // triggers clean up `retrieval_document_fts` on delete/demote.
      const db3 = new DatabaseSync(catalogPath);
      try {
        db3
          .prepare(
            "UPDATE catalog_schema_additions SET backfill_step=0, backfill_cursor_json='null' WHERE name=?",
          )
          .run(RETRIEVAL_DOCUMENT_FTS_ADDITION.name);
        db3.exec("DELETE FROM retrieval_document_fts");
      } finally {
        db3.close();
      }
      const partialRes = await query.unifiedSearch!.search({
        query: "spectroscopy",
        kinds: ["passage"],
      });
      expect(partialRes.items).toHaveLength(3);
      expect(partialRes.coverage).toBe("partial");
      expect(partialRes.gaps).toContainEqual({
        code: "passage-index-partial",
        literature_id: null,
      });

      // Run bounded backfill step and verify trigger cleanup.
      const db4 = new DatabaseSync(catalogPath);
      try {
        let cursor: unknown = null;
        let done = false;
        while (!done) {
          const step = runRetrievalDocumentFtsBackfillStep(
            db4,
            cursor,
            (fn) => {
              fn(2);
            },
            false,
          );
          cursor = step.cursor;
          done = step.done;
        }
        db4
          .prepare(
            "UPDATE catalog_schema_additions SET backfill_step=1, backfill_cursor_json='null' WHERE name=?",
          )
          .run(RETRIEVAL_DOCUMENT_FTS_ADDITION.name);
        expect(retrievalDocumentFtsReady(db4)).toBe(true);
        const beforeCount = Number(
          (
            db4
              .prepare("SELECT count(*) AS n FROM retrieval_document_fts")
              .get() as { n: number }
          ).n,
        );
        expect(beforeCount).toBeGreaterThanOrEqual(5);
        // Demote one row -> trigger removes it from retrieval_document_fts.
        const oneId = (
          db4
            .prepare(
              "SELECT entry_id FROM retrieval_entries WHERE kind='document' AND is_default=1 AND unit_ordinal=14",
            )
            .get() as { entry_id: number }
        ).entry_id;
        db4
          .prepare("UPDATE retrieval_entries SET is_default=0 WHERE entry_id=?")
          .run(oneId);
        expect(
          db4
            .prepare("SELECT 1 FROM retrieval_document_fts WHERE rowid=?")
            .get(oneId),
        ).toBeUndefined();
        // Delete another row -> trigger removes it from retrieval_document_fts.
        const delId = (
          db4
            .prepare(
              "SELECT entry_id FROM retrieval_entries WHERE kind='document' AND is_default=1 AND unit_ordinal=13",
            )
            .get() as { entry_id: number }
        ).entry_id;
        db4
          .prepare("DELETE FROM retrieval_entries WHERE entry_id=?")
          .run(delId);
        expect(
          db4
            .prepare("SELECT 1 FROM retrieval_document_fts WHERE rowid=?")
            .get(delId),
        ).toBeUndefined();
        db4.prepare("DELETE FROM retrieval_fts WHERE rowid=?").run(delId);
        db4
          .prepare(
            "UPDATE retrieval_generations SET entry_count=entry_count-1, fts_count=fts_count-1 WHERE generation_id=?",
          )
          .run(genId);
      } finally {
        db4.close();
      }
      const afterBackfill = await query.unifiedSearch!.search({
        query: "spectroscopy",
        kinds: ["passage"],
      });
      expect(
        afterBackfill.gaps.some((g) => g.code === "passage-index-partial"),
      ).toBe(false);
      expect(afterBackfill.items).toHaveLength(3);

      // 6) HTTP route POST /api/v1/query/unified-search + invalid cursor 400.
      http = await startQueryOnlyHttp({ application: query, port: 0 });
      const httpResp = await fetch(
        `${http.origin}/api/v1/query/unified-search`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protocol_version: 1,
            request: { query: "spectroscopy", limit: 20 },
          }),
        },
      );
      expect(httpResp.status).toBe(200);
      const httpBody = (await httpResp.json()) as {
        protocol_version: number;
        result: unknown;
      };
      expect(httpBody.protocol_version).toBe(1);
      const httpParsed = parseUnifiedSearchResponse(httpBody.result);
      expect(httpParsed.items.map((i) => [i.kind, i.rank])).toEqual(
        res.items.map((i) => [i.kind, i.rank]),
      );

      const badCursorResp = await fetch(
        `${http.origin}/api/v1/query/unified-search`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protocol_version: 1,
            request: { query: "spectroscopy", cursor: "not-a-valid-cursor" },
          }),
        },
      );
      expect(badCursorResp.status).toBe(400);
      expect(await badCursorResp.json()).toMatchObject({
        code: "unified-search-cursor-invalid",
      });

      // 7) MCP search_unified: on-demand only, read-only, description <= 400, parity via call_readonly_tool.
      expect(HTTP_CORE_TOOL_NAMES).not.toContain("search_unified");
      const readingTopic = HTTP_ON_DEMAND_TOPICS.find(
        (t) => t.topic === "reading",
      );
      expect(readingTopic?.tools).toContain("search_unified");
      expect(classifyMcpToolCall("search_unified", {})).toEqual({
        tier: "read",
        effects: ["read"],
      });
      const toolDef = QUERY_TOOLS.find((t) => t.name === "search_unified");
      expect(toolDef).toBeDefined();
      expect(toolDef!.description!.length).toBeLessThanOrEqual(400);
      expect(toolDef!.annotations?.readOnlyHint).toBe(true);

      const mcp = createMcpServer({
        home: e.home,
        httpAccess: { actor: "mcp:web-key" },
        sharedApplications: true,
        queryFactory: async () => query!,
      });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "1" });
      await Promise.all([
        mcp.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      try {
        const mcpRes = await client.callTool({
          name: "call_readonly_tool",
          arguments: {
            name: "search_unified",
            arguments: { request: { query: "spectroscopy", limit: 5 } },
          },
        });
        expect(mcpRes.isError).toBeFalsy();
        const mcpParsed = parseUnifiedSearchResponse(
          (mcpRes.structuredContent as { result: unknown }).result,
        );
        const direct = parseUnifiedSearchResponse(
          await executeQuery(query, "unified-search", {
            query: "spectroscopy",
            limit: 5,
          }),
        );
        expect(mcpParsed.items).toEqual(direct.items);
      } finally {
        await client.close();
        await mcp.close();
      }
    } finally {
      await http?.close();
      await query?.close();
      await e.close();
    }
  }, 30000);

  it("supports fused cursor pagination, cache-miss recomputation, FUSION_CAP=300, and single-branch continuation past 300", async () => {
    const e = await archiveFixture();
    let query: Awaited<ReturnType<typeof createQueryApplication>> | undefined;
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      await e.app.maintenance!.rebuildIndex();

      const catalogPath = join(e.home, "catalog.sqlite");
      const db = new DatabaseSync(catalogPath);
      try {
        const existingDoc = db
          .prepare(
            "SELECT * FROM retrieval_entries WHERE kind='document' AND is_default=1 AND literature_id=? LIMIT 1",
          )
          .get(e.id) as Record<string, SQLInputValue>;
        const genId = String(existingDoc.generation_id);

        const seedBib = makeBibSeeder(db);
        const insEntry = db.prepare(
          "INSERT INTO retrieval_entries(generation_id,kind,literature_id,meta_literature_id,metadata_revision,metadata_sha256,document_version_id,representation_sha256,source_asset_id,source_asset_sha256,unit_start_utf8,unit_end_utf8,unit_sha256,section_id,unit_ordinal,is_default,translation_language,translation_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
        );
        const insRetFts = db.prepare(
          "INSERT INTO retrieval_fts(rowid,title,body) VALUES(?,?,?)",
        );

        db.exec("BEGIN IMMEDIATE");
        // Insert 340 collected papers matching "quantumscale" + 1 candidate-only paper (excluded by default).
        for (let i = 0; i < 341; i++) {
          const litId = randomUUID();
          const hash = String(i).padStart(64, "c");
          const metaId = seedBib(
            litId,
            hash,
            `Quantumscale Paper ${i}`,
            `Detailed quantumscale study ${i}`,
            i < 340,
          );
          if (i < 150) {
            // Also give the first 150 papers a matching document passage so fused total = 200 + 150 = 350 > 300.
            const { lastInsertRowid } = insEntry.run(
              genId,
              "document",
              litId,
              metaId,
              1,
              hash,
              existingDoc.document_version_id!,
              existingDoc.representation_sha256!,
              existingDoc.source_asset_id!,
              existingDoc.source_asset_sha256!,
              0,
              25,
              hash,
              "sec-0",
              i + 100,
              1,
            );
            const body = `quantumscale passage text ${i}`;
            insRetFts.run(lastInsertRowid, "Section", body);
          }
        }
        db.prepare(
          "UPDATE retrieval_generations SET entry_count=entry_count+150, fts_count=fts_count+150 WHERE generation_id=?",
        ).run(genId);
        // Mark processor_results empty so result branch is clean.
        finalizeSeededDb(db);
      } finally {
        db.close();
      }

      query = await createQueryApplication(e.home, {
        catalog_path: catalogPath,
        artifact_root: join(e.home, "artifacts"),
      });

      // 1) Multi-branch fused search caps at FUSION_CAP = 300, supports cache hit & cache-miss recomputation.
      const fusedItems: UnifiedSearchHit[] = [];
      let cursor: string | null = null;
      let pages = 0;
      let sawCapped = false;
      do {
        if (pages === 2) {
          // Force cache eviction to verify deterministic recomputation from cursor fingerprint.
          query.unifiedSearch!.clearCache();
        }
        const page = await query.unifiedSearch!.search({
          query: "quantumscale",
          kinds: ["bibliography", "passage"],
          limit: 50,
          cursor,
        });
        expect(page.fusion_capped).toBe(true);
        sawCapped = true;
        fusedItems.push(...page.items);
        cursor = page.next_cursor;
        pages++;
      } while (cursor !== null);
      expect(sawCapped).toBe(true);
      expect(pages).toBe(6);
      expect(fusedItems).toHaveLength(UNIFIED_SEARCH_FUSION_CAP);
      expect(fusedItems.map((i) => i.rank)).toEqual(
        Array.from({ length: UNIFIED_SEARCH_FUSION_CAP }, (_, idx) => idx + 1),
      );
      // Verify cursor bound to query fingerprint rejects query change.
      const firstPage = await query.unifiedSearch!.search({
        query: "quantumscale",
        kinds: ["bibliography", "passage"],
        limit: 10,
      });
      await expect(
        query.unifiedSearch!.search({
          query: "differentquery",
          kinds: ["bibliography", "passage"],
          limit: 10,
          cursor: firstPage.next_cursor,
        }),
      ).rejects.toThrow(UnifiedSearchError);

      // 2) Single-branch bibliography continues seamlessly past 300 to all 340 collected papers
      // (excluding the 1 candidate-only paper).
      const singleItems: UnifiedSearchHit[] = [];
      cursor = null;
      let singlePages = 0;
      do {
        if (singlePages === 6) {
          // Clear cache right at the 300->301 single-branch transition boundary.
          query.unifiedSearch!.clearCache();
        }
        const page = await query.unifiedSearch!.search({
          query: "quantumscale",
          kinds: ["bibliography"],
          limit: 50,
          cursor,
        });
        expect(page.fusion_capped).toBe(false);
        singleItems.push(...page.items);
        cursor = page.next_cursor;
        singlePages++;
      } while (cursor !== null);
      expect(singleItems).toHaveLength(340);
      expect(
        new Set(
          singleItems.map((i) =>
            i.kind === "bibliography" ? i.literature_id : "",
          ),
        ).size,
      ).toBe(340);
      expect(singleItems.map((i) => i.rank)).toEqual(
        Array.from({ length: 340 }, (_, idx) => idx + 1),
      );

      // With collection_scope: "all", the 341st candidate paper is included.
      const allScope = await query.unifiedSearch!.search({
        query: "quantumscale",
        kinds: ["bibliography"],
        scope: { collection_scope: "all" },
        limit: 50,
      });
      expect(allScope.branch_summary.bibliography?.matched_in_window).toBe(341);
    } finally {
      await query?.close();
      await e.close();
    }
  }, 30000);

  it("queues direct SQL document inserts via trigger for doc FTS and verifies coverage", async () => {
    const e = await archiveFixture();
    let query: Awaited<ReturnType<typeof createQueryApplication>> | undefined;
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      await e.app.maintenance!.rebuildIndex();

      const catalogPath = join(e.home, "catalog.sqlite");
      const db = new DatabaseSync(catalogPath);
      let insertedEntryId: number | bigint = 0;
      let genId = "";
      try {
        const existing = db
          .prepare(
            "SELECT * FROM retrieval_entries WHERE kind='document' AND is_default=1 AND literature_id=? LIMIT 1",
          )
          .get(e.id) as Record<string, SQLInputValue>;
        genId = String(existing.generation_id);
        const res = db
          .prepare(
            "INSERT INTO retrieval_entries(generation_id,kind,literature_id,meta_literature_id,metadata_revision,metadata_sha256,document_version_id,representation_sha256,source_asset_id,source_asset_sha256,unit_start_utf8,unit_end_utf8,unit_sha256,section_id,unit_ordinal,is_default,translation_language,translation_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
          )
          .run(
            genId,
            "document",
            existing.literature_id!,
            existing.meta_literature_id!,
            existing.metadata_revision!,
            existing.metadata_sha256!,
            existing.document_version_id!,
            existing.representation_sha256!,
            existing.source_asset_id!,
            existing.source_asset_sha256!,
            0,
            24,
            "d".repeat(64),
            "sec-sql",
            99,
            1,
          );
        insertedEntryId = res.lastInsertRowid;
        db.prepare(
          "INSERT INTO retrieval_fts(rowid,title,body) VALUES(?,?,?)",
        ).run(insertedEntryId, "Old Writer", "oldwriterunicodetoken passage");
        db.prepare(
          "UPDATE retrieval_generations SET entry_count=entry_count+1, fts_count=fts_count+1, content_sha256=?, posting_sha256=? WHERE generation_id=?",
        ).run("0".repeat(64), "a".repeat(64), genId);

        // Trigger queued the row immediately without any app mirror.
        expect(
          db
            .prepare(
              "SELECT generation_id, entry_id FROM retrieval_document_fts_pending WHERE generation_id=? AND entry_id=?",
            )
            .get(genId, insertedEntryId),
        ).toEqual({ generation_id: genId, entry_id: Number(insertedEntryId) });
        expect(retrievalDocumentFtsReady(db, genId)).toBe(false);
        expect(
          db
            .prepare(
              "SELECT rowid FROM retrieval_document_fts WHERE retrieval_document_fts MATCH 'oldwriterunicodetoken'",
            )
            .get(),
        ).toBeUndefined();
      } finally {
        db.close();
      }

      // Before background drain, passage search falls back to retrieval_fts with passage-index-partial.
      query = await createQueryApplication(e.home, {
        catalog_path: catalogPath,
        artifact_root: join(e.home, "artifacts"),
      });
      const fallback = await query.unifiedSearch!.search({
        query: "oldwriterunicodetoken",
        kinds: ["passage"],
      });
      expect(fallback.items).toHaveLength(1);
      expect(fallback.coverage).toBe("partial");
      expect(fallback.gaps).toContainEqual({
        code: "passage-index-partial",
        literature_id: null,
      });

      // After background drain, doc FTS itself finds the row and verify() passes;
      // deleting the doc FTS row directly causes verify() to reject.
      const db2 = new DatabaseSync(catalogPath);
      try {
        drainPendingDocFts(db2);
        expect(retrievalDocumentFtsReady(db2, genId)).toBe(true);
        expect(
          db2
            .prepare(
              "SELECT rowid FROM retrieval_document_fts WHERE retrieval_document_fts MATCH 'oldwriterunicodetoken'",
            )
            .all(),
        ).toEqual([{ rowid: Number(insertedEntryId) }]);
      } finally {
        db2.close();
      }

      const engine = new RetrievalStorageEngine(
        catalogPath,
        false,
        CURRENT_CATALOG_CONFIG,
      );
      try {
        expect(engine.verify().inspection.active_generation).toBe(genId);
      } finally {
        engine.close();
      }

      const db3 = new DatabaseSync(catalogPath);
      try {
        db3
          .prepare("DELETE FROM retrieval_document_fts WHERE rowid=?")
          .run(insertedEntryId);
      } finally {
        db3.close();
      }
      const engineBad = new RetrievalStorageEngine(
        catalogPath,
        false,
        CURRENT_CATALOG_CONFIG,
      );
      try {
        expect(() => engineBad.verify()).toThrow(/index-corrupt/u);
      } finally {
        engineBad.close();
      }
    } finally {
      await query?.close();
      await e.close();
    }
  }, 30000);

  it("recalls old-rowid collected papers past window limit, continues full bibliography windows without skips, enforces snapshot_tokens and visibility", async () => {
    const e = await archiveFixture();
    let query: Awaited<ReturnType<typeof createQueryApplication>> | undefined;
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      await e.submit("ready");
      e.setModel((input) => ({
        records: [
          {
            values: { method: "trashcheckterm record" },
            evidence: { method: [input.segments![0]!.segment_id] },
            missing: { method: null },
          },
        ],
      }));
      const job = await e.app.processors!.submit({
        schema_version: 1,
        idempotency_key: "s4-trash-res",
        name: "s4-trash-res",
        processor: { id: "records", version: "2" },
        spec: {
          record_meaning: "Extract trashcheckterm",
          fields: [{ name: "method", description: "Method" }],
        },
        inputs: [{ kind: "literature", literature_id: e.id }],
      });
      await e.app.processingTasks!.run(job.job_id);
      await e.app.maintenance!.rebuildIndex();

      const catalogPath = join(e.home, "catalog.sqlite");
      const db = new DatabaseSync(catalogPath);
      const oldCollectedId = e.id;
      const page2TrashId = "ffffffff-0000-4000-8000-000000000001";
      const page2DeleteId = "ffffffff-0000-4000-8000-000000000002";
      try {
        db.prepare(
          "INSERT OR IGNORE INTO library_collected(literature_id,intake_at) VALUES(?,'2025-01-01T00:00:00.000Z')",
        ).run(oldCollectedId);
        db.prepare(
          "UPDATE literature_metadata SET title='Trashcheckterm Old Collected' WHERE literature_id=?",
        ).run(oldCollectedId);
        db.prepare(
          "DELETE FROM literature_search_fts WHERE literature_id=?",
        ).run(oldCollectedId);
        db.prepare(
          "INSERT INTO literature_search_fts(literature_id,title,abstract,authors,affiliations,identifiers,keywords,venue,publisher,volume,issue,pages,content_body) VALUES(?,'trashcheckterm old collected','oldcollectedtoken','','','','','','','','','','')",
        ).run(oldCollectedId);
        const existingDoc = db
          .prepare(
            "SELECT * FROM retrieval_entries WHERE kind='document' AND is_default=1 AND literature_id=? LIMIT 1",
          )
          .get(oldCollectedId) as Record<string, SQLInputValue>;
        const genId = String(existingDoc.generation_id);
        const insEntry = db.prepare(
          "INSERT INTO retrieval_entries(generation_id,kind,literature_id,meta_literature_id,metadata_revision,metadata_sha256,document_version_id,representation_sha256,source_asset_id,source_asset_sha256,unit_start_utf8,unit_end_utf8,unit_sha256,section_id,unit_ordinal,is_default,translation_language,translation_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
        );
        const pRes = insEntry.run(
          genId,
          "document",
          oldCollectedId,
          existingDoc.meta_literature_id!,
          existingDoc.metadata_revision!,
          existingDoc.metadata_sha256!,
          existingDoc.document_version_id!,
          existingDoc.representation_sha256!,
          existingDoc.source_asset_id!,
          existingDoc.source_asset_sha256!,
          0,
          25,
          "e".repeat(64),
          "sec-trash",
          50,
          1,
        );
        db.prepare(
          "INSERT INTO retrieval_fts(rowid,title,body) VALUES(?,?,?)",
        ).run(pRes.lastInsertRowid, "Section", "trashcheckterm passage");
        db.prepare(
          "UPDATE retrieval_generations SET entry_count=entry_count+1, fts_count=fts_count+1 WHERE generation_id=?",
        ).run(genId);

        const seedBib = makeBibSeeder(db);
        db.exec("BEGIN IMMEDIATE");
        // S1: insert 10,005 newer uncollected papers matching oldcollectedtoken (past the 10,000 fused window).
        for (let i = 0; i < 10_005; i++) {
          seedBib(
            randomUUID(),
            String(i).padStart(64, "f"),
            `Noise ${i}`,
            "oldcollectedtoken",
            false,
          );
        }
        // S2 + S3: insert 12 collected papers matching "winconttoken" (plus 2 for cache-visibility checks).
        const winIds = [page2TrashId, page2DeleteId];
        for (let i = 0; i < 12; i++) {
          seedBib(
            winIds[i] ?? randomUUID(),
            String(i + 20_000).padStart(64, "9"),
            `WinCont ${i}`,
            "winconttoken",
            true,
          );
        }
        finalizeSeededDb(db);
      } finally {
        db.close();
      }

      query = await createQueryApplication(e.home, {
        catalog_path: catalogPath,
        artifact_root: join(e.home, "artifacts"),
      });

      // S1: default collected scope recalls the older-rowid collected paper despite 10,005 newer matches.
      const s1Res = await query.unifiedSearch!.search({
        query: "oldcollectedtoken",
        kinds: ["bibliography"],
      });
      expect(s1Res.items).toHaveLength(1);
      expect(s1Res.coverage).toBe("complete");
      if (s1Res.items[0]!.kind === "bibliography") {
        expect(s1Res.items[0]!.literature_id).toBe(oldCollectedId);
      }

      // S2: single-branch bibliography window continuation (window=5, topN=3) returns all 12 without skips
      // and reports capped: true + coverage: "partial".
      const directDb = new DatabaseSync(catalogPath);
      new StoredLibraryState(directDb, {
        max_tags: 6,
        archive_profile: "vlm-engine",
      });
      try {
        const directSvc = new UnifiedSearchService(
          {
            unifiedSearchPlan: async (input) =>
              executeUnifiedSearchPlan(directDb, input),
            unifiedSearchHydrate: async (input) =>
              hydrateUnifiedSearchRefs(
                directDb,
                input.refs,
                input.baseRank,
                input.terms,
              ),
          },
          { limits: { singleBibliographyWindow: 5, singleBranchMax: 3 } },
        );
        const collected: string[] = [];
        let cursor: string | null = null;
        let sawCapped = false;
        do {
          const page = await directSvc.search({
            query: "winconttoken",
            kinds: ["bibliography"],
            scope: { collection_scope: "all" },
            limit: 2,
            cursor,
          });
          if (
            page.branch_summary.bibliography?.capped === true &&
            page.coverage === "partial"
          ) {
            sawCapped = true;
          }
          for (const item of page.items) {
            if (item.kind === "bibliography")
              collected.push(item.literature_id);
          }
          cursor = page.next_cursor;
        } while (cursor !== null);
        expect(sawCapped).toBe(true);
        expect(collected).toHaveLength(12);
        expect(new Set(collected).size).toBe(12);
      } finally {
        directDb.close();
      }

      // S3a: cached continuation filters out literatures trashed or deleted after page 1.
      const p1 = await query.unifiedSearch!.search({
        query: "winconttoken",
        kinds: ["bibliography"],
        limit: 2,
      });
      expect(p1.next_cursor).toBeTruthy();
      const trashDb = new DatabaseSync(catalogPath);
      try {
        trashDb
          .prepare(
            "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,'2025-01-02T00:00:00.000Z','local:test')",
          )
          .run(page2TrashId);
        trashDb.exec("PRAGMA foreign_keys=OFF");
        trashDb
          .prepare("DELETE FROM literatures WHERE literature_id=?")
          .run(page2DeleteId);
        trashDb.exec("PRAGMA foreign_keys=ON");
      } finally {
        trashDb.close();
      }
      const restIds: string[] = [];
      let cur = p1.next_cursor;
      while (cur !== null) {
        const next = await query.unifiedSearch!.search({
          query: "winconttoken",
          kinds: ["bibliography"],
          limit: 5,
          cursor: cur,
        });
        for (const item of next.items) {
          if (item.kind === "bibliography") restIds.push(item.literature_id);
        }
        cur = next.next_cursor;
      }
      expect(restIds).toHaveLength(8);
      expect(restIds).not.toContain(page2TrashId);
      expect(restIds).not.toContain(page2DeleteId);

      // S3b: cache-miss recomputation rejects cursor when snapshot_tokens changed.
      const tokenPage1 = await query.unifiedSearch!.search({
        query: "trashcheckterm",
        kinds: ["bibliography", "passage", "result"],
        limit: 1,
      });
      expect(tokenPage1.next_cursor).toBeTruthy();
      const beforeTrashAll = await query.unifiedSearch!.search({
        query: "trashcheckterm",
        kinds: ["bibliography", "passage", "result"],
        scope: { collection_scope: "all" },
        limit: 20,
      });
      expect(new Set(beforeTrashAll.items.map((i) => i.kind))).toEqual(
        new Set(["bibliography", "passage", "result"]),
      );

      // Insert a dummy processor_results row to bump processor_watermark -> snapshot_tokens mismatch on cache miss.
      const dummyResultId = randomUUID();
      const wmDb = new DatabaseSync(catalogPath);
      try {
        const tpl = wmDb
          .prepare(
            "SELECT comparison_sha256,processor_id,processor_version,complete,producer,content_reference,content_sha256,content_size,content_media_type,created_at FROM processor_results LIMIT 1",
          )
          .get() as Record<string, SQLInputValue>;
        wmDb
          .prepare(
            "INSERT INTO processor_results(result_id,comparison_sha256,processor_id,processor_version,complete,producer,content_reference,content_sha256,content_size,content_media_type,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            dummyResultId,
            "7".repeat(64),
            tpl.processor_id!,
            tpl.processor_version!,
            tpl.complete!,
            tpl.producer!,
            tpl.content_reference!,
            tpl.content_sha256!,
            tpl.content_size!,
            tpl.content_media_type!,
            tpl.created_at!,
          );
      } finally {
        wmDb.close();
      }
      query.unifiedSearch!.clearCache();
      await expect(
        query.unifiedSearch!.search({
          query: "trashcheckterm",
          kinds: ["bibliography", "passage", "result"],
          limit: 1,
          cursor: tokenPage1.next_cursor,
        }),
      ).rejects.toMatchObject({ code: "unified-search-cursor-invalid" });

      // Remove dummy result & its dirty marker so result index is healthy for S4 visibility check.
      const s4Db = new DatabaseSync(catalogPath);
      try {
        s4Db
          .prepare("DELETE FROM processor_results WHERE result_id=?")
          .run(dummyResultId);
        s4Db
          .prepare("DELETE FROM processor_projection_dirty WHERE result_id=?")
          .run(dummyResultId);
        // S4: trashed literature is absent from all 3 branches even with collection_scope: "all".
        s4Db
          .prepare(
            "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,'2025-01-02T00:00:00.000Z','local:test')",
          )
          .run(oldCollectedId);
      } finally {
        s4Db.close();
      }
      const afterTrashAll = await query.unifiedSearch!.search({
        query: "trashcheckterm",
        kinds: ["bibliography", "passage", "result"],
        scope: { collection_scope: "all" },
        limit: 20,
      });
      expect(
        afterTrashAll.gaps.some((g) => g.code === "result-index-stale"),
      ).toBe(false);
      expect(afterTrashAll.items).toEqual([]);
      const afterTrashCollected = await query.unifiedSearch!.search({
        query: "trashcheckterm",
        kinds: ["bibliography", "passage", "result"],
        scope: { collection_scope: "collected" },
        limit: 20,
      });
      expect(afterTrashCollected.items).toEqual([]);
    } finally {
      await query?.close();
      await e.close();
    }
  }, 60000);
});
