import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ExecutionQueue,
  QueueRetryableError,
} from "../src/application/jobs/service.js";
import { ExecutionRepository } from "../src/storage/execution/repository.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";

async function environment(name: string, attempts = 3) {
  const root = await mkdtemp(
    join(tmpdir(), "sciretriever-execution-recovery-"),
  );
  const path = join(root, "catalog.sqlite");
  const database = new SqliteWorker(path);

  const repository = new ExecutionRepository(database);
  const job = await repository.createJob({
    job_id: `job-${name}`,
    target_kind: "selector",
    selector: { status: "UNREVIEWED" },
    policy_version: `policy-${name}`,
    policy: {
      max_retries: 2,
      max_attempts: attempts,
    },
    idempotency_key: `idempotency-${name}`,
    created_at: "2026-09-11T00:00:00.000Z",
  });
  await repository.putTarget({
    target_id: `target-${name}`,
    job_id: job.job_id,
    ordinal: 0,
    literature_id: null,
    version_role: null,
    stage: "queued",
    disposition: "pending",
    next_eligible_at: null,
  });
  return { root, path, database, repository, job };
}

const failure = {
  code: "access-needs-operator",
  reason: "The bounded automatic route cannot continue.",
  action: "Review the current page before deciding whether to continue.",
  retryable: true,
};

describe("persistent execution recovery", () => {
  it("does not reset the frozen attempt budget after restart", async () => {
    const env = await environment("budget", 1);
    try {
      const first = new ExecutionQueue(env.repository);
      await expect(
        first.runNext(
          env.job.job_id,
          async () => {
            throw new QueueRetryableError();
          },
          { now: "2026-09-11T00:00:01.000Z" },
        ),
      ).resolves.toMatchObject({ outcome: "failed" });
      expect(await env.repository.getBudget(env.job.job_id)).toMatchObject({
        attempts: 1,
        max_attempts: 1,
      });
      await env.database.close();

      const reopened = new SqliteWorker(env.path);
      const repository = new ExecutionRepository(reopened);
      const queue = new ExecutionQueue(repository);
      await expect(
        queue.runNext(env.job.job_id, async () => "completed", {
          now: "9999-01-01T00:00:00.000Z",
        }),
      ).resolves.toMatchObject({
        outcome: "skipped",
        failure: { code: "execution-budget-exhausted" },
      });
      expect(await repository.getBudget(env.job.job_id)).toMatchObject({
        attempts: 1,
      });
      expect(await repository.getJob(env.job.job_id)).toMatchObject({
        status: "completed",
      });
      await reopened.close();
    } finally {
      await env.database.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it("rejects retired policy fields on write while reading legacy policy snapshots", async () => {
    const env = await environment("legacy-policy");
    try {
      await expect(
        env.repository.createJob({
          job_id: "job-rejected-mode",
          target_kind: "selector",
          selector: { status: "UNREVIEWED" },
          policy_version: "policy-rejected-mode",
          policy: {
            mode: "pause",
          } as unknown as Parameters<
            ExecutionRepository["createJob"]
          >[0]["policy"],
          idempotency_key: "idempotency-rejected-mode",
        }),
      ).rejects.toThrow();
      await expect(
        env.repository.createJob({
          job_id: "job-rejected-timeout",
          target_kind: "selector",
          selector: { status: "UNREVIEWED" },
          policy_version: "policy-rejected-timeout",
          policy: {
            intervention_timeout_ms: 60_000,
          } as unknown as Parameters<
            ExecutionRepository["createJob"]
          >[0]["policy"],
          idempotency_key: "idempotency-rejected-timeout",
        }),
      ).rejects.toThrow();
      await env.database.close();

      // Simulate a pre-ADR-0079 catalog policy snapshot with mode + intervention_timeout_ms.
      const db = new DatabaseSync(env.path);
      try {
        db.prepare(
          "INSERT INTO execution_policy_snapshots(policy_version,policy_sha256,policy_json,frozen_at) VALUES(?,?,?,?)",
        ).run(
          "processing-v1",
          "a".repeat(64),
          JSON.stringify({
            mode: "pause",
            max_retries: 1,
            max_attempts: 50,
            max_network_bytes: 1_000_000,
            max_model_calls: 25,
            intervention_timeout_ms: 60_000,
          }),
          "2026-09-11T00:00:00.000Z",
        );
        db.prepare(
          "INSERT INTO execution_jobs(job_id,target_kind,selector_json,policy_version,status,idempotency_key,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?)",
        ).run(
          "job-legacy-row",
          "selector",
          "{}",
          "processing-v1",
          "completed",
          "idempotency-legacy-row",
          "2026-09-11T00:00:00.000Z",
          "2026-09-11T00:01:00.000Z",
        );
      } finally {
        db.close();
      }

      const reopened = new SqliteWorker(env.path);
      try {
        const repository = new ExecutionRepository(reopened);
        expect(await repository.getPolicy("job-legacy-row")).toEqual({
          max_retries: 1,
          max_attempts: 50,
          max_network_bytes: 1_000_000,
          max_model_calls: 25,
        });
      } finally {
        await reopened.close();
      }
    } finally {
      await env.database.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it("invalidates old leases and expires legacy open interventions on a new boot", async () => {
    const env = await environment("legacy-boot");
    try {
      await env.repository.putIntervention({
        intervention_id: "intervention-legacy-1",
        job_id: env.job.job_id,
        target_id: "target-legacy-boot",
        mode: "notify",
        status: "open",
        failure,
        created_at: "2026-09-11T00:00:00.000Z",
        expires_at: "2026-09-11T00:00:01.000Z",
        resolved_at: null,
        resolution: null,
      });
      await env.repository.acquireLease({
        lease_id: "lease-old-boot",
        job_id: env.job.job_id,
        workspace_id: "profile-main",
        boot_id: "boot-old",
        control_epoch: 2,
        acquired_at: "2026-09-11T00:00:00.000Z",
        released_at: null,
      });
      await expect(
        env.repository.recover("boot-new", "2026-09-11T00:00:02.000Z"),
      ).resolves.toMatchObject({
        released_leases: 1,
        expired_interventions: 1,
      });
      expect(await env.repository.listInterventions(env.job.job_id)).toEqual([
        expect.objectContaining({
          intervention_id: "intervention-legacy-1",
          status: "expired",
        }),
      ]);
      await expect(
        env.repository.acquireLease({
          lease_id: "lease-new-boot",
          job_id: env.job.job_id,
          workspace_id: "profile-main",
          boot_id: "boot-new",
          control_epoch: 0,
          acquired_at: "2026-09-11T00:00:02.000Z",
          released_at: null,
        }),
      ).resolves.toMatchObject({ boot_id: "boot-new" });
    } finally {
      await env.database.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });
});
