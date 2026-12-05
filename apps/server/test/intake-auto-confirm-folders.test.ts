import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type IntakeBatch,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { runCli } from "../src/cli/main.js";
import { IntakeRecognitionService } from "../src/literature/intake-recognition.js";
import { IntakeWithdrawalService } from "../src/literature/intake-withdrawal.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import { catalogConfigFor } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  CATALOG_ADDITIONS,
  CATALOG_BASE_SCHEMA,
  INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION,
  WEB_KEY_INTAKE_ADDITION,
  WEB_KEY_INTAKE_BATCHES_TABLE_SQL,
} from "../src/storage/sqlite/schema.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { recognitionPdf } from "./intake-recognition-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

function recognizedObservation(doi: string, title: string) {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: "crossref",
      source_record_id: doi,
      observed_at: "2026-12-05T00:00:00.000Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    },
    source_type: "journal-article",
    source_type_mapping_version: "v1",
    metadata: {
      ...EMPTY_METADATA,
      title,
      publication_year: 2026,
      identifiers: [{ namespace: "doi", value: doi }],
    },
    version_role: "published",
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

async function waitFor<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`waitFor timed out: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function httpFixture(recognition?: IntakeRecognitionService) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-autoconfirm-"));
  let now = Date.parse("2026-12-05T01:00:00.000Z");
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: {
      now: () => now,
      ...(recognition ? { recognition } : {}),
    },
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
    machine: {
      routes: machineBusinessRoutes(app),
    },
  });
  async function post(path: string, request: unknown = {}) {
    const response = await fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        Origin: "chrome-extension://synthetic",
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    return { status: response.status, ...(await response.json()) };
  }
  async function upload(path: string, data: Uint8Array, name = "paper.pdf") {
    const response = await fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        Origin: "chrome-extension://synthetic",
        "Content-Type": "application/pdf",
        "X-Sciretriever-Protocol-Version": "1",
        "X-Sciretriever-File-Name": encodeURIComponent(name),
      },
      body: Buffer.from(data),
    });
    return { status: response.status, ...(await response.json()) };
  }
  async function folder(name: string) {
    const created = (await app.folders.manage({
      operation: "create",
      request: { name, parent_id: null, position: null },
    })) as { folder_id: string };
    return created.folder_id;
  }
  async function folderMembers(folderId: string) {
    const page = await app.library.search({
      query: { folder: { id: folderId, include_descendants: false } },
      limit: 50,
    });
    return page.items.map((item) => item.literature.literature_id).sort();
  }
  return {
    home,
    app,
    server,
    post,
    upload,
    folder,
    folderMembers,
    tick: (ms = 1000) => {
      now += ms;
    },
    async close() {
      await server.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("auto-confirms an after-recognition file batch after a single preview without further polling, including unrecognized files with needs_metadata", async () => {
  const recognized = recognizedObservation(
    "10.5555/auto-recognized",
    "Auto-recognized solid electrolyte paper",
  );
  const f = await httpFixture(
    new IntakeRecognitionService({
      lookup: async (ids) =>
        ids.some((id) => id.value === "10.5555/auto-recognized")
          ? [recognized]
          : [],
      search: async () => [],
    }),
  );
  try {
    const targetFolder = await f.folder("Dropped PDFs");
    const created = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Dragged PDFs",
      confirmation: "after-recognition",
      folder_ids: [targetFolder],
    });
    expect(created.status).toBe(200);
    const batchId = created.result.batch.batch_id as string;
    expect(created.result.batch.confirmation).toBe("after-recognition");
    expect(created.result.batch.folder_ids).toEqual([targetFolder]);

    // Sending data segments to an after-recognition batch returns intake-input-invalid.
    const badData = await f.post(`batches/${batchId}/data`, {
      sequence: 0,
      data: { records: [] },
    });
    expect(badData.status).toBe(400);
    expect(badData.code).toBe("intake-input-invalid");

    // Upload one recognizable PDF and one unrecognized PDF.
    const pdf1 = recognitionPdf({
      info: { title: "Auto-recognized solid electrolyte paper" },
      pages: [
        [
          {
            text: "Auto-recognized solid electrolyte paper DOI: 10.5555/auto-recognized",
          },
        ],
      ],
    });
    const pdf2 = recognitionPdf({
      info: { title: "Unrecognized local draft without identifier" },
      pages: [[{ text: "Unrecognized local draft without identifier" }]],
    });
    expect(
      (await f.upload(`batches/${batchId}/file-items`, pdf1, "known.pdf"))
        .status,
    ).toBe(200);
    expect(
      (await f.upload(`batches/${batchId}/file-items`, pdf2, "unknown.pdf"))
        .status,
    ).toBe(200);

    // Call preview ONCE and never call preview or confirm again.
    const preview = await f.post(`batches/${batchId}/preview`, {});
    expect(preview.status).toBe(200);

    // Wait for server-driven recognition + auto-confirmation to finish on its own.
    const done = await waitFor(
      async () =>
        (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done.result).toBe("completed");
    expect(done.counts.created).toBe(2);
    expect(done.counts.needs_metadata).toBe(1);
    expect(done.folder_ids).toEqual([targetFolder]);

    const members = await f.folderMembers(targetFolder);
    expect(members).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 40_000);

it("admits clean items while holding possible duplicates as pending-decision and adds late decisions to folder_ids", async () => {
  const f = await httpFixture();
  try {
    // Seed an existing paper without identifiers so an uploaded PDF triggers possible-duplicate.
    const seed = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Seed paper",
    });
    await f.post(`batches/${seed.result.batch.batch_id}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "seed-1",
            metadata: {
              ...EMPTY_METADATA,
              title: "Synthetic Duplicate Detection Paper Title",
              authors: [
                {
                  kind: "person",
                  display_name: "Alice Smith",
                  given_name: "Alice",
                  family_name: "Smith",
                  orcid: null,
                  affiliations: [],
                },
              ],
              publication_year: 2025,
            },
          },
        ],
      },
    });
    await f.post(`batches/${seed.result.batch.batch_id}/confirm`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${seed.result.batch.batch_id}/status`, {}))
          .result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );

    const folderA = await f.folder("Target A");
    const folderB = await f.folder("Target B");
    const created = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Auto batch with possible duplicate",
      confirmation: "after-recognition",
      folder_ids: [folderA, folderB],
    });
    const batchId = created.result.batch.batch_id as string;

    const dupPdf = recognitionPdf({
      info: { title: "Synthetic Duplicate Detection Paper Title" },
      pages: [[{ text: "Synthetic Duplicate Detection Paper Title" }]],
    });
    const cleanPdf = recognitionPdf({
      info: { title: "Completely Unrelated Unique Solid State Study" },
      pages: [[{ text: "Completely Unrelated Unique Solid State Study" }]],
    });
    expect(
      (await f.upload(`batches/${batchId}/file-items`, dupPdf, "dup.pdf"))
        .status,
    ).toBe(200);
    expect(
      (await f.upload(`batches/${batchId}/file-items`, cleanPdf, "clean.pdf"))
        .status,
    ).toBe(200);

    await f.post(`batches/${batchId}/preview`, {});

    const settled = await waitFor(
      async () =>
        (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(settled.result).toBe("partial");
    expect(settled.counts.created).toBe(1);
    expect(settled.counts.pending_decision).toBe(1);
    expect(await f.folderMembers(folderA)).toHaveLength(1);
    expect(await f.folderMembers(folderB)).toHaveLength(1);

    // Delete folderB before resolving the late decision: folderA gets the paper, folderB is skipped and recorded.
    await f.app.folders.manage({
      operation: "delete",
      request: { folder_id: folderB },
    });

    const items = await f.post(`batches/${batchId}/items`, {
      needs: "decision",
    });
    expect(items.result.items).toHaveLength(1);
    const pendingItemId = items.result.items[0].item_id as string;

    const decided = await f.post(
      `batches/${batchId}/items/${pendingItemId}/decide`,
      { decision: { kind: "new" } },
    );
    expect(decided.status).toBe(200);
    expect(decided.result.item.disposition).toBe("created");

    const afterBatch = (await f.post(`batches/${batchId}/status`, {})).result
      .batch as IntakeBatch;
    expect(afterBatch.result).toBe("completed");
    expect(afterBatch.counts.created).toBe(2);
    expect(afterBatch.counts.pending_decision).toBe(0);
    expect(await f.folderMembers(folderA)).toHaveLength(2);

    const report = await f.post(`batches/${batchId}/report`, {});
    expect(report.result.summary.excluded).toContainEqual({
      kind: "intake-folder-target-missing",
      count: 1,
    });
  } finally {
    await f.close();
  }
}, 40_000);

it("does not auto-confirm when preview is cancelled or never called, and resumes after server restart", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-restart-auto-"));
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let startedLookup!: () => void;
  const lookupStarted = new Promise<void>((resolve) => {
    startedLookup = resolve;
  });

  const slowRecognition = new IntakeRecognitionService({
    lookup: async (_id, signal) => {
      startedLookup();
      await Promise.race([
        gate,
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        ),
      ]);
      return [];
    },
    search: async () => [],
  });

  const app1 = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { recognition: slowRecognition },
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  let app2: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    // 1. Batch that is previewed then cancelled via /preview/cancel -> must stay awaiting-confirmation.
    const cancelledBatch = await app1.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "Cancelled preview batch",
        confirmation: "after-recognition",
      },
      { kind: "local", origin: "web" },
    );
    async function* pdfChunks(bytes: Uint8Array) {
      yield bytes;
    }
    const slowPdf = recognitionPdf({
      info: { title: "Slow DOI paper" },
      pages: [[{ text: "Slow DOI paper 10.5555/slow-cancel" }]],
    });
    await app1.importSessions.receiveFileItem(
      cancelledBatch.batch_id,
      "slow.pdf",
      null,
      pdfChunks(slowPdf),
    );
    await app1.importSessions.preview(cancelledBatch.batch_id);
    await lookupStarted;
    const cancelledPreview = await app1.importSessions.cancelPreview(
      cancelledBatch.batch_id,
    );
    expect(cancelledPreview.recognition.state).toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      (await app1.importSessions.status(cancelledBatch.batch_id)).state,
    ).toBe("awaiting-confirmation");

    // 2. Batch that is NEVER previewed -> must stay awaiting-confirmation even after restart sweep.
    const unpreviewedBatch = await app1.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "Never previewed batch",
        confirmation: "after-recognition",
      },
      { kind: "local", origin: "web" },
    );
    await app1.importSessions.receiveFileItem(
      unpreviewedBatch.batch_id,
      "unpreviewed.pdf",
      null,
      pdfChunks(
        recognitionPdf({
          info: { title: "Unpreviewed paper" },
          pages: [[{ text: "Unpreviewed paper" }]],
        }),
      ),
    );

    // 3. Batch whose recognition started before server restart -> must resume and auto-confirm on restart.
    let restartLookupStarted!: () => void;
    const waitRestartLookup = new Promise<void>((resolve) => {
      restartLookupStarted = resolve;
    });
    const batchToResume = await app1.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "Interrupted before restart",
        confirmation: "after-recognition",
      },
      { kind: "local", origin: "web" },
    );
    // Rewire recognition gate for batchToResume via a second slow lookup.
    const origLookup = slowRecognition.recognize.bind(slowRecognition);
    let intercepted = false;
    slowRecognition.recognize = async (input, signal, ...rest) => {
      if (!intercepted && input.fallback.includes("resume")) {
        intercepted = true;
        restartLookupStarted();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("aborted on shutdown");
      }
      return origLookup(input, signal, ...rest);
    };
    await app1.importSessions.receiveFileItem(
      batchToResume.batch_id,
      "resume-me.pdf",
      null,
      pdfChunks(
        recognitionPdf({
          info: { title: "Paper to resume after restart" },
          pages: [[{ text: "Paper to resume after restart" }]],
        }),
      ),
    );
    await app1.importSessions.preview(batchToResume.batch_id);
    await waitRestartLookup;

    // Simulate server restart: close app1 cleanly while recognition is in flight.
    releaseGate();
    await app1.close();

    // Reopen app2 with maintain: true (startup sweep runs automatically).
    app2 = await createApplication(home, {
      indexRefreshIntervalMs: null,
      importSessions: {
        maintain: true,
        recognition: new IntakeRecognitionService({
          lookup: async () => [],
          search: async () => [],
        }),
      },
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });

    // batchToResume finishes automatically after restart!
    const resumed = await waitFor(
      () => app2!.importSessions.status(batchToResume.batch_id),
      (b) => b.state === "finished",
    );
    expect(resumed.result).toBe("completed");
    expect(resumed.counts.created).toBe(1);

    // Neither cancelledBatch nor unpreviewedBatch auto-confirmed!
    expect(
      (await app2.importSessions.status(cancelledBatch.batch_id)).state,
    ).toBe("awaiting-confirmation");
    expect(
      (await app2.importSessions.status(unpreviewedBatch.batch_id)).state,
    ).toBe("awaiting-confirmation");
  } finally {
    await app2?.close();
    await app1.close().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}, 40_000);

it("stays idempotent under concurrent manual confirm and cancel with after-recognition", async () => {
  const f = await httpFixture();
  try {
    // Case A: concurrent manual confirm right after preview finishes.
    const b1 = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Concurrent confirm",
      confirmation: "after-recognition",
    });
    const id1 = b1.result.batch.batch_id as string;
    await f.upload(
      `batches/${id1}/file-items`,
      recognitionPdf({
        info: { title: "Concurrent confirm paper" },
        pages: [[{ text: "Concurrent confirm paper" }]],
      }),
      "c1.pdf",
    );
    await f.post(`batches/${id1}/preview`, {});
    // Fire manual confirm calls concurrently while recognition/auto-confirm runs.
    await Promise.allSettled([
      f.post(`batches/${id1}/confirm`, {}),
      f.post(`batches/${id1}/confirm`, {}),
    ]);
    const done1 = await waitFor(
      async () =>
        (await f.post(`batches/${id1}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done1.result).toBe("completed");
    expect(done1.counts.created).toBe(1);

    // Case B: cancel during after-recognition leaves batch cleanly cancelled or finished without crash.
    const b2 = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Concurrent cancel",
      confirmation: "after-recognition",
    });
    const id2 = b2.result.batch.batch_id as string;
    await f.upload(
      `batches/${id2}/file-items`,
      recognitionPdf({
        info: { title: "Concurrent cancel paper" },
        pages: [[{ text: "Concurrent cancel paper" }]],
      }),
      "c2.pdf",
    );
    await f.post(`batches/${id2}/preview`, {});
    await f.post(`batches/${id2}/cancel`, {});
    const done2 = await waitFor(
      async () =>
        (await f.post(`batches/${id2}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "cancelled" || b.state === "finished",
    );
    expect(["cancelled", "finished"]).toContain(done2.state);
  } finally {
    await f.close();
  }
}, 40_000);

it("validates folder_ids on create, skips deleted target folders on admission, adds matched/created/restored papers, and withdraws created folder memberships", async () => {
  const f = await httpFixture();
  try {
    // Non-existent folder returns intake-folder-target-missing (400).
    const missing = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Missing folder test",
      folder_ids: [randomUUID()],
    });
    expect(missing.status).toBe(400);
    expect(missing.code).toBe("intake-folder-target-missing");

    // Create two target folders.
    const keepFolder = await f.folder("Keep Folder");
    const deletedFolder = await f.folder("Deleted Folder");

    // Batch 1: creates paper P1 into keepFolder and deletedFolder (deleted before confirm).
    const b1 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Folder admission batch 1",
      folder_ids: [keepFolder, deletedFolder],
    });
    expect(b1.status).toBe(200);
    const id1 = b1.result.batch.batch_id as string;
    expect(b1.result.batch.folder_ids).toEqual([keepFolder, deletedFolder]);

    await f.post(`batches/${id1}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "p1",
            metadata: {
              ...EMPTY_METADATA,
              title: "Folder Target Paper One",
              identifiers: [{ namespace: "doi", value: "10.5555/folder-p1" }],
            },
          },
        ],
      },
    });
    // Delete deletedFolder before confirmation.
    await f.app.folders.manage({
      operation: "delete",
      request: { folder_id: deletedFolder },
    });
    await f.post(`batches/${id1}/confirm`, {});
    const done1 = await waitFor(
      async () =>
        (await f.post(`batches/${id1}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done1.counts.created).toBe(1);
    const report1 = await f.post(`batches/${id1}/report`, {});
    const p1Id = report1.result.items[0].literature_id as string;
    expect(report1.result.summary.excluded).toContainEqual({
      kind: "intake-folder-target-missing",
      count: 1,
    });
    expect(await f.folderMembers(keepFolder)).toEqual([p1Id]);

    // Batch 2: matches existing P1 and puts it into another target folder (matched disposition).
    const matchFolder = await f.folder("Matched Target");
    const b2 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Matched paper into target folder",
      folder_ids: [matchFolder],
    });
    const id2 = b2.result.batch.batch_id as string;
    await f.post(`batches/${id2}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "p1-match",
            metadata: {
              ...EMPTY_METADATA,
              title: "Folder Target Paper One",
              identifiers: [{ namespace: "doi", value: "10.5555/folder-p1" }],
            },
          },
        ],
      },
    });
    await f.post(`batches/${id2}/confirm`, {});
    const done2 = await waitFor(
      async () =>
        (await f.post(`batches/${id2}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done2.counts.matched).toBe(1);
    expect(await f.folderMembers(matchFolder)).toEqual([p1Id]);

    // Batch 3: creates P3 into keepFolder, then withdraw Batch 3 -> P3 and its folder-member are removed, keepFolder itself stays!
    const b3 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Withdrawable folder batch",
      folder_ids: [keepFolder],
    });
    const id3 = b3.result.batch.batch_id as string;
    await f.post(`batches/${id3}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "p3",
            metadata: {
              ...EMPTY_METADATA,
              title: "Folder Target Paper Three",
              identifiers: [{ namespace: "doi", value: "10.5555/folder-p3" }],
            },
          },
        ],
      },
    });
    await f.post(`batches/${id3}/confirm`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${id3}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(await f.folderMembers(keepFolder)).toHaveLength(2);

    const withdrawal = new IntakeWithdrawalService(f.app.database);
    const withdrawn = await withdrawal.withdraw(id3);
    expect(withdrawn.remove.literatures).toBe(1);
    expect(withdrawn.remove.folder_members).toBe(1);
    expect(withdrawn.remove.folders).toBe(0);
    expect(await f.folderMembers(keepFolder)).toEqual([p1Id]);

    // Batch 4: re-imports withdrawn P3 (restored disposition) into restoreFolder -> added to restoreFolder!
    const restoreFolder = await f.folder("Restored Target");
    const b4 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Restore paper into target folder",
      folder_ids: [restoreFolder],
    });
    const id4 = b4.result.batch.batch_id as string;
    await f.post(`batches/${id4}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "p3-restore",
            metadata: {
              ...EMPTY_METADATA,
              title: "Folder Target Paper Three",
              identifiers: [{ namespace: "doi", value: "10.5555/folder-p3" }],
            },
          },
        ],
      },
    });
    await f.post(`batches/${id4}/confirm`, {});
    const done4 = await waitFor(
      async () =>
        (await f.post(`batches/${id4}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done4.counts.restored).toBe(1);
    expect(await f.folderMembers(restoreFolder)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 40_000);

it("filters batch lists by states, needs_decision, and their paginated union using indexed SQL plans", async () => {
  const f = await httpFixture();
  try {
    // Seed a paper without identifiers so we can create finished batches with pending_decision > 0.
    const seed = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Seed for list filtering",
    });
    const seedId = seed.result.batch.batch_id as string;
    await f.post(`batches/${seedId}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "seed",
            metadata: {
              ...EMPTY_METADATA,
              title: "Indexed List Filter Duplicate Seed Title",
              publication_year: 2026,
            },
          },
        ],
      },
    });
    await f.post(`batches/${seedId}/confirm`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${seedId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );

    f.tick(2000);
    // Batch 1: finished with pending_decision = 1
    const pending1 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Pending decision 1",
    });
    const pending1Id = pending1.result.batch.batch_id as string;
    await f.post(`batches/${pending1Id}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "dup-1",
            metadata: {
              ...EMPTY_METADATA,
              title: "Indexed List Filter Duplicate Seed Title",
              publication_year: 2025,
            },
          },
        ],
      },
    });
    await f.post(`batches/${pending1Id}/confirm`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${pending1Id}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );

    f.tick(2000);
    // Batch 2: collecting
    const collecting = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Collecting batch",
    });
    const collectingId = collecting.result.batch.batch_id as string;

    f.tick(2000);
    // Batch 3: cancelled
    const cancelled = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Cancelled batch",
    });
    const cancelledId = cancelled.result.batch.batch_id as string;
    await f.post(`batches/${cancelledId}/cancel`, {});

    f.tick(2000);
    // Batch 4: awaiting-confirmation
    const awaiting = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Awaiting confirmation batch",
    });
    const awaitingId = awaiting.result.batch.batch_id as string;
    await f.post(`batches/${awaitingId}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "wait-1",
            metadata: {
              ...EMPTY_METADATA,
              title: "Awaiting Confirmation Paper",
              identifiers: [{ namespace: "doi", value: "10.5555/awaiting-1" }],
            },
          },
        ],
      },
    });

    f.tick(2000);
    // Batch 5: finished with pending_decision = 1 (newest)
    const pending2 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Pending decision 2",
    });
    const pending2Id = pending2.result.batch.batch_id as string;
    await f.post(`batches/${pending2Id}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "dup-2",
            metadata: {
              ...EMPTY_METADATA,
              title: "Indexed List Filter Duplicate Seed Title",
              publication_year: 2025,
            },
          },
        ],
      },
    });
    await f.post(`batches/${pending2Id}/confirm`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${pending2Id}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );

    // 1. states alone
    const onlyOpen = await f.post("batches/list", {
      states: ["collecting", "awaiting-confirmation"],
    });
    expect(onlyOpen.status).toBe(200);
    expect(onlyOpen.result.items.map((b: IntakeBatch) => b.batch_id)).toEqual([
      awaitingId,
      collectingId,
    ]);

    // Empty states without needs_decision returns empty
    const emptyStates = await f.post("batches/list", { states: [] });
    expect(emptyStates.status).toBe(200);
    expect(emptyStates.result).toEqual({ items: [], next_cursor: null });

    // 2. needs_decision: true alone
    const onlyPending = await f.post("batches/list", { needs_decision: true });
    expect(onlyPending.status).toBe(200);
    expect(
      onlyPending.result.items.map((b: IntakeBatch) => b.batch_id),
    ).toEqual([pending2Id, pending1Id]);

    // 3. Union of states + needs_decision: true, paginated with limit=2
    const expectedUnion = [pending2Id, awaitingId, collectingId, pending1Id];
    const page1 = await f.post("batches/list", {
      states: ["collecting", "awaiting-confirmation"],
      needs_decision: true,
      limit: 2,
    });
    expect(page1.status).toBe(200);
    expect(page1.result.items.map((b: IntakeBatch) => b.batch_id)).toEqual(
      expectedUnion.slice(0, 2),
    );
    expect(page1.result.next_cursor).toBe(expectedUnion[1]);

    const page2 = await f.post("batches/list", {
      states: ["collecting", "awaiting-confirmation"],
      needs_decision: true,
      limit: 2,
      cursor: page1.result.next_cursor,
    });
    expect(page2.status).toBe(200);
    expect(page2.result.items.map((b: IntakeBatch) => b.batch_id)).toEqual(
      expectedUnion.slice(2),
    );
    expect(page2.result.next_cursor).toBeNull();

    // 4. Same filter works on intake-batches query (list and list-summary) with base64url cursor pagination
    const q1 = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: {
        limit: 2,
        states: ["collecting", "awaiting-confirmation"],
        needs_decision: true,
      },
    });
    expect(q1.items.map((b) => b.batch_id)).toEqual(expectedUnion.slice(0, 2));
    expect(q1.next_cursor).not.toBeNull();
    const q2 = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: {
        limit: 2,
        cursor: q1.next_cursor,
        states: ["collecting", "awaiting-confirmation"],
        needs_decision: true,
      },
    });
    expect(q2.items.map((b) => b.batch_id)).toEqual(expectedUnion.slice(2));
    expect(q2.next_cursor).toBeNull();

    // 5. Verify EXPLAIN QUERY PLAN uses the dedicated indexes without full scans
    const db = new DatabaseSync(join(f.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const unionPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT batch_id,created_at FROM (
            SELECT batch_id,created_at FROM intake_batches INDEXED BY intake_batches_state_order
            WHERE state=? ORDER BY created_at DESC,batch_id DESC LIMIT ?
          )
          UNION
          SELECT batch_id,created_at FROM (
            SELECT b.batch_id,b.created_at FROM (
              SELECT DISTINCT batch_id FROM import_record_results INDEXED BY import_record_results_pending_decision
              WHERE disposition='pending-decision'
            ) p CROSS JOIN intake_batches b ON b.batch_id=p.batch_id
            WHERE b.state IN ('running','finished') AND b.confirmed_at IS NOT NULL
            ORDER BY b.created_at DESC,b.batch_id DESC LIMIT ?
          )
          ORDER BY created_at DESC,batch_id DESC LIMIT ?`,
        )
        .all("collecting", 51, 51, 51)
        .map((r) => String(r.detail))
        .join("\n");
      expect(unionPlan).toContain(
        "SEARCH intake_batches USING COVERING INDEX intake_batches_state_order",
      );
      expect(unionPlan).toContain(
        "USING COVERING INDEX import_record_results_pending_decision",
      );
      expect(unionPlan).toContain(
        "SEARCH b USING INDEX sqlite_autoindex_intake_batches_1 (batch_id=?)",
      );
      expect(unionPlan).not.toContain("SCAN intake_batches");
    } finally {
      db.close();
    }
  } finally {
    await f.close();
  }
}, 40_000);

it("applies intake-auto-confirm-folders cleanly on a post-web-key-intake catalog preserving all rows and foreign keys", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-auto-confirm-schema-"),
  );
  const catalogPath = join(home, "catalog.sqlite");
  let app: Awaited<ReturnType<typeof createApplication>> | undefined;
  let reopened: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    const oldBatch = await app.importSessions.create(
      { format: "bibtex", source: null, scope: "Pre-upgrade batch" },
      { kind: "web-key" },
    );
    await app.close();
    app = undefined;

    // Roll back ONLY intake-auto-confirm-folders so the catalog matches post-web-key-intake.
    const db = new DatabaseSync(catalogPath);
    try {
      db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
      db.exec("DROP INDEX IF EXISTS intake_batches_state_order");
      db.exec("DROP INDEX IF EXISTS import_record_results_pending_decision");
      const baseImportSessions = CATALOG_BASE_SCHEMA.find((sql) =>
        sql.startsWith("CREATE TABLE import_sessions("),
      )!;
      const restore = (
        table: string,
        sql: string,
        columns?: readonly string[],
      ) => {
        const deps = db
          .prepare(
            "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
          )
          .all(table) as { type: string; name: string; sql: string }[];
        for (const dep of deps)
          db.exec(`DROP ${dep.type.toUpperCase()} ${dep.name}`);
        db.exec(
          `CREATE TEMP TABLE rb AS SELECT ${columns ? columns.join(",") : "*"} FROM main.${table}`,
        );
        db.exec(`DROP TABLE main.${table}`);
        db.exec(sql);
        db.exec(`INSERT INTO main.${table} SELECT * FROM temp.rb`);
        db.exec("DROP TABLE temp.rb");
        for (const dep of deps) db.exec(dep.sql);
      };
      restore("import_sessions", baseImportSessions, [
        "batch_id",
        "library_key",
        "library_json",
        "format",
        "scope",
        "file_name",
        "import_user_tags",
        "active",
        "phase",
        "storage_failures",
        "created_at",
        "updated_at",
        "last_file_at",
        "metadata_complete",
        "record_count",
        "summary_json",
      ]);
      restore("intake_batches", WEB_KEY_INTAKE_BATCHES_TABLE_SQL);
      db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
        INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
      );
      db.exec("COMMIT");
      db.exec("PRAGMA foreign_keys=ON");
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }

    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
    });
    expect(INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.rebuilds).toEqual([
      "intake_batches",
    ]);

    const applied = await runCli(
      [
        "storage",
        "schema-apply",
        "--catalog",
        catalogPath,
        "--addition",
        INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
      ],
      { home, stdout: () => {}, stderr: () => {} },
    );
    expect(applied).toMatchObject({
      code: 0,
      value: {
        name: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
        ddl_fingerprint: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).resolves.toMatchObject({
      status: "ready",
    });

    const verify = new DatabaseSync(catalogPath);
    try {
      expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      // Older releases (up to web-key-intake) refuse the upgraded layout.
      const prevConfig = catalogConfigFor(
        CATALOG_ADDITIONS.slice(
          0,
          CATALOG_ADDITIONS.indexOf(WEB_KEY_INTAKE_ADDITION) + 1,
        ),
      );
      expect(() => readCatalogLayout(verify, prevConfig)).toThrow();
    } finally {
      verify.close();
    }

    reopened = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    const readOld = await reopened.importSessions.status(oldBatch.batch_id);
    expect(readOld.folder_ids).toEqual([]);
    expect(readOld.confirmation).toBe("batch");
    expect(readOld.file_items).toBe(0);
    expect(readOld.recognition).toBeNull();

    const f = (await reopened.folders.manage({
      operation: "create",
      request: { name: "After Upgrade", parent_id: null, position: null },
    })) as { folder_id: string };
    const autoBatch = await reopened.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "After upgrade auto-confirm",
        confirmation: "after-recognition",
        folder_ids: [f.folder_id],
      },
      { kind: "web-key" },
    );
    expect(autoBatch.confirmation).toBe("after-recognition");
    expect(autoBatch.folder_ids).toEqual([f.folder_id]);
    expect(autoBatch.file_items).toBe(0);
    expect(autoBatch.recognition).toBeNull();
  } finally {
    await app?.close();
    await reopened?.close();
    await rm(home, { recursive: true, force: true });
  }
}, 40_000);

it("reports file_items and pre-confirmation recognition state in batch status, list, and list-summary from import_sessions", async () => {
  const doiA = "10.1000/batch-rec-a";
  const doiB = "10.1000/batch-rec-b";
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let secondReached!: () => void;
  const reachedSecond = new Promise<void>((resolve) => {
    secondReached = resolve;
  });
  let allowSecond = false;
  const f = await httpFixture(
    new IntakeRecognitionService({
      lookup: async (ids, signal) => {
        if (ids.some((i) => i.value === doiA))
          return [recognizedObservation(doiA, "Batch Rec Paper A")];
        if (ids.some((i) => i.value === doiB)) {
          if (!allowSecond) {
            secondReached();
            await new Promise<void>((resolve) => {
              if (signal?.aborted) {
                resolve();
                return;
              }
              const onAbort = () => resolve();
              signal?.addEventListener("abort", onAbort, { once: true });
              void secondGate.then(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
              });
            });
            if (signal?.aborted) throw new Error("aborted");
          }
          return [recognizedObservation(doiB, "Batch Rec Paper B")];
        }
        return [];
      },
      search: async () => [],
    }),
  );
  try {
    // Non-file batch -> file_items=0, recognition=null
    const bib = await f.post("batches", {
      format: "bibtex",
      source: null,
      scope: "Bib without files",
    });
    expect(bib.result.batch.file_items).toBe(0);
    expect(bib.result.batch.recognition).toBeNull();

    // Create file batch (manual confirm) and upload 2 PDFs without calling preview yet.
    const created = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Two uploaded PDFs",
    });
    const batchId = created.result.batch.batch_id as string;
    expect(created.result.batch.file_items).toBe(0);
    expect(created.result.batch.recognition).toBeNull();

    await f.upload(
      `batches/${batchId}/file-items`,
      recognitionPdf({
        info: { title: "Batch Rec Paper A" },
        pages: [[{ text: `Batch Rec Paper A DOI: ${doiA}` }]],
      }),
      "a.pdf",
    );
    await f.upload(
      `batches/${batchId}/file-items`,
      recognitionPdf({
        info: { title: "Batch Rec Paper B" },
        pages: [[{ text: `Batch Rec Paper B DOI: ${doiB}` }]],
      }),
      "b.pdf",
    );

    // Before preview -> idle on status, /batches/list, and query list-summary!
    const idleStatus = (await f.post(`batches/${batchId}/status`, {})).result
      .batch as IntakeBatch;
    expect(idleStatus.file_items).toBe(2);
    expect(idleStatus.recognition).toEqual({
      state: "idle",
      recognized: 0,
      total: 2,
    });
    const idleList = (await f.post("batches/list", { limit: 10 })).result
      .items as IntakeBatch[];
    expect(idleList.find((b) => b.batch_id === batchId)).toMatchObject({
      file_items: 2,
      recognition: { state: "idle", recognized: 0, total: 2 },
    });
    const idleSummary = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: { limit: 10 },
    });
    expect(idleSummary.items.find((b) => b.batch_id === batchId)).toMatchObject(
      {
        file_items: 2,
        recognition: { state: "idle", recognized: 0, total: 2 },
      },
    );

    // Start preview -> first file finishes, second waits -> running (1/2) on status, list, and list-summary!
    const prev = await f.post(`batches/${batchId}/preview`, {});
    expect(prev.status).toBe(200);
    await reachedSecond;

    const runningStatus = (await f.post(`batches/${batchId}/status`, {})).result
      .batch as IntakeBatch;
    expect(runningStatus.file_items).toBe(2);
    expect(runningStatus.recognition).toEqual({
      state: "running",
      recognized: 1,
      total: 2,
    });
    const runningSummary = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: { limit: 10 },
    });
    expect(
      runningSummary.items.find((b) => b.batch_id === batchId),
    ).toMatchObject({
      file_items: 2,
      recognition: { state: "running", recognized: 1, total: 2 },
    });

    // Verify stored directly on import_sessions (no per-batch item scan needed).
    const db = new DatabaseSync(join(f.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const row = db
        .prepare(
          "SELECT file_items_count,recognition_summary_json FROM import_sessions WHERE batch_id=?",
        )
        .get(batchId)!;
      expect(Number(row.file_items_count)).toBe(2);
      expect(JSON.parse(String(row.recognition_summary_json))).toMatchObject({
        total: 2,
        recognized: 1,
        cancelled: 0,
        previewed: true,
        running_pid: process.pid,
      });
    } finally {
      db.close();
    }

    // Cancel preview -> cancelled on status and list-summary!
    const cancelled = await f.post(`batches/${batchId}/preview/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.result.batch.file_items).toBe(2);
    expect(cancelled.result.batch.recognition).toEqual({
      state: "cancelled",
      recognized: 2,
      total: 2,
    });
    const cancelledSummary = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: { limit: 10 },
    });
    expect(
      cancelledSummary.items.find((b) => b.batch_id === batchId),
    ).toMatchObject({
      file_items: 2,
      recognition: { state: "cancelled", recognized: 2, total: 2 },
    });

    // Re-preview and let recognition finish -> done (2/2)!
    allowSecond = true;
    releaseSecond();
    await f.post(`batches/${batchId}/preview`, {});
    const doneBatch = await waitFor(
      async () =>
        (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.recognition?.state === "done",
    );
    expect(doneBatch.file_items).toBe(2);
    expect(doneBatch.recognition).toEqual({
      state: "done",
      recognized: 2,
      total: 2,
    });
    const doneSummary = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: { limit: 10 },
    });
    expect(doneSummary.items.find((b) => b.batch_id === batchId)).toMatchObject(
      {
        file_items: 2,
        recognition: { state: "done", recognized: 2, total: 2 },
      },
    );

    // Confirm batch -> recognition becomes null, file_items stays 2!
    const confirmed = await f.post(`batches/${batchId}/confirm`, {});
    expect(confirmed.status).toBe(200);
    const finished = await waitFor(
      async () =>
        (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(finished.file_items).toBe(2);
    expect(finished.recognition).toBeNull();
    const finishedSummary = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: { limit: 10 },
    });
    expect(
      finishedSummary.items.find((b) => b.batch_id === batchId),
    ).toMatchObject({
      file_items: 2,
      recognition: null,
    });
  } finally {
    releaseSecond();
    await f.close();
  }
}, 40_000);
