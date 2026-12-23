import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseLiterature } from "@sciretriever/contracts";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import {
  inspectJobPauseInfo,
  ProcessingTaskService,
} from "../src/application/jobs/processing.js";
import { RestartAdmission } from "../src/application/restart-admission.js";
import { ManagedConfigurationLifecycle } from "../src/configuration/apply.js";
import { createTaskReader } from "../src/entry/task-read.js";
import { ExecutionQueue } from "../src/application/jobs/service.js";
import {
  ExecutionRepository,
  normalizeExecutionPolicy,
  type CreateExecutionJobInput,
} from "../src/storage/execution/repository.js";
import {
  SqliteWorker,
  type ExecutionAttempt,
  type ExecutionEvent,
  type ExecutionJob,
  type ExecutionJobStatus,
  type ExecutionPolicySnapshot,
  type ExecutionTarget,
  type ExecutionTargetStage,
} from "../src/storage/sqlite/worker.js";
import { WriteAdmissionError } from "../src/storage/write-admission.js";

describe("durable product processing tasks", () => {
  it("reports a terminal conflict when completion wins the race with operator control", async () => {
    const env = await coreProcessingFixture({
      offline: true,
      analysisModel: false,
    });
    try {
      const job = await env.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "control-completion-race",
        operations: [
          { operation: "parse-documents", request: env.rawParseRequest },
        ],
      });
      const control = env.app.jobs!.controlJob.bind(env.app.jobs!);
      vi.spyOn(env.app.jobs!, "controlJob").mockImplementationOnce(
        async (...args) => {
          await env.app.jobs!.updateJob(
            job.job_id,
            "completed",
            "2026-11-19T00:00:00.000Z",
          );
          return control(...args);
        },
      );
      await expect(
        env.app.processingTasks!.control(job.job_id, "cancel"),
      ).rejects.toMatchObject({ code: "processing-terminal" });
      expect(await env.app.jobs!.getJob(job.job_id)).toMatchObject({
        status: "completed",
        finished_at: "2026-11-19T00:00:00.000Z",
      });
      expect(env.parseCalls).toBe(0);
    } finally {
      await env.close();
    }
  });

  it("persists a failed draft alongside successful raw profiles without failing the processing task", async () => {
    const env = await coreProcessingFixture({
      offline: true,
      textLayer: () => {
        throw new Error("Synthetic page tools unavailable");
      },
    });
    try {
      const job = await env.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "persist-failed-draft",
        operations: [
          { operation: "parse-documents", request: env.rawParseRequest },
        ],
      });
      const done = await env.app.processingTasks!.run(job.job_id);
      expect(done.job.status).toBe("completed");
      expect(done.failures).toEqual([]);
      expect(done.results).toMatchObject([
        {
          operation: "parse-documents",
          result: {
            profiles: [
              { profile: "pipeline", status: "published" },
              { profile: "vlm-engine", status: "published" },
            ],
            draft: { status: "failed", failure_code: "page-tools-unavailable" },
          },
        },
      ]);
      await env.reopen();
      expect((await env.app.processingTasks!.read(job.job_id)).results).toEqual(
        done.results,
      );
      expect(env.modelCalls).toBe(0);
    } finally {
      await env.close();
    }
  }, 30_000);
  it("does not misreport a business write conflict after admission as another runtime's ownership", async () => {
    const env = await coreProcessingFixture();
    try {
      const job = await env.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "write-after-admission",
        operations: [
          { operation: "parse-documents", request: env.rawParseRequest },
        ],
      });
      vi.spyOn(env.app.jobs!, "acquireLease").mockRejectedValueOnce(
        new WriteAdmissionError("write-admission-conflict"),
      );
      await expect(
        env.app.processingTasks!.run(job.job_id),
      ).rejects.toMatchObject({ code: "write-admission-conflict" });
      expect(await env.app.processingTasks!.read(job.job_id)).toMatchObject({
        job: { status: "interrupted" },
        runtime_failure: "processing-runtime-failed",
        failures: [{ code: "processing-runtime-failed" }],
      });
      expect(env.parseCalls).toBe(0);
      await env.app.processingTasks!.control(job.job_id, "retry");
      expect((await env.app.processingTasks!.run(job.job_id)).job.status).toBe(
        "completed",
      );
      expect(env.parseCalls).toBe(2);
    } finally {
      await env.close();
    }
  });
  it.each(["task-service", "queue"] as const)(
    "protects an active direct %s run from another Application's recovery",
    async (entry) => {
      const env = await coreProcessingFixture();
      const controller = new AbortController();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let other: Awaited<ReturnType<typeof env.openAnother>> | undefined;
      let active: Promise<unknown> | undefined;
      try {
        env.setParseHook(() => held);
        const job = await env.app.jobService!.create({
          target_kind: "selector",
          selector: {
            kind: "literatures",
            literature_ids: [env.parseRequest.literature_id],
          },
          goal: "parser",
          policy_version: "fixture",
          policy: { max_retries: 0 },
          idempotency_key: `direct-${entry}`,
        });
        let entered = false;
        active =
          entry === "task-service"
            ? env.app.taskService!.runJob(job.job_id, {
                signal: controller.signal,
              })
            : env.app.queue!.runNext(job.job_id, async () => {
                entered = true;
                await held;
                return "completed";
              });
        await vi.waitFor(() =>
          expect(entry === "task-service" ? env.parseCalls > 0 : entered).toBe(
            true,
          ),
        );
        const target = (await env.app.jobs!.listTargets(job.job_id))[0]!;
        other = await env.openAnother();
        expect(other.executionRecovery).toBeNull();
        expect((await other.jobs!.getJob(job.job_id))?.status).toBe("running");
        expect(await other.jobs!.listAttempts(target.target_id)).toMatchObject([
          { status: "running" },
        ]);
        await expect(
          other.taskService!.runJob(job.job_id),
        ).rejects.toMatchObject({ code: "write-admission-conflict" });
        await expect(
          other.processingTasks!.control(job.job_id, "retry"),
        ).rejects.toMatchObject({ code: "processing-busy" });

        // A different target on the owning connection shares admission without deadlocking.
        // The same asset/profile is intentionally serialized by the raw parser.
        const siblingId = "00000000-0000-4000-9000-000000009876";
        await env.app.database.putLiterature(
          parseLiterature({
            ...FIXTURE_LITERATURE,
            literature_id: siblingId,
            meta_literature_id: "00000000-0000-4000-9000-000000009877",
            metadata: { ...FIXTURE_LITERATURE.metadata, identifiers: [] },
          }),
        );
        await env.app.maintenance!.ingestPdf({
          literature_id: siblingId,
          bytes: workbenchPdf("Independent sibling"),
        });
        const siblingAsset = (await env.app.library.detail(siblingId))
          .primary_pdf!.asset;
        const sibling = await env.app.processingTasks!.submit({
          schema_version: 1,
          idempotency_key: "sibling",
          operations: [
            {
              operation: "parse-documents",
              request: {
                ...env.rawParseRequest,
                literature_id: siblingId,
                asset_id: siblingAsset.asset_id,
                asset_sha256: siblingAsset.sha256,
              },
            },
          ],
        });
        env.setParseHook(async () => {});
        expect(
          (await env.app.processingTasks!.run(sibling.job_id)).job.status,
        ).toBe("completed");
        expect((await other.jobs!.getJob(job.job_id))?.status).toBe("running");
        controller.abort();
        release();
        await active;
        await other.close();
        other = await env.openAnother();
        expect(other.executionRecovery).toMatchObject({
          recovered_attempts: 0,
          released_leases: 0,
        });
        expect(
          await other.jobs!.listAttempts(target.target_id),
        ).not.toContainEqual(expect.objectContaining({ status: "running" }));
      } finally {
        controller.abort();
        release();
        await active;
        await other?.close();
        await env.close();
      }
    },
  );

  it("does not queue capacity-rejected or already-aborted synchronous runs, while explicit background starts still queue", async () => {
    const env = await coreProcessingFixture();
    const service = new ProcessingTaskService(
      env.app.jobs!,
      env.app.queue!,
      {
        documents: env.app.documentProcessing,
        identity: env.app.articleIdentity ?? null,
      },
      null,
      env.app.bootId,
      1,
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const submit = (key: string) =>
        service.submit({
          schema_version: 1,
          idempotency_key: key,
          operations: [
            { operation: "parse-documents", request: env.rawParseRequest },
          ],
        });
      const first = await submit("capacity-first");
      const refused = await submit("capacity-refused");
      const background = await submit("capacity-background");
      env.setParseHook(() => held);
      const running = service.run(first.job_id);
      await vi.waitFor(() => expect(env.parseCalls).toBe(2));
      const controller = new AbortController();
      await expect(
        service.run(refused.job_id, controller.signal),
      ).rejects.toMatchObject({ code: "processing-capacity" });
      controller.abort();
      expect(await service.start(background.job_id)).toBe(false);
      release();
      await running;
      await vi.waitFor(
        async () =>
          expect((await service.read(background.job_id)).job.status).toBe(
            "completed",
          ),
        { timeout: 20_000 },
      );
      await service.close();
      expect((await service.read(refused.job_id)).job.status).toBe("queued");
      expect(await env.app.jobs!.listAttempts(`${refused.job_id}:0`)).toEqual(
        [],
      );
      expect(env.parseCalls).toBe(2);

      const cancelled = await env.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "already-aborted",
        operations: [
          { operation: "parse-documents", request: env.rawParseRequest },
        ],
      });
      await expect(
        env.app.processingTasks!.run(cancelled.job_id, controller.signal),
      ).rejects.toMatchObject({ code: "processing-cancelled" });
      expect(
        (await env.app.processingTasks!.read(cancelled.job_id)).job.status,
      ).toBe("queued");
      expect(env.parseCalls).toBe(2);
    } finally {
      release();
      await service.close();
      await env.close();
    }
  });
  it("does not recover another live runtime and observes controls from a second Application", async () => {
    const env = await coreProcessingFixture();
    let other: Awaited<ReturnType<typeof env.openAnother>> | undefined;
    try {
      env.setParseHook(
        (signal) =>
          new Promise((_, reject) =>
            signal!.addEventListener("abort", () => reject(new Error("stop")), {
              once: true,
            }),
          ),
      );
      const first = await env.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "live-owner",
        operations: [
          { operation: "parse-documents", request: env.rawParseRequest },
        ],
      });
      const running = env.app.processingTasks!.run(first.job_id);
      await vi.waitFor(() => expect(env.parseCalls).toBe(2));
      other = await env.openAnother();
      expect(other.executionRecovery).toBeNull();
      expect((await other.jobs!.getJob(first.job_id))?.status).toBe("running");
      await expect(
        other.processingTasks!.run(first.job_id),
      ).rejects.toMatchObject({ code: "processing-runtime-owned" });
      expect((await other.jobs!.getJob(first.job_id))?.status).toBe("running");
      expect(
        (await other.processingTasks!.read(first.job_id)).failures,
      ).toContainEqual({ code: "processing-runtime-owned" });
      await other.processingTasks!.control(first.job_id, "pause");
      expect((await running).job.status).toBe("paused");
      expect(env.parseCalls).toBe(2);
    } finally {
      await other?.close();
      await env.close();
    }
  });
  it("freezes independent operations, preserves partial results, rejects idempotency conflicts and retries only incomplete targets", async () => {
    const env = await coreProcessingFixture();
    try {
      env.setParseHook(async () => {
        if (env.parseCalls === 2)
          throw new Error("synthetic transient parser failure");
      });
      const request = {
        schema_version: 1,
        idempotency_key: "partial",
        operations: [
          {
            operation: "parse-documents",
            request: {
              ...env.rawParseRequest,
              profiles: ["pipeline"],
              force: true,
            },
          },
          {
            operation: "parse-documents",
            request: {
              ...env.rawParseRequest,
              profiles: ["pipeline"],
              force: true,
            },
          },
        ],
      };
      const job = await env.app.processingTasks!.submit(request);
      const result = await env.app.processingTasks!.run(job.job_id);
      expect(result.job.status).toBe("failed");
      expect(result.results).toHaveLength(1);
      expect(result.targets.map((t) => t.stage)).toEqual([
        "completed",
        "failed",
      ]);
      expect((await env.app.processingTasks!.submit(request)).job_id).toBe(
        job.job_id,
      );
      await expect(
        env.app.processingTasks!.submit({
          ...request,
          operations: request.operations.slice(0, 1),
        }),
      ).rejects.toBeDefined();
      await env.reopen();
      await env.app.processingTasks!.control(job.job_id, "retry");
      const retried = await env.app.processingTasks!.run(job.job_id);
      expect(retried.job.status).toBe("completed");
      expect(retried.results).toHaveLength(2);
      expect(env.parseCalls).toBe(3);
      const reader = await createQueryApplication(env.home);
      try {
        expect(await reader.taskRead!(job.job_id)).toMatchObject({
          job: { status: "completed" },
          results: expect.any(Array),
        });
      } finally {
        await reader.close();
      }
      // Simulate a crash after durable result publication but before completion accounting.
      await env.app.jobs!.updateTarget(
        result.targets[0]!.target_id,
        "interrupted",
        "interrupted",
      );
      await env.app.jobs!.updateJob(job.job_id, "interrupted");
      await env.reopen();
      await env.app.processingTasks!.control(job.job_id, "retry");
      expect((await env.app.processingTasks!.run(job.job_id)).job.status).toBe(
        "completed",
      );
      expect(env.parseCalls).toBe(3);
    } finally {
      await env.close();
    }
  }, 0);
  it("stops in-flight parsing on pause, leaves later targets unstarted, and resumes against the original frozen requests", async () => {
    const env = await coreProcessingFixture();
    try {
      env.setParseHook(
        (signal) =>
          new Promise((_, reject) => {
            signal!.addEventListener(
              "abort",
              () => reject(new Error("cancelled")),
              { once: true },
            );
          }),
      );
      const job = await env.app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "pause",
        operations: [
          { operation: "parse-documents", request: env.rawParseRequest },
          { operation: "parse-documents", request: env.rawParseRequest },
        ],
      });
      await env.app.processingTasks!.start(job.job_id);
      await vi.waitFor(() => expect(env.parseCalls).toBe(2));
      const paused = await env.app.processingTasks!.control(
        job.job_id,
        "pause",
      );
      expect(paused.job.status).toBe("paused");
      expect(paused.targets.map((t) => t.stage)).toEqual([
        "interrupted",
        "queued",
      ]);
      expect(paused.results).toEqual([]);
      env.setParseHook(async () => {});
      await env.app.processingTasks!.control(job.job_id, "resume");
      expect((await env.app.processingTasks!.run(job.job_id)).job.status).toBe(
        "completed",
      );
      expect(env.parseCalls).toBe(4);
    } finally {
      await env.close();
    }
  });

  it("skips already-receipted targets on resume via single-row event lookup without reading all events", async () => {
    const database = new SqliteWorker();
    const repository = new ExecutionRepository(database);
    const queue = new ExecutionQueue(repository);
    const executed: string[] = [];
    const tagId = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const service = new ProcessingTaskService(
      repository,
      queue,
      {
        documents: {
          parseDocuments: async () => {
            throw new Error("unused");
          },
        },
        identity: null,
        tags: {
          backfill: async (ids) => {
            executed.push(...ids);
            return {
              processed: 1,
              updated: 1,
              unchanged: 0,
              skipped: 0,
            } as never;
          },
        },
      },
      null,
      "boot-receipt-resume",
    );
    try {
      const job = await service.submit({
        schema_version: 1,
        idempotency_key: "receipt-resume-single-lookup",
        operations: [1, 2, 3].map((n) => ({
          operation: "backfill-tags",
          request: { tag_ids: [tagId(n)] },
        })),
      });
      // Simulate a crash after targets 0 and 1 persisted their immutable receipts
      // but before their target rows were marked terminal.
      await repository.appendEvent({
        event_id: `${job.job_id}:0:result`,
        job_id: job.job_id,
        sequence: -1,
        kind: "processing-result",
        payload: {
          target_id: `${job.job_id}:0`,
          operation: "backfill-tags",
          result: { processed: 1 },
          disposition: "completed",
        },
        created_at: "2026-12-07T00:00:00.000Z",
      });
      await repository.appendEvent({
        event_id: `${job.job_id}:1:result`,
        job_id: job.job_id,
        sequence: -1,
        kind: "processing-result",
        payload: {
          target_id: `${job.job_id}:1`,
          operation: "backfill-tags",
          result: { outcome: "excluded" },
          disposition: "skipped",
        },
        created_at: "2026-12-07T00:00:01.000Z",
      });
      await repository.updateTarget(
        `${job.job_id}:0`,
        "interrupted",
        "interrupted",
      );
      await repository.updateTarget(
        `${job.job_id}:1`,
        "interrupted",
        "interrupted",
      );
      await repository.updateJob(job.job_id, "interrupted");

      const listEventsSpy = vi.spyOn(repository, "listEvents");
      const getEventSpy = vi.spyOn(repository, "getEvent");
      await service.control(job.job_id, "resume");
      const results = await service.runResults(job.job_id);
      expect(results.map((r) => [r.target_id, r.outcome])).toEqual([
        [`${job.job_id}:0`, "completed"],
        [`${job.job_id}:1`, "skipped"],
        [`${job.job_id}:2`, "completed"],
      ]);
      expect(executed).toEqual([tagId(3)]);
      expect(listEventsSpy).not.toHaveBeenCalled();
      expect(getEventSpy).toHaveBeenCalledTimes(3);
      expect(await repository.getJobStatus(job.job_id)).toBe("completed");
    } finally {
      await service.close();
      await database.close();
    }
  });

  it("polls only job status during execution instead of loading the full selector", async () => {
    const database = new SqliteWorker();
    const repository = new ExecutionRepository(database);
    const queue = new ExecutionQueue(repository);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const service = new ProcessingTaskService(
      repository,
      queue,
      {
        documents: {
          parseDocuments: async () => {
            throw new Error("unused");
          },
        },
        identity: null,
        tags: {
          backfill: async (_ids, _force, signal) => {
            entered();
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new Error("stop")),
                {
                  once: true,
                },
              );
            });
            throw new Error("unreachable");
          },
        },
      },
      null,
      "boot-status-poll",
    );
    try {
      const job = await service.submit({
        schema_version: 1,
        idempotency_key: "status-poll-only",
        operations: [
          {
            operation: "backfill-tags",
            request: {
              tag_ids: ["00000000-0000-4000-8000-000000000001"],
            },
          },
        ],
      });
      const getJobSpy = vi.spyOn(repository, "getJob");
      const getStatusSpy = vi.spyOn(repository, "getJobStatus");
      const running = service.runResults(job.job_id);
      await started;
      await repository.controlJob(job.job_id, "paused");
      await running;
      expect(getJobSpy).toHaveBeenCalledTimes(1);
      expect(getStatusSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(await repository.getJobStatus(job.job_id)).toBe("paused");
    } finally {
      await service.close();
      await database.close();
    }
  });

  it("completes against a real SQLite catalog with over 100,000 existing events without hitting processing-result-budget", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-processing-100k-"));
    const dbPath = join(root, "catalog.sqlite");
    const tagId = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    let database = new SqliteWorker(dbPath);
    try {
      const setupRepo = new ExecutionRepository(database);
      const setupQueue = new ExecutionQueue(setupRepo);
      const setupService = new ProcessingTaskService(
        setupRepo,
        setupQueue,
        {
          documents: {
            parseDocuments: async () => {
              throw new Error("unused");
            },
          },
          identity: null,
          tags: {
            backfill: async () =>
              ({
                processed: 1,
                updated: 1,
                unchanged: 0,
                skipped: 0,
              }) as never,
          },
        },
        null,
        "boot-100k-events",
      );
      const job = await setupService.submit({
        schema_version: 1,
        idempotency_key: "real-sqlite-over-100k-events",
        operations: [1, 2, 3, 4, 5].map((n) => ({
          operation: "backfill-tags",
          request: { tag_ids: [tagId(n)] },
        })),
      });
      await setupService.close();
      await database.close();

      // Seed 100,500 non-source events directly into SQLite so execution runs
      // well above the old 100,000 processing-result-budget threshold.
      const direct = new DatabaseSync(dbPath);
      try {
        direct.exec("BEGIN");
        const insert = direct.prepare(
          "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES(?,?,?,?,?,?)",
        );
        for (let seq = 0; seq < 100_500; seq++) {
          insert.run(
            `pre:${seq}`,
            job.job_id,
            seq,
            "archive-progress",
            `{"attempt_id":"pre-${seq}"}`,
            "2026-12-07T00:00:00.000Z",
          );
        }
        direct.exec("COMMIT");
      } finally {
        direct.close();
      }

      database = new SqliteWorker(dbPath);
      const repository = new ExecutionRepository(database);
      const queue = new ExecutionQueue(repository);
      const service = new ProcessingTaskService(
        repository,
        queue,
        {
          documents: {
            parseDocuments: async () => {
              throw new Error("unused");
            },
          },
          identity: null,
          tags: {
            backfill: async () =>
              ({
                processed: 1,
                updated: 1,
                unchanged: 0,
                skipped: 0,
              }) as never,
          },
        },
        null,
        "boot-100k-events-2",
      );
      try {
        const listEventsSpy = vi.spyOn(repository, "listEvents");
        const getEventSpy = vi.spyOn(repository, "getEvent");
        const results = await service.runResults(job.job_id);
        expect(results).toHaveLength(5);
        expect(await repository.getJobStatus(job.job_id)).toBe("completed");
        expect(listEventsSpy).not.toHaveBeenCalled();
        expect(getEventSpy).toHaveBeenCalledTimes(5);
      } finally {
        await service.close();
      }
    } finally {
      await database.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("completes a 10,000-target synthetic task without processing-result-budget and reads events linearly", async () => {
    const targetCount = 10_000;
    const tagId = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

    // In-memory repository implementing the exact ExecutionRepository contract
    // so all 10,000 targets and >100,000 events execute through the real
    // ProcessingTaskService + ExecutionQueue code paths with repository-level counters.
    const jobs = new Map<string, ExecutionJob>();
    const policies = new Map<string, ExecutionPolicySnapshot>();
    const budgets = new Map<
      string,
      { max_attempts: number; attempts: number }
    >();
    const targetsByJob = new Map<string, ExecutionTarget[]>();
    const targetsById = new Map<string, ExecutionTarget>();
    const attemptsByTarget = new Map<string, ExecutionAttempt[]>();
    const eventsByKey = new Map<string, ExecutionEvent>();
    const eventSeqByJob = new Map<string, number>();
    const counters = {
      getEvent: 0,
      listEvents: 0,
      listTargets: 0,
      getJob: 0,
      getJobStatus: 0,
      appendedEvents: 0,
    };

    const syntheticRepo = {
      withRuntime: async <T>(op: () => Promise<T>) => op(),
      withOrigin: async <T>(_jobId: string, op: () => Promise<T>) => op(),
      createJob: async (input: CreateExecutionJobInput) => {
        const policy = normalizeExecutionPolicy(input.policy);
        const job: ExecutionJob = {
          job_id: input.job_id!,
          target_kind: input.target_kind,
          selector: input.selector,
          policy_version: input.policy_version,
          status: "queued",
          idempotency_key: input.idempotency_key,
          created_at: input.created_at ?? "2026-12-07T00:00:00.000Z",
          finished_at: null,
        };
        jobs.set(job.job_id, job);
        policies.set(job.job_id, policy);
        budgets.set(job.job_id, {
          max_attempts: policy.max_attempts,
          attempts: 0,
        });
        const list = (input.targets ?? []).map((t) => ({ ...t }));
        targetsByJob.set(job.job_id, list);
        for (const t of list) targetsById.set(t.target_id, t);
        return job;
      },
      getJob: async (jobId: string) => {
        counters.getJob++;
        return jobs.get(jobId) ?? null;
      },
      getJobStatus: async (
        jobId: string,
      ): Promise<ExecutionJobStatus | null> => {
        counters.getJobStatus++;
        return jobs.get(jobId)?.status ?? null;
      },
      getPolicy: async (jobId: string) => policies.get(jobId) ?? null,
      acquireLease: async (lease: unknown) => lease,
      releaseLease: async () => true,
      claimTarget: async (
        jobId: string,
        _now?: string,
        targetId: string | null = null,
        afterOrdinal = -1,
      ) => {
        const job = jobs.get(jobId);
        if (!job || !["queued", "running"].includes(job.status)) return null;
        const list = targetsByJob.get(jobId) ?? [];
        const start =
          targetId === null && afterOrdinal >= 0 ? afterOrdinal + 1 : 0;
        let found: ExecutionTarget | undefined;
        for (let i = start; i < list.length; i++) {
          const t = list[i]!;
          if (
            t.stage === "queued" &&
            (targetId === null || t.target_id === targetId)
          ) {
            found = t;
            break;
          }
        }
        if (!found && start > 0) {
          for (let i = 0; i < start; i++) {
            const t = list[i]!;
            if (t.stage === "queued") {
              found = t;
              break;
            }
          }
        }
        if (!found) return null;
        if (job.status === "queued")
          jobs.set(jobId, { ...job, status: "running" });
        const updated: ExecutionTarget = {
          ...found,
          stage: "acquisition",
          disposition: "pending",
        };
        list[found.ordinal] = updated;
        targetsById.set(updated.target_id, updated);
        return updated;
      },
      consumeBudget: async (jobId: string, usage: { attempts: number }) => {
        const b = budgets.get(jobId)!;
        const accepted = b.attempts + usage.attempts <= b.max_attempts;
        if (accepted) b.attempts += usage.attempts;
        return {
          accepted,
          budget: {
            job_id: jobId,
            max_attempts: b.max_attempts,
            max_network_bytes: 1,
            max_model_calls: 0,
            attempts: b.attempts,
            network_bytes: 0,
            model_calls: 0,
            updated_at: "2026-12-07T00:00:00.000Z",
          },
        };
      },
      listAttempts: async (targetId: string) =>
        attemptsByTarget.get(targetId) ?? [],
      updateTarget: async (
        targetId: string,
        stage: ExecutionTargetStage,
        disposition: ExecutionTarget["disposition"],
        nextEligibleAt: string | null = null,
      ) => {
        const cur = targetsById.get(targetId)!;
        const next: ExecutionTarget = {
          ...cur,
          stage,
          disposition,
          next_eligible_at: nextEligibleAt,
        };
        targetsById.set(targetId, next);
        targetsByJob.get(cur.job_id)![cur.ordinal] = next;
        return next;
      },
      startAttempt: async (attempt: ExecutionAttempt) => {
        const list = attemptsByTarget.get(attempt.target_id) ?? [];
        list.push(attempt);
        attemptsByTarget.set(attempt.target_id, list);
        return attempt;
      },
      finishAttempt: async (
        attemptId: string,
        status: ExecutionAttempt["status"],
      ) => ({ attempt_id: attemptId, status }),
      appendEvent: async (event: ExecutionEvent) => {
        const seq = eventSeqByJob.get(event.job_id) ?? 0;
        eventSeqByJob.set(event.job_id, seq + 1);
        const saved: ExecutionEvent = { ...event, sequence: seq };
        eventsByKey.set(`${event.job_id}\0${event.event_id}`, saved);
        counters.appendedEvents++;
        return saved;
      },
      getEvent: async (jobId: string, eventId: string) => {
        counters.getEvent++;
        return eventsByKey.get(`${jobId}\0${eventId}`) ?? null;
      },
      listEvents: async () => {
        counters.listEvents++;
        return [];
      },
      listTargets: async () => {
        counters.listTargets++;
        return [];
      },
      targetStageCounts: async (jobId: string) => {
        const counts = {
          total: 0,
          queued: 0,
          acquisition: 0,
          parsing: 0,
          analysis: 0,
          literature: 0,
          completed: 0,
          failed: 0,
          skipped: 0,
          interrupted: 0,
        };
        for (const t of targetsByJob.get(jobId) ?? []) {
          counts.total++;
          counts[t.stage]++;
        }
        return counts;
      },
      updateJobIfActive: async (
        jobId: string,
        status: ExecutionJobStatus,
        finishedAt: string | null = null,
      ) => {
        const cur = jobs.get(jobId)!;
        if (!["paused", "cancelled"].includes(cur.status)) {
          const next = { ...cur, status, finished_at: finishedAt };
          jobs.set(jobId, next);
          return next;
        }
        return cur;
      },
    } as unknown as ExecutionRepository;

    let activeJobId = "";
    let stepSeq = 0;
    const queue = new ExecutionQueue(syntheticRepo);
    const service = new ProcessingTaskService(
      syntheticRepo,
      queue,
      {
        documents: {
          parseDocuments: async () => {
            throw new Error("unused");
          },
        },
        identity: null,
        tags: {
          backfill: async () => {
            // Emit 8 extra progress events per target -> 10,000 * 11 = 110,000 events
            // (> 100,000 old processing-result-budget limit).
            const base = stepSeq++;
            for (let k = 0; k < 8; k++) {
              await syntheticRepo.appendEvent({
                event_id: `step:${base}:${k}`,
                job_id: activeJobId,
                sequence: -1,
                kind: "archive-progress",
                payload: { attempt_id: `a-${base}-${k}` },
                created_at: "2026-12-07T00:00:00.000Z",
              });
            }
            return {
              processed: 1,
              updated: 1,
              unchanged: 0,
              skipped: 0,
            } as never;
          },
        },
      },
      null,
      "boot-10k",
    );
    try {
      const job = await service.submit({
        schema_version: 1,
        idempotency_key: "synthetic-10k-targets",
        operations: Array.from({ length: targetCount }, (_, i) => ({
          operation: "backfill-tags",
          request: { tag_ids: [tagId(i + 1)] },
        })),
      });
      activeJobId = job.job_id;
      // Reset counters after submit so we measure execution-path reads cleanly.
      counters.getJob = 0;
      counters.getEvent = 0;
      counters.listEvents = 0;
      counters.listTargets = 0;

      const results = await service.runResults(job.job_id);
      expect(results).toHaveLength(targetCount);
      expect(await syntheticRepo.getJobStatus(job.job_id)).toBe("completed");
      expect(counters.appendedEvents).toBe(targetCount * 11);
      expect(counters.appendedEvents).toBeGreaterThan(100_000);
      // Event reads are strictly linear in target count (1 receipt lookup per target),
      // with zero full-event pagination scans and zero full-target reads.
      expect(counters.listEvents).toBe(0);
      expect(counters.getEvent).toBe(targetCount);
      expect(counters.listTargets).toBe(0);
      expect(counters.getJob).toBe(1);
    } finally {
      await service.close();
    }
  }, 30_000);

  it("B03: ManagedConfigurationLifecycle.inspect paginates cleanly at 999, 1,000, and 1,001 active jobs including tied timestamps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-b03-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new SqliteWorker(catalogPath);
    const repo = new ExecutionRepository(db);
    await repo.listJobs(1);
    try {
      const insertJobs = (count: number, offset: number) => {
        const raw = new DatabaseSync(catalogPath);
        try {
          raw.exec("BEGIN");
          const stmt = raw.prepare(
            "INSERT INTO execution_jobs(job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at) VALUES(?,?,?,?,?,?,?,NULL)",
          );
          const started = raw.prepare(
            "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES(?,?,1,'task-start-requested','{}',?)",
          );
          for (let i = 0; i < count; i++) {
            const n = offset + i;
            const status = n % 3 === 0 ? "running" : "queued";
            // Use identical created_at around the 1,000-row page boundary to verify deterministic tie-breaking.
            const createdAt =
              n >= 990 && n <= 1010
                ? "2026-12-12T10:00:00.000Z"
                : `2026-12-12T${String(Math.floor(n / 3600)).padStart(2, "0")}:${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
            stmt.run(
              `job-${String(n).padStart(5, "0")}`,
              "literature",
              "{}",
              "v1",
              status,
              `idem-${String(n).padStart(5, "0")}`,
              createdAt,
            );
            started.run(
              `start-${n}`,
              `job-${String(n).padStart(5, "0")}`,
              createdAt,
            );
          }
          raw.exec("COMMIT");
        } finally {
          raw.close();
        }
      };

      const lifecycle = new ManagedConfigurationLifecycle(
        "rt-b03",
        1,
        undefined,
        () => undefined,
        async () => true,
      );
      lifecycle.bind(
        {
          restartAdmission: new RestartAdmission(dir),
          jobs: repo,
        } as never,
        {
          directory: async () => ({ binding_revision: "rev-b03" }),
          owner: { home: dir },
          library: {
            read: async () => ({
              configuration: { paths: { catalog_path: catalogPath } },
            }),
          },
        } as never,
      );

      insertJobs(999, 0);
      const at999 = await lifecycle.inspect();
      expect(at999.blockers.queued + at999.blockers.running).toBe(999);

      insertJobs(1, 999);
      const at1000 = await lifecycle.inspect();
      expect(at1000.blockers.queued + at1000.blockers.running).toBe(1000);

      insertJobs(1, 1000);
      const at1001 = await lifecycle.inspect();
      expect(at1001.blockers.queued + at1001.blockers.running).toBe(1001);
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("B05: resumeQuotaPaused paginates past 1,000 paused jobs and resumes all quota-paused jobs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-b05-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new SqliteWorker(catalogPath);
    const repo = new ExecutionRepository(db);
    await repo.listJobs(1);
    try {
      // Seed 1,005 paused jobs directly:
      // - 1,003 manually paused
      // - job-00001 (oldest, beyond the newest 1,000 page) paused by quota-exhausted
      // - job-01004 (newest, inside page 1) paused by quota-exhausted
      const raw = new DatabaseSync(catalogPath);
      try {
        raw.exec("BEGIN");
        const jobStmt = raw.prepare(
          "INSERT INTO execution_jobs(job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at) VALUES(?,?,?,?,?,?,?,NULL)",
        );
        const eventStmt = raw.prepare(
          "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES(?,?,?,?,?,?)",
        );
        for (let i = 0; i < 1005; i++) {
          const jobId = `job-${String(i).padStart(5, "0")}`;
          const createdAt =
            i >= 995 && i <= 1002
              ? "2026-12-12T10:00:00.000Z"
              : `2026-12-12T${String(Math.floor(i / 3600)).padStart(2, "0")}:${String(Math.floor((i % 3600) / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
          jobStmt.run(
            jobId,
            "literature",
            "{}",
            "v1",
            "paused",
            `idem-${jobId}`,
            createdAt,
          );
          if (i === 1 || i === 1004) {
            eventStmt.run(
              `ev-${jobId}-1`,
              jobId,
              0,
              "attempt-paused-for-assistance",
              JSON.stringify({
                failure: { code: "quota-exhausted" },
                category: "agents",
              }),
              createdAt,
            );
          } else {
            eventStmt.run(
              `ev-${jobId}-1`,
              jobId,
              0,
              "task-control-requested",
              JSON.stringify({ action: "pause" }),
              createdAt,
            );
          }
        }
        raw.exec("COMMIT");
      } finally {
        raw.close();
      }

      const service = new ProcessingTaskService(
        repo,
        new ExecutionQueue(repo),
        {
          documents: null,
          archive: null,
          identity: null,
          tags: null,
        } as never,
        null,
        "boot-b05",
        4,
        4,
        undefined,
        {
          client: {
            checkQuota: async () => ({ allowed: true, used: 0, limit: 1000 }),
            reportUsage: () => undefined,
            onQuotaAvailable: () => () => undefined,
          },
          services: { agents: "system", parsing: "system" },
        },
      );
      const resumedIds: string[] = [];
      vi.spyOn(service, "control").mockImplementation(async (jobId) => {
        resumedIds.push(jobId);
        return {} as never;
      });
      vi.spyOn(service, "start").mockResolvedValue(true);

      try {
        const count = await service.resumeQuotaPaused("agents");
        expect(count).toBe(2);
        expect(resumedIds.sort()).toEqual(["job-00001", "job-01004"]);
      } finally {
        await service.close();
      }
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("B09: reads pause reason via bounded reverse lookup past 100,000 events and isolates per-job errors in list and resume", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-b09-"));
    const catalogPath = join(dir, "catalog.sqlite");
    const db = new SqliteWorker(catalogPath);
    const repo = new ExecutionRepository(db);
    await repo.listJobs(1);
    try {
      const raw = new DatabaseSync(catalogPath);
      try {
        raw.exec("BEGIN");
        raw
          .prepare(
            "INSERT INTO execution_jobs(job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at) VALUES(?,?,?,?,?,?,?,NULL)",
          )
          .run(
            "job-long-paused",
            "literature",
            "{}",
            "v1",
            "paused",
            "idem-long-paused",
            "2026-12-12T10:00:00.000Z",
          );
        const evStmt = raw.prepare(
          "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES(?,?,?,?,?,?)",
        );
        for (let seq = 0; seq < 100_005; seq++) {
          evStmt.run(
            `ev-long-${seq}`,
            "job-long-paused",
            seq,
            "archive-progress",
            "{}",
            "2026-12-12T10:00:00.000Z",
          );
        }
        evStmt.run(
          "ev-long-pause",
          "job-long-paused",
          100_005,
          "attempt-paused-for-assistance",
          JSON.stringify({
            failure: { code: "quota-exhausted" },
            category: "agents",
          }),
          "2026-12-12T10:00:01.000Z",
        );
        raw
          .prepare(
            "INSERT INTO execution_jobs(job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at) VALUES(?,?,?,?,?,?,?,NULL)",
          )
          .run(
            "job-healthy-paused",
            "literature",
            "{}",
            "v1",
            "paused",
            "idem-healthy-paused",
            "2026-12-12T10:01:00.000Z",
          );
        evStmt.run(
          "ev-healthy-pause",
          "job-healthy-paused",
          0,
          "attempt-paused-for-assistance",
          JSON.stringify({
            failure: { code: "quota-exhausted" },
            category: "agents",
          }),
          "2026-12-12T10:01:01.000Z",
        );
        raw.exec("COMMIT");
      } finally {
        raw.close();
      }

      // 1. Bounded reverse query resolves a 100,006-event paused job without hitting processing-result-budget.
      expect(await inspectJobPauseInfo(repo, "job-long-paused")).toEqual({
        reason: "quota-exhausted",
        category: "agents",
      });

      const reader = createTaskReader(repo);
      const healthyList = await reader.list(10, undefined, "attention");
      expect(healthyList.tasks).toHaveLength(2);
      expect(
        healthyList.tasks.find((t) => t.job_id === "job-long-paused"),
      ).toMatchObject({
        pause_reason: "quota-exhausted",
        pause_category: "agents",
      });

      // 2. If one paused job fails pause-info lookup, neither the list page nor resumeQuotaPaused fails.
      const originalLatest = repo.latestPauseEvent.bind(repo);
      const spy = vi
        .spyOn(repo, "latestPauseEvent")
        .mockImplementation(async (jobId) => {
          if (jobId === "job-long-paused") {
            throw new Error("synthetic-pause-read-failure");
          }
          return originalLatest(jobId);
        });
      try {
        const degradedList = await reader.list(10, undefined, "attention");
        expect(degradedList.tasks).toHaveLength(2);
        const failedItem = degradedList.tasks.find(
          (t) => t.job_id === "job-long-paused",
        )!;
        const okItem = degradedList.tasks.find(
          (t) => t.job_id === "job-healthy-paused",
        )!;
        expect("pause_reason" in failedItem).toBe(false);
        expect(okItem).toMatchObject({
          pause_reason: "quota-exhausted",
          pause_category: "agents",
        });

        const service = new ProcessingTaskService(
          repo,
          new ExecutionQueue(repo),
          {
            documents: null,
            archive: null,
            identity: null,
            tags: null,
          } as never,
          null,
          "boot-b09",
        );
        const resumed: string[] = [];
        vi.spyOn(service, "control").mockImplementation(async (jobId) => {
          resumed.push(jobId);
          return {} as never;
        });
        vi.spyOn(service, "start").mockResolvedValue(true);
        try {
          expect(await service.resumeQuotaPaused("agents")).toBe(1);
          expect(resumed).toEqual(["job-healthy-paused"]);
        } finally {
          await service.close();
        }
      } finally {
        spy.mockRestore();
      }

      // 3. Subsequent manual control event clears the quota pause reason.
      await repo.appendEvent({
        event_id: "ev-long-manual-pause",
        job_id: "job-long-paused",
        sequence: -1,
        kind: "task-control-requested",
        payload: { action: "pause" },
        created_at: "2026-12-12T10:02:00.000Z",
      });
      expect(await inspectJobPauseInfo(repo, "job-long-paused")).toBeNull();
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not lose quota-available wakeup arriving while a pausing job is still unwinding", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-quota-race-"));
    const db = new SqliteWorker(join(dir, "catalog.sqlite"));
    const repo = new ExecutionRepository(db);
    let allowed = true,
      steps = 0,
      raced = false,
      emit: ((c: "agents" | "parsing") => void) | undefined;
    const origRelease = repo.releaseLease.bind(repo);
    vi.spyOn(repo, "releaseLease").mockImplementation(async (leaseId) => {
      if (!raced && !allowed) {
        raced = true;
        allowed = true;
        emit?.("agents");
        await new Promise((r) => setTimeout(r, 30));
      }
      return origRelease(leaseId);
    });
    const op = (n: number) => ({
      operation: "backfill-tags" as const,
      request: { tag_ids: [`00000000-0000-4000-8000-00000000000${n}`] },
    });
    const service = new ProcessingTaskService(
      repo,
      new ExecutionQueue(repo),
      {
        documents: { parseDocuments: async () => ({}) as never },
        identity: null,
        tags: {
          backfill: async () => (
            ++steps === 1 && (allowed = false),
            { processed: 1, updated: 1, unchanged: 0, skipped: 0 } as never
          ),
        },
      },
      null,
      "boot-quota-race",
      1,
      1,
      undefined,
      {
        client: {
          checkQuota: async () => ({
            allowed,
            used: allowed ? 0 : 1,
            limit: allowed ? null : 1,
          }),
          reportUsage: () => undefined,
          onQuotaAvailable: (fn) => ((emit = fn), () => undefined),
        },
        services: { agents: "system", parsing: "system" },
      },
    );
    try {
      const job = await service.submit({
        schema_version: 1,
        idempotency_key: "quota-race-unwind",
        operations: [op(1), op(2)],
      });
      await service.start(job.job_id);
      await vi.waitFor(
        async () =>
          expect(await repo.getJobStatus(job.job_id)).toBe("completed"),
        { timeout: 20_000, interval: 20 },
      );
      expect([raced, steps]).toEqual([true, 2]);
    } finally {
      await service.close();
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
