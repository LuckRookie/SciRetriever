import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { expect, it } from "vitest";
import type { CaptureOptions } from "../src/entry/capture.js";
import { makeCaptureBatch } from "../src/storage/sqlite/capture-engine.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { WORKBENCH_TEST_PASSWORD } from "./workbench-auth-fixture.js";
import {
  readSql,
  execSql,
  startEventCount,
  followUpFixture,
  deferred,
  pdfChunks,
  doiReq,
  captureReq,
  seedProofreadDocument,
} from "./capture-follow-up-fixture.js";

it("schedules acquire_pdf after metadata completion and does nothing when follow_up is omitted", async () => {
  const f = await followUpFixture();
  try {
    const plainReq = doiReq(
      "10.5555/fu-plain",
      "Plain capture without follow-up",
    );
    const plain = await f.save(plainReq);
    expect(plain.follow_up).toBeNull();
    await f.waitReplay(
      plainReq,
      (r) => (r.metadata as { status: string }).status !== "pending",
    );
    expect(
      f.jobs().filter((j) => !j.selector_json.includes("acquire-metadata")),
    ).toEqual([]);

    const req = doiReq("10.5555/fu-acquire", "Capture asking acquire_pdf", {
      acquire_pdf: true,
      archive: false,
    });
    const first = await f.save(req);
    expect(first.follow_up).toEqual({ acquire_pdf: "pending", archive: null });
    const done = await f.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    expect(done.follow_up).toEqual({ acquire_pdf: "started", archive: null });
    const acquireJobs = f.pdfJobs();
    expect(acquireJobs).toHaveLength(1);
    expect(acquireJobs[0]!.actor).toBe("web-key");
    expect(
      f.jobs().filter((j) => j.selector_json.includes("build-archive")),
    ).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

it("skips acquire_pdf and starts archive after page PDF upload completes", async () => {
  const f = await followUpFixture();
  try {
    const req = captureReq(
      {
        request_id: randomUUID(),
        metadata: {
          title: "Capture with PDF and both follow_ups",
          identifiers: [{ namespace: "doi", value: "10.5555/fu-pdf-archive" }],
        },
        file: { file_name: "paper.pdf" },
      },
      { acquire_pdf: true, archive: true },
    );
    const first = await f.save(req);
    expect(first.follow_up).toEqual({
      acquire_pdf: "pending",
      archive: "pending",
    });
    await f.waitReplay(
      req,
      (r) => (r.metadata as { status: string }).status !== "pending",
    );
    expect(
      f.jobs().filter((j) => !j.selector_json.includes("acquire-metadata")),
    ).toEqual([]);

    const upload = await fetch(
      `${f.server.origin}/api/v1/intake/batches/${first.batch_id}/files/${first.file.file_id}/bytes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Content-Type": "application/pdf",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: Buffer.from(workbenchPdf()),
      },
    );
    expect(upload.status).toBe(200);

    const settled = await f.waitReplay(
      req,
      (r) => (r.follow_up as { archive: string } | null)?.archive === "started",
    );
    expect(settled.follow_up).toEqual({
      acquire_pdf: "skipped",
      archive: "started",
    });
    expect(f.pdfJobs()).toEqual([]);
    const archiveJobs = f
      .jobs()
      .filter((j) => j.selector_json.includes("build-archive"));
    expect(archiveJobs).toHaveLength(1);
    expect(archiveJobs[0]!.actor).toBe("web-key");
  } finally {
    await f.close();
  }
}, 30_000);

it("skips archive when acquire_pdf finishes without finding a PDF", async () => {
  const f = await followUpFixture();
  try {
    const req = doiReq("10.5555/fu-no-pdf", "Capture where PDF is not found", {
      acquire_pdf: true,
      archive: true,
    });
    const first = await f.save(req);
    expect(first.follow_up).toEqual({
      acquire_pdf: "pending",
      archive: "pending",
    });
    const done = await f.waitReplay(
      req,
      (r) => (r.follow_up as { archive: string } | null)?.archive === "skipped",
    );
    expect(done.follow_up).toEqual({
      acquire_pdf: "started",
      archive: "skipped",
    });
    const jobsOf = (needle: string) =>
      f.jobs().filter((j) => j.selector_json.includes(needle));
    expect(jobsOf('"goal":"pdf"')).toHaveLength(1);
    expect(jobsOf("build-archive")).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

it("skips both acquire_pdf and archive when paper is already in library with full text", async () => {
  const f = await followUpFixture();
  try {
    const doi = "10.5555/fu-already-ready";
    const seed = await f.seedDoi(doi, "Already archived paper");
    await f.app.maintenance!.ingestPdf({
      literature_id: seed.literature_id,
      bytes: workbenchPdf(),
    });
    seedProofreadDocument(f.home, seed.literature_id);

    const req = doiReq(doi, "Already archived paper", {
      acquire_pdf: true,
      archive: true,
    });
    await f.save(req);
    const done = await f.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string; archive: string } | null)
          ?.acquire_pdf === "skipped" &&
        (r.follow_up as { archive: string } | null)?.archive === "skipped",
    );
    expect(done.follow_up).toEqual({
      acquire_pdf: "skipped",
      archive: "skipped",
    });
    expect(
      f.jobs().filter((j) => !j.selector_json.includes("acquire-metadata")),
    ).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

it("does not duplicate jobs on replay and resumes pending follow-up after restart", async () => {
  const gate = deferred(),
    started = deferred();
  const f1 = await followUpFixture({
    delayCompletion: { started: started.resolve, gate: gate.promise },
  });
  const req = doiReq(
    "10.5555/fu-restart",
    "Capture interrupted before follow-up",
    {
      acquire_pdf: true,
      archive: false,
    },
  );
  let f2: Awaited<ReturnType<typeof followUpFixture>> | undefined;
  try {
    const first = await f1.save(req);
    expect(first.follow_up).toEqual({ acquire_pdf: "pending", archive: null });
    await started.promise;
    gate.resolve();
    await f1.close(true);
    execSql(
      f1.home,
      "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata.status','completed','$.follow_up_state.acquire_pdf','pending','$.follow_up_state.acquire_job_id',NULL) WHERE item_id=?",
      first.item_id,
    );
    execSql(
      f1.home,
      'DELETE FROM execution_jobs WHERE selector_json LIKE \'%"goal":"pdf"%\'',
    );

    // M01: temporary Application (default restoreRequestedTasks omitted) must NOT resume follow-ups.
    const fTmp = await followUpFixture({ existingHome: f1.home });
    try {
      await new Promise((r) => setTimeout(r, 250));
      expect(fTmp.pdfJobs()).toEqual([]);
    } finally {
      await fTmp.close(true);
    }

    // M01: resident service (restoreRequestedTasks: true) resumes pending follow-ups.
    f2 = await followUpFixture({
      existingHome: f1.home,
      restoreRequestedTasks: true,
    });
    const resumed = await f2.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    expect(resumed.follow_up).toEqual({
      acquire_pdf: "started",
      archive: null,
    });
    expect((await f2.save(req)).follow_up).toEqual({
      acquire_pdf: "started",
      archive: null,
    });
    expect(f2.pdfJobs()).toHaveLength(1);
  } finally {
    gate.resolve();
    if (f2) await f2.close();
    else await rm(f1.home, { recursive: true, force: true });
  }
}, 30_000);

it("M02: deduplicates acquire/archive jobs across concurrent captures and existing manual tasks", async () => {
  const f = await followUpFixture({
    capture: { followUpPollMs: 20, followUpMaxPollMs: 100 },
  });
  try {
    // Part A: two concurrent captures for the same paper create only one acquire job.
    const doi = "10.5555/fu-m02-dedup";
    const req1 = doiReq(doi, "M02 Dedup Paper", {
      acquire_pdf: true,
      archive: true,
    });
    const req2 = doiReq(doi, "M02 Dedup Paper", {
      acquire_pdf: true,
      archive: true,
    });
    const [r1, r2] = await Promise.all([f.save(req1), f.save(req2)]);
    expect(r1.literature_id).toBe(r2.literature_id);
    const d1 = await f.waitReplay(
      req1,
      (r) =>
        (r.follow_up as { acquire_pdf: string; archive: string } | null)
          ?.acquire_pdf !== "pending" &&
        (r.follow_up as { archive: string } | null)?.archive !== "pending",
    );
    const d2 = await f.waitReplay(
      req2,
      (r) =>
        (r.follow_up as { acquire_pdf: string; archive: string } | null)
          ?.acquire_pdf !== "pending" &&
        (r.follow_up as { archive: string } | null)?.archive !== "pending",
    );
    expect(
      [
        (d1.follow_up as { acquire_pdf: string }).acquire_pdf,
        (d2.follow_up as { acquire_pdf: string }).acquire_pdf,
      ].sort(),
    ).toEqual(["skipped", "started"]);
    expect((d1.follow_up as { archive: string }).archive).toBe("skipped");
    expect((d2.follow_up as { archive: string }).archive).toBe("skipped");
    expect(f.pdfJobs()).toHaveLength(1);

    // Part B: pre-existing active manual acquire job -> capture skips acquire and waits for it before archive.
    const doi2 = "10.5555/fu-m02-manual";
    const seed = await f.seedDoi(doi2, "M02 Manual Acquire Paper");
    const manualJob = await f.app.jobService!.create({
      target_kind: "selector",
      selector: { kind: "literatures", literature_ids: [seed.literature_id] },
      goal: "pdf",
      policy_version: "workbench-v2",
      policy: {},
      idempotency_key: `manual-m02-${randomUUID()}`,
    });
    // Pause the manual acquire job so it stays active without running yet.
    execSql(
      f.home,
      "UPDATE execution_jobs SET status='paused' WHERE job_id=?",
      manualJob.job_id,
    );
    const req3 = doiReq(doi2, "M02 Manual Acquire Paper", {
      acquire_pdf: true,
      archive: true,
    });
    await f.save(req3);
    const attached = await f.waitReplay(
      req3,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "skipped",
    );
    expect(attached.follow_up).toEqual({
      acquire_pdf: "skipped",
      archive: "pending",
    });
    // Still only 2 acquire jobs total (1 from Part A + 1 manual); capture did not create a new one.
    expect(f.pdfJobs()).toHaveLength(2);
    // Supply PDF and complete manual job -> archive starts.
    await f.app.importSessions.supplementPdf(
      seed.literature_id,
      pdfChunks("m02-manual-pdf"),
      "web",
    );
    execSql(
      f.home,
      "UPDATE execution_jobs SET status='completed' WHERE job_id=?",
      manualJob.job_id,
    );
    const afterManual = await f.waitReplay(
      req3,
      (r) => (r.follow_up as { archive: string } | null)?.archive === "started",
    );
    expect(afterManual.follow_up).toEqual({
      acquire_pdf: "skipped",
      archive: "started",
    });
  } finally {
    await f.close();
  }
}, 30_000);

it("M03: persists follow-up atomically with accepted and resumes after crash before op:result", async () => {
  const f1 = await followUpFixture();
  const req = doiReq("10.5555/fu-m03-atomic", "M03 Atomic Accepted Paper", {
    acquire_pdf: true,
    archive: false,
  });
  let f2: Awaited<ReturnType<typeof followUpFixture>> | undefined;
  try {
    // 1. Seed a paper cleanly, then exercise op:ensure + op:accepted directly (simulating crash before op:result).
    const seed = await f1.save(
      doiReq("10.5555/fu-m03-atomic", "M03 Atomic Accepted Paper"),
    );
    const atomicItemId = randomUUID();
    const atomicReqId = randomUUID();
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const day = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
    await f1.app.database.run({
      kind: "capture_write",
      action: {
        op: "ensure",
        item_id: atomicItemId,
        connection_id: "web-key",
        request_id: atomicReqId,
        request_sha256: "a".repeat(64),
        day,
        now,
        title: "M03 Atomic Accepted Paper",
        file_name: null,
        batch: makeCaptureBatch(seed.batch_id, day, now),
      },
    });
    const accepted = await f1.app.database.run<{
      ok: boolean;
      value: { result: unknown; follow_up: unknown; metadata: unknown };
    }>({
      kind: "capture_write",
      action: {
        op: "accepted",
        item_id: atomicItemId,
        connection_id: "web-key",
        literature_id: seed.literature_id,
        disposition: "matched",
        replay: false,
        file: null,
        follow_up: {
          acquire_pdf: "pending",
          archive: null,
          actor: "web-key",
          acquire_job_id: null,
          archive_job_id: null,
        },
        now,
      },
    });
    expect(accepted.ok).toBe(true);
    // op:accepted itself wrote follow_up_state atomically while keeping result null (provisional).
    expect(accepted.value.result).toBeNull();
    expect(accepted.value.follow_up).toMatchObject({ acquire_pdf: "pending" });
    const rawRow = readSql(
      f1.home,
      "SELECT result_json FROM intake_page_requests WHERE item_id=?",
      atomicItemId,
    ) as { result_json: string | null }[];
    expect(JSON.parse(rawRow[0]!.result_json!)).toMatchObject({
      provisional: true,
      follow_up_state: { acquire_pdf: "pending" },
    });
    await f1.close(true);

    // 2. Resident restart WITHOUT client replay must scan provisional row and start acquire_pdf.
    f2 = await followUpFixture({
      existingHome: f1.home,
      restoreRequestedTasks: true,
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const row = readSql(
        f1.home,
        "SELECT json_extract(result_json,'$.follow_up_state.acquire_pdf') AS s FROM intake_page_requests WHERE item_id=?",
        atomicItemId,
      ) as { s: string | null }[];
      if (row[0]?.s === "started") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(f2.pdfJobs()).toHaveLength(1);
    // Late op:result finalization preserves follow_up.acquire_pdf: "started".
    const finalized = await f2.app.database.run<{
      ok: boolean;
      value: { result: unknown; follow_up: { acquire_pdf: string } | null };
    }>({
      kind: "capture_write",
      action: {
        op: "result",
        item_id: atomicItemId,
        connection_id: "web-key",
        follow_up: {
          acquire_pdf: "pending",
          archive: null,
          actor: "web-key",
          acquire_job_id: null,
          archive_job_id: null,
        },
        result: {
          item_id: atomicItemId,
          batch_id: seed.batch_id,
          literature_id: seed.literature_id,
          disposition: "matched",
          matched_by: "identity",
          library_title: "M03 Atomic Accepted Paper",
          metadata: { status: "pending", job_id: null, code: null },
          missing_folder_ids: [],
        },
      },
    });
    expect(finalized.ok).toBe(true);
    expect(finalized.value.result).not.toBeNull();
    expect(finalized.value.follow_up?.acquire_pdf).toBe("started");
    // Ensure req variable is used cleanly by also verifying standard save path stays green.
    expect((await f2.save(req)).literature_id).toBe(seed.literature_id);
  } finally {
    if (f2) await f2.close();
    else await rm(f1.home, { recursive: true, force: true });
  }
}, 30_000);

it("M04 & C02: recovers own created/started jobs without duplicate start events or silent skip", async () => {
  const f1 = await followUpFixture();
  const req = doiReq("10.5555/fu-m04-cut", "M04 Cut Point Paper", {
    acquire_pdf: true,
    archive: false,
  });
  let f2: Awaited<ReturnType<typeof followUpFixture>> | undefined;
  try {
    const first = await f1.save(req);
    await f1.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    await f1.close(true);

    // Cut point 2: job exists in queued state WITHOUT task-start-requested; result_json still pending.
    const ownKey = `web-capture-acquire:${first.item_id}`;
    const jobId = (
      readSql(
        f1.home,
        "SELECT job_id FROM execution_jobs WHERE idempotency_key=?",
        ownKey,
      ) as { job_id: string }[]
    )[0]!.job_id;
    execSql(
      f1.home,
      "UPDATE execution_jobs SET status='queued', finished_at=NULL WHERE job_id=?",
      jobId,
    );
    execSql(
      f1.home,
      "DELETE FROM execution_events WHERE job_id=? AND kind='task-start-requested'",
      jobId,
    );
    execSql(
      f1.home,
      "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.follow_up_state.acquire_pdf','pending','$.follow_up_state.acquire_job_id',NULL) WHERE item_id=?",
      first.item_id,
    );

    f2 = await followUpFixture({
      existingHome: f1.home,
      restoreRequestedTasks: true,
    });
    const r2 = await f2.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    expect(r2.follow_up).toEqual({ acquire_pdf: "started", archive: null });
    expect(startEventCount(f1.home, jobId)).toBe(1);
    await f2.close(true);
    f2 = undefined;

    // Cut point 3: job already has task-start-requested & queued, result_json not written back yet.
    execSql(
      f1.home,
      "UPDATE execution_jobs SET status='queued', finished_at=NULL WHERE job_id=?",
      jobId,
    );
    execSql(
      f1.home,
      "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.follow_up_state.acquire_pdf','pending','$.follow_up_state.acquire_job_id',NULL) WHERE item_id=?",
      first.item_id,
    );

    f2 = await followUpFixture({
      existingHome: f1.home,
      restoreRequestedTasks: true,
    });
    const r3 = await f2.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    expect(r3.follow_up).toEqual({ acquire_pdf: "started", archive: null });
    // C02: must NOT append a duplicate task-start-requested event.
    expect(startEventCount(f1.home, jobId)).toBe(1);
  } finally {
    if (f2) await f2.close();
    else await rm(f1.home, { recursive: true, force: true });
  }
}, 30_000);

it("M04: recoverable job creation errors stay pending and retry instead of silently skipping", async () => {
  let createAttempts = 0;
  const f = await followUpFixture({
    capture: {
      followUpPollMs: 15,
      followUpMaxPollMs: 30,
      followUp: {
        jobs: null,
        jobService: {
          create: async () => {
            createAttempts += 1;
            throw new Error("SQLITE_BUSY");
          },
        } as unknown as NonNullable<CaptureOptions["followUp"]>["jobService"],
        processingTasks: {
          start: async () => undefined,
        } as unknown as NonNullable<
          CaptureOptions["followUp"]
        >["processingTasks"],
        archive: {
          status: async () => {
            throw new Error("unused");
          },
          build: async () => ({ job: null, members: 0 }),
        },
      },
    },
  });
  try {
    const req = doiReq("10.5555/fu-m04-fault", "M04 Recoverable Fault Paper", {
      acquire_pdf: true,
      archive: false,
    });
    await f.save(req);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && createAttempts < 3)
      await new Promise((r) => setTimeout(r, 25));
    expect(createAttempts).toBe(3);
    // Must stay pending after bounded retries — never silently turned into "skipped".
    const after = await f.save(req);
    expect(after.follow_up).toEqual({ acquire_pdf: "pending", archive: null });
  } finally {
    await f.close();
  }
}, 30_000);

it("M05: interrupted acquire job waits without skipping archive or auto-restarting", async () => {
  const f1 = await followUpFixture();
  const req = doiReq("10.5555/fu-m05-int", "M05 Interrupted Acquire Paper", {
    acquire_pdf: true,
    archive: true,
  });
  let f2: Awaited<ReturnType<typeof followUpFixture>> | undefined;
  try {
    const first = await f1.save(req);
    await f1.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    await f1.close(true);

    // Mark the acquire job interrupted and archive still pending.
    const jobId = (
      readSql(
        f1.home,
        "SELECT job_id FROM execution_jobs WHERE idempotency_key=?",
        `web-capture-acquire:${first.item_id}`,
      ) as { job_id: string }[]
    )[0]!.job_id;
    execSql(
      f1.home,
      "UPDATE execution_jobs SET status='interrupted', finished_at=NULL WHERE job_id=?",
      jobId,
    );
    execSql(
      f1.home,
      "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.follow_up_state.acquire_pdf','started','$.follow_up_state.acquire_job_id',?,'$.follow_up_state.archive','pending','$.follow_up_state.archive_job_id',NULL) WHERE item_id=?",
      jobId,
      first.item_id,
    );
    execSql(
      f1.home,
      "DELETE FROM execution_jobs WHERE selector_json LIKE '%build-archive%'",
    );

    f2 = await followUpFixture({
      existingHome: f1.home,
      restoreRequestedTasks: true,
      capture: { followUpPollMs: 20 },
    });
    await new Promise((r) => setTimeout(r, 250));
    // Must stay pending (NOT skipped) and job must stay interrupted (NOT auto-restarted).
    expect((await f2.save(req)).follow_up).toEqual({
      acquire_pdf: "started",
      archive: "pending",
    });
    const jobRow = readSql(
      f1.home,
      "SELECT status FROM execution_jobs WHERE job_id=?",
      jobId,
    ) as { status: string }[];
    expect(jobRow[0]?.status).toBe("interrupted");

    // Once primary PDF arrives (e.g. via resumed job or manual supplement), archive starts.
    await f2.app.importSessions.supplementPdf(
      first.literature_id,
      pdfChunks("m05-interrupted-pdf"),
      "web",
    );
    const done = await f2.waitReplay(
      req,
      (r) => (r.follow_up as { archive: string } | null)?.archive === "started",
    );
    expect(done.follow_up).toEqual({
      acquire_pdf: "started",
      archive: "started",
    });
  } finally {
    if (f2) await f2.close();
    else await rm(f1.home, { recursive: true, force: true });
  }
}, 30_000);

it("M06: title-only web page resumes via recognizePage rather than identifier lookup", async () => {
  const recGate = deferred(),
    started = deferred();
  const f1 = await followUpFixture({
    capture: {
      recognizePage: async () => {
        started.resolve();
        await recGate.promise;
        return { status: "completed", job_id: null, code: null };
      },
    },
  });
  const req = captureReq(
    {
      request_id: randomUUID(),
      metadata: {
        title: "Title Only Recovery Study",
        authors: [{ display_name: "Ada Lovelace" }],
        publication_year: 2024,
        identifiers: [],
      },
    },
    { acquire_pdf: true, archive: false },
  );
  let f2: Awaited<ReturnType<typeof followUpFixture>> | undefined;
  try {
    await f1.save(req);
    await started.promise;
    recGate.resolve();
    await f1.close(true);
    // Reset metadata back to pending and remove any pdf jobs to simulate crash during title recognition.
    execSql(
      f1.home,
      "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata.status','pending','$.follow_up_state.acquire_pdf','pending','$.follow_up_state.acquire_job_id',NULL)",
    );
    execSql(
      f1.home,
      'DELETE FROM execution_jobs WHERE selector_json LIKE \'%"goal":"pdf"%\'',
    );

    const recognizedPages: { title: string | null; metaKeys: string[] }[] = [];
    f2 = await followUpFixture({
      existingHome: f1.home,
      restoreRequestedTasks: true,
      capture: {
        recognizePage: async (_lit, page) => {
          recognizedPages.push({
            title: page.title,
            metaKeys: page.meta.map((m) => m.key),
          });
          return { status: "completed", job_id: null, code: null };
        },
      },
    });
    const resumed = await f2.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string } | null)?.acquire_pdf ===
        "started",
    );
    expect(resumed.follow_up).toEqual({
      acquire_pdf: "started",
      archive: null,
    });
    expect(recognizedPages).toHaveLength(1);
    expect(recognizedPages[0]?.title).toBe("Title Only Recovery Study");
    expect(recognizedPages[0]?.metaKeys).toContain("citation_author");
  } finally {
    recGate.resolve();
    if (f2) await f2.close();
    else await rm(f1.home, { recursive: true, force: true });
  }
}, 30_000);

it("M07: waits for in-flight HTML page PDF upload past file timeout before starting acquire", async () => {
  const f = await followUpFixture({
    capture: { followUpFileTimeoutMs: 150, followUpPollMs: 20 },
  });
  try {
    const pdf = workbenchPdf("m07-slow-upload");
    const req = captureReq(
      {
        request_id: randomUUID(),
        metadata: {
          title: "M07 Slow Upload Paper",
          identifiers: [{ namespace: "doi", value: "10.5555/fu-m07-slow" }],
        },
        file: {
          file_name: "slow.pdf",
          source_url: "https://example.test/slow.pdf",
          size_bytes: pdf.byteLength,
          sha256: createHash("sha256").update(pdf).digest("hex"),
        },
      },
      { acquire_pdf: true, archive: true },
    );
    const saved = await f.save(req);
    expect(saved.file?.status).toBe("pending");
    const uploadGate = deferred();
    // Start normal HTML-page PDF upload before the 150ms timeout, hold stream open past timeout.
    const uploadPromise = f.app.importSessions.upload(
      saved.batch_id,
      saved.file.file_id,
      (async function* () {
        yield pdf.subarray(0, 64);
        await uploadGate.promise;
        yield pdf.subarray(64);
      })(),
    );
    await new Promise((r) => setTimeout(r, 260));
    expect(f.pdfJobs()).toEqual([]);
    uploadGate.resolve();
    await uploadPromise;
    const done = await f.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string; archive: string } | null)
          ?.acquire_pdf === "skipped" &&
        (r.follow_up as { archive: string } | null)?.archive === "started",
    );
    expect(done.follow_up).toEqual({
      acquire_pdf: "skipped",
      archive: "started",
    });
    expect(f.pdfJobs()).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

it("M09: omitting follow_up or sending false matches pre-upgrade request hash while changing follow_up conflicts", async () => {
  const f = await followUpFixture();
  try {
    const base = doiReq("10.5555/fu-m09-hash", "M09 Replay Hash Compatibility");
    expect((await f.save(base)).follow_up).toBeNull();
    expect((await f.saveRaw({ ...base, follow_up: null })).status).toBe(200);
    expect(
      (
        await f.saveRaw({
          ...base,
          follow_up: { acquire_pdf: false, archive: false },
        })
      ).status,
    ).toBe(200);
    const conflict = await f.saveRaw({
      ...base,
      follow_up: { acquire_pdf: true, archive: false },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("intake-request-conflict");
  } finally {
    await f.close();
  }
}, 30_000);

it("C01: paper with unproofread draft still schedules archive (only proofread READY skips)", async () => {
  const f = await followUpFixture();
  try {
    const doi = "10.5555/fu-c01-draft";
    const first = await f.seedDoi(doi, "C01 Draft Only Paper");
    await f.app.importSessions.supplementPdf(
      first.literature_id,
      pdfChunks("c01-draft-pdf"),
      "web",
    );
    const before = await f.app.archive.status(first.literature_id);
    expect(before.status).toBe("ASSET_READY");
    const origStatus = f.app.archive.status.bind(f.app.archive);
    f.app.archive.status = async (id, signal) => ({
      ...(await origStatus(id, signal)),
      status: "ASSET_READY",
      text_level: "draft",
    });

    const req = doiReq(doi, "C01 Draft Only Paper", {
      acquire_pdf: true,
      archive: true,
    });
    await f.save(req);
    const done = await f.waitReplay(
      req,
      (r) =>
        (r.follow_up as { acquire_pdf: string; archive: string } | null)
          ?.acquire_pdf === "skipped" &&
        (r.follow_up as { archive: string } | null)?.archive === "started",
    );
    expect(done.follow_up).toEqual({
      acquire_pdf: "skipped",
      archive: "started",
    });
  } finally {
    await f.close();
  }
}, 30_000);

it("M03 (156c): preserves completion reuse and similarity match across crash replay and interleaved captures", async () => {
  let recCalls = 0;
  const f = await followUpFixture({
    capture: {
      recognizePage: async () => {
        recCalls += 1;
        return { status: "completed", job_id: null, code: null };
      },
    },
  });
  try {
    const folderId = (
      (await f.app.folders.manage({
        operation: "create",
        request: { name: "M03c Folder", parent_id: null },
      })) as { folder_id: string }
    ).folder_id;
    const origManage = f.app.folders.manage.bind(f.app.folders);
    const seedCompleted = async (doi: string, title: string) =>
      ((await f.seedDoi(doi, title)).metadata as { job_id: string }).job_id;
    const crashOnceInFolders = async (req: Record<string, unknown>) => {
      let fail = true;
      f.app.folders.manage = (async (...args) => {
        if (fail) {
          fail = false;
          throw new Error("simulated crash before op:result");
        }
        return origManage(...args);
      }) as typeof f.app.folders.manage;
      try {
        expect((await f.saveRaw(req)).status).toBe(503);
      } finally {
        f.app.folders.manage = origManage;
      }
    };

    // 1. Same original request interrupted after op:accepted and replayed: reuses prior lookup (0 calls).
    const doi1 = "10.5555/m03c-replay-reuse";
    const origJobId = await seedCompleted(doi1, "M03c Replay Reuse Paper");
    const callsBeforeReplay = f.lookupCalls();
    const replayReq = doiReq(
      doi1,
      "M03c Replay Reuse Paper",
      { acquire_pdf: true, archive: false },
      { folder_ids: [folderId] },
    );
    await crashOnceInFolders(replayReq);
    const replayed = await f.save(replayReq);
    expect(replayed.metadata).toEqual({
      status: "completed",
      job_id: origJobId,
      code: null,
    });
    expect(f.lookupCalls()).toBe(callsBeforeReplay);

    // 2. Title-only similarity hit interrupted after op:accepted and replayed: creates a new paper and preserves possible_duplicates.
    const simTitle = "Quantum Lattice Phase Transition in Layered Cuprates";
    const simSeedReq = captureReq({
      request_id: randomUUID(),
      metadata: { title: simTitle, publication_year: 2024, identifiers: [] },
    });
    const simSeed = await f.save(simSeedReq);
    await f.waitReplay(
      simSeedReq,
      (r) => (r.metadata as { status: string }).status === "completed",
    );
    const simReq = {
      ...captureReq({
        request_id: randomUUID(),
        metadata: { title: simTitle, publication_year: 2024, identifiers: [] },
      }),
      folder_ids: [folderId],
    };
    await crashOnceInFolders(simReq);
    const simReplayed = await f.save(simReq);
    expect(simReplayed.literature_id).not.toBe(simSeed.literature_id);
    expect(simReplayed.disposition).toBe("created");
    expect(simReplayed.matched_by).toBeNull();
    expect(simReplayed.library_title).toBeNull();
    expect(simReplayed.possible_duplicates).toEqual([
      expect.objectContaining({
        literature_id: simSeed.literature_id,
        title: simTitle,
      }),
    ]);
    expect(recCalls).toBeGreaterThanOrEqual(1);

    // 3. Two interleaved captures A & B without new identifiers, both with follow_up: 0 new lookup calls.
    const doi3 = "10.5555/m03c-interleave";
    const job3 = await seedCompleted(doi3, "M03c Interleave Paper");
    const callsBeforeInterleave = f.lookupCalls();
    const paused = deferred(),
      gateA = deferred();
    f.app.folders.manage = (async (...args) => {
      paused.resolve();
      await gateA.promise;
      return origManage(...args);
    }) as typeof f.app.folders.manage;
    const reqA = doiReq(
      doi3,
      "M03c Interleave Paper",
      { acquire_pdf: true, archive: false },
      { folder_ids: [folderId] },
    );
    const reqB = doiReq(doi3, "M03c Interleave Paper", {
      acquire_pdf: true,
      archive: false,
    });
    const saveAPromise = f.save(reqA);
    await paused.promise;
    const resB = await f.save(reqB);
    gateA.resolve();
    const resA = await saveAPromise;
    f.app.folders.manage = origManage;

    expect(resA.metadata).toEqual({
      status: "completed",
      job_id: job3,
      code: null,
    });
    expect(resB.metadata).toEqual({
      status: "completed",
      job_id: job3,
      code: null,
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(f.lookupCalls()).toBe(callsBeforeInterleave);
  } finally {
    await f.close();
  }
}, 30_000);
