import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  parseMetadataSourceProgress,
  sourceProblemForCode,
} from "@sciretriever/contracts";
import {
  sourceStatistics,
  sourceStatisticsReplay,
} from "../src/application/source-statistics.js";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { applyCatalogAddition } from "../src/storage/sqlite/catalog-additions.js";
import {
  catalogObjects,
  manifestWithAdditions,
  registerCatalogAddition,
} from "../src/storage/sqlite/catalog-ddl.js";
import {
  CatalogLayoutError,
  readCatalogLayout,
} from "../src/storage/sqlite/catalog-identity.js";
import {
  CURRENT_CATALOG_CONFIG,
  initializeCurrentCatalog,
} from "../src/storage/sqlite/catalog-layout.js";
import {
  EXECUTION_RUNTIME_SCHEMA_FINGERPRINT,
  EXECUTION_RUNTIME_SCHEMA_VERSION,
  EXECUTION_SCHEMA_FINGERPRINT,
  EXECUTION_SCHEMA_VERSION,
} from "../src/storage/sqlite/execution-schema.js";
import {
  CATALOG_ADDITIONS,
  CATALOG_BASE_SCHEMA,
  JOB_SOURCE_STATISTICS_ADDITION,
  LIBRARY_STATE_INPUT_TABLES,
  SCHEMA_FINGERPRINT,
  SCHEMA_VERSION,
} from "../src/storage/sqlite/schema.js";
import { ExecutionRepository } from "../src/storage/execution/repository.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";

function initializeCatalogBeforeJobSourceStatistics(path: string): void {
  const previousAdditions = CATALOG_ADDITIONS.filter(
    (entry) => entry.name !== JOB_SOURCE_STATISTICS_ADDITION.name,
  );
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const manifest = manifestWithAdditions(
      CATALOG_BASE_SCHEMA,
      previousAdditions,
    );
    for (const sql of manifest) db.exec(sql);
    const createdAt = new Date().toISOString();
    db.prepare(
      "INSERT INTO schema_identity(singleton,product,schema_version,schema_fingerprint,created_at) VALUES(1,'sciretriever',?,?,?)",
    ).run(SCHEMA_VERSION, SCHEMA_FINGERPRINT, createdAt);
    db.prepare(
      "INSERT INTO execution_schema_identity(singleton,version,fingerprint) VALUES(1,?,?)",
    ).run(EXECUTION_SCHEMA_VERSION, EXECUTION_SCHEMA_FINGERPRINT);
    db.prepare(
      "INSERT INTO execution_runtime_schema_identity(singleton,version,fingerprint) VALUES(1,?,?)",
    ).run(
      EXECUTION_RUNTIME_SCHEMA_VERSION,
      EXECUTION_RUNTIME_SCHEMA_FINGERPRINT,
    );
    db.exec(
      "INSERT INTO retrieval_source_revision(singleton,revision) VALUES(1,0); INSERT INTO retrieval_change_state(singleton,processed_position,library_search_rule) VALUES(1,0,'cjk-char-v1'); INSERT INTO vocabulary_state(singleton,version,consolidated_version) VALUES(1,0,0)",
    );
    for (const addition of previousAdditions)
      registerCatalogAddition(db, addition, createdAt, true);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

describe("job-source-statistics catalog addition and materialized reads", () => {
  it("applies cleanly as an add-only addition with 1 table, 2 indexes, no rebuilds, and refuses re-apply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-jss-schema-"));
    const catalogPath = join(dir, "catalog.sqlite");
    try {
      initializeCatalogBeforeJobSourceStatistics(catalogPath);

      const beforeDb = new DatabaseSync(catalogPath);
      const beforeObjects = catalogObjects(beforeDb);
      try {
        expect(() =>
          readCatalogLayout(beforeDb, CURRENT_CATALOG_CONFIG),
        ).toThrow(CatalogLayoutError);
        try {
          readCatalogLayout(beforeDb, CURRENT_CATALOG_CONFIG);
        } catch (error) {
          expect((error as CatalogLayoutError).reason).toBe(
            "catalog-addition-required",
          );
          expect((error as CatalogLayoutError).addition).toBe(
            "job-source-statistics",
          );
        }
      } finally {
        beforeDb.close();
      }

      expect(JOB_SOURCE_STATISTICS_ADDITION.rebuilds).toEqual([]);
      expect(JOB_SOURCE_STATISTICS_ADDITION.backfill_steps).toEqual([]);

      const applied = await applyCatalogAddition(
        catalogPath,
        JOB_SOURCE_STATISTICS_ADDITION,
      );
      expect(applied.name).toBe("job-source-statistics");
      expect(applied.ddl_fingerprint).toBe(
        JOB_SOURCE_STATISTICS_ADDITION.ddl_fingerprint,
      );

      await expect(
        applyCatalogAddition(catalogPath, JOB_SOURCE_STATISTICS_ADDITION),
      ).rejects.toMatchObject({ code: "catalog-schema-refused" });

      const afterDb = new DatabaseSync(catalogPath);
      try {
        const layout = readCatalogLayout(afterDb, CURRENT_CATALOG_CONFIG);
        expect(layout).not.toBeNull();
        expect(
          layout!.additions.some((a) => a.name === "job-source-statistics"),
        ).toBe(true);

        const afterObjects = catalogObjects(afterDb);
        const added = [...afterObjects.keys()]
          .filter((key) => !beforeObjects.has(key))
          .sort();
        expect(added).toEqual([
          "index:job_source_statistics_created",
          "index:job_source_statistics_recorded",
          "table:job_source_statistics",
        ]);
        for (const [key, prior] of beforeObjects)
          expect(afterObjects.get(key)?.sql).toBe(prior.sql);
        expect(afterDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(
          new Set<string>(LIBRARY_STATE_INPUT_TABLES).has(
            "job_source_statistics",
          ),
        ).toBe(false);
      } finally {
        afterDb.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is included on fresh initializeCurrentCatalog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-jss-fresh-"));
    const catalogPath = join(dir, "catalog.sqlite");
    try {
      const db = new DatabaseSync(catalogPath);
      try {
        initializeCurrentCatalog(db);
        const layout = readCatalogLayout(db, CURRENT_CATALOG_CONFIG);
        expect(
          layout?.additions.some((a) => a.name === "job-source-statistics"),
        ).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("matches full replay across running jobs, finalized jobs, ranges, recorded_since, post-finalization events, and idempotent backfill", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-jss-parity-"));
    const catalogPath = join(home, "catalog.sqlite");
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const clock = () => new Date("2026-10-28T12:00:00.000Z");
    const addMeta = async (
      jobId: string,
      targetId: string,
      at: string,
      recordId: string,
      source: string,
      purpose: "topic-search" | "lookup" | "reference-query",
      role: "primary" | "supporting",
      unitId: string,
      result: "hit" | "miss" | "error",
      includedIds: readonly string[],
      problemCode?: string,
    ) => {
      const base = {
        schema_version: 1,
        record_id: recordId,
        source,
        purpose,
        role,
        unit_id: unitId,
        at,
      };
      const phases: Record<string, unknown>[] = [
        { ...base, phase: "started" },
        { ...base, phase: "requested" },
        { ...base, phase: "returned", count: includedIds.length + 1 },
        { ...base, phase: "rejected", count: 1 },
      ];
      for (const id of includedIds) {
        phases.push({
          ...base,
          phase: "included",
          result_id: id,
          disposition: "created",
        });
        phases.push({
          ...base,
          phase: "observed",
          result_id: id,
          disposition: "created",
        });
      }
      phases.push({
        ...base,
        phase: "finished",
        result,
        problem: problemCode
          ? sourceProblemForCode(problemCode, "metadata")
          : null,
      });
      for (const progress of phases) {
        await app.jobs!.appendMetadataEvent({
          event_id: randomUUID(),
          job_id: jobId,
          sequence: -1,
          kind: "metadata-source",
          payload: {
            target_id: targetId,
            progress: parseMetadataSourceProgress(progress),
          },
          created_at: at,
        });
      }
    };

    try {
      let emptyOldJob!: Awaited<ReturnType<ExecutionRepository["createJob"]>>;
      let oldJob!: Awaited<ReturnType<ExecutionRepository["createJob"]>>;
      let recentJob!: Awaited<ReturnType<ExecutionRepository["createJob"]>>;
      let runningJob!: Awaited<ReturnType<ExecutionRepository["createJob"]>>;

      await app.jobs!.withRuntime(async () => {
        // 1. Very old empty job (no source events — must NOT become recorded_since).
        emptyOldJob = await app.jobs!.createJob({
          target_kind: "literature",
          selector: { kind: "empty" },
          policy_version: "v1",
          policy: {},
          idempotency_key: "empty-old",
          created_at: "2026-06-01T00:00:00.000Z",
        });
        await app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: emptyOldJob.job_id,
          sequence: -1,
          kind: "job-note",
          payload: { note: "no source events" },
          created_at: "2026-06-01T00:01:00.000Z",
        });
        await app.jobs!.updateJob(
          emptyOldJob.job_id,
          "completed",
          "2026-06-01T00:02:00.000Z",
        );

        // 2. Old finalized job (outside 30-day window — sets recorded_since).
        oldJob = await app.jobs!.createJob({
          target_kind: "literature",
          selector: { kind: "old" },
          policy_version: "v1",
          policy: {},
          idempotency_key: "old-meta",
          created_at: "2026-08-05T00:00:00.000Z",
        });
        await addMeta(
          oldJob.job_id,
          "t1",
          "2026-08-05T00:01:00.000Z",
          "r-old-1",
          "crossref",
          "topic-search",
          "primary",
          "u-topic-1",
          "hit",
          ["m1", "m2"],
        );
        await addMeta(
          oldJob.job_id,
          "t1",
          "2026-08-05T00:02:00.000Z",
          "r-old-2",
          "openalex",
          "topic-search",
          "primary",
          "u-topic-1",
          "hit",
          ["m2", "m3"],
        );
        await addMeta(
          oldJob.job_id,
          "t2",
          "2026-08-05T00:03:00.000Z",
          "r-old-3",
          "openalex",
          "reference-query",
          "supporting",
          "u-ref-1",
          "error",
          [],
          "metadata-provider-rate-limited",
        );
        await app.jobs!.updateJob(
          oldJob.job_id,
          "completed",
          "2026-08-05T00:05:00.000Z",
        );

        // 3. Recent finalized job (inside 30-day window, mixed metadata + PDF).
        recentJob = await app.jobs!.createJob({
          target_kind: "literature",
          selector: { kind: "recent" },
          policy_version: "v1",
          policy: {},
          idempotency_key: "recent-pdf-meta",
          created_at: "2026-10-20T00:00:00.000Z",
        });
        await addMeta(
          recentJob.job_id,
          "t1",
          "2026-10-20T00:01:00.000Z",
          "r-rec-1",
          "crossref",
          "lookup",
          "primary",
          "u-look-1",
          "hit",
          ["m10"],
        );
        await app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: recentJob.job_id,
          sequence: -1,
          kind: "acquisition-attempt",
          payload: {
            target_id: "pdf-t1",
            literature_id: FIXTURE_LITERATURE.literature_id,
            attempt: {
              source: "unpaywall",
              stage: "general-api",
              started_at: "2026-10-20T00:02:00.000Z",
              finished_at: "2026-10-20T00:02:01.000Z",
              requested: true,
              result: "failed",
              code: "upstream-timeout",
            },
          },
          created_at: "2026-10-20T00:02:00.000Z",
        });
        await app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: recentJob.job_id,
          sequence: -1,
          kind: "acquisition-attempt",
          payload: {
            target_id: "pdf-t1",
            literature_id: FIXTURE_LITERATURE.literature_id,
            attempt: {
              source: "doi-landing",
              stage: "public-web",
              started_at: "2026-10-20T00:03:00.000Z",
              finished_at: "2026-10-20T00:03:01.000Z",
              requested: true,
              result: "hit",
            },
          },
          created_at: "2026-10-20T00:03:00.000Z",
        });
        await app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: recentJob.job_id,
          sequence: -1,
          kind: "pdf-source-result",
          payload: {
            target_id: "pdf-t1",
            result: {
              schema_version: 1,
              literature_id: FIXTURE_LITERATURE.literature_id,
              finished_at: "2026-10-20T00:03:00.000Z",
              result: "obtained",
              source: "doi-landing",
              stage: "public-web",
              receipt_id: "rcpt-1",
              technical_details: { diagnostics: [] },
            },
          },
          created_at: "2026-10-20T00:03:00.000Z",
        });
        await app.jobs!.updateJob(
          recentJob.job_id,
          "completed",
          "2026-10-20T00:04:00.000Z",
        );

        // 4. Running job (not finalized yet — must be caught up at read time).
        runningJob = await app.jobs!.createJob({
          target_kind: "literature",
          selector: { kind: "running" },
          policy_version: "v1",
          policy: {},
          idempotency_key: "running-job",
          created_at: "2026-10-28T10:00:00.000Z",
        });
        await app.jobs!.updateJob(runningJob.job_id, "running", null);
        await addMeta(
          runningJob.job_id,
          "t1",
          "2026-10-28T10:01:00.000Z",
          "r-run-1",
          "openalex",
          "lookup",
          "primary",
          "u-look-2",
          "miss",
          [],
        );
      });

      // 4. Cancelled job via controlJob (also must NOT trigger write-path scan).
      let cancelledJob!: Awaited<ReturnType<ExecutionRepository["createJob"]>>;
      await app.jobs!.withRuntime(async () => {
        cancelledJob = await app.jobs!.createJob({
          target_kind: "literature",
          selector: { kind: "cancelled" },
          policy_version: "v1",
          policy: {},
          idempotency_key: "cancelled-job",
          created_at: "2026-10-25T00:00:00.000Z",
        });
        await app.jobs!.controlJob(
          cancelledJob.job_id,
          "cancelled",
          "2026-10-25T00:01:00.000Z",
        );
      });

      // Terminal transitions (completed / cancelled) MUST NOT scan events or write job_source_statistics.
      const readSummaryRows = () => {
        const inspectDb = new DatabaseSync(catalogPath, { readOnly: true });
        try {
          return inspectDb
            .prepare(
              "SELECT job_id,has_source_events,finalized FROM job_source_statistics ORDER BY job_created_at",
            )
            .all() as {
            job_id: string;
            has_source_events: number;
            finalized: number;
          }[];
        } finally {
          inspectDb.close();
        }
      };
      expect(readSummaryRows()).toEqual([]);

      // First read computes in the read lane, writes finalized=1 for terminal jobs and finalized=0 for running jobs.
      const computeAllSpy = vi.spyOn(app.jobs!, "computeJobSourceStatistics");
      const putAllSpy = vi.spyOn(app.jobs!, "putJobSourceStatistics");
      const firstReadAll = await sourceStatistics(
        app.jobs!,
        { range: "all" },
        undefined,
        clock,
      );
      expect(firstReadAll).toEqual(
        await sourceStatisticsReplay(
          app.jobs!,
          { range: "all" },
          undefined,
          clock,
        ),
      );
      expect(firstReadAll.recorded_since).toBe("2026-08-05T00:00:00.000Z");
      expect(computeAllSpy).toHaveBeenCalledTimes(1);
      expect(putAllSpy).toHaveBeenCalledTimes(1);
      expect(readSummaryRows()).toEqual([
        { job_id: emptyOldJob.job_id, has_source_events: 0, finalized: 1 },
        { job_id: oldJob.job_id, has_source_events: 1, finalized: 1 },
        { job_id: recentJob.job_id, has_source_events: 1, finalized: 1 },
        { job_id: cancelledJob.job_id, has_source_events: 0, finalized: 1 },
        { job_id: runningJob.job_id, has_source_events: 1, finalized: 0 },
      ]);

      // Subsequent reads do NOT recompute or write when no new events arrived.
      computeAllSpy.mockClear();
      putAllSpy.mockClear();
      for (const range of ["all", "last-30-days"] as const) {
        const expected = await sourceStatisticsReplay(
          app.jobs!,
          { range },
          undefined,
          clock,
        );
        const actual = await sourceStatistics(
          app.jobs!,
          { range },
          undefined,
          clock,
        );
        expect(actual).toEqual(expected);
        expect(actual.recorded_since).toBe("2026-08-05T00:00:00.000Z");
      }
      expect(computeAllSpy).not.toHaveBeenCalled();
      expect(putAllSpy).not.toHaveBeenCalled();

      // Running job catches up newly appended events at read time (still finalized=0).
      await app.jobs!.withRuntime(() =>
        addMeta(
          runningJob.job_id,
          "t2",
          "2026-10-28T10:02:00.000Z",
          "r-run-2",
          "openalex",
          "lookup",
          "primary",
          "u-look-3",
          "hit",
          ["m20"],
        ),
      );
      const afterRunningEvent = await sourceStatistics(
        app.jobs!,
        { range: "last-30-days" },
        undefined,
        clock,
      );
      expect(afterRunningEvent).toEqual(
        await sourceStatisticsReplay(
          app.jobs!,
          { range: "last-30-days" },
          undefined,
          clock,
        ),
      );
      expect(computeAllSpy).toHaveBeenCalledTimes(1);
      expect(
        readSummaryRows().find((r) => r.job_id === runningJob.job_id),
      ).toEqual({
        job_id: runningJob.job_id,
        has_source_events: 1,
        finalized: 0,
      });

      // Completing the running job (with no new events) does NOT scan in write tx; next read flips finalized=1 with 0 compute calls.
      computeAllSpy.mockClear();
      putAllSpy.mockClear();
      await app.jobs!.withRuntime(() =>
        app.jobs!.updateJob(
          runningJob.job_id,
          "completed",
          "2026-10-28T10:05:00.000Z",
        ),
      );
      expect(
        readSummaryRows().find((r) => r.job_id === runningJob.job_id),
      ).toEqual({
        job_id: runningJob.job_id,
        has_source_events: 1,
        finalized: 0,
      });
      await sourceStatistics(
        app.jobs!,
        { range: "last-30-days" },
        undefined,
        clock,
      );
      expect(computeAllSpy).not.toHaveBeenCalled();
      expect(putAllSpy).toHaveBeenCalledTimes(1);
      expect(
        readSummaryRows().find((r) => r.job_id === runningJob.job_id),
      ).toEqual({
        job_id: runningJob.job_id,
        has_source_events: 1,
        finalized: 1,
      });
      computeAllSpy.mockClear();
      putAllSpy.mockClear();
      await sourceStatistics(
        app.jobs!,
        { range: "last-30-days" },
        undefined,
        clock,
      );
      expect(computeAllSpy).not.toHaveBeenCalled();
      expect(putAllSpy).not.toHaveBeenCalled();
      computeAllSpy.mockRestore();
      putAllSpy.mockRestore();

      // Crash recovery (recover -> interrupted) also MUST NOT scan events or write job_source_statistics.
      let recoveredJob!: Awaited<ReturnType<ExecutionRepository["createJob"]>>;
      await app.jobs!.withRuntime(async () => {
        recoveredJob = await app.jobs!.createJob({
          target_kind: "literature",
          selector: { kind: "recover" },
          policy_version: "v1",
          policy: {},
          idempotency_key: "recover-job",
          created_at: "2026-10-28T10:30:00.000Z",
        });
        await app.jobs!.updateJob(recoveredJob.job_id, "running", null);
        await app.jobs!.recover("boot-test", "2026-10-28T10:31:00.000Z");
      });
      expect(
        readSummaryRows().find((r) => r.job_id === recoveredJob.job_id),
      ).toBeUndefined();

      // Post-finalization event appended to an already-finalized job must be caught up via last_event_rowid.
      await app.jobs!.withRuntime(() =>
        app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: recentJob.job_id,
          sequence: -1,
          kind: "pdf-source-result",
          payload: {
            target_id: "pdf-t2",
            result: {
              schema_version: 1,
              literature_id: FIXTURE_LITERATURE.literature_id,
              finished_at: "2026-10-28T11:00:00.000Z",
              result: "not-obtained",
              source: null,
              stage: null,
              receipt_id: null,
              technical_details: { diagnostics: [] },
            },
          },
          created_at: "2026-10-28T11:00:00.000Z",
        }),
      );
      for (const range of ["all", "last-30-days"] as const) {
        const expected = await sourceStatisticsReplay(
          app.jobs!,
          { range },
          undefined,
          clock,
        );
        const actual = await sourceStatistics(
          app.jobs!,
          { range },
          undefined,
          clock,
        );
        expect(actual).toEqual(expected);
        expect(actual.pdf.documents).toBe(2);
        expect(actual.pdf.obtained).toBe(1);
        expect(actual.pdf.not_obtained).toBe(1);
      }

      // Simulate migrated catalog with empty job_source_statistics (lazy backfill).
      const wipe = new DatabaseSync(catalogPath);
      try {
        wipe.exec("DELETE FROM job_source_statistics");
      } finally {
        wipe.close();
      }

      // Read-only query app without writer computes exact result without throwing.
      const roApp = await createQueryApplication(home);
      try {
        const roResult = await roApp.tasks!.sourceStatistics({
          range: "all",
        });
        expect(roResult.recorded_since).toBe("2026-08-05T00:00:00.000Z");
        expect(roResult.pdf.documents).toBe(2);
        // Verify nothing was written by read-only path.
        const checkRo = new DatabaseSync(catalogPath, {
          readOnly: true,
        });
        try {
          expect(
            checkRo
              .prepare("SELECT count(*) AS n FROM job_source_statistics")
              .get(),
          ).toEqual({ n: 0 });
        } finally {
          checkRo.close();
        }
      } finally {
        await roApp.close();
      }

      // Read-only repository + writable writer (workbench pattern) persists lazy backfill idempotently.
      const roWorker = new SqliteWorker(catalogPath, undefined, {
        readOnly: true,
      });
      try {
        const roRepo = new ExecutionRepository(roWorker);
        const computeSpy = vi.spyOn(roRepo, "computeJobSourceStatistics");
        const firstAll = await sourceStatistics(
          roRepo,
          { range: "all" },
          undefined,
          clock,
          app.jobs!,
        );
        expect(firstAll).toEqual(
          await sourceStatisticsReplay(
            app.jobs!,
            { range: "all" },
            undefined,
            clock,
          ),
        );
        expect(computeSpy).toHaveBeenCalledTimes(1);
        computeSpy.mockClear();

        // Subsequent read uses cached rows only (0 recomputations).
        const secondAll = await sourceStatistics(
          roRepo,
          { range: "all" },
          undefined,
          clock,
          app.jobs!,
        );
        expect(secondAll).toEqual(firstAll);
        expect(computeSpy).not.toHaveBeenCalled();

        // Putting an older watermark does not overwrite a newer persisted row.
        const beforeRow = await roRepo.sourceStatisticsSnapshot({
          from: null,
          through: clock().toISOString(),
        });
        await app.jobs!.putJobSourceStatistics([
          {
            job_id: recentJob.job_id,
            job_created_at: "2026-10-20T00:00:00.000Z",
            last_event_rowid: 1,
            max_event_created_at: null,
            has_source_events: false,
            finalized: false,
            summary: {
              schema_version: 1,
              first_event_rowid: null,
              metadata: {
                topic_searches: 0,
                lookup_documents: 0,
                reference_documents: 0,
                sources: [],
              },
              pdf: {
                documents: 0,
                obtained: 0,
                not_obtained: 0,
                unknown: 0,
                sources: [],
              },
            },
          },
        ]);
        const afterRow = await roRepo.sourceStatisticsSnapshot({
          from: null,
          through: clock().toISOString(),
        });
        expect(afterRow.in_range_cached).toEqual(beforeRow.in_range_cached);
      } finally {
        await roWorker.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);
});
