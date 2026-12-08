import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { parseIntakeBatch, parseIntakeBatchId } from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { initializeCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";

function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (typeof child.pid !== "number" || child.pid <= 0)
    throw new Error("failed to capture exited pid");
  try {
    process.kill(child.pid, 0);
    throw new Error(`expected pid ${child.pid} to be gone`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return child.pid;
}

function makeDiscoveryBatch(options: {
  readonly kind: "topic" | "citation";
  readonly created_at: string;
  readonly label: string;
  readonly discovery_run_id?: string | null;
}) {
  return parseIntakeBatch({
    batch_id: parseIntakeBatchId(randomUUID()),
    kind: options.kind,
    label: options.label,
    default_label: options.label,
    renamed: false,
    origin: "cli",
    created_at: options.created_at,
    finished_at: null,
    state: "running",
    result: null,
    confirmation: null,
    folder_ids: [],
    confirmed_at: null,
    initiated_by: "local:cli",
    source: null,
    progress: null,
    file_items: 0,
    recognition: null,
    request:
      options.kind === "topic"
        ? {
            query: options.label,
            year_from: null,
            year_to: null,
            providers: ["crossref"],
          }
        : {
            direction: "references",
            providers: ["crossref"],
          },
    counts: {
      hits: 0,
      created: 0,
      enriched: 0,
      matched: 0,
      rejected: 0,
      restored: 0,
      conflicts: 0,
      possible_duplicates: 0,
      pending_decision: 0,
      needs_metadata: 0,
    },
    full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
    estimates: { acquire_pdf: 0, parse: 0 },
    pdf: { has_pdf: 0, unavailable: 0, pending: 0 },
    discovery_run_id: options.discovery_run_id ?? null,
    source_failures: 0,
  });
}

describe("orphaned running discovery intake batches", () => {
  it("aligns state-filtered lists with single-read projection and settles dead-owner batches on startup sweep", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-orphan-intake-"));
    const deadPid = exitedPid();
    const runId = randomUUID();
    let setupApp: Awaited<ReturnType<typeof createApplication>> | undefined;
    let queryApp:
      | Awaited<ReturnType<typeof createQueryApplication>>
      | undefined;
    let serverApp: Awaited<ReturnType<typeof createApplication>> | undefined;
    try {
      const catalogPath = join(home, "catalog.sqlite");
      await initializeCatalogSchema(catalogPath);
      const seedDb = new DatabaseSync(catalogPath);
      try {
        seedDb
          .prepare(
            "INSERT INTO discovery_runs(discovery_run_id,kind,status,started_at) VALUES(?,?,?,?)",
          )
          .run(runId, "citation", "RUNNING", "2026-12-01T10:05:00.000Z");
      } finally {
        seedDb.close();
      }

      setupApp = await createApplication(home, {
        indexRefreshIntervalMs: null,
      });
      const topicBatch = makeDiscoveryBatch({
        kind: "topic",
        created_at: "2026-12-01T10:00:00.000Z",
        label: "orphaned topic discovery",
        discovery_run_id: null,
      });
      const citationBatch = makeDiscoveryBatch({
        kind: "citation",
        created_at: "2026-12-01T10:05:00.000Z",
        label: "orphaned citation discovery",
        discovery_run_id: runId,
      });

      await setupApp.database.writeIntake({
        operation: "create",
        batch: topicBatch,
        owner_pid: deadPid,
      });
      await setupApp.database.writeIntake({
        operation: "create",
        batch: citationBatch,
        owner_pid: deadPid,
      });
      await setupApp.close();
      setupApp = undefined;

      // Read-only before any sweep: single read and state-filtered lists must agree.
      queryApp = await createQueryApplication(home);
      for (const id of [topicBatch.batch_id, citationBatch.batch_id]) {
        const single = await queryApp.query!.intakeBatches({
          operation: "get",
          request: { batch_id: id },
        });
        expect(single).toMatchObject({
          batch_id: id,
          state: "finished",
          result: "interrupted",
        });
      }

      const runningList = await queryApp.query!.intakeBatches({
        operation: "list",
        request: {
          limit: 20,
          cursor: null,
          states: ["collecting", "awaiting-confirmation", "running"],
        },
      });
      expect("items" in runningList && runningList.items).toEqual([]);

      const runningSummaries = await queryApp.query!.intakeBatchSummaries({
        operation: "list-summary",
        request: {
          limit: 20,
          cursor: null,
          states: ["running"],
        },
      });
      expect(runningSummaries.items).toEqual([]);

      const finishedPage1 = await queryApp.query!.intakeBatchSummaries({
        operation: "list-summary",
        request: {
          limit: 1,
          cursor: null,
          states: ["finished"],
        },
      });
      expect(finishedPage1.items).toHaveLength(1);
      expect(finishedPage1.items[0]).toMatchObject({
        batch_id: citationBatch.batch_id,
        state: "finished",
        result: "interrupted",
      });
      expect(finishedPage1.next_cursor).toBeTruthy();

      const finishedPage2 = await queryApp.query!.intakeBatchSummaries({
        operation: "list-summary",
        request: {
          limit: 1,
          cursor: finishedPage1.next_cursor,
          states: ["finished"],
        },
      });
      expect(finishedPage2.items).toHaveLength(1);
      expect(finishedPage2.items[0]).toMatchObject({
        batch_id: topicBatch.batch_id,
        state: "finished",
        result: "interrupted",
      });
      expect(finishedPage2.next_cursor).toBeNull();
      await queryApp.close();
      queryApp = undefined;

      // Start an Application with maintenance enabled: startup sweep persists terminal state.
      serverApp = await createApplication(home, {
        indexRefreshIntervalMs: null,
        importSessions: { maintain: true },
      });
      await vi.waitFor(() => {
        const inspect = new DatabaseSync(catalogPath, { readOnly: true });
        try {
          const rows = inspect
            .prepare(
              "SELECT batch_id,state,result,finished_at,owner_pid,discovery_run_id FROM intake_batches WHERE batch_id IN (?,?) ORDER BY created_at",
            )
            .all(topicBatch.batch_id, citationBatch.batch_id);
          expect(rows).toEqual([
            {
              batch_id: topicBatch.batch_id,
              state: "finished",
              result: "interrupted",
              finished_at: expect.any(String),
              owner_pid: null,
              discovery_run_id: null,
            },
            {
              batch_id: citationBatch.batch_id,
              state: "finished",
              result: "interrupted",
              finished_at: expect.any(String),
              owner_pid: null,
              discovery_run_id: runId,
            },
          ]);
          const runRow = inspect
            .prepare(
              "SELECT status FROM discovery_runs WHERE discovery_run_id=?",
            )
            .get(runId);
          expect(runRow).toEqual({ status: "INTERRUPTED" });
        } finally {
          inspect.close();
        }
      });
    } finally {
      await serverApp?.close();
      await queryApp?.close();
      await setupApp?.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("leaves running discovery batches untouched while their owner process is still alive", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-alive-intake-"));
    const liveChild = spawn(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000)",
    ]);
    const deadPid = exitedPid();
    let app: Awaited<ReturnType<typeof createApplication>> | undefined;
    try {
      expect(typeof liveChild.pid).toBe("number");
      const livePid = liveChild.pid!;
      app = await createApplication(home, {
        indexRefreshIntervalMs: null,
        importSessions: { maintain: true },
      });
      await app.importSessions.sweep();

      const otherProcessBatch = makeDiscoveryBatch({
        kind: "topic",
        created_at: "2026-12-01T11:00:00.000Z",
        label: "live cli discovery",
        discovery_run_id: null,
      });
      const selfProcessBatch = makeDiscoveryBatch({
        kind: "topic",
        created_at: "2026-12-01T11:01:00.000Z",
        label: "live in-process discovery",
        discovery_run_id: null,
      });
      const deadBatch = makeDiscoveryBatch({
        kind: "topic",
        created_at: "2026-12-01T11:02:00.000Z",
        label: "dead cli discovery",
        discovery_run_id: null,
      });

      await app.database.writeIntake({
        operation: "create",
        batch: otherProcessBatch,
        owner_pid: livePid,
      });
      await app.database.writeIntake({
        operation: "create",
        batch: selfProcessBatch,
        owner_pid: process.pid,
      });
      await app.database.writeIntake({
        operation: "create",
        batch: deadBatch,
        owner_pid: deadPid,
      });

      // Before sweep: running list includes only the two live batches; finished list includes only the dead one.
      const runningBefore = await app.library.intakeBatchSummaries({
        operation: "list-summary",
        request: {
          limit: 10,
          cursor: null,
          states: ["running"],
        },
      });
      expect(runningBefore.items.map((item) => item.batch_id)).toEqual([
        selfProcessBatch.batch_id,
        otherProcessBatch.batch_id,
      ]);
      const finishedBefore = await app.library.intakeBatchSummaries({
        operation: "list-summary",
        request: {
          limit: 10,
          cursor: null,
          states: ["finished"],
        },
      });
      expect(finishedBefore.items.map((item) => item.batch_id)).toEqual([
        deadBatch.batch_id,
      ]);

      // Sweep settles only deadBatch; both live batches stay untouched in SQLite.
      await app.importSessions.sweep();
      const catalogPath = join(home, "catalog.sqlite");
      const readRaw = () => {
        const inspect = new DatabaseSync(catalogPath, { readOnly: true });
        try {
          return inspect
            .prepare(
              "SELECT batch_id,state,result,owner_pid FROM intake_batches WHERE batch_id IN (?,?,?) ORDER BY created_at",
            )
            .all(
              otherProcessBatch.batch_id,
              selfProcessBatch.batch_id,
              deadBatch.batch_id,
            );
        } finally {
          inspect.close();
        }
      };

      expect(readRaw()).toEqual([
        {
          batch_id: otherProcessBatch.batch_id,
          state: "running",
          result: null,
          owner_pid: livePid,
        },
        {
          batch_id: selfProcessBatch.batch_id,
          state: "running",
          result: null,
          owner_pid: process.pid,
        },
        {
          batch_id: deadBatch.batch_id,
          state: "finished",
          result: "interrupted",
          owner_pid: null,
        },
      ]);

      // Once the external process exits, the next periodic sweep finalizes its batch while self stays running.
      await new Promise<void>((resolve) => {
        liveChild.once("exit", () => resolve());
        liveChild.kill("SIGKILL");
      });
      await app.importSessions.sweep();
      expect(readRaw()).toEqual([
        {
          batch_id: otherProcessBatch.batch_id,
          state: "finished",
          result: "interrupted",
          owner_pid: null,
        },
        {
          batch_id: selfProcessBatch.batch_id,
          state: "running",
          result: null,
          owner_pid: process.pid,
        },
        {
          batch_id: deadBatch.batch_id,
          state: "finished",
          result: "interrupted",
          owner_pid: null,
        },
      ]);
    } finally {
      if (liveChild.exitCode === null && liveChild.signalCode === null)
        liveChild.kill("SIGKILL");
      await app?.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
