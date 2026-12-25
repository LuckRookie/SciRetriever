import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARCHIVE_LANE_1_STEPS,
  ARCHIVE_LANE_2_STEPS,
  parseTaskProgress,
  type ArchiveStep,
} from "@sciretriever/contracts";
import {
  ARCHIVE_LANE_CONCURRENCY,
  ProcessingTaskService,
} from "../src/application/jobs/processing.js";
import { ExecutionQueue } from "../src/application/jobs/service.js";
import {
  ArchiveOrchestrator,
  type ArchiveRuntime,
} from "../src/archive/orchestrator.js";
import { createTaskReader } from "../src/entry/task-read.js";
import { ExecutionRepository } from "../src/storage/execution/repository.js";
import { initializeCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import { CatalogWriteAdmission } from "../src/storage/write-admission.js";

interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

function createGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function waitAbortable(
  gate: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(
      Object.assign(new Error("aborted"), { code: "archive-cancelled" }),
    );
  return new Promise<void>((resolve, reject) => {
    const onAbort = () =>
      reject(
        Object.assign(new Error("aborted"), { code: "archive-cancelled" }),
      );
    signal?.addEventListener("abort", onAbort, { once: true });
    gate.then(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitUntil timed out");
}

interface SeededPaper {
  readonly literatureId: string;
  readonly assetId: string;
  readonly proofreadId: string;
  readonly documentVersionId: string;
  readonly annotationId: string;
}

function seedPapers(
  dbPath: string,
  count: number,
  options: { readonly failRenderAt?: readonly number[] } = {},
): readonly SeededPaper[] {
  const failRender = new Set(options.failRenderAt ?? []);
  const db = new DatabaseSync(dbPath);
  const now = "2026-12-08T00:00:00.000Z";
  const tagId = randomUUID();
  const methodSha = "a".repeat(64);
  const papers: SeededPaper[] = [];
  try {
    db.exec("BEGIN");
    db.prepare(
      "INSERT INTO tags(tag_id,parent_id,status,merged_into,locked,created_vocab_version,backfilled_vocab_version,row_json) VALUES(?,NULL,'active',NULL,0,1,1,?)",
    ).run(tagId, JSON.stringify({ tag_id: tagId, name: "Synthetic" }));

    for (let i = 0; i < count; i++) {
      const metaId = randomUUID();
      const litId = randomUUID();
      const assetId = randomUUID();
      const provId = randomUUID();
      const rawParseId = randomUUID();
      const proofreadId = randomUUID();
      const docId = randomUUID();
      const docVersionId = randomUUID();
      const annotationId = randomUUID();
      const hex = (i + 1).toString(16).padStart(2, "0");
      const assetSha = `11${hex}${"0".repeat(60)}`;
      const metaSha = `22${hex}${"0".repeat(60)}`;
      const rawSha = `33${hex}${"0".repeat(60)}`;
      const proofSha = `44${hex}${"0".repeat(60)}`;
      const mdSha = `55${hex}${"0".repeat(60)}`;
      const structSha = `66${hex}${"0".repeat(60)}`;
      const reprSha = `77${hex}${"0".repeat(60)}`;
      const annSha = `88${hex}${"0".repeat(60)}`;
      const assignSha = `99${hex}${"0".repeat(60)}`;

      db.prepare(
        "INSERT INTO meta_literatures(meta_literature_id,representative_literature_id) VALUES(?,?)",
      ).run(metaId, litId);

      db.prepare(
        "INSERT INTO literatures(literature_id,meta_literature_id,version_role) VALUES(?,?,'published')",
      ).run(litId, metaId);

      db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,abstract,publication_date,publication_year,publication_form,article_kind,language,venue,publisher,volume,issue,pages) VALUES(?,1,?,?,NULL,'2026-01-01',2026,'journal-article','research-article','en','Synthetic Journal','Synthetic',NULL,NULL,NULL)",
      ).run(litId, metaSha, `Synthetic Paper ${i + 1}`);

      db.prepare(
        "INSERT INTO literature_metadata_authors(literature_id,ordinal,kind,display_name) VALUES(?,0,'person','Ada Author')",
      ).run(litId);

      const addArtifact = (path: string, sha: string, mediaType: string) =>
        db
          .prepare(
            "INSERT INTO artifact_objects(artifact_id,sha256,byte_size,media_type,relative_path) VALUES(?,?,100,?,?)",
          )
          .run(randomUUID(), sha, mediaType, path);

      addArtifact(`objects/p${i}.pdf`, assetSha, "application/pdf");
      addArtifact(`objects/raw-${i}.json`, rawSha, "application/json");
      addArtifact(`objects/proof-${i}.json`, proofSha, "application/json");
      addArtifact(`objects/doc-${i}.md`, mdSha, "text/markdown");
      addArtifact(`objects/struct-${i}.json`, structSha, "application/json");
      addArtifact(`objects/ann-${i}.json`, annSha, "application/json");

      db.prepare(
        "INSERT INTO provenances(provenance_id,source_kind,source_name,source_record_id,observed_at,input_sha256,parameters_sha256) VALUES(?,'user','fixture',NULL,?,?,NULL)",
      ).run(provId, now, assetSha);

      db.prepare(
        "INSERT INTO assets(asset_id,sha256,size_bytes,media_type,relative_path) VALUES(?,?,100,'application/pdf',?)",
      ).run(assetId, assetSha, `objects/p${i}.pdf`);

      db.prepare(
        "INSERT INTO literature_assets(literature_asset_id,literature_id,asset_id,role,provenance_id,source_url) VALUES(?,?,?,'primary-pdf',?,NULL)",
      ).run(randomUUID(), litId, assetId, provId);

      db.prepare(
        "INSERT INTO raw_parses(raw_parse_id,source_asset_id,source_sha256,profile,parameters_sha256,result_sha256,manifest_reference,manifest_sha256,manifest_size,manifest_media_type,created_at) VALUES(?,?,?,'vlm-engine',?,?,?,?,100,'application/json',?)",
      ).run(
        rawParseId,
        assetId,
        assetSha,
        methodSha,
        rawSha,
        `objects/raw-${i}.json`,
        rawSha,
        now,
      );

      db.prepare(
        "INSERT INTO raw_parse_current(source_asset_id,source_sha256,profile,raw_parse_id,last_failure_code,last_parameters_sha256) VALUES(?,?,'vlm-engine',?,NULL,NULL)",
      ).run(assetId, assetSha, rawParseId);

      if (!failRender.has(i)) {
        db.prepare(
          "INSERT INTO proofread_versions(proofread_id,part_asset_id,part_sha256,content_sha256,status,manifest_reference,manifest_sha256,manifest_size,manifest_media_type,created_at) VALUES(?,?,?,?,'complete',?,?,100,'application/json',?)",
        ).run(
          proofreadId,
          assetId,
          assetSha,
          proofSha,
          `objects/proof-${i}.json`,
          proofSha,
          now,
        );

        db.prepare(
          "INSERT INTO proofread_current(part_asset_id,manual_revision,part_sha256,proofread_id,revision) VALUES(?,0,?,?,1)",
        ).run(assetId, assetSha, proofreadId);

        db.prepare(
          "INSERT INTO document_versions(document_version_id,document_id,schema_version,literature_id,source_asset_id,source_sha256,source_byte_size,source_media_type,source_artifact_path,builder_version,locator_scheme,representation_sha256,markdown_artifact_path,markdown_sha256,markdown_byte_size,markdown_media_type,structure_artifact_path,structure_sha256,structure_byte_size,structure_media_type,proofread_id,proofread_content_sha256,created_at) VALUES(?,?,2,?,?,?,100,'application/pdf',?,'source-order-leaves-v4','utf8-byte-range',?,?,?,100,'text/markdown',?,?,100,'application/json',?,?,?)",
        ).run(
          docVersionId,
          docId,
          litId,
          assetId,
          assetSha,
          `objects/p${i}.pdf`,
          reprSha,
          `objects/doc-${i}.md`,
          mdSha,
          `objects/struct-${i}.json`,
          structSha,
          proofreadId,
          proofSha,
          now,
        );

        db.prepare(
          "INSERT INTO document_defaults(document_id,document_version_id,revision) VALUES(?,?,1)",
        ).run(docId, docVersionId);

        db.prepare(
          "INSERT INTO structure_annotations(annotation_id,structure_satisfied,document_version_id,method_sha256,manual_revision,manifest_reference,manifest_sha256,manifest_size,manifest_media_type,created_at) VALUES(?,1,?,?,0,?,?,100,'application/json',?)",
        ).run(
          annotationId,
          docVersionId,
          methodSha,
          `objects/ann-${i}.json`,
          annSha,
          now,
        );

        db.prepare(
          "INSERT INTO structure_annotation_current(document_version_id,annotation_id,revision) VALUES(?,?,1)",
        ).run(docVersionId, annotationId);

        db.prepare(
          "INSERT INTO literature_tag_assignments(literature_id,revision,vocab_version,assignment_sha256,row_json) VALUES(?,1,1,?,?)",
        ).run(
          litId,
          assignSha,
          JSON.stringify({ items: [{ tag_id: tagId, origin: "auto" }] }),
        );

        db.prepare(
          "INSERT INTO literature_tag_items(literature_id,tag_id,rank,locked) VALUES(?,?,1,0)",
        ).run(litId, tagId);
      }

      papers.push({
        literatureId: litId,
        assetId,
        proofreadId,
        documentVersionId: docVersionId,
        annotationId,
      });
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return papers;
}

interface TwoLaneEnv {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: SqliteWorker;
  readonly repository: ExecutionRepository;
  readonly queue: ExecutionQueue;
  readonly tasks: ReturnType<typeof createTaskReader>;
  readonly papers: readonly SeededPaper[];
  createService(
    hooks?: StepHooks,
    lane1?: number,
    lane2?: number,
  ): ProcessingTaskService;
  close(): Promise<void>;
}

interface StepHooks {
  readonly onStep?: (
    step: ArchiveStep,
    literatureId: string,
    signal?: AbortSignal,
    language?: string,
  ) => Promise<void>;
}

async function createTwoLaneEnv(
  paperCount: number,
  options: { readonly failRenderAt?: readonly number[] } = {},
): Promise<TwoLaneEnv> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-two-lanes-"));
  const dbPath = join(dir, "catalog.sqlite");
  await initializeCatalogSchema(dbPath);
  const papers = seedPapers(dbPath, paperCount, options);
  const byLit = new Map(papers.map((p) => [p.literatureId, p]));
  const byAsset = new Map(papers.map((p) => [p.assetId, p]));
  const writes = new CatalogWriteAdmission(dbPath, { waitMs: 10_000 });
  const db = new SqliteWorker(dbPath, writes);
  const repository = new ExecutionRepository(db);
  const queue = new ExecutionQueue(repository);
  const tasks = createTaskReader(repository);

  const translatedShas = new Map<string, string>();
  const createService = (
    hooks: StepHooks = {},
    lane1 = 2,
    lane2 = 2,
  ): ProcessingTaskService => {
    const methodSha = "a".repeat(64);
    const runtime: ArchiveRuntime = {
      method_sha256: methodSha,
      archiveProfile: "vlm-engine",
      text: {
        arrange: async (assetId, _mode, signal) => {
          const paper = byAsset.get(assetId)!;
          await hooks.onStep?.("arrange", paper.literatureId, signal);
          return {
            proofread_id: paper.proofreadId,
            arrangement_id: randomUUID(),
            usage: {
              calls: 1,
              compaction_calls: 0,
              input_tokens: 10,
              output_tokens: 10,
              usage_complete: true,
              elapsed_ms: 1,
            },
            reused: false,
            long_document: null,
            classification: null,
          };
        },
        proofread: async (assetId, _mode, _retry, signal) => {
          const paper = byAsset.get(assetId)!;
          await hooks.onStep?.("proofread", paper.literatureId, signal);
          return {
            proofread_id: paper.proofreadId,
            arrangement_id: randomUUID(),
            usage: {
              calls: 1,
              compaction_calls: 0,
              input_tokens: 10,
              output_tokens: 10,
              usage_complete: true,
              elapsed_ms: 1,
            },
            pages: [],
            issues: [],
            long_document: null,
            stop: null,
          };
        },
        render: async (literatureId, _assetId, signal) => {
          const paper = byLit.get(literatureId)!;
          await hooks.onStep?.("render", literatureId, signal);
          return {
            document_version_id: paper.documentVersionId,
            annotation_id: paper.annotationId,
            structure_satisfied: true,
            index_status: "scheduled",
            usage: {
              calls: 0,
              compaction_calls: 0,
              input_tokens: 0,
              output_tokens: 0,
              usage_complete: true,
              elapsed_ms: 1,
            },
          } as unknown as Awaited<
            ReturnType<NonNullable<ArchiveRuntime["text"]>["render"]>
          >;
        },
      },
      proofread: {
        build: async () => {
          throw new Error("unused");
        },
      },
      documents: {
        publish: async () => {
          throw new Error("unused");
        },
      },
      structure: {
        build: async () => {
          throw new Error("unused");
        },
      },
      metadata: {
        build: async (input, signal) => {
          const litId =
            typeof input === "object" &&
            input !== null &&
            "literature_id" in input &&
            typeof input.literature_id === "string"
              ? input.literature_id
              : "";
          await hooks.onStep?.("metadata", litId, signal);
          return {
            status: "done",
            missing: [],
            usage: { calls: 1, input_tokens: 10, output_tokens: 10 },
          } as unknown as Awaited<
            ReturnType<ArchiveRuntime["metadata"]["build"]>
          >;
        },
      },
      references: {
        build: async (input, signal) => {
          const litId =
            typeof input === "object" &&
            input !== null &&
            "literature_id" in input &&
            typeof input.literature_id === "string"
              ? input.literature_id
              : "";
          await hooks.onStep?.("references", litId, signal);
          return {
            total: 1,
            usage: { calls: 0, input_tokens: 0, output_tokens: 0 },
          } as unknown as Awaited<
            ReturnType<ArchiveRuntime["references"]["build"]>
          >;
        },
      },
      tags: {
        build: async (input, signal) => {
          const litId =
            typeof input === "object" &&
            input !== null &&
            "literature_id" in input &&
            typeof input.literature_id === "string"
              ? input.literature_id
              : "";
          await hooks.onStep?.("tags", litId, signal);
          return {
            usage: { calls: 1, input_tokens: 10, output_tokens: 10 },
          } as unknown as Awaited<ReturnType<ArchiveRuntime["tags"]["build"]>>;
        },
        state: async () =>
          ({ version: 1 }) as unknown as Awaited<
            ReturnType<ArchiveRuntime["tags"]["state"]>
          >,
        assignment: async (literatureId) =>
          ({
            assignment_sha256: `99${(papers.findIndex((p) => p.literatureId === literatureId) + 1).toString(16).padStart(2, "0")}${"0".repeat(60)}`,
            items: [{ tag_id: "t1" }],
          }) as unknown as Awaited<
            ReturnType<ArchiveRuntime["tags"]["assignment"]>
          >,
        consolidate: async () =>
          ({}) as unknown as Awaited<
            ReturnType<ArchiveRuntime["tags"]["consolidate"]>
          >,
      },
      metadataFields: {
        read: async (literatureId) => {
          const idx = papers.findIndex((p) => p.literatureId === literatureId);
          return {
            metadata_revision: 1,
            metadata_sha256: `22${(idx + 1).toString(16).padStart(2, "0")}${"0".repeat(60)}`,
          } as unknown as Awaited<
            ReturnType<ArchiveRuntime["metadataFields"]["read"]>
          >;
        },
      },
      layers: {
        language: "zh-Hans",
        build: async (input, signal) => {
          await hooks.onStep?.("layers", input.literature_id, signal);
          return {
            layers: { status: "done" },
            usage: { calls: 1, input_tokens: 10, output_tokens: 10 },
          } as unknown as Awaited<
            ReturnType<NonNullable<ArchiveRuntime["layers"]>["build"]>
          >;
        },
        translationSha256: async () => null,
        originalSha256: async () => "b".repeat(64),
        translationCurrent: async () => false,
      },
      translate: {
        language: "zh-Hans",
        existing: async () => null,
        translateText: async () => {
          throw new Error("unused");
        },
        carryOver: async () => undefined,
        build: async (input, signal) => {
          const lang = input.target_language ?? "zh-Hans";
          await hooks.onStep?.("translate", input.literature_id, signal, lang);
          translatedShas.set(
            `${input.document_version_id}:${lang}`,
            "c".repeat(64),
          );
          return {
            translation: { status: "complete" },
            usage: { calls: 1, input_tokens: 10, output_tokens: 10 },
          } as unknown as Awaited<
            ReturnType<NonNullable<ArchiveRuntime["translate"]>["build"]>
          >;
        },
      },
      align: {
        language: "zh-Hans",
        translationSha256: async (docVersionId, _contentVersion, lang) =>
          translatedShas.get(`${docVersionId}:${lang}`) ?? null,
        build: async (input, signal) => {
          await hooks.onStep?.(
            "align",
            input.literature_id,
            signal,
            input.target_language ?? "zh-Hans",
          );
          return {
            alignment: { status: "complete" },
            usage: { calls: 1, input_tokens: 10, output_tokens: 10 },
          } as unknown as Awaited<
            ReturnType<NonNullable<ArchiveRuntime["align"]>["build"]>
          >;
        },
      },
    };
    const orchestrator = new ArchiveOrchestrator(db, runtime);
    return new ProcessingTaskService(
      repository,
      queue,
      {
        archive: orchestrator,
        documents: {
          parseDocuments: async () => {
            throw new Error("unused");
          },
        },
        identity: null,
      },
      null,
      `boot-${randomUUID()}`,
      lane1,
      lane2,
    );
  };

  return {
    dir,
    dbPath,
    db,
    repository,
    queue,
    tasks,
    papers,
    createService,
    close: async () => {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const envs: TwoLaneEnv[] = [];
afterEach(async () => {
  while (envs.length) await envs.pop()!.close();
});

describe("archive two-lane scheduling", () => {
  it("defines default lane concurrencies as 4 and 4 in a single constant", () => {
    expect(ARCHIVE_LANE_CONCURRENCY).toEqual({ lane1: 4, lane2: 4 });
  });

  it("advances progress.published ahead of progress.done, starts later papers before earlier translations finish, and caps each lane", async () => {
    const env = await createTwoLaneEnv(6);
    envs.push(env);
    const lane1Limit = 2;
    const lane2Limit = 2;
    const lane1Active = new Set<string>();
    const lane2Active = new Set<string>();
    let lane1Peak = 0;
    let lane2Peak = 0;
    const perPaperSteps = new Map<string, ArchiveStep[]>();
    const lane2Started = new Set<string>();
    const lane1Finished = new Set<string>();
    const lane2Gate = createGate();

    const service = env.createService(
      {
        onStep: async (step, litId, signal) => {
          const list = perPaperSteps.get(litId) ?? [];
          list.push(step);
          perPaperSteps.set(litId, list);
          if ((ARCHIVE_LANE_1_STEPS as readonly string[]).includes(step)) {
            lane1Active.add(litId);
            lane1Peak = Math.max(lane1Peak, lane1Active.size);
            await new Promise((r) => setTimeout(r, 15));
            if (step === "tags") {
              lane1Active.delete(litId);
              lane1Finished.add(litId);
            }
          } else {
            lane2Active.add(litId);
            lane2Peak = Math.max(lane2Peak, lane2Active.size);
            lane2Started.add(litId);
            // Slow lane 2: hold all three lane 2 steps behind the gate.
            await waitAbortable(lane2Gate.promise, signal);
            if (step === "align") lane2Active.delete(litId);
          }
        },
      },
      lane1Limit,
      lane2Limit,
    );

    const job = await service.submit({
      schema_version: 1,
      idempotency_key: "two-lanes-overlap",
      operations: env.papers.map((p) => ({
        operation: "build-archive",
        request: {
          schema_version: 2,
          literature_id: p.literatureId,
          mode: "full",
          from_step: null,
        },
      })),
    });
    const runPromise = service.run(job.job_id);

    // Wait until all 6 papers have finished lane 1 while lane 2 is still gated.
    await waitUntil(async () => {
      const listed = await env.tasks.list(10);
      const item = listed.tasks.find((t) => t.job_id === job.job_id);
      return item?.progress.published === 6;
    });

    // While earlier papers are still blocked inside lane 2, all 6 papers already
    // finished lane 1 and later papers ran lane 1 without waiting for translation.
    expect(lane1Finished.size).toBe(6);
    expect(lane2Active.size).toBe(lane2Limit);
    expect(lane2Started.size).toBe(lane2Limit);
    expect(lane1Peak).toBeLessThanOrEqual(lane1Limit);
    expect(lane2Peak).toBeLessThanOrEqual(lane2Limit);

    const midList = (await env.tasks.list(10)).tasks.find(
      (t) => t.job_id === job.job_id,
    )!;
    const midRead = await env.tasks.read(job.job_id);
    const midServiceRead = await service.read(job.job_id);
    expect(parseTaskProgress(midList.progress)).toEqual({
      total: 6,
      done: 0,
      published: 6,
    });
    expect(midRead.progress).toEqual({ total: 6, done: 0, published: 6 });
    expect(midServiceRead.progress).toEqual({
      total: 6,
      done: 0,
      published: 6,
    });

    // Release lane 2 and wait for full completion.
    lane2Gate.release();
    const done = await runPromise;
    expect(done.job.status).toBe("completed");
    expect(done.progress).toEqual({ total: 6, done: 6, published: 6 });
    const endList = (await env.tasks.list(10)).tasks.find(
      (t) => t.job_id === job.job_id,
    )!;
    expect(endList.progress).toEqual({ total: 6, done: 6, published: 6 });

    // Neither lane exceeded its concurrency cap.
    expect(lane1Peak).toBeLessThanOrEqual(lane1Limit);
    expect(lane2Peak).toBeLessThanOrEqual(lane2Limit);

    // Every paper ran lane 1 then lane 2 in exact canonical serial order.
    for (const paper of env.papers) {
      expect(perPaperSteps.get(paper.literatureId)).toEqual([
        ...ARCHIVE_LANE_1_STEPS,
        ...ARCHIVE_LANE_2_STEPS,
      ]);
    }
  });

  it("keeps papers that fail before render out of lane 2, while render-succeeded metadata failures still enter lane 2", async () => {
    const env = await createTwoLaneEnv(4, { failRenderAt: [1, 2] });
    envs.push(env);
    const [pOk, pRenderFail, pProofreadFail, pMetaFail] = env.papers;
    const lane2Entered = new Set<string>();

    const service = env.createService({
      onStep: async (step, litId) => {
        if ((ARCHIVE_LANE_2_STEPS as readonly string[]).includes(step)) {
          lane2Entered.add(litId);
        }
        if (litId === pRenderFail!.literatureId && step === "render") {
          throw Object.assign(new Error("render boom"), {
            code: "render-failed",
          });
        }
        if (litId === pProofreadFail!.literatureId && step === "proofread") {
          throw Object.assign(new Error("proofread boom"), {
            code: "proofread-failed",
          });
        }
        if (litId === pMetaFail!.literatureId && step === "metadata") {
          throw Object.assign(new Error("metadata boom"), {
            code: "metadata-missing",
          });
        }
      },
    });

    const job = await service.submit({
      schema_version: 1,
      idempotency_key: "lane1-failure-routing",
      operations: env.papers.map((p) => ({
        operation: "build-archive",
        request: {
          schema_version: 2,
          literature_id: p.literatureId,
          mode: "full",
          from_step: null,
        },
      })),
    });
    const done = await service.run(job.job_id);
    expect(done.job.status).toBe("failed");

    // Only papers whose render succeeded entered lane 2 and counted in published.
    expect(lane2Entered.has(pOk!.literatureId)).toBe(true);
    expect(lane2Entered.has(pMetaFail!.literatureId)).toBe(true);
    expect(lane2Entered.has(pRenderFail!.literatureId)).toBe(false);
    expect(lane2Entered.has(pProofreadFail!.literatureId)).toBe(false);

    expect(done.progress).toEqual({ total: 4, done: 4, published: 2 });
    const listed = (await env.tasks.list(10)).tasks.find(
      (t) => t.job_id === job.job_id,
    )!;
    expect(listed.progress).toEqual({ total: 4, done: 4, published: 2 });

    const renderFailState = await env.db.archive<{
      issues: { step: string; skipped_steps: string[] }[];
    }>("state", { literature_id: pRenderFail!.literatureId });
    expect(
      renderFailState.issues.find((i) => i.step === "render")?.skipped_steps,
    ).toEqual([
      "metadata",
      "references",
      "tags",
      "layers",
      "translate",
      "align",
    ]);
  });

  it("cancels both lane 1 and lane 2 simultaneously", async () => {
    const env = await createTwoLaneEnv(6);
    envs.push(env);
    const lane2Gate = createGate();
    const lane1HoldGate = createGate();
    const inLane2 = new Set<string>();
    const inLane1Hold = new Set<string>();
    const abortedSteps: string[] = [];
    const startedPapers = new Set<string>();

    const service = env.createService(
      {
        onStep: async (step, litId, signal) => {
          startedPapers.add(litId);
          // Let first two papers breeze through lane 1 and block in lane 2;
          // hold papers 3 & 4 inside lane 1 (proofread) so both lanes are busy.
          const idx = env.papers.findIndex((p) => p.literatureId === litId);
          if (idx >= 2 && step === "proofread") {
            inLane1Hold.add(litId);
            try {
              await waitAbortable(lane1HoldGate.promise, signal);
            } catch (err) {
              abortedSteps.push(`lane1:${idx}:${step}`);
              throw err;
            }
          }
          if (step === "translate") {
            inLane2.add(litId);
            try {
              await waitAbortable(lane2Gate.promise, signal);
            } catch (err) {
              abortedSteps.push(`lane2:${idx}:${step}`);
              throw err;
            }
          }
        },
      },
      2,
      2,
    );

    const job = await service.submit({
      schema_version: 1,
      idempotency_key: "cancel-both-lanes",
      operations: env.papers.map((p) => ({
        operation: "build-archive",
        request: {
          schema_version: 2,
          literature_id: p.literatureId,
          mode: "full",
          from_step: null,
        },
      })),
    });
    await service.start(job.job_id);

    await waitUntil(() => inLane2.size === 2 && inLane1Hold.size === 2);

    const cancelled = await service.control(job.job_id, "cancel");
    expect(cancelled.job.status).toBe("cancelled");
    expect(abortedSteps.filter((s) => s.startsWith("lane1:"))).toHaveLength(2);
    expect(abortedSteps.filter((s) => s.startsWith("lane2:"))).toHaveLength(2);
    // Papers 5 & 6 never started.
    expect(startedPapers.size).toBe(4);
    expect(cancelled.progress).toEqual({ total: 6, done: 0, published: 2 });
  });

  it("resumes paused jobs from step receipts so lane-1-completed papers go directly into lane 2", async () => {
    const env = await createTwoLaneEnv(4);
    envs.push(env);
    let pausedPhase = true;
    const lane2Gate = createGate();
    const lane1Gate = createGate();
    const inLane2Translate = new Set<string>();
    const inLane1Proofread = new Set<string>();
    const lane1Calls = new Map<string, number>();
    const lane2Calls = new Map<string, ArchiveStep[]>();

    const service = env.createService(
      {
        onStep: async (step, litId, signal) => {
          const idx = env.papers.findIndex((p) => p.literatureId === litId);
          if ((ARCHIVE_LANE_1_STEPS as readonly string[]).includes(step)) {
            lane1Calls.set(litId, (lane1Calls.get(litId) ?? 0) + 1);
            if (pausedPhase && idx >= 2 && step === "proofread") {
              inLane1Proofread.add(litId);
              await waitAbortable(lane1Gate.promise, signal);
            }
          } else {
            const list = lane2Calls.get(litId) ?? [];
            list.push(step);
            lane2Calls.set(litId, list);
            if (pausedPhase && step === "translate") {
              inLane2Translate.add(litId);
              await waitAbortable(lane2Gate.promise, signal);
            }
          }
        },
      },
      2,
      2,
    );

    const job = await service.submit({
      schema_version: 1,
      idempotency_key: "pause-resume-receipts",
      operations: env.papers.map((p) => ({
        operation: "build-archive",
        request: {
          schema_version: 2,
          literature_id: p.literatureId,
          mode: "full",
          from_step: null,
        },
      })),
    });
    await service.start(job.job_id);
    // Papers 0 & 1 finish lane 1 and layers, then block in translate;
    // papers 2 & 3 block in lane 1 proofread.
    await waitUntil(
      () => inLane2Translate.size === 2 && inLane1Proofread.size === 2,
    );

    const paused = await service.control(job.job_id, "pause");
    expect(paused.job.status).toBe("paused");
    expect(paused.progress).toEqual({ total: 4, done: 0, published: 2 });

    const p0Lane1Before = lane1Calls.get(env.papers[0]!.literatureId)!;
    const p1Lane1Before = lane1Calls.get(env.papers[1]!.literatureId)!;
    expect(p0Lane1Before).toBe(ARCHIVE_LANE_1_STEPS.length);
    expect(p1Lane1Before).toBe(ARCHIVE_LANE_1_STEPS.length);
    // Reset lane 2 call log to inspect what runs after resume.
    lane2Calls.clear();
    pausedPhase = false;
    lane1Gate.release();
    lane2Gate.release();

    await service.control(job.job_id, "resume");
    const completed = await service.run(job.job_id);
    expect(completed.job.status).toBe("completed");
    expect(completed.progress).toEqual({ total: 4, done: 4, published: 4 });

    // Papers 0 & 1 went straight into lane 2 without re-running ANY lane 1 step.
    expect(lane1Calls.get(env.papers[0]!.literatureId)).toBe(p0Lane1Before);
    expect(lane1Calls.get(env.papers[1]!.literatureId)).toBe(p1Lane1Before);
    // Papers 0 & 1 already completed `layers` before pause, so resume ran only `translate` and `align`.
    expect(lane2Calls.get(env.papers[0]!.literatureId)).toEqual([
      "translate",
      "align",
    ]);
    expect(lane2Calls.get(env.papers[1]!.literatureId)).toEqual([
      "translate",
      "align",
    ]);
    // Papers 2 & 3 completed lane 1 and all three lane 2 steps.
    expect(lane2Calls.get(env.papers[2]!.literatureId)).toEqual([
      "layers",
      "translate",
      "align",
    ]);
    expect(lane2Calls.get(env.papers[3]!.literatureId)).toEqual([
      "layers",
      "translate",
      "align",
    ]);
  });

  it("recovers from a crash with orphaned running archive_runs and routes receipt-complete lane 1 papers straight to lane 2", async () => {
    const env = await createTwoLaneEnv(2);
    envs.push(env);
    const [p0, p1] = env.papers;

    // First run builds p0 through lane 1 (fail translate so lane 1 receipts are
    // durable while lane 2 is unfinished).
    const firstService = env.createService({
      onStep: async (step, litId) => {
        if (litId === p0!.literatureId && step === "translate") {
          throw Object.assign(new Error("transient"), {
            code: "translation-unavailable",
          });
        }
      },
    });
    const prepJob = await firstService.submit({
      schema_version: 1,
      idempotency_key: "crash-prep",
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: p0!.literatureId,
            mode: "full",
            from_step: null,
          },
        },
      ],
    });
    await firstService.run(prepJob.job_id);

    // Submit a brand new batch job for [p0, p1] and simulate a crash where p0's
    // archive_runs row was left 'running' without an archive-lane1-published event.
    const lane1Calls = new Map<string, number>();
    const lane2Steps = new Map<string, ArchiveStep[]>();
    const secondService = env.createService({
      onStep: async (step, litId) => {
        if ((ARCHIVE_LANE_1_STEPS as readonly string[]).includes(step)) {
          lane1Calls.set(litId, (lane1Calls.get(litId) ?? 0) + 1);
        } else {
          const list = lane2Steps.get(litId) ?? [];
          list.push(step);
          lane2Steps.set(litId, list);
        }
      },
    });

    const batchJob = await secondService.submit({
      schema_version: 1,
      idempotency_key: "crash-recovery-batch",
      operations: [p0!, p1!].map((p) => ({
        operation: "build-archive",
        request: {
          schema_version: 2,
          literature_id: p.literatureId,
          mode: "full",
          from_step: null,
        },
      })),
    });
    await env.db.archive("begin", {
      literature_id: p0!.literatureId,
      asset_id: p0!.assetId,
      mode: "full",
      run_id: randomUUID(),
      job_id: batchJob.job_id,
    });
    await env.repository.updateJob(batchJob.job_id, "running");

    // Crash recovery clears the orphaned running archive_runs row and marks the job interrupted.
    await env.queue.recover();
    expect(await env.repository.getJobStatus(batchJob.job_id)).toBe(
      "interrupted",
    );

    await secondService.control(batchJob.job_id, "resume");
    const recovered = await secondService.run(batchJob.job_id);
    expect(recovered.job.status).toBe("completed");
    expect(recovered.progress).toEqual({ total: 2, done: 2, published: 2 });

    // p0 had complete lane 1 receipts, so it skipped lane 1 entirely (0 lane 1 calls)
    // and only ran the remaining lane 2 steps (`translate`, `align`; `layers` reused).
    expect(lane1Calls.get(p0!.literatureId) ?? 0).toBe(0);
    expect(lane2Steps.get(p0!.literatureId)).toEqual(["translate", "align"]);
    // p1 ran both lanes cleanly.
    expect(lane1Calls.get(p1!.literatureId)).toBe(ARCHIVE_LANE_1_STEPS.length);
    expect(lane2Steps.get(p1!.literatureId)).toEqual([
      "layers",
      "translate",
      "align",
    ]);
  });

  it("keeps translate_only working without lane 1 and omits progress.published for translate-only tasks", async () => {
    const env = await createTwoLaneEnv(1);
    envs.push(env);
    const [paper] = env.papers;

    // Seed arranged-v2 format via an initial build.
    const setup = env.createService();
    const initJob = await setup.submit({
      schema_version: 1,
      idempotency_key: "translate-only-setup",
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: paper!.literatureId,
            mode: "full",
            from_step: null,
          },
        },
      ],
    });
    await setup.run(initJob.job_id);

    const executed: string[] = [];
    const service = env.createService({
      onStep: async (step, _litId, _signal, lang) => {
        executed.push(lang ? `${step}:${lang}` : step);
      },
    });
    const onDemand = await service.submit({
      schema_version: 1,
      idempotency_key: "translate-only-ja",
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: paper!.literatureId,
            mode: "full",
            from_step: null,
            translate_only: "ja",
          },
        },
      ],
    });
    const result = await service.run(onDemand.job_id);
    expect(result.job.status).toBe("completed");
    expect(executed).toEqual(["translate:ja", "align:ja"]);
    expect(result.progress).toEqual({ total: 1, done: 1 });
    const listed = (await env.tasks.list(10)).tasks.find(
      (t) => t.job_id === onDemand.job_id,
    )!;
    expect(listed.progress).toEqual({ total: 1, done: 1 });
  });
});
