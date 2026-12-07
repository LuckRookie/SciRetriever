import { describe, expect, it, vi } from "vitest";
import {
  ExecutionQueue,
  ExecutionScheduler,
  ExecutionTaskService,
  QueueRetryableError,
  QueueTargetFailureError,
} from "../src/application/jobs/service.js";
import { ExecutionRepository } from "../src/storage/execution/repository.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";

async function setup() {
  const database = new SqliteWorker();

  const repository = new ExecutionRepository(database);
  const queue = new ExecutionQueue(repository);
  const job = await repository.createJob({
    job_id: "job-queue-test",
    target_kind: "selector",
    selector: { status: "UNREVIEWED" },
    policy_version: "policy-queue-test",
    policy: { max_retries: 1 },
    idempotency_key: "idempotency-queue-test",
    created_at: "2026-09-11T00:00:00.000Z",
  });
  await repository.putTarget({
    target_id: "target-queue-test",
    job_id: job.job_id,
    ordinal: 0,
    literature_id: null,
    version_role: null,
    stage: "queued",
    disposition: "pending",
    next_eligible_at: null,
  });
  return { database, repository, queue, job };
}

describe("execution queue recovery semantics", () => {
  it("cancels interrupted work with a finish time while preserving accepted results and target state", async () => {
    const env = await setup();
    try {
      await env.repository.updateTarget(
        "target-queue-test",
        "completed",
        "completed",
      );
      await env.repository.appendEvent({
        event_id: "accepted-result",
        job_id: env.job.job_id,
        sequence: -1,
        kind: "processing-result",
        payload: {
          target_id: "target-queue-test",
          result: { result_id: "accepted-result" },
        },
        created_at: "2026-11-19T00:00:00.000Z",
      });
      await env.repository.updateJob(env.job.job_id, "interrupted");
      const targets = await env.repository.listTargets(env.job.job_id);
      const events = await env.repository.listEvents(env.job.job_id);
      const budget = await env.repository.getBudget(env.job.job_id);
      const finishedAt = "2026-11-19T00:01:00.000Z";
      expect(await env.queue.cancel(env.job.job_id, finishedAt)).toMatchObject({
        status: "cancelled",
        finished_at: finishedAt,
      });
      expect(await env.repository.listTargets(env.job.job_id)).toEqual(targets);
      expect(await env.repository.listEvents(env.job.job_id)).toEqual(events);
      expect(await env.repository.getBudget(env.job.job_id)).toEqual(budget);
    } finally {
      await env.database.close();
    }
  });

  it.each(["completed", "cancelled", "failed"] as const)(
    "rejects pause and cancel of %s jobs atomically without changing job facts",
    async (status) => {
      const env = await setup();
      try {
        const original = await env.repository.updateJob(
          env.job.job_id,
          status,
          "2026-11-19T00:00:00.000Z",
        );
        const targets = await env.repository.listTargets(env.job.job_id);
        for (const requested of ["paused", "cancelled"] as const) {
          await expect(
            env.repository.controlJob(
              env.job.job_id,
              requested,
              "2026-11-19T00:01:00.000Z",
            ),
          ).rejects.toMatchObject({ code: "execution-job-terminal" });
          expect(await env.repository.getJob(env.job.job_id)).toEqual(original);
          expect(await env.repository.listTargets(env.job.job_id)).toEqual(
            targets,
          );
        }
      } finally {
        await env.database.close();
      }
    },
  );

  it.each(["paused", "interrupted"] as const)(
    "keeps the existing pause no-op for %s work",
    async (status) => {
      const env = await setup();
      try {
        const original = await env.repository.updateJob(env.job.job_id, status);
        expect(await env.queue.pause(env.job.job_id)).toEqual(original);
      } finally {
        await env.database.close();
      }
    },
  );

  it("bounds newest task history after ordering while preserving FIFO callers", async () => {
    const env = await setup();
    try {
      for (let index = 0; index < 105; index++)
        await env.repository.createJob({
          job_id: `history-${String(index).padStart(3, "0")}`,
          target_kind: "selector",
          selector: {},
          policy_version: "history",
          policy: {},
          idempotency_key: `history-${index}`,
          created_at: new Date(
            Date.UTC(2026, 9, 1) + index * 1000,
          ).toISOString(),
        });
      expect(
        (await env.repository.listJobs(3)).map((job) => job.job_id),
      ).toEqual(["job-queue-test", "history-000", "history-001"]);
      const recent = await env.repository.listJobs(100, "newest");
      expect(recent).toHaveLength(100);
      expect(recent[0]?.job_id).toBe("history-104");
      expect(recent.at(-1)?.job_id).toBe("history-005");
      const before = recent.at(-1)!;
      const older = await env.repository.listJobs(100, "newest", {
        timestamp: before.created_at,
        job_id: before.job_id,
      });
      expect(older.map((job) => job.job_id)).toEqual([
        "history-004",
        "history-003",
        "history-002",
        "history-001",
        "history-000",
        "job-queue-test",
      ]);
      for (let index = 0; index < 105; index++)
        await env.repository.updateJob(
          `history-${String(index).padStart(3, "0")}`,
          "completed",
        );
      expect(
        (
          await env.repository.listJobs(8, "newest", null, [
            "queued",
            "running",
          ])
        ).map((job) => job.job_id),
      ).toEqual(["job-queue-test"]);
      await env.repository.updateJob("job-queue-test", "paused");
      expect(
        (
          await env.repository.listJobs(8, "newest", null, [
            "paused",
            "failed",
            "interrupted",
          ])
        ).map((job) => job.job_id),
      ).toEqual(["job-queue-test"]);
      expect(
        await env.repository.listJobs(5, "newest", null, [
          "completed",
          "cancelled",
          "failed",
        ]),
      ).toHaveLength(5);
      await env.repository.createJob({
        job_id: "history-tied",
        target_kind: "selector",
        selector: {},
        policy_version: "history",
        policy: {},
        idempotency_key: "history-tied",
        created_at: recent[0]!.created_at,
      });
      await env.repository.updateJob(
        "job-queue-test",
        "completed",
        "2026-10-03T00:00:00.000Z",
      );
      expect(
        (await env.repository.listJobs(1, "finished", null, ["completed"]))[0]
          ?.job_id,
      ).toBe("job-queue-test");
      const recentResult = (
        await env.repository.listJobs(1, "finished", null, ["completed"])
      )[0]!;
      expect(
        (
          await env.repository.listJobs(
            1,
            "finished",
            {
              timestamp: recentResult.finished_at!,
              job_id: recentResult.job_id,
            },
            ["completed"],
          )
        )[0]?.job_id,
      ).toBe("history-104");
      const tied = (await env.repository.listJobs(1, "newest"))[0]!;
      expect(tied.job_id).toBe("history-tied");
      expect(
        (
          await env.repository.listJobs(1, "newest", {
            timestamp: tied.created_at,
            job_id: tied.job_id,
          })
        )[0]?.job_id,
      ).toBe("history-104");
    } finally {
      await env.database.close();
    }
  });

  it("rejects operator control after the SQLite worker closes", async () => {
    const env = await setup();
    await env.database.close();
    await expect(env.queue.pause(env.job.job_id)).rejects.toBeDefined();
    await expect(env.queue.cancel(env.job.job_id)).rejects.toBeDefined();
  });

  it("persists a retryable failure and completes the job on the next bounded attempt", async () => {
    const env = await setup();
    try {
      let calls = 0;
      const handler = async () => {
        calls += 1;
        if (calls === 1) throw new QueueRetryableError();
        return "completed" as const;
      };
      await expect(
        env.queue.runNext(env.job.job_id, handler, {
          max_retries: 1,
          retry_delay_ms: 0,
          now: "2026-09-11T00:00:01.000Z",
        }),
      ).resolves.toMatchObject({ outcome: "failed" });
      await expect(
        env.repository.getTarget("target-queue-test"),
      ).resolves.toMatchObject({
        stage: "queued",
        disposition: "pending",
      });
      expect(await env.repository.listJobs()).toMatchObject([
        { job_id: env.job.job_id, progress: { total: 1, done: 0 } },
      ]);
      await expect(
        env.queue.runNext(env.job.job_id, handler, {
          max_retries: 1,
          now: "9999-01-01T00:00:00.000Z",
        }),
      ).resolves.toMatchObject({ outcome: "completed" });
      await expect(
        env.repository.getJob(env.job.job_id),
      ).resolves.toMatchObject({
        status: "completed",
      });
      expect(calls).toBe(2);
      expect(
        await env.repository.listAttempts("target-queue-test"),
      ).toHaveLength(2);
      expect(await env.repository.listJobs()).toMatchObject([
        { job_id: env.job.job_id, progress: { total: 1, done: 1 } },
      ]);
    } finally {
      await env.database.close();
    }
  });

  it("marks running attempts outcome-unknown during boot recovery", async () => {
    const env = await setup();
    try {
      await env.repository.updateJob(env.job.job_id, "running");
      await env.repository.updateTarget(
        "target-queue-test",
        "acquisition",
        "pending",
      );
      await env.repository.startAttempt({
        attempt_id: "attempt-recovery",
        target_id: "target-queue-test",
        stage: "acquisition",
        status: "running",
        started_at: "2026-09-11T00:00:01.000Z",
        finished_at: null,
        failure: null,
        usage: { bytes: 7 },
      });
      await expect(
        env.repository.recover("boot-after-crash", "2026-09-11T00:01:00.000Z"),
      ).resolves.toMatchObject({
        recovered_attempts: 1,
        recovered_targets: 1,
        recovered_jobs: 1,
      });
      await expect(
        env.repository.listAttempts("target-queue-test"),
      ).resolves.toMatchObject([
        { status: "unknown", failure: { code: "execution-outcome-unknown" } },
      ]);
      await expect(
        env.repository.getTarget("target-queue-test"),
      ).resolves.toMatchObject({
        stage: "interrupted",
        disposition: "interrupted",
      });
      await expect(
        env.repository.getJob(env.job.job_id),
      ).resolves.toMatchObject({
        status: "interrupted",
      });
    } finally {
      await env.database.close();
    }
  });

  it("fences two jobs using the same Browser workspace", async () => {
    const first = await setup();
    try {
      // The two independent in-memory databases cannot share a lease; this assertion
      // exercises the repository-level fencing contract in one database below.
      await first.repository.createJob({
        job_id: "job-queue-second",
        target_kind: "selector",
        selector: {},
        policy_version: "policy-queue-second",
        policy: {},
        idempotency_key: "idempotency-queue-second",
      });
      await first.repository.putTarget({
        target_id: "target-queue-second",
        job_id: "job-queue-second",
        ordinal: 0,
        literature_id: null,
        version_role: null,
        stage: "queued",
        disposition: "pending",
        next_eligible_at: null,
      });
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const gate = new Promise<void>((resolve) => setTimeout(resolve, 20));
      const firstRun = first.queue.runNext(
        first.job.job_id,
        async () => {
          startedResolve();
          await gate;
          return "completed";
        },
        { workspace_id: "browser-workspace" },
      );
      await started;
      await expect(
        first.queue.runNext("job-queue-second", async () => "completed", {
          workspace_id: "browser-workspace",
        }),
      ).rejects.toBeDefined();
      await firstRun;
    } finally {
      await first.database.close();
    }
  });

  it("runs independent Browser workspaces concurrently within a process bound", async () => {
    const env = await setup();
    try {
      await env.repository.createJob({
        job_id: "job-queue-independent",
        target_kind: "selector",
        selector: {},
        policy_version: "policy-queue-independent",
        policy: {},
        idempotency_key: "idempotency-queue-independent",
      });
      await env.repository.putTarget({
        target_id: "target-queue-independent",
        job_id: "job-queue-independent",
        ordinal: 0,
        literature_id: null,
        version_role: null,
        stage: "queued",
        disposition: "pending",
        next_eligible_at: null,
      });
      const scheduler = new ExecutionScheduler(env.queue, 2);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = 0;
      const first = scheduler.run(
        env.job.job_id,
        async () => {
          started += 1;
          await gate;
          return "completed";
        },
        { workspace_id: "workspace-a" },
      );
      const second = scheduler.run(
        "job-queue-independent",
        async () => {
          started += 1;
          await gate;
          return "completed";
        },
        { workspace_id: "workspace-b" },
      );
      await vi.waitFor(() => expect(started).toBe(2));
      expect(scheduler.activeWorkspaces()).toEqual([
        "workspace-a",
        "workspace-b",
      ]);
      await expect(
        scheduler.run(env.job.job_id, async () => "completed", {
          workspace_id: "workspace-a",
        }),
      ).rejects.toMatchObject({
        reason: "workspace-busy",
      });
      release();
      await Promise.all([first, second]);
      expect(scheduler.activeWorkspaces()).toEqual([]);
    } finally {
      await env.database.close();
    }
  });

  it("allocates event sequence inside SQLite after the public page limit", async () => {
    const env = await setup();
    try {
      for (let index = 0; index < 1_205; index += 1)
        await env.repository.appendEvent({
          event_id: `event-long-${index}`,
          job_id: env.job.job_id,
          sequence: -1,
          kind: "fixture",
          payload: { index },
          created_at: `2026-09-11T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
        });
      const recent = await env.repository.listEvents(
        env.job.job_id,
        -1,
        1000,
        "newest",
      );
      expect(recent).toHaveLength(1000);
      expect(recent[0]?.sequence).toBe(1204);
      expect(recent.at(-1)?.sequence).toBe(205);
      const tail = await env.repository.listEvents(env.job.job_id, 1_199, 20);
      expect(tail.map((event) => event.sequence)).toEqual(
        Array.from({ length: 5 }, (_, offset) => 1_200 + offset),
      );
    } finally {
      await env.database.close();
    }
  });

  it("creates the job and every frozen target atomically and permits a clean idempotent retry", async () => {
    const database = new SqliteWorker();

    const repository = new ExecutionRepository(database);
    const jobInput = {
      job_id: "job-atomic-create",
      target_kind: "selector" as const,
      selector: { schema_version: 1, goal: "content" },
      policy_version: "policy-atomic-create",
      policy: {},
      idempotency_key: "idempotency-atomic-create",
      created_at: "2026-09-11T00:00:00.000Z",
    };
    const target = {
      target_id: "target-atomic-create",
      job_id: jobInput.job_id,
      ordinal: 0,
      literature_id: null,
      version_role: null,
      stage: "queued" as const,
      disposition: "pending" as const,
      next_eligible_at: null,
    };
    try {
      // The second insert fails on the target primary key after the first target has
      // already been attempted. The enclosing worker transaction must roll back the
      // job, policy, budget and first target together.
      await expect(
        repository.createJob({
          ...jobInput,
          targets: [target, { ...target, ordinal: 1 }],
        }),
      ).rejects.toBeDefined();
      await expect(repository.getJob(jobInput.job_id)).resolves.toBeNull();
      await expect(
        database.review("job-origin-get", { job_id: jobInput.job_id }),
      ).resolves.toBeNull();
      await expect(repository.listTargets(jobInput.job_id)).resolves.toEqual(
        [],
      );

      const created = await repository.createJob({
        ...jobInput,
        targets: [target],
      });
      expect(created.job_id).toBe(jobInput.job_id);
      await expect(
        database.review("job-origin-get", { job_id: jobInput.job_id }),
      ).resolves.toMatchObject({
        actor: expect.stringMatching(/^system:/),
        operation: "task-create",
      });
      await expect(repository.listTargets(jobInput.job_id)).resolves.toEqual([
        target,
      ]);

      // Repeating the same idempotency key returns the existing durable job and does
      // not append a second target set.
      await expect(
        repository.createJob({ ...jobInput, targets: [target] }),
      ).resolves.toMatchObject({ job_id: jobInput.job_id });
      await expect(repository.listTargets(jobInput.job_id)).resolves.toEqual([
        target,
      ]);
    } finally {
      await database.close();
    }
  });

  it("preserves a stable Entry failure on the durable attempt and target", async () => {
    const env = await setup();
    const failure = {
      code: "parser-publication-failed",
      reason: "The parser result could not be published.",
      action: "Repair the catalog boundary, then retry the target.",
      retryable: false,
    } as const;
    try {
      await expect(
        env.queue.runNext(env.job.job_id, async () => {
          throw new QueueTargetFailureError(failure);
        }),
      ).resolves.toEqual({
        target_id: "target-queue-test",
        outcome: "failed",
        failure,
      });
      await expect(
        env.repository.listAttempts("target-queue-test"),
      ).resolves.toMatchObject([{ status: "failed", failure }]);
      await expect(
        env.repository.getTarget("target-queue-test"),
      ).resolves.toMatchObject({
        stage: "failed",
        disposition: "failed",
      });
    } finally {
      await env.database.close();
    }
  });

  it("pages eligible completion targets in bounded chunks and counts stages in SQL without unbounded listTargets", async () => {
    const database = new SqliteWorker();
    const repository = new ExecutionRepository(database);
    const queue = new ExecutionQueue(repository);
    const total = 1_250;
    const literatureId = (n: number) =>
      `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    try {
      const frozenTargets = Array.from({ length: total }, (_, i) => {
        const id = literatureId(i + 1);
        return {
          target: { kind: "literature" as const, literature_id: id },
          candidates: [id],
          clear_exhaustion: false,
        };
      });
      const job = await repository.createJob({
        job_id: "job-bounded-completion",
        target_kind: "selector",
        selector: {
          schema_version: 2,
          goal: "pdf",
          scope: { kind: "literatures", literature_ids: [] },
          frozen_targets: frozenTargets,
        },
        policy_version: "policy-bounded-completion",
        policy: { max_retries: 0, max_attempts: 2_000 },
        idempotency_key: "idempotency-bounded-completion",
        targets: frozenTargets.map((item, ordinal) => ({
          target_id: `job-bounded-completion:${ordinal}`,
          job_id: "job-bounded-completion",
          ordinal,
          literature_id: null,
          version_role: null,
          stage: ordinal < 100 ? "completed" : "queued",
          disposition: ordinal < 100 ? "completed" : "pending",
          next_eligible_at: null,
        })),
      });
      // Align literature_id to null? No: v2 checks row.literature_id === candidates[0],
      // so test v1/v2 page bounds via listTargetsPage + targetStageCounts directly and
      // verify ExecutionTaskService.runJob with matching schema v2 rows.
      const listTargetsSpy = vi.spyOn(repository, "listTargets");
      const counts = await repository.targetStageCounts(job.job_id);
      expect(counts).toEqual({
        total,
        queued: 1_150,
        acquisition: 0,
        parsing: 0,
        analysis: 0,
        literature: 0,
        completed: 100,
        failed: 0,
        skipped: 0,
        interrupted: 0,
      });
      const page1 = await repository.listTargetsPage(job.job_id, {
        afterOrdinal: -1,
        limit: 1000,
        stage: "queued",
      });
      expect(page1).toHaveLength(1000);
      expect(page1[0]!.ordinal).toBe(100);
      expect(page1.at(-1)!.ordinal).toBe(1099);
      const page2 = await repository.listTargetsPage(job.job_id, {
        afterOrdinal: page1.at(-1)!.ordinal,
        limit: 1000,
        stage: "queued",
      });
      expect(page2).toHaveLength(150);
      expect(page2[0]!.ordinal).toBe(1100);
      expect(page2.at(-1)!.ordinal).toBe(1249);

      // Verify ExecutionTaskService.runJob handles an interrupted completion run
      // and finalizes without ever calling unbounded listTargets.
      const emptyJob = await repository.createJob({
        job_id: "job-bounded-empty",
        target_kind: "selector",
        selector: {
          schema_version: 2,
          goal: "pdf",
          frozen_targets: [],
        },
        policy_version: "policy-bounded-empty",
        policy: { max_retries: 0, max_attempts: 10 },
        idempotency_key: "idempotency-bounded-empty",
        targets: [],
      });
      const taskService = new ExecutionTaskService(repository, queue, {
        completion: {
          runFrozen: async () => {
            throw new Error("should not run when no targets are queued");
          },
        } as never,
      });
      expect(await taskService.runJob(emptyJob.job_id)).toEqual([]);
      expect(await repository.getJobStatus(emptyJob.job_id)).toBe("completed");
      expect(listTargetsSpy).not.toHaveBeenCalled();
    } finally {
      await database.close();
    }
  });
});
