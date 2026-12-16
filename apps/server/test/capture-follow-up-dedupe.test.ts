import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  parseArchiveBuildRequest,
  parseLiteratureId,
} from "@sciretriever/contracts";
import {
  readSql,
  execSql,
  startEventCount,
  followUpFixture,
  pdfChunks,
  doiReq,
} from "./capture-follow-up-fixture.js";

// Same-paper deduplication across captures and manual tasks (review M02).

it("M02 (156c): ignores unstarted manual batches and failed paper targets without starting external jobs", async () => {
  const f = await followUpFixture({
    capture: { followUpPollMs: 20, followUpMaxPollMs: 100 },
  });
  const createAcqBatch = (lits: string[], prefix: string) =>
    f.app.jobService!.create({
      target_kind: "selector",
      selector: {
        kind: "literatures",
        literature_ids: lits.map(parseLiteratureId),
      },
      goal: "pdf",
      policy_version: "workbench-v2",
      policy: {},
      idempotency_key: `${prefix}-${randomUUID()}`,
    });
  const submitArchBatch = (lits: string[], prefix: string) =>
    f.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: `${prefix}-${randomUUID()}`,
      operations: lits.map((literature_id) => ({
        operation: "build-archive" as const,
        request: parseArchiveBuildRequest({
          schema_version: 2,
          literature_id,
          mode: "full",
          from_step: null,
        }),
      })),
    });
  const markFailedTarget = (
    jobId: string,
    col: string,
    val: string | number,
  ) => {
    execSql(
      f.home,
      "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES(?,?,0,'task-start-requested','{}',?)",
      `evt-${randomUUID()}`,
      jobId,
      new Date().toISOString(),
    );
    execSql(
      f.home,
      "UPDATE execution_jobs SET status='running' WHERE job_id=?",
      jobId,
    );
    execSql(
      f.home,
      `UPDATE execution_targets SET stage='failed',disposition='failed' WHERE job_id=? AND ${col}=?`,
      jobId,
      val,
    );
  };
  const ownJobs = (key: string) =>
    readSql(
      f.home,
      "SELECT job_id FROM execution_jobs WHERE idempotency_key=?",
      key,
    );
  try {
    const litA = (await f.seedDoi("10.5555/m02c-a", "M02c Paper A"))
      .literature_id as string;
    const litB = (await f.seedDoi("10.5555/m02c-b", "M02c Paper B"))
      .literature_id as string;

    // 1. Unstarted manual 2-paper acquire batch -> not started; capture starts own acquire job.
    const unstartedAcq = await createAcqBatch(
      [litA, litB],
      "manual-unstarted-acq",
    );
    const req1 = doiReq("10.5555/m02c-a", "M02c Paper A", {
      acquire_pdf: true,
      archive: true,
    });
    const saved1 = await f.save(req1);
    const done1 = await f.waitReplay(
      req1,
      (r) =>
        (r.follow_up as { acquire_pdf: string; archive: string })
          .acquire_pdf !== "pending" &&
        (r.follow_up as { archive: string }).archive !== "pending",
    );
    expect(done1.follow_up).toEqual({
      acquire_pdf: "started",
      archive: "skipped",
    });
    expect(startEventCount(f.home, unstartedAcq.job_id)).toBe(0);
    expect(ownJobs(`web-capture-acquire:${saved1.item_id}`)).toHaveLength(1);

    // 2. Running 2-paper acquire batch where A failed and B is pending -> capture starts own acquire job.
    const failedAcq = await createAcqBatch([litA, litB], "manual-failed-acq");
    markFailedTarget(failedAcq.job_id, "literature_id", litA);
    const req2 = doiReq("10.5555/m02c-a", "M02c Paper A", {
      acquire_pdf: true,
      archive: false,
    });
    const saved2 = await f.save(req2);
    const done2 = await f.waitReplay(
      req2,
      (r) => (r.follow_up as { acquire_pdf: string }).acquire_pdf !== "pending",
    );
    expect(done2.follow_up).toEqual({ acquire_pdf: "started", archive: null });
    expect(startEventCount(f.home, failedAcq.job_id)).toBe(1);
    expect(ownJobs(`web-capture-acquire:${saved2.item_id}`)).toHaveLength(1);
    const acqEnd = Date.now() + 10_000;
    while (Date.now() < acqEnd) {
      const st = readSql(
        f.home,
        "SELECT status FROM execution_jobs WHERE idempotency_key=?",
        `web-capture-acquire:${saved2.item_id}`,
      ) as { status: string }[];
      if (st[0] && ["completed", "failed", "cancelled"].includes(st[0].status))
        break;
      await new Promise((r) => setTimeout(r, 25));
    }

    for (const [lit, tag] of [
      [litA, "m02c-a"],
      [litB, "m02c-b"],
    ] as const)
      await f.app.importSessions.supplementPdf(lit, pdfChunks(tag), "web");

    // 3. Unstarted manual 2-paper archive batch -> not started; capture starts own archive job.
    const unstartedArch = await submitArchBatch(
      [litA, litB],
      "manual-unstarted-arch",
    );
    const req3 = doiReq("10.5555/m02c-a", "M02c Paper A", {
      acquire_pdf: false,
      archive: true,
    });
    const saved3 = await f.save(req3);
    const done3 = await f.waitReplay(
      req3,
      (r) => (r.follow_up as { archive: string }).archive !== "pending",
    );
    expect(done3.follow_up).toEqual({ acquire_pdf: null, archive: "started" });
    expect(startEventCount(f.home, unstartedArch.job_id)).toBe(0);
    expect(ownJobs(`web-capture-archive:${saved3.item_id}`)).toHaveLength(1);

    // 4. Running 2-paper archive batch where B (ordinal 0) failed and A (ordinal 1) is pending.
    const failedArch = await submitArchBatch(
      [litB, litA],
      "manual-failed-arch",
    );
    markFailedTarget(failedArch.job_id, "ordinal", 0);
    const req4 = doiReq("10.5555/m02c-b", "M02c Paper B", {
      acquire_pdf: false,
      archive: true,
    });
    const saved4 = await f.save(req4);
    const done4 = await f.waitReplay(
      req4,
      (r) => (r.follow_up as { archive: string }).archive !== "pending",
    );
    expect(done4.follow_up).toEqual({ acquire_pdf: null, archive: "started" });
    expect(startEventCount(f.home, failedArch.job_id)).toBe(1);
    expect(ownJobs(`web-capture-archive:${saved4.item_id}`)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

it("M02 (round 3): another capture's created-but-unstarted job counts as in progress and is not started or duplicated", async () => {
  const f = await followUpFixture({
    capture: { followUpPollMs: 20, followUpMaxPollMs: 100 },
  });
  const jobsFor = (lit: string) =>
    readSql(
      f.home,
      "SELECT DISTINCT job_id FROM execution_targets WHERE literature_id=?",
      lit,
    );
  try {
    const litC = (await f.seedDoi("10.5555/m02r3-c", "M02r3 Paper C"))
      .literature_id as string;
    const litD = (await f.seedDoi("10.5555/m02r3-d", "M02r3 Paper D"))
      .literature_id as string;
    await f.app.importSessions.supplementPdf(litD, pdfChunks("m02r3-d"), "web");

    // An earlier capture created its acquire job, then failed to start it (or
    // the service stopped): that capture will start it on retry or restart.
    const otherAcq = await f.app.jobService!.create({
      target_kind: "selector",
      selector: {
        kind: "literatures",
        literature_ids: [parseLiteratureId(litC)],
      },
      goal: "pdf",
      policy_version: "workbench-v2",
      policy: {},
      idempotency_key: `web-capture-acquire:${randomUUID()}`,
    });
    const reqC = doiReq("10.5555/m02r3-c", "M02r3 Paper C", {
      acquire_pdf: true,
      archive: false,
    });
    await f.save(reqC);
    const doneC = await f.waitReplay(
      reqC,
      (r) => (r.follow_up as { acquire_pdf: string }).acquire_pdf !== "pending",
    );
    expect(doneC.follow_up).toEqual({ acquire_pdf: "skipped", archive: null });
    expect(startEventCount(f.home, otherAcq.job_id)).toBe(0);
    expect(jobsFor(litC)).toHaveLength(1);

    const otherArch = await f.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: `web-capture-archive:${randomUUID()}`,
      operations: [
        {
          operation: "build-archive" as const,
          request: parseArchiveBuildRequest({
            schema_version: 2,
            literature_id: litD,
            mode: "full",
            from_step: null,
          }),
        },
      ],
    });
    const reqD = doiReq("10.5555/m02r3-d", "M02r3 Paper D", {
      acquire_pdf: false,
      archive: true,
    });
    await f.save(reqD);
    const doneD = await f.waitReplay(
      reqD,
      (r) => (r.follow_up as { archive: string }).archive !== "pending",
    );
    expect(doneD.follow_up).toEqual({ acquire_pdf: null, archive: "skipped" });
    expect(startEventCount(f.home, otherArch.job_id)).toBe(0);
    expect(jobsFor(litD)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);
