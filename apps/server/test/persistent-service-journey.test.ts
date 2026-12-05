import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApplication } from "../src/bootstrap/application.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { parseLiterature } from "@sciretriever/contracts";

const selector = {
  kind: "literatures" as const,
  literature_ids: [FIXTURE_LITERATURE.literature_id],
};

/**
 * The durable journey stays fully offline: the fixture keeps its identity but carries
 * no identifier and no asset hint, so every locator route ends normally without an
 * external fetch. A real route attempt is covered by the assembly tests that inject a
 * fake acquisition port.
 */
const offlineLiterature = parseLiterature({
  ...FIXTURE_LITERATURE,
  metadata: {
    ...FIXTURE_LITERATURE.metadata,
    identifiers: [],
  },
});

describe("persistent service journey", () => {
  it("keeps durable jobs and exhaustion facts across restart without pausing for interventions", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-persistent-"));
    let app = await createApplication(home, {});
    try {
      await app.database.putLiterature(offlineLiterature);
      const job = await app.jobService!.create({
        target_kind: "selector",
        selector,
        goal: "pdf",
        policy_version: "policy-persistent-1",
        policy: {
          max_retries: 0,
          max_attempts: 10,
        },
        idempotency_key: "persistent-journey-1",
      });
      expect(job.status).toBe("queued");
      const first = await app.taskService!.runJob(job.job_id);
      // The durable job runtime receives the same shared acquisition port as the CLI.
      // Offline every locator route ends normally, so Entry records the durable
      // exhaustion fact and settles the target as skipped without pausing or
      // opening an intervention (ADR 0079).
      expect(first).toMatchObject([
        {
          outcome: "skipped",
          failure: { code: "pdf-acquisition-required" },
        },
      ]);
      expect(await app.jobs!.getJob(job.job_id)).toMatchObject({
        status: "completed",
      });
      expect(await app.jobs!.listInterventions(job.job_id)).toEqual([]);
    } finally {
      await app.close();
    }

    app = await createApplication(home);
    try {
      const jobs = await app.jobs!.listJobs();
      expect(jobs).toHaveLength(1);
      const job = jobs[0]!;
      expect(job.status).toBe("completed");
      expect(await app.jobs!.listTargets(job.job_id)).toMatchObject([
        { stage: "skipped", disposition: "skipped" },
      ]);
      expect(
        await app.database.getLiterature(FIXTURE_LITERATURE.literature_id),
      ).toMatchObject({
        metadata: { title: FIXTURE_LITERATURE.metadata.title },
      });
      // The offline exhaustion is a real durable fact, written by the Entry owner.
      expect(
        await app.database.hasAutomaticPdfExhaustion(
          FIXTURE_LITERATURE.literature_id,
        ),
      ).toBe(true);
      expect((await app.database.inspectExecutionRuntime()).migrated).toBe(
        true,
      );
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
