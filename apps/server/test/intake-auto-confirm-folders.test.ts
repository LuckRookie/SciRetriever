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
import { IntakeRecognitionService } from "../src/literature/intake-recognition.js";
import { IntakeWithdrawalService } from "../src/literature/intake-withdrawal.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import { catalogConfigFor } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  CATALOG_ADDITIONS,
  INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION,
  WEB_KEY_INTAKE_ADDITION,
} from "../src/storage/sqlite/schema.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  applyExpectedAdditionsInOrder,
  expectedAdditionsFrom,
  initializeCatalogWithoutAddition,
  runSchemaApplyCli,
} from "./catalog-schema-apply-fixture.js";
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

it("auto-admits a file batch after a single preview without further polling, including unrecognized files with needs_metadata, and rejects post-preview uploads", async () => {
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
    // Removed confirmation field is rejected with intake-input-invalid.
    const badConfirmField = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Invalid confirmation field",
      confirmation: "after-recognition",
    });
    expect(badConfirmField.status).toBe(400);
    expect(badConfirmField.code).toBe("intake-input-invalid");

    const created = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Dragged PDFs",
      folder_ids: [targetFolder],
    });
    expect(created.status).toBe(200);
    const batchId = created.result.batch.batch_id as string;
    expect(created.result.batch.confirmation).toBeNull();
    expect(created.result.batch.folder_ids).toEqual([targetFolder]);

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

    // After preview is requested, uploading more data or file items is rejected with 409 intake-batch-state.
    const lateData = await f.post(`batches/${batchId}/data`, {
      sequence: 0,
      data: { records: [] },
    });
    expect(lateData.status).toBe(409);
    expect(lateData.code).toBe("intake-batch-state");
    const lateFile = await f.upload(
      `batches/${batchId}/file-items`,
      pdf2,
      "late.pdf",
    );
    expect(lateFile.status).toBe(409);
    expect(lateFile.code).toBe("intake-batch-state");

    // Wait for server-driven recognition + auto-admission to finish on its own.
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

it("admits both clean items and suspected duplicates as created into folder_ids without stopping for decisions", async () => {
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
    await f.post(`batches/${seed.result.batch.batch_id}/preview`, {});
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

    // Delete folderB before admission: folderA gets both papers, folderB is skipped and recorded.
    await f.app.folders.manage({
      operation: "delete",
      request: { folder_id: folderB },
    });

    await f.post(`batches/${batchId}/preview`, {});

    const settled = await waitFor(
      async () =>
        (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(settled.result).toBe("completed");
    expect(settled.counts.created).toBe(2);
    expect(settled.counts.pending_decision).toBe(0);
    expect(await f.folderMembers(folderA)).toHaveLength(2);

    // Removed needs:"decision" filter is rejected with 400 intake-input-invalid.
    const badFilter = await f.post(`batches/${batchId}/items`, {
      needs: "decision",
    });
    expect(badFilter.status).toBe(400);
    expect(badFilter.code).toBe("intake-input-invalid");

    const allItems = await f.post(`batches/${batchId}/items`, {});
    expect(allItems.result.items).toHaveLength(2);
    const dupItem = allItems.result.items.find(
      (i: { possible_duplicates: unknown[] }) =>
        i.possible_duplicates.length > 0,
    );
    expect(dupItem).toBeDefined();
    expect(dupItem.disposition).toBe("created");
    expect(dupItem).not.toHaveProperty("needs_decision");

    // Removed /decide route is no longer on the Web-key machine allowlist (403).
    const decideRemoved = await f.post(
      `batches/${batchId}/items/${dupItem.item_id}/decide`,
      { decision: { kind: "new" } },
    );
    expect(decideRemoved.status).toBe(403);

    const report = await f.post(`batches/${batchId}/report`, {});
    expect(report.result.summary.records.possible_duplicates).toBe(1);
    expect(report.result.summary.excluded).toContainEqual({
      kind: "intake-folder-target-missing",
      count: 2,
    });
  } finally {
    await f.close();
  }
}, 40_000);

it("cancels the batch on /preview/cancel, leaves unpreviewed batches collecting, and resumes after server restart", async () => {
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
    // 1. Batch that is previewed then cancelled via /preview/cancel -> stops recognition and cancels batch.
    const cancelledBatch = await app1.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "Cancelled preview batch",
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
    expect(cancelledPreview.batch.state).toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      (await app1.importSessions.status(cancelledBatch.batch_id)).state,
    ).toBe("cancelled");

    // 2. Batch that is NEVER previewed -> must stay collecting even after restart sweep.
    const unpreviewedBatch = await app1.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "Never previewed batch",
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

    // 3. Batch whose recognition started before server restart -> must resume and auto-admit on restart.
    let restartLookupStarted!: () => void;
    const waitRestartLookup = new Promise<void>((resolve) => {
      restartLookupStarted = resolve;
    });
    const batchToResume = await app1.importSessions.create(
      {
        format: "file",
        source: null,
        scope: "Interrupted before restart",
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

    // Cancelled batch stayed cancelled; unpreviewed batch stayed collecting!
    expect(
      (await app2.importSessions.status(cancelledBatch.batch_id)).state,
    ).toBe("cancelled");
    expect(
      (await app2.importSessions.status(unpreviewedBatch.batch_id)).state,
    ).toBe("collecting");
  } finally {
    await app2?.close();
    await app1.close().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}, 40_000);

it("stays idempotent under repeated preview and concurrent cancel, and rejects removed /confirm", async () => {
  const f = await httpFixture();
  try {
    // Case A: repeated preview calls during recognition/auto-admission stay idempotent.
    const b1 = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Repeated preview",
    });
    const id1 = b1.result.batch.batch_id as string;
    await f.upload(
      `batches/${id1}/file-items`,
      recognitionPdf({
        info: { title: "Repeated preview paper" },
        pages: [[{ text: "Repeated preview paper" }]],
      }),
      "c1.pdf",
    );
    expect((await f.post(`batches/${id1}/confirm`, {})).status).toBe(403);
    await Promise.all([
      f.post(`batches/${id1}/preview`, {}),
      f.post(`batches/${id1}/preview`, {}),
    ]);
    const done1 = await waitFor(
      async () =>
        (await f.post(`batches/${id1}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done1.result).toBe("completed");
    expect(done1.counts.created).toBe(1);

    // Case B: cancel during recognition/auto-admission leaves batch cleanly cancelled or finished without crash.
    const b2 = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Concurrent cancel",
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
    // Delete deletedFolder before admission.
    await f.app.folders.manage({
      operation: "delete",
      request: { folder_id: deletedFolder },
    });
    await f.post(`batches/${id1}/preview`, {});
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
    await f.post(`batches/${id2}/preview`, {});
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
    await f.post(`batches/${id3}/preview`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${id3}/status`, {})).result.batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(await f.folderMembers(keepFolder)).toHaveLength(2);

    const withdrawal = new IntakeWithdrawalService(f.app.database);
    const withdrawn = await withdrawal.withdraw(id3);
    expect("remove" in withdrawn).toBe(true);
    if (!("remove" in withdrawn)) throw new Error("expected remove report");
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
    await f.post(`batches/${id4}/preview`, {});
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

it("filters batch lists by states using indexed SQL plans, rejects removed needs_decision, and reads legacy awaiting-confirmation and pending-decision rows", async () => {
  const f = await httpFixture();
  try {
    // Batch 1: finished
    const finished1 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Finished batch",
    });
    const finished1Id = finished1.result.batch.batch_id as string;
    await f.post(`batches/${finished1Id}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "seed",
            metadata: {
              ...EMPTY_METADATA,
              title: "Indexed List Filter Finished Title",
              publication_year: 2026,
            },
          },
        ],
      },
    });
    await f.post(`batches/${finished1Id}/preview`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${finished1Id}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );

    f.tick(2000);
    // Batch 2: collecting (empty)
    const collecting1 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Collecting batch 1",
    });
    const collecting1Id = collecting1.result.batch.batch_id as string;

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
    // Batch 4: collecting with data (never previewed)
    const collecting2 = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Collecting batch 2",
    });
    const collecting2Id = collecting2.result.batch.batch_id as string;
    await f.post(`batches/${collecting2Id}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "wait-1",
            metadata: {
              ...EMPTY_METADATA,
              title: "Collecting With Data Paper",
              identifiers: [{ namespace: "doi", value: "10.5555/collect-2" }],
            },
          },
        ],
      },
    });

    f.tick(2000);
    // Batch 5: legacy awaiting-confirmation row simulated directly in DB (no schema change).
    const legacyAwaiting = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Legacy awaiting confirmation",
    });
    const legacyAwaitingId = legacyAwaiting.result.batch.batch_id as string;
    // Batch 6: legacy finished row with a pending-decision item simulated directly in DB.
    const legacyPending = await f.post("batches", {
      format: "records",
      source: null,
      scope: "Legacy pending decision",
    });
    const legacyPendingId = legacyPending.result.batch.batch_id as string;
    await f.post(`batches/${legacyPendingId}/data`, {
      sequence: 0,
      data: {
        records: [
          {
            external_id: "legacy-dup",
            metadata: {
              ...EMPTY_METADATA,
              title: "Legacy Pending Decision Paper",
              publication_year: 2025,
            },
          },
        ],
      },
    });
    await f.post(`batches/${legacyPendingId}/preview`, {});
    await waitFor(
      async () =>
        (await f.post(`batches/${legacyPendingId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    const rw = new DatabaseSync(join(f.home, "catalog.sqlite"));
    try {
      rw.prepare(
        "UPDATE intake_batches SET state='awaiting-confirmation', confirmation='batch' WHERE batch_id=?",
      ).run(legacyAwaitingId);
      rw.prepare(
        "UPDATE import_record_results SET disposition='pending-decision', literature_id=NULL WHERE batch_id=?",
      ).run(legacyPendingId);
    } finally {
      rw.close();
    }

    // Legacy rows remain readable through status, list, list-summary, and report.
    const readLegacyAwaiting = await f.post(
      `batches/${legacyAwaitingId}/status`,
      {},
    );
    expect(readLegacyAwaiting.status).toBe(200);
    expect(readLegacyAwaiting.result.batch.state).toBe("awaiting-confirmation");
    const readLegacyReport = await f.post(
      `batches/${legacyPendingId}/report`,
      {},
    );
    expect(readLegacyReport.status).toBe(200);
    expect(readLegacyReport.result.summary.records.pending_decision).toBe(1);
    expect(readLegacyReport.result.items[0].disposition).toBe(
      "pending-decision",
    );

    // 1. states filter & pagination
    const onlyCollecting = await f.post("batches/list", {
      states: ["collecting"],
    });
    expect(onlyCollecting.status).toBe(200);
    expect(
      onlyCollecting.result.items.map((b: IntakeBatch) => b.batch_id),
    ).toEqual([collecting2Id, collecting1Id]);

    // Empty states returns empty
    const emptyStates = await f.post("batches/list", { states: [] });
    expect(emptyStates.status).toBe(200);
    expect(emptyStates.result).toEqual({ items: [], next_cursor: null });

    // 2. Removed needs_decision filter is rejected with 400 intake-input-invalid
    const badNeedsDecision = await f.post("batches/list", {
      needs_decision: true,
    });
    expect(badNeedsDecision.status).toBe(400);
    expect(badNeedsDecision.code).toBe("intake-input-invalid");

    // 3. Multi-state filter paginated with limit=2 (also includes legacy awaiting-confirmation)
    const expectedOpen = [legacyAwaitingId, collecting2Id, collecting1Id];
    const page1 = await f.post("batches/list", {
      states: ["collecting", "awaiting-confirmation"],
      limit: 2,
    });
    expect(page1.status).toBe(200);
    expect(page1.result.items.map((b: IntakeBatch) => b.batch_id)).toEqual(
      expectedOpen.slice(0, 2),
    );
    expect(page1.result.next_cursor).toBe(expectedOpen[1]);

    const page2 = await f.post("batches/list", {
      states: ["collecting", "awaiting-confirmation"],
      limit: 2,
      cursor: page1.result.next_cursor,
    });
    expect(page2.status).toBe(200);
    expect(page2.result.items.map((b: IntakeBatch) => b.batch_id)).toEqual(
      expectedOpen.slice(2),
    );
    expect(page2.result.next_cursor).toBeNull();

    // 4. Same filter works on intake-batches query (list-summary) with base64url cursor pagination
    const q1 = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: {
        limit: 2,
        states: ["collecting", "awaiting-confirmation"],
      },
    });
    expect(q1.items.map((b) => b.batch_id)).toEqual(expectedOpen.slice(0, 2));
    expect(q1.next_cursor).not.toBeNull();
    const q2 = await f.app.library.intakeBatchSummaries({
      operation: "list-summary",
      request: {
        limit: 2,
        cursor: q1.next_cursor,
        states: ["collecting", "awaiting-confirmation"],
      },
    });
    expect(q2.items.map((b) => b.batch_id)).toEqual(expectedOpen.slice(2));
    expect(q2.next_cursor).toBeNull();

    // 5. Verify EXPLAIN QUERY PLAN uses the dedicated index without full scans
    const db = new DatabaseSync(join(f.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const statePlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT batch_id,created_at FROM intake_batches INDEXED BY intake_batches_state_order
          WHERE state=? ORDER BY created_at DESC,batch_id DESC LIMIT ?`,
        )
        .all("collecting", 51)
        .map((r) => String(r.detail))
        .join("\n");
      expect(statePlan).toContain(
        "SEARCH intake_batches USING COVERING INDEX intake_batches_state_order",
      );
      expect(statePlan).not.toContain("SCAN intake_batches");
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
  let reopened: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    // Build a catalog strictly before intake-auto-confirm-folders (post-web-key-intake).
    initializeCatalogWithoutAddition(
      catalogPath,
      INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
    );
    const prevConfig = catalogConfigFor(
      CATALOG_ADDITIONS.slice(
        0,
        CATALOG_ADDITIONS.indexOf(WEB_KEY_INTAKE_ADDITION) + 1,
      ),
    );
    const oldBatchId = randomUUID();
    const createdAt = "2026-12-05T01:00:00.000Z";
    const libraryKey = "b".repeat(64);
    const identityScope = `adhoc:${randomUUID()}`;
    const db = new DatabaseSync(catalogPath);
    try {
      expect(readCatalogLayout(db, prevConfig)).toMatchObject({
        extra_objects: [],
        extra_columns: [],
      });
      db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      db.prepare(
        "INSERT INTO import_libraries(library_key,system,external_library_id,identity_scope,name,created_at) VALUES(?,'file','',?,'',?)",
      ).run(libraryKey, identityScope, createdAt);
      db.prepare(
        "INSERT INTO intake_batches(batch_id,kind,default_label,label,origin,created_at,finished_at,state,result,confirmation,confirmed_at,initiated_by,request_json,discovery_run_id,rejected,source_failures,owner_pid) VALUES(?,'import','bibtex',NULL,'web',?,NULL,'collecting',NULL,NULL,NULL,'web-key',?,NULL,0,0,NULL)",
      ).run(
        oldBatchId,
        createdAt,
        JSON.stringify({
          format: "bibtex",
          file_name: null,
          metadata_only: false,
        }),
      );
      db.prepare(
        "INSERT INTO import_sessions(batch_id,library_key,library_json,format,scope,file_name,import_user_tags,active,phase,storage_failures,created_at,updated_at,last_file_at,metadata_complete,record_count,summary_json) VALUES(?,?,?,'bibtex','Pre-upgrade batch',NULL,1,1,'metadata',0,?,?,NULL,0,0,NULL)",
      ).run(
        oldBatchId,
        libraryKey,
        JSON.stringify({
          system: "file",
          library_id: "",
          identity: "adhoc",
          name: "",
        }),
        createdAt,
        createdAt,
      );
      db.exec("COMMIT");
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

    const applied = await runSchemaApplyCli(
      home,
      catalogPath,
      INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
    );
    expect(applied).toMatchObject({
      code: 0,
      value: {
        name: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.name,
        ddl_fingerprint: INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION.ddl_fingerprint,
      },
    });

    const verify = new DatabaseSync(catalogPath);
    try {
      expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        verify
          .prepare(
            "SELECT batch_id,folder_ids_json,recognition_started,file_items_count,recognition_summary_json FROM import_sessions WHERE batch_id=?",
          )
          .get(oldBatchId),
      ).toEqual({
        batch_id: oldBatchId,
        folder_ids_json: "[]",
        recognition_started: 0,
        file_items_count: null,
        recognition_summary_json: null,
      });
      // Older releases (up to web-key-intake) refuse the upgraded layout.
      expect(() => readCatalogLayout(verify, prevConfig)).toThrow();
      const postConfig = catalogConfigFor(
        CATALOG_ADDITIONS.slice(
          0,
          CATALOG_ADDITIONS.indexOf(INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION) + 1,
        ),
      );
      expect(readCatalogLayout(verify, postConfig)).toMatchObject({
        extra_objects: [],
        extra_columns: [],
      });
    } finally {
      verify.close();
    }

    // Apply subsequent additions in order so the current release can reopen the catalog.
    await applyExpectedAdditionsInOrder(
      home,
      catalogPath,
      expectedAdditionsFrom("literature-attachments"),
    );
    await expect(inspectCatalogSchema(catalogPath)).resolves.toMatchObject({
      status: "ready",
    });

    reopened = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    const readOld = await reopened.importSessions.status(oldBatchId);
    expect(readOld.folder_ids).toEqual([]);
    expect(readOld.confirmation).toBeNull();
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
        scope: "After upgrade file batch",
        folder_ids: [f.folder_id],
      },
      { kind: "web-key" },
    );
    expect(autoBatch.confirmation).toBeNull();
    expect(autoBatch.folder_ids).toEqual([f.folder_id]);
    expect(autoBatch.file_items).toBe(0);
    expect(autoBatch.recognition).toBeNull();
  } finally {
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

    // The second file starting does not mean the first one's result is
    // written yet: wait for the count, then check the shape.
    let runningStatus!: IntakeBatch;
    await expect
      .poll(async () => {
        runningStatus = (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch;
        return runningStatus.recognition?.recognized;
      })
      .toBe(1);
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

    // Cancel preview -> stops recognition AND cancels the batch!
    const cancelled = await f.post(`batches/${batchId}/preview/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.result.batch.state).toBe("cancelled");
    expect(cancelled.result.batch.file_items).toBe(2);
    expect(cancelled.result.batch.recognition).toBeNull();
    expect(cancelled.result.recognition).toEqual({
      state: "cancelled",
      recognized: 2,
      total: 2,
      current: null,
    });

    // A second 2-file batch completes recognition and automatically admits to finished (recognition becomes null)!
    allowSecond = true;
    releaseSecond();
    const batch2 = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Auto-admit after recognition",
    });
    const batchId2 = batch2.result.batch.batch_id as string;
    await f.upload(
      `batches/${batchId2}/file-items`,
      recognitionPdf({
        info: { title: "Batch Rec Paper A" },
        pages: [[{ text: `Batch Rec Paper A DOI: ${doiA}` }]],
      }),
      "a.pdf",
    );
    await f.upload(
      `batches/${batchId2}/file-items`,
      recognitionPdf({
        info: { title: "Batch Rec Paper B" },
        pages: [[{ text: `Batch Rec Paper B DOI: ${doiB}` }]],
      }),
      "b.pdf",
    );
    await f.post(`batches/${batchId2}/preview`, {});
    const finished = await waitFor(
      async () =>
        (await f.post(`batches/${batchId2}/status`, {})).result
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
      finishedSummary.items.find((b) => b.batch_id === batchId2),
    ).toMatchObject({
      file_items: 2,
      recognition: null,
    });
  } finally {
    releaseSecond();
    await f.close();
  }
}, 40_000);

it("places recognized lookup batch papers (matched and created) into folder_ids and skips unrecognized lines", async () => {
  const existingDoi = "10.5555/lookup-folder-existing",
    newDoi = "10.5555/lookup-folder-new";
  const recognition = new IntakeRecognitionService({
    lookup: async (ids) =>
      [
        recognizedObservation(existingDoi, "Lookup Folder Existing Paper"),
        recognizedObservation(newDoi, "Lookup Folder New Paper"),
      ].filter((o) =>
        ids.some((id) => id.value === o.metadata.identifiers[0]!.value),
      ),
    search: async () => [],
  });
  const f = await httpFixture(recognition);
  try {
    const seed = await f.app.importSessions.addLiteratures(existingDoi, "web");
    const existingId = seed.added[0]!.literature_id;
    const targetFolder = await f.folder("Lookup Target");
    const created = await f.post("batches", {
      format: "lookup",
      source: null,
      scope: "Lookup folder test",
      folder_ids: [targetFolder],
    });
    expect(created.status).toBe(200);
    const batchId = created.result.batch.batch_id as string;
    await f.post(`batches/${batchId}/data`, {
      sequence: 0,
      data: `${existingDoi}\n${newDoi}\nCompletely unrecognized synthetic title here\n`,
    });
    await f.post(`batches/${batchId}/preview`, {});
    const done = await waitFor(
      async () =>
        (await f.post(`batches/${batchId}/status`, {})).result
          .batch as IntakeBatch,
      (b) => b.state === "finished",
    );
    expect(done.folder_ids).toEqual([targetFolder]);
    const report = await f.post(`batches/${batchId}/report`, { limit: 10 });
    expect(report.result.items).toMatchObject([
      { disposition: "matched", literature_id: existingId },
      { disposition: "created" },
      { disposition: "excluded", reason: "lookup-unrecognized" },
    ]);
    const newId = report.result.items[1].literature_id as string;
    expect(await f.folderMembers(targetFolder)).toEqual(
      [existingId, newId].sort(),
    );
    const all = await f.app.library.search({ query: {}, limit: 10 });
    expect(
      all.items.map((item) => item.literature.literature_id).sort(),
    ).toEqual([existingId, newId].sort());
  } finally {
    await f.close();
  }
}, 40_000);
