import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type {
  FolderNode,
  IntakeBatch,
  IntakeReport,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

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

async function httpFixture() {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-path-folders-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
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

  async function post<T = Record<string, unknown>>(
    path: string,
    request: unknown = {},
  ): Promise<{ status: number; body: { result?: T; code?: string } }> {
    const response = await fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
    return {
      status: response.status,
      body: (await response.json()) as { result?: T; code?: string },
    };
  }

  async function uploadFileItem(
    batchId: string,
    fileName: string,
    bytes: Uint8Array,
    relativePath?: string,
  ) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
      "Content-Type": "application/pdf",
      "X-Sciretriever-Protocol-Version": "1",
      "X-Sciretriever-File-Name": encodeURIComponent(fileName),
    };
    if (relativePath !== undefined)
      headers["X-Sciretriever-Relative-Path"] =
        encodeURIComponent(relativePath);
    const response = await fetch(
      server.origin + `/api/v1/intake/batches/${batchId}/file-items`,
      { method: "POST", headers, body: Buffer.from(bytes) },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { result: { item: { item_id: string } } };
  }

  async function listFolders(): Promise<FolderNode[]> {
    return (
      (await app.folders.query({ operation: "list", request: {} })) as {
        items: FolderNode[];
      }
    ).items;
  }

  async function folderMembers(folderId: string): Promise<string[]> {
    const page = await app.library.search({
      query: { folder: { id: folderId, include_descendants: false } },
      limit: 100,
    });
    return page.items.map((item) => item.literature.literature_id).sort();
  }

  async function finishBatch(batchId: string): Promise<IntakeReport> {
    const preview = await post(`batches/${batchId}/preview`, {});
    expect(preview.status).toBe(200);
    await waitFor(
      async () =>
        (await post<{ batch: IntakeBatch }>(`batches/${batchId}/status`, {}))
          .body.result!.batch,
      (b) => b.state === "finished",
    );
    const report = await post<IntakeReport>(`batches/${batchId}/report`, {});
    expect(report.status).toBe(200);
    return report.body.result!;
  }

  return {
    home,
    app,
    server,
    post,
    uploadFileItem,
    listFolders,
    folderMembers,
    finishBatch,
    async close() {
      await server.close();
      await session.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("builds nested path_folders under a parent, truncates 128 UTF-16 units without splitting surrogates, skips rejected/empty folders, and handles loose files", async () => {
  const f = await httpFixture();
  try {
    const parent = (await f.app.folders.manage({
      operation: "create",
      request: { name: "父目录", parent_id: null },
    })) as FolderNode;

    // 127 'a' + 2-unit emoji ('🚀') = 129 UTF-16 units -> truncates to 127 'a' (no broken surrogate).
    const longDir = "a".repeat(127) + "🚀";
    const expectedLongDir = "a".repeat(127);

    const created = await f.post<{ batch: IntakeBatch }>("batches", {
      format: "file",
      source: null,
      scope: "Nested folder drop",
      folder_ids: [parent.folder_id],
      path_folders: true,
    });
    expect(created.status).toBe(200);
    const batchId = created.body.result!.batch.batch_id;
    expect(created.body.result!.batch.request.path_folders).toBe(true);

    await f.uploadFileItem(
      batchId,
      "p1.pdf",
      workbenchPdf("10.5555/pf.1"),
      `RootDir/SubA/${longDir}/p1.pdf`,
    );
    await f.uploadFileItem(
      batchId,
      "p2.pdf",
      workbenchPdf("10.5555/pf.2"),
      "RootDir/SubA/p2.pdf",
    );
    await f.uploadFileItem(
      batchId,
      "p3.pdf",
      workbenchPdf("10.5555/pf.3"),
      "RootDir/SubB/p3.pdf",
    );
    // Rejected PDF inside its own subfolder must NOT create "BrokenDir".
    await f.uploadFileItem(
      batchId,
      "broken.pdf",
      Buffer.from("not a pdf"),
      "RootDir/BrokenDir/broken.pdf",
    );
    // Loose PDF with no directory segments lands directly in parent (folder_ids[0]).
    await f.uploadFileItem(
      batchId,
      "loose.pdf",
      workbenchPdf("10.5555/pf.loose"),
    );

    // Preview alone (autoAdmit: false) must NOT create any folders.
    const preview = await f.app.importSessions.preview(batchId, {
      autoAdmit: false,
    });
    expect(preview.summary.path_folders).toEqual({
      created: 0,
      reused: 0,
      placed: 0,
    });
    expect((await f.listFolders()).map((n) => n.name)).toEqual(["父目录"]);

    const report = await f.finishBatch(batchId);
    expect(report.summary.path_folders).toEqual({
      created: 4, // RootDir, SubA, expectedLongDir, SubB
      reused: 0,
      placed: 3, // p1, p2, p3 (loose.pdf goes to folder_ids, broken.pdf rejected)
    });

    const folders = await f.listFolders();
    const byName = new Map(folders.map((n) => [n.name, n]));
    expect(byName.has("BrokenDir")).toBe(false);
    const rootDir = byName.get("RootDir")!;
    const subA = byName.get("SubA")!;
    const deep = byName.get(expectedLongDir)!;
    const subB = byName.get("SubB")!;
    expect(rootDir.parent_id).toBe(parent.folder_id);
    expect(subA.parent_id).toBe(rootDir.folder_id);
    expect(deep.parent_id).toBe(subA.folder_id);
    expect(subB.parent_id).toBe(rootDir.folder_id);

    // Each paper is ONLY in its own leaf folder (not ancestors); loose.pdf is directly in parent.
    expect(parent.folder_id).toBeTruthy();
    expect(
      folders.find((n) => n.folder_id === parent.folder_id)!.own_count,
    ).toBe(1);
    expect(rootDir.own_count).toBe(0);
    expect(subA.own_count).toBe(1);
    expect(deep.own_count).toBe(1);
    expect(subB.own_count).toBe(1);
  } finally {
    await f.close();
  }
}, 60_000);

it("reuses existing folders on rerun without duplicating folders or papers, places already-in-library papers, and places duplicate PDFs in both folders", async () => {
  const f = await httpFixture();
  try {
    // Seed an existing paper in the library BEFORE any path_folders batch.
    const seedPdf = workbenchPdf("10.5555/pf.preexisting");
    const seedBatch = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "Seed paper",
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(seedBatch, "seed.pdf", seedPdf);
    const seedReport = await f.finishBatch(seedBatch);
    expect(seedReport.summary.path_folders).toBeNull();
    const seedLitId = seedReport.items.find(
      (i) => i.disposition === "created",
    )!.literature_id!;

    // Batch 1: creates Tree -> Alpha (with new p1) and Tree -> Beta (with already-in-library seedPdf).
    const p1Bytes = workbenchPdf("10.5555/pf.p1");
    const b1 = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "First folder import",
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(b1, "p1.pdf", p1Bytes, "Tree/Alpha/p1.pdf");
    await f.uploadFileItem(b1, "seed.pdf", seedPdf, "Tree/Beta/seed.pdf");
    const r1 = await f.finishBatch(b1);
    expect(r1.summary.path_folders).toEqual({
      created: 3,
      reused: 0,
      placed: 2,
    });
    const folders1 = await f.listFolders();
    const beta1 = folders1.find((n) => n.name === "Beta")!;
    expect(await f.folderMembers(beta1.folder_id)).toEqual([seedLitId]);

    // Batch 2: re-import exact same paths + one new file p2 in Beta + same p1Bytes in BOTH Alpha & Gamma!
    const b2 = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "Second folder import",
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(b2, "p1.pdf", p1Bytes, "Tree/Alpha/p1.pdf");
    await f.uploadFileItem(
      b2,
      "p1-copy.pdf",
      p1Bytes,
      "Tree/Gamma/p1-copy.pdf",
    );
    await f.uploadFileItem(
      b2,
      "p2.pdf",
      workbenchPdf("10.5555/pf.p2"),
      "Tree/Beta/p2.pdf",
    );
    const r2 = await f.finishBatch(b2);
    // Tree, Alpha, Beta reused (3); Gamma newly created (1); p1 & p2 placed (2 distinct papers).
    expect(r2.summary.path_folders).toEqual({
      created: 1,
      reused: 3,
      placed: 2,
    });
    expect(r2.summary.records.created).toBe(1); // Only p2 is new; both p1 copies matched existing p1!
    expect(r2.summary.records.matched).toBe(2);

    const folders2 = await f.listFolders();
    expect(folders2.map((n) => n.name).sort()).toEqual([
      "Alpha",
      "Beta",
      "Gamma",
      "Tree",
    ]);
    const alpha2 = folders2.find((n) => n.name === "Alpha")!;
    const gamma2 = folders2.find((n) => n.name === "Gamma")!;
    const beta2 = folders2.find((n) => n.name === "Beta")!;
    const p1LitId = r1.items.find(
      (i) => i.disposition === "created",
    )!.literature_id!;
    // Same PDF in two places: p1 is in BOTH Alpha and Gamma!
    expect(await f.folderMembers(alpha2.folder_id)).toEqual([p1LitId]);
    expect(await f.folderMembers(gamma2.folder_id)).toEqual([p1LitId]);
    expect((await f.folderMembers(beta2.folder_id)).length).toBe(2);
  } finally {
    await f.close();
  }
}, 60_000);

it("rejects path_folders with >1 folder_ids (400 intake-path-folders-parent), documents it in /instructions, and ignores paired export items", async () => {
  const f = await httpFixture();
  try {
    const f1 = (await f.app.folders.manage({
      operation: "create",
      request: { name: "F1", parent_id: null },
    })) as FolderNode;
    const f2 = (await f.app.folders.manage({
      operation: "create",
      request: { name: "F2", parent_id: null },
    })) as FolderNode;

    // GET /instructions includes path_folders and intake-path-folders-parent.
    const instRes = await fetch(
      f.server.origin + "/api/v1/intake/instructions",
      { headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` } },
    );
    expect(instRes.status).toBe(200);
    const inst = (
      (await instRes.json()) as {
        result: {
          endpoints: { path: string; request: string }[];
          errors: Record<string, number>;
          model: string;
        };
      }
    ).result;
    expect(
      inst.endpoints.find((e) => e.path === "/api/v1/intake/batches")?.request,
    ).toContain("path_folders?:boolean");
    expect(inst.errors["intake-path-folders-parent"]).toBe(400);
    expect(inst.model).toContain("path_folders:");

    // Two folder_ids with path_folders: true -> 400 intake-path-folders-parent.
    const bad = await f.post("batches", {
      format: "file",
      source: null,
      scope: "Too many parents",
      folder_ids: [f1.folder_id, f2.folder_id],
      path_folders: true,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("intake-path-folders-parent");

    // Export file paired PDF does NOT build path folders even if path_folders: true was passed.
    const expBatch = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "bibtex",
        source: null,
        scope: "Export with paired PDF",
        file_name: "refs.bib",
        folder_ids: [f1.folder_id],
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    const dataRes = await f.post(`batches/${expBatch}/data`, {
      sequence: 0,
      data: "@article{k1,title={Paired Export Paper},doi={10.5555/pf.paired},file={PDF:files/123/paired.pdf:application/pdf}}\n",
    });
    expect(dataRes.status).toBe(200);
    await f.uploadFileItem(
      expBatch,
      "paired.pdf",
      workbenchPdf("10.5555/pf.paired"),
      "export/files/123/paired.pdf",
    );
    await f.uploadFileItem(
      expBatch,
      "unpaired.pdf",
      workbenchPdf("10.5555/pf.unpaired"),
      "export/extra/unpaired.pdf",
    );
    const expReport = await f.finishBatch(expBatch);
    expect(expReport.summary.path_folders).toEqual({
      created: 0,
      reused: 0,
      placed: 0,
    });
    // No "export", "files", "123", or "extra" folders created; paired paper went to f1.
    expect((await f.listFolders()).map((n) => n.name).sort()).toEqual([
      "F1",
      "F2",
    ]);
    expect((await f.folderMembers(f1.folder_id)).length).toBe(1);
  } finally {
    await f.close();
  }
}, 60_000);

it("falls back to top-level when parent folder is deleted before admission, withdraws only newly created path folders, and resumes checkpoints cleanly", async () => {
  const f = await httpFixture();
  try {
    // 1) Deleted parent folder before admission -> builds at top level and notes it in excluded.
    const doomedParent = (await f.app.folders.manage({
      operation: "create",
      request: { name: "将删除的父夹", parent_id: null },
    })) as FolderNode;
    const bParent = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "Deleted parent fallback",
        folder_ids: [doomedParent.folder_id],
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(
      bParent,
      "fb.pdf",
      workbenchPdf("10.5555/pf.fallback"),
      "FallbackRoot/Leaf/fb.pdf",
    );
    await f.app.folders.manage({
      operation: "delete",
      request: { folder_id: doomedParent.folder_id },
    });
    const rParent = await f.finishBatch(bParent);
    expect(rParent.summary.path_folders).toEqual({
      created: 2,
      reused: 0,
      placed: 1,
    });
    expect(rParent.summary.excluded).toEqual(
      expect.arrayContaining([
        { kind: "intake-folder-target-missing", count: 1 },
      ]),
    );
    const fallbackRoot = (await f.listFolders()).find(
      (n) => n.name === "FallbackRoot",
    )!;
    expect(fallbackRoot.parent_id).toBeNull();

    // 2) Withdrawal: Batch 2 reuses FallbackRoot and creates FallbackRoot/Branch2.
    // Withdrawing Batch 2 withdraws Branch2 & its paper, while keeping FallbackRoot!
    const b2 = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "Reuse root create branch",
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(
      b2,
      "b2.pdf",
      workbenchPdf("10.5555/pf.b2"),
      "FallbackRoot/Branch2/b2.pdf",
    );
    const r2 = await f.finishBatch(b2);
    expect(r2.summary.path_folders).toEqual({
      created: 1, // Branch2
      reused: 1, // FallbackRoot
      placed: 1,
    });
    const w2 = await f.app.importSessions.withdraw(b2);
    expect("remove" in w2.withdrawal).toBe(true);
    if (!("remove" in w2.withdrawal)) throw new Error("expected remove report");
    expect(w2.withdrawal.remove.folders).toBe(1); // Only Branch2, NOT reused FallbackRoot!
    expect(w2.withdrawal.remove.literatures).toBe(1);
    const afterW2 = (await f.listFolders()).map((n) => n.name).sort();
    expect(afterW2).toEqual(["FallbackRoot", "Leaf"]);

    // A standalone path_folders batch whose newly created hierarchy is untouched withdraws ALL its folders.
    const bStandalone = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "Standalone withdraw",
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(
      bStandalone,
      "s1.pdf",
      workbenchPdf("10.5555/pf.standalone"),
      "SoloRoot/SoloLeaf/s1.pdf",
    );
    await f.finishBatch(bStandalone);
    const wSolo = await f.app.importSessions.withdraw(bStandalone);
    expect("remove" in wSolo.withdrawal).toBe(true);
    if (!("remove" in wSolo.withdrawal))
      throw new Error("expected remove report");
    expect(wSolo.withdrawal.remove.folders).toBe(2);
    expect(wSolo.withdrawal.remove.literatures).toBe(1);
    expect((await f.listFolders()).map((n) => n.name).sort()).toEqual([
      "FallbackRoot",
      "Leaf",
    ]);

    // 3) Checkpoint resume: simulate interruption mid-admission and resume on reopened app.
    const bResume = (
      await f.post<{ batch: IntakeBatch }>("batches", {
        format: "file",
        source: null,
        scope: "Checkpoint resume",
        path_folders: true,
      })
    ).body.result!.batch.batch_id;
    await f.uploadFileItem(
      bResume,
      "r1.pdf",
      workbenchPdf("10.5555/pf.res1"),
      "ResumeRoot/Sub1/r1.pdf",
    );
    await f.uploadFileItem(
      bResume,
      "r2.pdf",
      workbenchPdf("10.5555/pf.res2"),
      "ResumeRoot/Sub1/r2.pdf",
    );
    await f.uploadFileItem(
      bResume,
      "r3.pdf",
      workbenchPdf("10.5555/pf.res3"),
      "ResumeRoot/Sub2/r3.pdf",
    );
    // Run preview without auto-admit until recognition finishes.
    await f.app.importSessions.preview(bResume, { autoAdmit: false });
    await waitFor(
      async () =>
        (await f.app.importSessions.preview(bResume, { autoAdmit: false }))
          .recognition.state,
      (s) => s === "done",
    );
    // Abort admission right after the first folder creation/add so only Item 1 commits.
    const origManage = f.app.folders.manage.bind(f.app.folders);
    let added = 0;
    f.app.folders.manage = async (...args) => {
      const result = await origManage(...args);
      added++;
      if (added === 1) {
        // Trigger clean stop right after Item 1 finishes its write transaction.
        setTimeout(() => void f.app.importSessions.close(), 0);
      }
      return result;
    };
    await f.app.importSessions.confirm(bResume).catch(() => {});

    // Reopen application on the same home and resume admission from checkpoint.
    await f.server.close();
    await f.app.close();
    const reopened = await createApplication(f.home, {
      indexRefreshIntervalMs: null,
      importSessions: { maintain: true },
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    try {
      await waitFor(
        () => reopened.importSessions.status(bResume),
        (b) => b.state === "finished",
      );
      const resumedReport = await reopened.importSessions.report(bResume);
      expect(resumedReport.summary.path_folders).toEqual({
        created: 3, // ResumeRoot, Sub1, Sub2 — never double-created!
        reused: 0,
        placed: 3,
      });
      expect(
        "_path_folders_state" in
          (resumedReport.summary as unknown as Record<string, unknown>),
      ).toBe(false);
      const resumedFolders = (
        (await reopened.folders.query({ operation: "list", request: {} })) as {
          items: FolderNode[];
        }
      ).items;
      expect(resumedFolders.map((n) => n.name).sort()).toEqual([
        "FallbackRoot",
        "Leaf",
        "ResumeRoot",
        "Sub1",
        "Sub2",
      ]);
      expect(resumedFolders.find((n) => n.name === "Sub1")!.own_count).toBe(2);
      expect(resumedFolders.find((n) => n.name === "Sub2")!.own_count).toBe(1);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close().catch(() => {});
  }
}, 60_000);
