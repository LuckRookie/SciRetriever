import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  EXTRACTION_SCHEMA_URI,
  extractionSpecHash,
  parseAsset,
  parseLiterature,
  type ArchiveBuildRequest,
} from "@sciretriever/contracts";
import { ArchiveOrchestrator } from "../src/archive/orchestrator.js";
import { createProcessorRegistry } from "../src/analysis/processor-registry.js";
import {
  ProcessorRegistry,
  type Processor,
} from "../src/analysis/processor.js";
import { applyCatalogAddition } from "../src/storage/sqlite/catalog-additions.js";
import { MATERIAL_LEVEL_GATING_ADDITION } from "../src/storage/sqlite/schema.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture } from "./archive-fixture.js";
import { initializeCatalogWithoutAddition } from "./catalog-schema-apply-fixture.js";

function createGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("declares explicit min_material_level on every built-in processor and rejects missing declarations", () => {
  const listed = createProcessorRegistry().list();
  expect(
    Object.fromEntries(listed.map((p) => [p.id, p.min_material_level])),
  ).toEqual({
    summary: "proofread",
    "knowledge-synthesis": "proofread",
    labels: "text",
    records: "text",
  });
  const registry = new ProcessorRegistry();
  const invalid = {
    id: "missing-tier",
    version: "1",
    scope: "document",
    accepts: ["archive-document"],
    model: false,
    output_kind: "records",
    definition: {},
    spec_schema: { type: "object" },
    normalizeSpec: () => ({}),
    run: async () => ({
      status: "empty" as const,
      content: { kind: "records" as const, schema: {}, records: [] },
      coverage: [],
    }),
  } as unknown as Processor;
  expect(() => registry.register(invalid)).toThrow();
});

it("gates processors by material level on draft papers, persists input_text_level, falls back when NULL, and marks draft results stale after proofreading", async () => {
  const e = await archiveFixture();
  try {
    // 1. Original PDF only (material_level = 'original'): text-tier processor refused with needs-text.
    const origJob = await e.app.processors!.submit({
      schema_version: 1,
      idempotency_key: "orig-needs-text",
      name: "Original needs text",
      processor: { id: "labels", version: "2" },
      spec: { question: "Has text?", answer_type: "boolean" },
      inputs: [{ kind: "literature", literature_id: e.id }],
    });
    await e.app.processingTasks!.run(origJob.job_id);
    const origTask = await e.app.processingTasks!.read(origJob.job_id);
    const origResId = (origTask.results[0] as { result: { result_id: string } })
      .result.result_id;
    const origStored = await e.app.processorRead!.byId(origResId);
    expect(origStored!.result.coverage[0]!.gaps).toEqual(["needs-text"]);
    expect(e.modelCalls).toBe(0);

    // 2. Parse PDF -> draft default (material_level = 'text', status = 'ASSET_READY').
    const parsed = await e.app.documentProcessing.parseDocuments(
      e.rawParseRequest,
    );
    expect(["formed", "reused"]).toContain(parsed.draft.status);
    expect((await e.app.archive.status(e.id)).material_level).toBe("text");

    // 2a. proofread-tier processor (summary) is refused on draft with needs-proofread (no model call).
    const summaryJob = await e.app.processors!.submit({
      schema_version: 1,
      idempotency_key: "draft-needs-proofread",
      name: "Draft summary refused",
      processor: { id: "summary", version: "2" },
      spec: { purpose: "overview" },
      inputs: [{ kind: "literature", literature_id: e.id }],
    });
    await e.app.processingTasks!.run(summaryJob.job_id);
    const summaryTask = await e.app.processingTasks!.read(summaryJob.job_id);
    const summaryResId = (
      summaryTask.results[0] as { result: { result_id: string } }
    ).result.result_id;
    const summaryStored = await e.app.processorRead!.byId(summaryResId);
    expect(summaryStored!.result.coverage[0]!.gaps).toEqual([
      "needs-proofread",
    ]);
    expect(e.modelCalls).toBe(0);

    // 2b. text-tier processor (labels) runs on draft and persists input_text_level = 'draft'.
    e.setModel((input) => ({
      answer: "draft-reported",
      source_ids: [input.segments![0]!.segment_id],
      reason: null,
    }));
    const draftJob = await e.app.processors!.submit({
      schema_version: 1,
      idempotency_key: "draft-labels-run",
      name: "Draft labels",
      processor: { id: "labels", version: "2" },
      spec: { question: "What is reported?", answer_type: "string" },
      inputs: [{ kind: "literature", literature_id: e.id }],
    });
    await e.app.processingTasks!.run(draftJob.job_id);
    const draftTask = await e.app.processingTasks!.read(draftJob.job_id);
    expect(draftTask.failures).toEqual([]);
    const draftResId = (
      draftTask.results[0] as { result: { result_id: string } }
    ).result.result_id;
    const draftStored = await e.app.processorRead!.byId(draftResId);
    expect(draftStored!.input_text_level).toBe("draft");
    expect(draftStored!.text_level).toBe("draft");
    expect(draftStored!.freshness?.state).toBe("current");

    // Verify persisted column directly in SQLite and fallback-on-read when NULL.
    const raw = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      const persisted = raw
        .prepare(
          "SELECT input_text_level FROM processor_results WHERE result_id=?",
        )
        .get(draftResId) as { input_text_level: string | null };
      expect(persisted.input_text_level).toBe("draft");
      raw
        .prepare(
          "UPDATE processor_results SET input_text_level=NULL WHERE result_id=?",
        )
        .run(draftResId);
      const fallback = await e.app.processorRead!.byId(draftResId);
      expect(fallback!.input_text_level).toBe("draft");
      expect(fallback!.text_level).toBe("draft");
      raw
        .prepare(
          "UPDATE processor_results SET input_text_level='draft' WHERE result_id=?",
        )
        .run(draftResId);
    } finally {
      raw.close();
    }

    // 3. Complete proofreading -> draft result becomes stale via existing freshness triggers.
    await e.submit("proofread-complete");
    const afterProofread = await e.app.processorRead!.byId(draftResId);
    expect(afterProofread!.freshness?.state).toBe("stale");
    expect(afterProofread!.input_text_level).toBe("draft");

    // 3b. Run on proofread text and verify NULL legacy rows derive their exact
    // input level on read without mislabeling a historical draft row as proofread.
    const proofreadJob = await e.app.processors!.submit({
      schema_version: 1,
      idempotency_key: "proofread-labels-run",
      name: "Proofread labels",
      processor: { id: "labels", version: "2" },
      spec: { question: "What is reported?", answer_type: "string" },
      inputs: [{ kind: "literature", literature_id: e.id }],
    });
    await e.app.processingTasks!.run(proofreadJob.job_id);
    const proofreadTask = await e.app.processingTasks!.read(
      proofreadJob.job_id,
    );
    expect(proofreadTask.failures).toEqual([]);
    const proofreadResId = (
      proofreadTask.results[0] as { result: { result_id: string } }
    ).result.result_id;
    const legacyCheck = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      expect(
        (
          legacyCheck
            .prepare(
              "SELECT input_text_level FROM processor_results WHERE result_id=?",
            )
            .get(proofreadResId) as { input_text_level: string | null }
        ).input_text_level,
      ).toBe("proofread");
      legacyCheck
        .prepare(
          "UPDATE processor_results SET input_text_level=NULL WHERE result_id IN (?,?)",
        )
        .run(draftResId, proofreadResId);
    } finally {
      legacyCheck.close();
    }
    const legacyDraft = await e.app.processorRead!.byId(draftResId);
    const legacyProofread = await e.app.processorRead!.byId(proofreadResId);
    expect(legacyDraft!.input_text_level).toBe("draft");
    expect(legacyDraft!.text_level).toBe("draft");
    expect(legacyProofread!.input_text_level).toBe("proofread");
    expect(legacyProofread!.text_level).toBe("proofread");

    // 4. Even if tags are removed (status = ASSET_READY, material_level = proofread),
    // proofread-tier input & extraction preparation still admit the paper.
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      db.prepare("DELETE FROM literature_tag_items WHERE literature_id=?").run(
        e.id,
      );
      db.prepare(
        "DELETE FROM literature_tag_assignments WHERE literature_id=?",
      ).run(e.id);
    } finally {
      db.close();
    }
    const statusWithoutTags = await e.app.archive.status(e.id);
    expect(statusWithoutTags.status).not.toBe("READY");
    expect(statusWithoutTags.material_level).toBe("proofread");
    const specBody = {
      schema_version: 1 as const,
      spec_id: "gating.note",
      spec_version: "1",
      record_meaning: "Reported statement",
      output_schema: {
        $schema: EXTRACTION_SCHEMA_URI,
        type: "object",
        properties: { note: { type: "string" } },
        required: ["note"],
        additionalProperties: false,
      },
      field_instructions: ["copy note"],
      inclusion_rules: ["bound input only"],
      missing_value_rules: ["omit missing"],
      evidence_policy: {
        field_granularity: "segment" as const,
        required_pointers: "record-root" as const,
        cross_input_relation: "optional" as const,
      },
      required_capabilities: ["document-text-v1" as const],
    };
    const prepared = await e.app.extractionPreparation.prepare({
      spec: { ...specBody, spec_sha256: await extractionSpecHash(specBody) },
      inputs: [
        {
          input_id: "p1",
          literature_id: e.id,
          asset_id: e.asset.asset_id,
          asset_sha256: e.asset.sha256,
          document_version_id: null,
        },
      ],
    });
    expect(prepared.manifest.items[0]!.text_level).toBe("proofread");
  } finally {
    await e.close();
  }
}, 40_000);

it("filters snapshot members by min_material_level instead of READY and records the level", async () => {
  const e = await archiveFixture();
  try {
    // Paper 1 (e.id): reaches proofread, then drop tags so status = ASSET_READY (not READY!).
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("proofread-member");
    const current = (await e.app.library.detail(e.id)).literature;

    // Paper 2 (nonePaper): metadata only (material_level = none).
    const nonePaper = randomUUID();
    await e.app.database.putLiterature(
      parseLiterature({
        ...current,
        literature_id: nonePaper,
        meta_literature_id: randomUUID(),
        metadata: { ...current.metadata, title: "None Paper", identifiers: [] },
      }),
    );

    // Paper 3 (draftPaper): create a second fixture-less paper by copying asset + draft via raw SQL?
    // Simpler: use a fresh second archiveFixture's draft on a second paper in e's DB via parseDocuments!
    const draftPaper = randomUUID();
    await e.app.database.putLiterature(
      parseLiterature({
        ...current,
        literature_id: draftPaper,
        meta_literature_id: randomUUID(),
        metadata: {
          ...current.metadata,
          title: "Draft Paper",
          identifiers: [],
        },
      }),
    );
    const pdfBytes = workbenchPdf("10.1000/draft-snapshot");
    const stage = await e.app.files.stage({ maxBytes: pdfBytes.length });
    await stage.write(pdfBytes);
    const published = await e.app.files.publish(
      stage,
      "objects/draft-only-snapshot.pdf",
    );
    await stage.discard();
    const draftAssetId = randomUUID();
    await e.app.database.putLiteratureAsset({
      literature_asset_id: randomUUID(),
      literature_id: draftPaper,
      asset: parseAsset({
        asset_id: draftAssetId,
        sha256: published.sha256,
        size_bytes: published.size,
        media_type: "application/pdf",
        path: "objects/draft-only-snapshot.pdf",
      }),
      role: "primary-pdf",
      source_url: null,
      provenance: {
        provenance_id: randomUUID(),
        source_kind: "user",
        source_name: "fixture",
        source_record_id: null,
        observed_at: "2026-12-20T00:00:00Z",
        input_sha256: published.sha256,
        parameters_sha256: null,
      },
    });
    await e.app.documentProcessing.parseDocuments({
      ...e.rawParseRequest,
      literature_id: draftPaper,
      asset_id: draftAssetId,
      asset_sha256: published.sha256,
    });

    // Drop tags on e.id so it is ASSET_READY (not READY) while material_level = proofread.
    const raw = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      raw
        .prepare("DELETE FROM literature_tag_items WHERE literature_id=?")
        .run(e.id);
      raw
        .prepare("DELETE FROM literature_tag_assignments WHERE literature_id=?")
        .run(e.id);
    } finally {
      raw.close();
    }
    expect((await e.app.archive.status(e.id)).status).toBe("ASSET_READY");
    expect((await e.app.archive.status(e.id)).material_level).toBe("proofread");
    expect((await e.app.archive.status(draftPaper)).material_level).toBe(
      "text",
    );

    const textSnap = await e.app.snapshots.create({
      kind: "literatures",
      literature_ids: [e.id, draftPaper, nonePaper],
      min_material_level: "text",
    });
    expect(textSnap.min_material_level).toBe("text");
    expect(textSnap.member_count).toBe(2);
    expect(textSnap.excluded).toEqual([
      { literature_id: nonePaper, reason: "needs-text" },
    ]);

    const proofreadSnap = await e.app.snapshots.create({
      kind: "literatures",
      literature_ids: [e.id, draftPaper, nonePaper],
      min_material_level: "proofread",
    });
    expect(proofreadSnap.min_material_level).toBe("proofread");
    expect(proofreadSnap.member_count).toBe(1);
    expect(proofreadSnap.excluded).toHaveLength(2);
    expect(proofreadSnap.excluded).toEqual(
      expect.arrayContaining([
        { literature_id: draftPaper, reason: "needs-proofread" },
        { literature_id: nonePaper, reason: "needs-proofread" },
      ]),
    );

    const listed = await e.app.snapshots.list({ after: null, limit: 10 });
    expect(
      Object.fromEntries(
        listed.items.map((item) => [item.snapshot_id, item.min_material_level]),
      ),
    ).toEqual({
      [textSnap.snapshot_id]: "text",
      [proofreadSnap.snapshot_id]: "proofread",
    });
  } finally {
    await e.close();
  }
}, 40_000);

it("keeps status out of ARCHIVING and allows processors while lane 2 is running", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("lane1-ready");

    const enteredLane2 = createGate();
    const releaseLane2 = createGate();
    const unused = async () => {
      throw new Error("unused");
    };
    const orchestrator = new ArchiveOrchestrator(e.app.database, {
      proofread: { build: unused },
      documents: { publish: unused },
      structure: { build: unused },
      metadata: { build: unused },
      references: { build: unused },
      tags: e.app.tags,
      metadataFields: e.app.metadataFields,
      layers: {
        language: "en",
        originalSha256: async () => null,
        translationSha256: async () => null,
        translationCurrent: async () => true,
        build: async () => {
          enteredLane2.release();
          await releaseLane2.promise;
          const zeroUsage = {
            calls: 0,
            compaction_calls: 0,
            input_tokens: 0,
            output_tokens: 0,
            usage_complete: true,
          };
          return {
            status: "complete",
            layers_id: randomUUID(),
            sha256: "e".repeat(64),
            usage: zeroUsage,
          } as never;
        },
      },
      method_sha256: "a".repeat(64),
    });

    const req: ArchiveBuildRequest = {
      schema_version: 2,
      literature_id: e.id,
      mode: "full",
      from_step: "layers",
      retry_page_indexes: null,
    };
    const vocabBefore = (await e.app.tags.state()).version;
    const lane2Promise = orchestrator.buildLane2(req, vocabBefore);
    await enteredLane2.promise;

    try {
      const archiveStatus = await e.app.archive.status(e.id);
      expect(archiveStatus.running).toBe(false);
      expect(archiveStatus.lane2_running).toBe(true);
      expect(archiveStatus.status).toBe("READY");
      expect(archiveStatus.material_level).toBe("proofread");

      const detail = await e.app.library.detail(e.id);
      expect(detail.literature.status).toBe("READY");
      expect(detail.lane2_running).toBe(true);

      // Processors and snapshots remain usable during lane 2.
      e.setModel((input) => ({
        answer: "during-lane2",
        source_ids: [input.segments![0]!.segment_id],
        reason: null,
      }));
      const job = await e.app.processors!.submit({
        schema_version: 1,
        idempotency_key: "lane2-processor-run",
        name: "Lane2 processor",
        processor: { id: "labels", version: "2" },
        spec: { question: "Usable during lane 2?", answer_type: "string" },
        inputs: [{ kind: "literature", literature_id: e.id }],
      });
      await e.app.processingTasks!.run(job.job_id);
      const task = await e.app.processingTasks!.read(job.job_id);
      expect(task.failures).toEqual([]);
      const resId = (task.results[0] as { result: { result_id: string } })
        .result.result_id;
      const stored = await e.app.processorRead!.byId(resId);
      expect(stored!.input_text_level).toBe("proofread");

      const snap = await e.app.snapshots.create({
        kind: "literatures",
        literature_ids: [e.id],
      });
      expect(snap.member_count).toBe(1);
    } finally {
      releaseLane2.release();
      await lane2Promise.catch(() => undefined);
    }

    const afterStatus = await e.app.archive.status(e.id);
    expect(afterStatus.lane2_running).toBe(false);
    expect(afterStatus.status).toBe("READY");
    expect((await e.app.library.detail(e.id)).lane2_running).toBe(false);
  } finally {
    await e.close();
  }
}, 40_000);

it("leaves legacy processor_results.input_text_level NULL when applying material-level-gating addition", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-gating-mig-"));
  try {
    const priorDbPath = join(dir, "prior.sqlite");
    initializeCatalogWithoutAddition(
      priorDbPath,
      MATERIAL_LEVEL_GATING_ADDITION.name,
    );

    // Seed one historical processor_result and one historical snapshot before applying material-level-gating.
    const histResultId = randomUUID();
    const histSnapId = randomUUID();
    const histArtifactSha = "b".repeat(64);
    const seed = new DatabaseSync(priorDbPath);
    try {
      seed.exec("BEGIN IMMEDIATE");
      seed
        .prepare(
          "INSERT INTO artifact_objects(artifact_id,sha256,byte_size,media_type,relative_path) VALUES(?,?,128,'application/json','objects/hist-result.json')",
        )
        .run(randomUUID(), histArtifactSha);
      seed
        .prepare(
          "INSERT INTO processor_results(result_id,comparison_sha256,processor_id,processor_version,complete,producer,content_reference,content_sha256,content_size,content_media_type,created_at) VALUES(?,?,'labels','2',1,'internal','objects/hist-result.json',?,128,'application/json','2026-12-01T00:00:00.000Z')",
        )
        .run(histResultId, "c".repeat(64), histArtifactSha);
      seed
        .prepare(
          "INSERT INTO snapshots(snapshot_id,created_at,definition_json,content_sha256,member_count,excluded_count) VALUES(?,'2026-12-01T00:00:00.000Z','{}',?,0,0)",
        )
        .run(histSnapId, "d".repeat(64));
      seed.exec("COMMIT");
    } finally {
      seed.close();
    }

    await applyCatalogAddition(priorDbPath, MATERIAL_LEVEL_GATING_ADDITION);

    const check = new DatabaseSync(priorDbPath);
    try {
      const resRow = check
        .prepare(
          "SELECT input_text_level FROM processor_results WHERE result_id=?",
        )
        .get(histResultId) as { input_text_level: string | null };
      expect(resRow.input_text_level).toBeNull();
      const snapRow = check
        .prepare("SELECT min_material_level FROM snapshots WHERE snapshot_id=?")
        .get(histSnapId) as { min_material_level: string };
      expect(snapRow.min_material_level).toBe("proofread");
      const laneCol = (
        check.prepare("PRAGMA table_xinfo(archive_runs)").all() as Array<{
          name: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === "lane");
      expect(laneCol).toMatchObject({
        name: "lane",
        notnull: 0,
        dflt_value: null,
      });
    } finally {
      check.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
