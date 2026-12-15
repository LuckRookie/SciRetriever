import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type Identifier,
  type MetadataObservation,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { CaptureService } from "../src/entry/capture.js";
import { runMetadataTask } from "../src/entry/metadata-task.js";
import { withActivity } from "../src/logging/activity.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { syntheticCaptureRequest } from "./intake-page-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

function makeObservation(
  source: { kind: "user" | "metadata-provider"; name: string },
  recordId: string,
  title: string,
  identifiers: readonly Identifier[],
  abstract: string | null = null,
): MetadataObservation {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    provenance: {
      provenance_id: randomUUID(),
      source_kind: source.kind,
      source_name: source.name,
      source_record_id: recordId,
      observed_at: new Date().toISOString(),
      input_sha256: createHash("sha256").update(recordId).digest("hex"),
      parameters_sha256: null,
    },
    metadata: { ...EMPTY_METADATA, title, abstract, identifiers },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

function makeLookupPort(title: string, abstract: string, onOpen?: () => void) {
  return {
    provider_name: "crossref" as const,
    open_lookup(key: { readonly identifiers: readonly Identifier[] }) {
      onOpen?.();
      let done = false;
      return {
        pull_raw_item: () =>
          done
            ? null
            : ((done = true), { raw_item: {}, source_exhausted_after: true }),
        convert_raw_item: () => ({
          relations: [],
          observations: [
            makeObservation(
              { kind: "metadata-provider", name: "crossref" },
              JSON.stringify(key.identifiers),
              title,
              key.identifiers,
              abstract,
            ),
          ],
        }),
      };
    },
  };
}

function readSql(home: string, query: string, ...params: (string | number)[]) {
  const db = new DatabaseSync(join(home, "catalog.sqlite"), { readOnly: true });
  try {
    return db.prepare(query).all(...params);
  } finally {
    db.close();
  }
}

it("drops signed or unknown-kind page links without rejecting preview/save and never persists them", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-m02-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: {
      lookup_ports: [makeLookupPort("Clean Provider Title", "Clean abstract")],
    },
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    assets: new Map([["/", { contentType: "text/html", body: "fixture" }]]),
    access: workbenchTestAccess,
    machine: {
      routes: machineBusinessRoutes(app, undefined, pathToFileURL(home + "/")),
    },
  });
  const callPage = async (endpoint: string, body: unknown) => {
    const res = await fetch(`${server.origin}/api/v1/intake/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        Origin: "chrome-extension://synthetic",
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({ protocol_version: 1, request: body }),
    });
    const parsed = await res.json();
    expect(res.status, JSON.stringify(parsed)).toBe(200);
    return parsed.result;
  };
  try {
    const signedUrl =
      "https://cdn.test/private/paper.pdf?sig=secret-signature-token&expires=999";
    const validPdfUrl = "https://publisher.test/articles/clean-paper.pdf";
    const req = {
      request_id: randomUUID(),
      page: {
        url: "https://publisher.test/articles/clean-paper",
        title: "Clean Paper Title",
        meta: [
          {
            attribute: "name",
            key: "citation_doi",
            content: "10.5555/clean-links",
          },
        ],
        json_ld: [],
        is_pdf: false,
        links: [
          {
            kind: "a",
            url: signedUrl,
            type: "application/pdf",
            text: "Signed Download PDF",
          },
          {
            kind: "script",
            url: "https://publisher.test/ignored-kind.pdf",
            type: "application/pdf",
            text: "Unknown kind",
          },
          {
            kind: "a",
            url: validPdfUrl,
            type: "application/pdf",
            text: "Download PDF",
          },
        ],
      },
    };
    const preview = await callPage("pages/preview", { page: req.page });
    expect(preview.pdf_url).toBe(validPdfUrl);
    const saved = await callPage("pages/save", req);
    expect(saved.literature_id).toBeTruthy();
    await vi.waitFor(
      async () => {
        const replay = await callPage("pages/save", req);
        expect(replay.metadata.status).toBe("completed");
      },
      { timeout: 20000 },
    );
    const detail = await app.library.detail(saved.literature_id);
    const webObs = detail.metadata_observations.find(
      (o) => o.provenance.source_name === "web-capture",
    );
    expect(webObs?.asset_hints.map((h) => h.url)).toEqual([validPdfUrl]);

    const tables = readSql(
      home,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ) as { name: string }[];
    for (const { name } of tables) {
      const dumped = JSON.stringify(readSql(home, `SELECT * FROM "${name}"`));
      expect(dumped, `signed token leaked in ${name}`).not.toContain(
        "secret-signature-token",
      );
      expect(dumped, `signed URL leaked in ${name}`).not.toContain(
        "cdn.test/private/paper.pdf",
      );
    }
  } finally {
    await server.close();
    await session.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("streams large HTTP PDF bytes before waiting for background completion so short upload idle timeout does not 408", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-m03-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: { lookup_ports: [] },
  });
  let started!: () => void;
  let release!: () => void;
  const completionStarted = new Promise<void>((r) => {
    started = r;
  });
  const completionGate = new Promise<void>((r) => {
    release = r;
  });
  const capture = new CaptureService(
    app.database,
    app.writes,
    app.identity,
    app.folders,
    async (literatureId) => {
      started();
      await completionGate;
      const current = await app.metadataFields.read(literatureId);
      await app.metadataFields.edit({
        literature_id: literatureId,
        expected_revision: current.metadata_revision,
        set: [{ field: "abstract", value: "M03 completed after stream" }],
        unlock: [],
      });
      return { status: "completed", job_id: "job-m03", code: null };
    },
    {},
    app.importSessions,
  );
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    assets: new Map([["/", { contentType: "text/html", body: "fixture" }]]),
    access: workbenchTestAccess,
    uploadIdleTimeoutMs: 200,
    machine: {
      routes: machineBusinessRoutes(
        { ...app, capture },
        undefined,
        pathToFileURL(home + "/"),
      ),
    },
  });
  try {
    const saved = await capture.save(
      syntheticCaptureRequest({
        request_id: randomUUID(),
        metadata: {
          title: "Large Streamed Upload",
          identifiers: [{ namespace: "doi", value: "10.5555/m03-stream" }],
        },
        file: { file_name: "large.pdf" },
      }),
    );
    await completionStarted;
    // > 350 KiB valid PDF (larger than Node HTTP / socket buffers).
    const largePdf = workbenchPdf("10.5555/m03-stream", "x".repeat(360_000));
    expect(largePdf.byteLength).toBeGreaterThan(350_000);

    let bodySent = false;
    let settled = false;
    const uploadResponse = new Promise<{
      status: number;
      body: Record<string, unknown>;
    }>((resolveReq, rejectReq) => {
      const target = new URL(
        `/api/v1/intake/batches/${saved.batch_id}/files/${saved.file!.file_id}/bytes`,
        server.origin,
      );
      const req = httpRequest(
        target,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
            "Content-Type": "application/pdf",
            "Content-Length": String(largePdf.byteLength),
            "X-Sciretriever-Protocol-Version": "1",
          },
        },
        (res) => {
          const out: Buffer[] = [];
          res.on("data", (c) => out.push(Buffer.from(c)));
          res.on("end", () => {
            settled = true;
            resolveReq({
              status: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(out).toString("utf8")),
            });
          });
        },
      );
      req.on("error", rejectReq);
      req.on("finish", () => {
        bodySent = true;
      });
      req.end(Buffer.from(largePdf));
    });

    await vi.waitFor(() => expect(bodySent).toBe(true), { timeout: 20000 });
    // Stay blocked longer than uploadIdleTimeoutMs (200ms): must not 408 and must not publish yet.
    await new Promise((r) => setTimeout(r, 400));
    expect(settled).toBe(false);
    expect(
      (await app.database.currentFacts(saved.literature_id!))?.primary_asset,
    ).toBeNull();

    release();
    const res = await uploadResponse;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body.result as { file: { status: string } }).file.status).toBe(
      "uploaded",
    );
    const facts = await app.database.currentFacts(saved.literature_id!);
    expect(facts?.primary_asset?.sha256).toBe(
      createHash("sha256").update(largePdf).digest("hex"),
    );
    expect(facts?.literature.metadata.abstract).toBe(
      "M03 completed after stream",
    );
  } finally {
    await server.close();
    await session.close();
    await capture.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("never schedules web metadata completion when replaying a PDF-page placeholder receipt", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-m06-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: { lookup_ports: [] },
  });
  const complete = vi.fn(async () => ({
    status: "completed" as const,
    job_id: "should-not-run",
    code: null,
  }));
  const capture = new CaptureService(
    app.database,
    app.writes,
    app.identity,
    app.folders,
    complete,
    {},
    app.importSessions,
  );
  try {
    const bytes = workbenchPdf("10.5555/m06-pdf-replay");
    const pdfReq = {
      request_id: randomUUID(),
      page: {
        url: "https://repository.test/files/10.5555/m06-pdf-replay.pdf",
        title: null,
        meta: [],
        json_ld: [],
        is_pdf: true,
      },
      file: {
        file_name: "m06-pdf-replay.pdf",
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        source_url: "https://repository.test/files/10.5555/m06-pdf-replay.pdf",
      },
    };
    const initial = await capture.save(pdfReq);
    expect(initial.literature_id).toBeNull();
    expect(initial.metadata.status).toBe("pending");

    const admitted = await app.identity.observe(
      makeObservation(
        { kind: "user", name: "web-capture" },
        initial.item_id,
        "PDF Page Literature",
        [{ namespace: "doi", value: "10.5555/m06-pdf-replay" }],
      ),
    );
    if (admitted.disposition !== "accepted")
      throw new Error(`Unexpected disposition: ${admitted.disposition}`);
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.prepare(
        "UPDATE intake_items SET literature_id=?, disposition='created' WHERE item_id=?",
      ).run(admitted.literature_id, initial.item_id);
    } finally {
      db.close();
    }

    const replayed = await capture.save(pdfReq);
    expect(replayed.item_id).toBe(initial.item_id);
    await new Promise((r) => setTimeout(r, 80));
    expect(complete).toHaveBeenCalledTimes(0);
  } finally {
    await capture.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("does not resume pending completions on startup, and resumes an interrupted same-key task when save is replayed", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-resume-"));
  let lookupStarted!: () => void;
  let releaseBlockedLookup!: () => void;
  const firstLookupStarted = new Promise<void>((r) => {
    lookupStarted = r;
  });
  const blockedLookupGate = new Promise<void>((r) => {
    releaseBlockedLookup = r;
  });
  const app1 = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: {
      lookup_ports: [
        {
          provider_name: "crossref" as const,
          open_lookup() {
            lookupStarted();
            return {
              pull_raw_item: async () => {
                await blockedLookupGate;
                return null;
              },
              convert_raw_item: () => ({ relations: [], observations: [] }),
            };
          },
        },
      ],
    },
  });
  let app2: Awaited<ReturnType<typeof createApplication>> | null = null;
  try {
    const req = syntheticCaptureRequest({
      request_id: randomUUID(),
      metadata: {
        title: "Interrupted Capture",
        identifiers: [{ namespace: "doi", value: "10.5555/resume-on-replay" }],
      },
    });
    const identified = await app1.capture.save(req);
    expect(identified.metadata.status).toBe("pending");
    await firstLookupStarted;

    const closingApp1 = app1.close();
    await new Promise((r) => setTimeout(r, 30));
    releaseBlockedLookup();
    await closingApp1;

    const beforeRows = readSql(
      home,
      "SELECT result_json FROM intake_page_requests WHERE item_id=?",
      identified.item_id,
    ) as { result_json: string }[];
    expect(JSON.parse(beforeRows[0]!.result_json).metadata.status).toBe(
      "pending",
    );

    let recoveryCalls = 0;
    app2 = await createApplication(home, {
      indexRefreshIntervalMs: null,
      importSessions: { maintain: false },
      metadata: {
        lookup_ports: [
          makeLookupPort(
            "Recovered provider title",
            "Recovered on replay",
            () => {
              recoveryCalls++;
            },
          ),
        ],
      },
    });

    // Startup alone must NOT scan or launch any background metadata lookup.
    await new Promise((r) => setTimeout(r, 120));
    expect(recoveryCalls).toBe(0);
    const afterStartRows = readSql(
      home,
      "SELECT result_json FROM intake_page_requests WHERE item_id=?",
      identified.item_id,
    ) as { result_json: string }[];
    expect(JSON.parse(afterStartRows[0]!.result_json).metadata.status).toBe(
      "pending",
    );

    // Replaying the same save request resumes the interrupted same-key durable task and completes it.
    await app2.capture.save(req);
    await vi.waitFor(
      async () => {
        const replayed = await app2!.capture.save(req);
        expect(replayed.metadata.status).toBe("completed");
      },
      { timeout: 20000 },
    );
    expect(recoveryCalls).toBe(1);
    expect(
      (await app2.library.detail(identified.literature_id!)).literature.metadata
        .abstract,
    ).toBe("Recovered on replay");
  } finally {
    await app2?.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("cancels an in-flight PDF-page upload on close() without waiting for the client and cleans up staged candidates", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-c05-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: { lookup_ports: [] },
  });
  try {
    const bytes = workbenchPdf("10.5555/c05-stalled");
    const saved = await app.capture.save({
      request_id: randomUUID(),
      page: {
        url: "https://repository.test/files/10.5555/c05-stalled.pdf",
        title: null,
        meta: [],
        json_ld: [],
        is_pdf: true,
      },
      file: {
        file_name: "c05-stalled.pdf",
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        source_url: "https://repository.test/files/10.5555/c05-stalled.pdf",
      },
    });
    let yieldedFirst!: () => void;
    const firstChunkSent = new Promise<void>((r) => {
      yieldedFirst = r;
    });
    async function* stalledStream(): AsyncIterable<Uint8Array> {
      yield bytes.subarray(0, 64);
      yieldedFirst();
      await new Promise<never>(() => undefined);
    }
    const uploadOutcomePromise = app.importSessions
      .upload(saved.batch_id, saved.file!.file_id, stalledStream())
      .then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    await firstChunkSent;
    await new Promise((r) => setTimeout(r, 40));

    const closed = await Promise.race([
      app.close().then(() => "closed" as const),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 5000)),
    ]);
    expect(closed).toBe("closed");

    const uploadOutcome = await uploadOutcomePromise;
    expect(uploadOutcome.ok).toBe(false);
    expect(
      (uploadOutcome as { ok: false; error: { code?: string } }).error.code,
    ).toBe("intake-upload-cancelled");

    const itemRows = readSql(
      home,
      "SELECT candidate_transfer_id FROM intake_items WHERE item_id=?",
      saved.item_id,
    ) as { candidate_transfer_id: string | null }[];
    expect(itemRows[0]!.candidate_transfer_id).toBeNull();
    expect(
      readSql(home, "SELECT transfer_id FROM execution_candidates"),
    ).toEqual([]);
    const allEntries = await readdir(home, { recursive: true });
    const stagingFiles = allEntries.filter(
      (entry) => entry.includes(".staging/") && !entry.endsWith(".staging"),
    );
    expect(stagingFiles).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

async function createRecentCaptureHarness(prefix: string, startIso: string) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  let now = Date.parse(startIso);
  let calls = 0;
  let failLookup = false;
  const pageReq = (
    identifiers: readonly Identifier[],
    title = "Recent paper",
  ) =>
    syntheticCaptureRequest({
      request_id: randomUUID(),
      metadata: { ...EMPTY_METADATA, title, identifiers },
      folder_ids: [],
    });
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false, now: () => now },
    capture: { now: () => now },
    metadata: {
      lookup_ports: [
        {
          provider_name: "crossref" as const,
          open_lookup(key: { readonly identifiers: readonly Identifier[] }) {
            calls++;
            if (failLookup) throw new Error("Synthetic lookup failure");
            return makeLookupPort(
              "Provider title",
              "Provider abstract",
            ).open_lookup(key);
          },
        },
      ],
    },
  });
  const saveAndWait = async (
    req: unknown,
    expected: "completed" | "failed" = "completed",
  ) => {
    const first = await app.capture!.save(req);
    expect(first.metadata.status).toBe("pending");
    let final = first;
    await vi.waitFor(async () => {
      final = await app.capture!.save(req);
      expect(final.metadata.status).toBe(expected);
    });
    return final;
  };
  return {
    home,
    app,
    pageReq,
    saveAndWait,
    calls: () => calls,
    setNow: (v: number) => {
      now = v;
    },
    advance: (ms: number) => {
      now += ms;
    },
    setFail: (v: boolean) => {
      failLookup = v;
    },
    async close() {
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("skips web-capture background completion within 24h when no new identifiers arrive, but runs on new identifiers, expiry, prior failure, or explicit lookup", async () => {
  const HOUR = 60 * 60 * 1000;
  const h = await createRecentCaptureHarness(
    "sciretriever-capture-recent-",
    "2026-11-10T23:59:00.000Z",
  );
  const jobCount = () =>
    Number(
      (
        readSql(h.home, "SELECT COUNT(*) AS c FROM execution_jobs")[0] as {
          c: number;
        }
      ).c,
    );
  try {
    const doiOnly: Identifier[] = [
      { namespace: "doi", value: "10.5555/recent-skip" },
    ];
    const done1 = await h.saveAndWait(h.pageReq(doiOnly));
    expect(done1.metadata.job_id).toBeTruthy();
    expect(h.calls()).toBe(1);
    const jobsAfter1 = jobCount();

    h.advance(2 * HOUR);
    const skipped1 = await h.app.capture!.save(h.pageReq(doiOnly));
    expect(skipped1.metadata).toEqual({
      status: "completed",
      job_id: done1.metadata.job_id,
      code: null,
    });
    expect(h.calls()).toBe(1);
    expect(jobCount()).toBe(jobsAfter1);

    h.advance(HOUR);
    const done2 = await h.saveAndWait(
      h.pageReq([...doiOnly, { namespace: "arxiv", value: "2501.00001" }]),
    );
    expect(done2.metadata.job_id).not.toBe(done1.metadata.job_id);
    expect(h.calls()).toBe(2);

    h.advance(17 * HOUR);
    const skipped2 = await h.app.capture!.save(h.pageReq(doiOnly));
    expect(skipped2.metadata).toEqual({
      status: "completed",
      job_id: done2.metadata.job_id,
      code: null,
    });
    expect(h.calls()).toBe(2);

    h.advance(8 * HOUR);
    await h.saveAndWait(h.pageReq(doiOnly));
    expect(h.calls()).toBe(3);

    const explicit = await withActivity({ actor: "cli:test" }, () =>
      runMetadataTask(h.app, {
        kind: "lookup",
        literature_ids: [done1.literature_id!],
      }),
    );
    expect(explicit).toMatchObject({ status: "COMPLETED" });
    expect(h.calls()).toBe(4);

    h.setFail(true);
    const failDoi: Identifier[] = [
      { namespace: "doi", value: "10.5555/recent-fail" },
    ];
    await h.saveAndWait(h.pageReq(failDoi), "failed");
    expect(h.calls()).toBe(5);
    h.advance(HOUR);
    await h.saveAndWait(h.pageReq(failDoi), "failed");
    expect(h.calls()).toBe(6);
  } finally {
    await h.close();
  }
}, 30000);

it("M04: lets a newer failure or interruption override an earlier successful completion", async () => {
  const HOUR = 60 * 60 * 1000;
  const h = await createRecentCaptureHarness(
    "sciretriever-m04-",
    "2026-11-10T00:00:00.000Z",
  );
  try {
    const doiA: Identifier[] = [{ namespace: "doi", value: "10.5555/m04-a" }];
    const doiArxivA: Identifier[] = [
      ...doiA,
      { namespace: "arxiv", value: "2501.00044" },
    ];
    const ok1 = await h.saveAndWait(h.pageReq(doiA, "M04 paper"));
    expect(h.calls()).toBe(1);
    h.advance(2 * HOUR);
    h.setFail(true);
    await h.saveAndWait(h.pageReq(doiArxivA, "M04 paper"), "failed");
    expect(h.calls()).toBe(2);
    h.advance(2 * HOUR);
    h.setFail(false);
    const retryAfterFail = await h.saveAndWait(
      h.pageReq(doiArxivA, "M04 paper"),
    );
    expect(retryAfterFail.metadata.job_id).not.toBe(ok1.metadata.job_id);
    expect(h.calls()).toBe(3);

    const doiB: Identifier[] = [{ namespace: "doi", value: "10.5555/m04-b" }];
    const doiArxivB: Identifier[] = [
      ...doiB,
      { namespace: "arxiv", value: "2501.00045" },
    ];
    const ok2 = await h.saveAndWait(h.pageReq(doiB, "M04b paper"));
    expect(h.calls()).toBe(4);
    h.advance(2 * HOUR);
    const doneForInt = await h.saveAndWait(h.pageReq(doiArxivB, "M04b paper"));
    expect(h.calls()).toBe(5);
    const dbInt = new DatabaseSync(join(h.home, "catalog.sqlite"));
    try {
      dbInt
        .prepare(
          "UPDATE execution_jobs SET status='interrupted' WHERE job_id=?",
        )
        .run(doneForInt.metadata.job_id);
      dbInt
        .prepare(
          "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata.status','failed') WHERE item_id=?",
        )
        .run(doneForInt.item_id);
    } finally {
      dbInt.close();
    }
    h.advance(2 * HOUR);
    const retryAfterInt = await h.saveAndWait(
      h.pageReq(doiArxivB, "M04b paper"),
    );
    expect(retryAfterInt.metadata.job_id).not.toBe(ok2.metadata.job_id);
    expect(h.calls()).toBe(6);
  } finally {
    await h.close();
  }
}, 30000);

it("M05: requires a verifiable job_id anchor and does not extend 24h via null-job or intake-needs-metadata at 20/40/60h", async () => {
  const HOUR = 60 * 60 * 1000;
  const start = Date.parse("2026-11-12T00:00:00.000Z");
  const h = await createRecentCaptureHarness(
    "sciretriever-m05-",
    "2026-11-12T00:00:00.000Z",
  );
  try {
    const doiB: Identifier[] = [
      { namespace: "doi", value: "10.5555/m05-null" },
    ];
    const seeded = await h.saveAndWait(h.pageReq(doiB, "M05 paper"));
    expect(h.calls()).toBe(1);
    const dbM05 = new DatabaseSync(join(h.home, "catalog.sqlite"));
    try {
      dbM05
        .prepare(
          "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata.status','partial','$.metadata.job_id',NULL,'$.metadata.code','intake-needs-metadata') WHERE item_id=?",
        )
        .run(seeded.item_id);
      dbM05
        .prepare("DELETE FROM execution_jobs WHERE job_id=?")
        .run(seeded.metadata.job_id);
    } finally {
      dbM05.close();
    }
    for (const hours of [20, 40, 60]) {
      h.setNow(start + hours * HOUR);
      const beforeCalls = h.calls();
      const res = await h.saveAndWait(h.pageReq(doiB, "M05 paper"));
      expect(h.calls()).toBe(beforeCalls + 1);
      const dbW = new DatabaseSync(join(h.home, "catalog.sqlite"));
      try {
        dbW
          .prepare(
            "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata.status','completed','$.metadata.job_id',NULL,'$.metadata.code',NULL) WHERE item_id=?",
          )
          .run(res.item_id);
        dbW
          .prepare("DELETE FROM execution_jobs WHERE job_id=?")
          .run(res.metadata.job_id);
      } finally {
        dbW.close();
      }
    }
  } finally {
    await h.close();
  }
}, 30000);

it("M04-153: orders attempts by initiation time across interleaved completions and ignores uncommitted web-capture jobs in fallback", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-m04-153-"));
  const seenKeys: (readonly Identifier[])[] = [];
  type Control = {
    started: Promise<void>;
    markStarted: () => void;
    release: (fail?: boolean) => void;
    wait: Promise<boolean>;
  };
  const makeControl = (): Control => {
    let markStarted!: () => void;
    let release!: (fail?: boolean) => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const wait = new Promise<boolean>((r) => {
      release = (fail = false) => r(fail);
    });
    return { started, markStarted, release, wait };
  };
  const queue: Control[] = [];
  const pageReq = (identifiers: readonly Identifier[], title: string) =>
    syntheticCaptureRequest({
      request_id: randomUUID(),
      metadata: { ...EMPTY_METADATA, title, identifiers },
      folder_ids: [],
    });
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: {
      lookup_ports: [
        {
          provider_name: "crossref" as const,
          open_lookup(key: { readonly identifiers: readonly Identifier[] }) {
            seenKeys.push(key.identifiers);
            const ctrl = queue.shift();
            let sent = false;
            return {
              async pull_raw_item() {
                if (sent) return null;
                sent = true;
                if (ctrl) {
                  ctrl.markStarted();
                  const shouldFail = await ctrl.wait;
                  if (shouldFail) throw new Error("Synthetic B failure");
                }
                return { raw_item: {}, source_exhausted_after: true };
              },
              convert_raw_item: () => ({
                relations: [],
                observations: [
                  makeObservation(
                    { kind: "metadata-provider", name: "crossref" },
                    `r-${seenKeys.length}`,
                    "Provider title",
                    key.identifiers,
                    "Provider abstract",
                  ),
                ],
              }),
            };
          },
        },
      ],
    },
  });
  const waitStatus = async (req: unknown, status: "completed" | "failed") => {
    let cur!: Awaited<ReturnType<NonNullable<typeof app.capture>["save"]>>;
    await vi.waitFor(async () => {
      cur = await app.capture!.save(req);
      expect(cur.metadata.status).toBe(status);
    });
    return cur;
  };
  const pendingControls: Control[] = [];
  try {
    // 1) Interleaving A (DOI only, starts first, succeeds last) vs B (DOI+arXiv, starts later, fails earlier).
    const doi1: Identifier[] = [
      { namespace: "doi", value: "10.5555/m04-int1" },
    ];
    const doiArxiv1: Identifier[] = [
      ...doi1,
      { namespace: "arxiv", value: "2501.00153" },
    ];
    const ctrlA1 = makeControl();
    const ctrlB1 = makeControl();
    pendingControls.push(ctrlA1, ctrlB1);
    queue.push(ctrlA1, ctrlB1);
    const reqA1 = pageReq(doi1, "Interleave 1");
    expect((await app.capture!.save(reqA1)).metadata.status).toBe("pending");
    await ctrlA1.started;
    expect(seenKeys[0]).toEqual(doi1);

    await new Promise((r) => setTimeout(r, 25));
    const reqB1 = pageReq(doiArxiv1, "Interleave 1");
    expect((await app.capture!.save(reqB1)).metadata.status).toBe("pending");
    await ctrlB1.started;
    expect(seenKeys[1]).toEqual(expect.arrayContaining(doiArxiv1));
    ctrlB1.release(true);
    await waitStatus(reqB1, "failed");

    await new Promise((r) => setTimeout(r, 25));
    ctrlA1.release(false);
    const doneA1 = await waitStatus(reqA1, "completed");

    const reqC1 = pageReq(doiArxiv1, "Interleave 1");
    const firstC1 = await app.capture!.save(reqC1);
    expect(firstC1.metadata.status).toBe("pending");
    const doneC1 = await waitStatus(reqC1, "completed");
    expect(doneC1.metadata.job_id).not.toBe(doneA1.metadata.job_id);
    expect(seenKeys).toHaveLength(3);
    expect(seenKeys[2]).toEqual(expect.arrayContaining(doiArxiv1));

    // 2) Interleaving A (DOI only, starts first, succeeds) while B (DOI+arXiv, starts later) is still pending.
    const doi2: Identifier[] = [
      { namespace: "doi", value: "10.5555/m04-int2" },
    ];
    const doiArxiv2: Identifier[] = [
      ...doi2,
      { namespace: "arxiv", value: "2501.00154" },
    ];
    const ctrlA2 = makeControl();
    const ctrlB2 = makeControl();
    pendingControls.push(ctrlA2, ctrlB2);
    queue.push(ctrlA2, ctrlB2);
    const reqA2 = pageReq(doi2, "Interleave 2");
    expect((await app.capture!.save(reqA2)).metadata.status).toBe("pending");
    await ctrlA2.started;

    await new Promise((r) => setTimeout(r, 25));
    const reqB2 = pageReq(doiArxiv2, "Interleave 2");
    expect((await app.capture!.save(reqB2)).metadata.status).toBe("pending");
    await ctrlB2.started;

    await new Promise((r) => setTimeout(r, 25));
    ctrlA2.release(false);
    const doneA2 = await waitStatus(reqA2, "completed");

    const reqC2 = pageReq(doiArxiv2, "Interleave 2");
    const firstC2 = await app.capture!.save(reqC2);
    expect(firstC2.metadata.status).toBe("pending");
    const doneC2 = await waitStatus(reqC2, "completed");
    expect(doneC2.metadata.job_id).not.toBe(doneA2.metadata.job_id);
    expect(seenKeys).toHaveLength(6);
    expect(seenKeys[5]).toEqual(expect.arrayContaining(doiArxiv2));
    ctrlB2.release(false);
    await waitStatus(reqB2, "completed");

    // 3) Late receipt writeback: web-capture job is already completed in execution_jobs while receipt is still pending/null.
    const doi3: Identifier[] = [
      { namespace: "doi", value: "10.5555/m04-late" },
    ];
    const reqA3 = pageReq(doi3, "Late receipt");
    expect((await app.capture!.save(reqA3)).metadata.status).toBe("pending");
    const doneA3 = await waitStatus(reqA3, "completed");
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.prepare(
        "UPDATE intake_page_requests SET result_json=json_set(result_json,'$.metadata.status','pending','$.metadata.job_id',NULL) WHERE item_id=?",
      ).run(doneA3.item_id);
    } finally {
      db.close();
    }
    const reqC3 = pageReq(doi3, "Late receipt");
    const firstC3 = await app.capture!.save(reqC3);
    expect(firstC3.metadata.status).toBe("pending");
    const doneC3 = await waitStatus(reqC3, "completed");
    expect(doneC3.metadata.job_id).not.toBe(doneA3.metadata.job_id);
    expect(seenKeys).toHaveLength(8);
    expect(seenKeys[7]).toEqual(doi3);
  } finally {
    for (const c of pendingControls) c.release(false);
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
