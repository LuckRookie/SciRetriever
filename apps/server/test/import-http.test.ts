import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { parseIntakeCreate } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { createMetadataOperations } from "../src/entry/metadata-operations.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  importInterface,
  INTAKE_CREATE_EXAMPLES,
} from "../src/workbench/import-http.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

it("describes metadata-only creation and idempotent, immutable data sequences", () => {
  const docs = importInterface(["records"]);
  expect(
    docs.endpoints.find((endpoint) => endpoint.operation === "create")?.request,
  ).toContain("metadata_only?:boolean");
  expect(docs.semantics.join(" ")).toContain(
    "Repeating a sequence with identical data is idempotent; different data is rejected with intake-data-conflict",
  );
  expect(docs.semantics.join(" ")).not.toContain("replaces that part");
});

it("says what scope is, with complete create requests and no confirm or decide routes", () => {
  const docs = importInterface(["file"]);
  const text = docs.semantics.join(" ");
  expect(text).toContain("scope is required plain text");
  expect(text).toContain("the first call of the HTTP MCP tool get");
  expect(text).toContain(
    '{"kind":"query","query":{"intake_batch_ids":[batch_id]}}',
  );
  for (const example of INTAKE_CREATE_EXAMPLES) {
    expect(text).toContain(
      JSON.stringify({ protocol_version: 1, request: example }),
    );
    expect(() => parseIntakeCreate(example)).not.toThrow();
  }
  const operations: readonly string[] = docs.endpoints.map((e) => e.operation);
  expect(
    operations.some((op) => op === "confirm" || op === "item-decide"),
  ).toBe(false);
  expect(docs.errors).not.toHaveProperty("intake-decision-invalid");
  expect(docs.errors).not.toHaveProperty("intake-recognition-pending");
  expect(docs.errors).not.toHaveProperty("intake-decision-required");
  // null and an object are refused, as the text says.
  expect(() =>
    parseIntakeCreate({ format: "file", source: null, scope: null }),
  ).toThrow();
  expect(() =>
    parseIntakeCreate({ format: "file", source: null, scope: {} }),
  ).toThrow();
});

it("shares the exact import handlers between authenticated Web and Web-key Bearer clients and resumes legacy device batches", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-import-http-")),
    app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      importSessions: { maintain: false },
    }),
    session = new ProductionWorkbenchSession(null, undefined);
  const routes = machineBusinessRoutes(app);
  const server = await startWorkbenchHttp({
    session,
    assets: new Map([
      ["/", { contentType: "text/html", body: "fixture" }],
      ["/auth", { contentType: "text/html", body: "login" }],
    ]),
    access: workbenchTestAccess,
    importBibliography: createMetadataOperations(app).importBibliography,
    machine: {
      routes,
    },
  });
  const send = (
    path: string,
    request: unknown,
    headers: Record<string, string>,
  ) =>
    fetch(server.origin + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
        ...headers,
      },
      body: JSON.stringify({ protocol_version: 1, request }),
    });
  try {
    const auth = await workbenchLogin(server.origin),
      root = await fetch(server.origin, { headers: { Cookie: auth } }),
      cookie =
        auth +
        "; " +
        root.headers
          .getSetCookie()
          .map((v) => v.split(";")[0])
          .join("; ");
    const attached = await fetch(server.origin + "/api/clients", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: server.origin,
        "X-Workbench-Init": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const grant = (await attached.json()) as {
      client_id: string;
      csrf: string;
    };
    const webHeaders = {
        Cookie: cookie,
        Origin: server.origin,
        "X-Workbench-Csrf": grant.csrf,
      },
      web = (path: string, request: unknown) =>
        send(path + "?client_id=" + grant.client_id, request, webHeaders);
    const keyHeaders = {
      Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
      Origin: "chrome-extension://synthetic",
    };
    const parent = (await app.folders.manage({
      operation: "create",
      request: { parent_id: null, name: "User folder", position: null },
    })) as { folder_id: string };
    await app.folders.manage({
      operation: "create",
      request: { parent_id: parent.folder_id, name: "Child", position: null },
    });
    const expectedFolders = await app.folders.query({
      operation: "list",
      request: {},
    });
    for (const response of [
      await send("/api/v1/intake/folders", {}, keyHeaders),
      await web("/api/v1/intake/folders", {}),
    ]) {
      expect(response.status).toBe(200);
      expect((await response.json()).result).toEqual(expectedFolders);
    }
    expect(
      (
        await send(
          "/api/v1/intake/folders",
          {},
          { Authorization: "Bearer srd1_retired_token" },
        )
      ).status,
    ).toBe(401);
    expect((await send("/api/v1/intake/folders", {}, {})).status).toBe(401);
    // A single library has no accounts: the key's account is null; the
    // route answers keys only, and a wrong key is refused (technical 10 §9.4).
    const manifestVersion = (
      JSON.parse(
        await readFile(
          resolve("apps/browser-extension/src/manifest.json"),
          "utf8",
        ),
      ) as { version: string }
    ).version;
    const account = await send("/api/v1/intake/account", {}, keyHeaders);
    expect(account.status).toBe(200);
    expect(await account.json()).toEqual({
      protocol_version: 1,
      result: {
        account: null,
        extension: { current: manifestVersion, update: "none" },
        tier: "network-process",
      },
    });
    expect(
      (await send("/api/v1/intake/account", { who: "x" }, keyHeaders)).status,
    ).toBe(400);
    expect((await web("/api/v1/intake/account", {})).status).toBe(403);
    expect(
      (
        await send(
          "/api/v1/intake/account",
          {},
          { Authorization: "Bearer wrong-key" },
        )
      ).status,
    ).toBe(401);
    for (const contentType of [
      "application/json; charset=utf-8",
      "Application/JSON; CHARSET=UTF-8",
      'application/json; charset="UTF-8"',
    ]) {
      const response = await send(
        "/api/v1/intake/batches/list",
        {},
        { ...keyHeaders, "Content-Type": contentType },
      );
      expect(response.status).toBe(200);
      await response.json();
      expect(
        (
          await send(
            `/api/v1/intake/batches/list?client_id=${grant.client_id}`,
            {},
            { ...webHeaders, "Content-Type": contentType },
          )
        ).status,
      ).toBe(200);
    }
    for (const contentType of [
      "text/plain",
      "application/json; charset=gbk",
      "application/json; foo=bar",
      "application/json; charset=utf-8; charset=utf-8",
    ]) {
      const response = await send(
        "/api/v1/intake/batches/list",
        {},
        { ...keyHeaders, "Content-Type": contentType },
      );
      expect(response.status).toBe(415);
      expect((await response.json()).code).toBe("content-type-unsupported");
      const webResponse = await send(
        `/api/v1/intake/batches/list?client_id=${grant.client_id}`,
        {},
        { ...webHeaders, "Content-Type": contentType },
      );
      expect(webResponse.status).toBe(415);
      expect((await webResponse.json()).code).toBe("content-type-unsupported");
    }
    expect((await send("/api/v1/intake/batches", {}, {})).status).toBe(401);
    expect(
      (
        await send(
          "/api/v1/intake/batches/list?client_id=" + grant.client_id,
          {},
          { ...webHeaders, Origin: "https://outside.invalid" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await send(
          "/api/v1/intake/batches/list?client_id=" + grant.client_id,
          {},
          { ...webHeaders, "X-Workbench-Csrf": "wrong" },
        )
      ).status,
    ).toBe(403);
    const local = await web("/api/v1/intake/batches", {
      format: "records",
      source: {
        system: "synthetic",
        library_id: "1",
        identity: "local",
        name: "local",
      },
      scope: "local",
    });
    expect(local.status).toBe(400);
    expect((await local.json()).code).toBe("intake-local-identity-required");
    for (const mode of ["web", "web-key"] as const) {
      const call = (path: string, request: unknown) =>
        mode === "web" ? web(path, request) : send(path, request, keyHeaders);
      const created = await call("/api/v1/intake/batches", {
        format: "records",
        source: {
          system: "synthetic",
          library_id: randomUUID(),
          identity: "global",
          name: mode,
        },
        scope: "single item",
      });
      expect(created.status).toBe(200);
      const createdBatch = (await created.json()).result.batch as {
        batch_id: string;
        initiated_by: string;
      };
      expect(createdBatch.initiated_by).toBe(
        mode === "web" ? "local:web" : "web-key",
      );
      const sid = createdBatch.batch_id,
        base = `/api/v1/intake/batches/${sid}`;
      const response = await call(base + "/data", {
        sequence: 0,
        data: {
          records: [
            {
              external_id: mode,
              metadata: {
                ...FIXTURE_LITERATURE.metadata,
                title: mode,
                identifiers: [
                  { namespace: "doi", value: `10.5555/http-${mode}` },
                ],
              },
              files: [
                {
                  external_id: `pdf-${mode}`,
                  file_name: "synthetic.pdf",
                  media_type: "application/pdf",
                  preferred: true,
                },
              ],
            },
          ],
        },
      });
      expect(response.status).toBe(200);
      const preview = await call(base + "/preview", {});
      expect(preview.status).toBe(200);
      const previewBody = await preview.json();
      expect(previewBody.result.summary.files.upload).toBe(1);
      expect(previewBody.result.batch.state).toBe("running");
      // Retired /confirm and /items/:id/decide routes return 404 (Web) or 403 bearer-not-allowed (Web-key).
      const retiredStatus = mode === "web" ? 404 : 403;
      expect((await call(base + "/confirm", {})).status).toBe(retiredStatus);
      expect(
        (
          await call(`${base}/items/${randomUUID()}/decide`, {
            decision: { kind: "new" },
          })
        ).status,
      ).toBe(retiredStatus);
      await vi.waitFor(
        async () =>
          expect(
            (await (await call(base + "/files", {})).json()).result.items,
          ).toHaveLength(1),
        { timeout: 20_000 },
      );
      const missing = await call(base + "/files", {}),
        file = (await missing.json()).result.items[0] as { file_id: string };
      const uploaded = await fetch(
        server.origin +
          base +
          `/files/${file.file_id}/bytes` +
          (mode === "web" ? "?client_id=" + grant.client_id : ""),
        {
          method: "POST",
          headers: {
            ...(mode === "web" ? webHeaders : keyHeaders),
            "Content-Type": "application/pdf",
            "X-Sciretriever-Protocol-Version": "1",
          },
          body: new Uint8Array(workbenchPdf()),
        },
      );
      expect(uploaded.status).toBe(200);
      expect((await uploaded.json()).result.file.status).toBe("uploaded");
      const report = await call(base + "/report", {});
      expect(report.status).toBe(200);
      const result = (await report.json()).result;
      expect(result.batch.state).toBe("finished");
      expect(result.summary.records.created).toBe(1);
      expect(result.summary.files.uploaded).toBe(1);
      expect((await call(base + "/finish", {})).status).toBe(200);
    }
    const fileKeys = new Set<string>();
    for (const mode of ["web", "web-key"] as const) {
      const call = (path: string, request: unknown) =>
        mode === "web" ? web(path, request) : send(path, request, keyHeaders);
      const response = await call("/api/v1/intake/batches", {
        format: "bibtex",
        source: null,
        file_name: "batch-fixture.bib",
        scope: "uploaded file",
      });
      expect(response.status).toBe(200);
      const s = (await response.json()).result.batch;
      expect(s.source).toEqual({
        system: "file",
        library_id: "",
        identity: "adhoc",
        name: "batch-fixture.bib",
      });
      fileKeys.add(s.batch_id);
      const base = `/api/v1/intake/batches/${s.batch_id}`;
      expect(
        (
          await call(base + "/data", {
            sequence: 0,
            data: "@article{same,title={HTTP one-off source}}",
          })
        ).status,
      ).toBe(200);
      const preview = (await (await call(base + "/preview", {})).json()).result;
      expect(preview.summary.records).toMatchObject(
        mode === "web"
          ? { created: 1, matched: 0 }
          : { created: 0, matched: 1 },
      );
      await vi.waitFor(
        async () =>
          expect(
            (await (await call(base + "/status", {})).json()).result.batch
              .state,
          ).toBe("finished"),
        { timeout: 20_000 },
      );
      expect(
        (await (await call(base + "/report", {})).json()).result.batch.state,
      ).toBe("finished");
    }
    expect(fileKeys.size).toBe(2);
    const legacy = await fetch(
      `${server.origin}/api/import?client_id=${grant.client_id}`,
      {
        method: "POST",
        headers: { ...webHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          format: "bibtex",
          file_name: "legacy-attachments.bib",
          content:
            "@article{legacy,title={Legacy attached paper},file={Full Text PDF:files/123/never-read.pdf:application/pdf}}",
        }),
      },
    );
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({
      report: {
        format: "bibtex",
        intake_batch_id: expect.any(String),
        items: [
          {
            record_index: 0,
            disposition: "created",
            literature_id: expect.any(String),
            meta_literature_id: expect.any(String),
            reason: null,
          },
        ],
      },
    });
    const legacySession = (await app.importSessions.list()).items.find(
      (s) => s.request.file_name === "legacy-attachments.bib",
    )!;
    expect(legacySession).toMatchObject({
      state: "finished",
      progress: null,
    });
    expect(legacySession.request.metadata_only).toBe(true);
    expect(
      (await app.importSessions.missingFiles(legacySession.batch_id)).items,
    ).toEqual([]);
    const docs = await fetch(server.origin + "/api/v1/intake/instructions", {
      headers: keyHeaders,
    });
    expect(docs.status).toBe(200);
    const reference = (await docs.json()).result;
    expect(reference.endpoints).toHaveLength(29);
    const webOnly = [
      ["withdrawal-read", "withdrawal", "finished"],
      ["withdrawal-preview", "withdrawal/preview", "finished"],
      ["withdraw", "withdraw", "withdrawn"],
      ["restore-preview", "restore/preview", "withdrawn"],
      ["restore", "restore", "finished"],
    ] as const;
    for (const [operation, suffix] of webOnly) {
      expect(reference.endpoints).toContainEqual(
        expect.objectContaining({
          method: "POST",
          path: `/api/v1/intake/batches/:batch_id/${suffix}`,
          operation,
        }),
      );
      const path = `/api/v1/intake/batches/${legacySession.batch_id}/${suffix}`;
      const registration = routes.find("POST", path);
      expect(registration?.route.handleKey).toBeUndefined();
      expect(registration?.route.handleWeb).toBeTypeOf("function");
      const unauthenticated = await send(path, {}, {});
      expect(unauthenticated.status).toBe(401);
      await unauthenticated.arrayBuffer();
      const denied = await send(path, {}, keyHeaders);
      expect(denied.status).toBe(403);
      expect((await denied.json()).code).toBe("bearer-not-allowed");
    }
    for (const [, suffix, state] of webOnly) {
      const response = await web(
        `/api/v1/intake/batches/${legacySession.batch_id}/${suffix}`,
        {},
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: { batch: { batch_id: legacySession.batch_id, state } },
      });
    }
    expect(reference.endpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: "POST",
          path: "/api/v1/intake/literatures/:literature_id/pdf",
        }),
      ]),
    );
    expect(reference.formats).toContain("records");
    expect(reference.formats).not.toContain("web-page");
    expect(reference.endpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: "page-save" }),
      ]),
    );
    expect(reference.model).toContain("WebPageData");
    expect(JSON.stringify(reference)).not.toMatch(
      /\bsessions?\b|\/api\/v1\/(?:import|capture)/u,
    );
    expect((await web("/api/v1/intake/batches/list", {})).status).toBe(200);
    const oversized = await fetch(
      server.origin + "/api/v1/intake/batches/list",
      {
        method: "POST",
        headers: {
          ...keyHeaders,
          "Content-Type": "application/json",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: " ".repeat(8 * 1024 * 1024 + 1),
      },
    );
    expect(oversized.status).toBe(413);
    expect((await oversized.json()).code).toBe("intake-request-too-large");

    // Web key and Web login share the full batch list and can inspect/resume any batch,
    // including legacy batches with initiated_by = "device:<uuid>".
    const keyBatch = (
      await (
        await send(
          "/api/v1/intake/batches",
          { format: "records", source: null, scope: "key batch" },
          keyHeaders,
        )
      ).json()
    ).result.batch.batch_id as string;
    const webBatch = (
      await (
        await web("/api/v1/intake/batches", {
          format: "records",
          source: null,
          scope: "web batch",
        })
      ).json()
    ).result.batch.batch_id as string;
    const legacyDeviceBatch = (
      await (
        await send(
          "/api/v1/intake/batches",
          { format: "bibtex", source: null, scope: "legacy device batch" },
          keyHeaders,
        )
      ).json()
    ).result.batch.batch_id as string;
    const legacyDeviceOwner = `device:${randomUUID()}`;
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.prepare(
        "UPDATE intake_batches SET initiated_by = ? WHERE batch_id = ?",
      ).run(legacyDeviceOwner, legacyDeviceBatch);
    } finally {
      db.close();
    }

    const keyListed = (
      await (await send("/api/v1/intake/batches/list", {}, keyHeaders)).json()
    ).result;
    expect(
      keyListed.items.map((s: { batch_id: string }) => s.batch_id),
    ).toEqual(expect.arrayContaining([keyBatch, webBatch, legacyDeviceBatch]));

    // Web key can view and resume the legacy device:<uuid> batch through data -> preview -> confirm -> finished.
    const legacyStatus = await send(
      `/api/v1/intake/batches/${legacyDeviceBatch}/status`,
      {},
      keyHeaders,
    );
    expect(legacyStatus.status).toBe(200);
    expect((await legacyStatus.json()).result.batch.initiated_by).toBe(
      legacyDeviceOwner,
    );
    expect(
      (
        await send(
          `/api/v1/intake/batches/${legacyDeviceBatch}/data`,
          {
            sequence: 0,
            data: "@article{legacydev,title={Resumed Legacy Device Batch Paper}}",
          },
          keyHeaders,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await send(
          `/api/v1/intake/batches/${legacyDeviceBatch}/preview`,
          {},
          keyHeaders,
        )
      ).status,
    ).toBe(200);
    await vi.waitFor(
      async () =>
        expect(
          (
            await (
              await send(
                `/api/v1/intake/batches/${legacyDeviceBatch}/status`,
                {},
                keyHeaders,
              )
            ).json()
          ).result.batch.state,
        ).toBe("finished"),
      { timeout: 20_000 },
    );

    const missing = await send(
      `/api/v1/intake/batches/${randomUUID()}/status`,
      {},
      keyHeaders,
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("intake-batch-missing");
  } finally {
    await server.close();
    await session.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("opens literature PDF supplement to Web key and Web login, collects candidates, and preserves primary PDFs", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-supplement-http-"));
  const app = await createApplication(home, { indexRefreshIntervalMs: null });
  const session = new ProductionWorkbenchSession(null, undefined);
  const routes = machineBusinessRoutes(app);
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
    machine: { routes },
  });
  try {
    await app.database.putLiterature(FIXTURE_LITERATURE);
    const litId = FIXTURE_LITERATURE.literature_id;
    expect((await app.library.detail(litId)).collected).toBe(false);
    const supplementPath = `/api/v1/intake/literatures/${litId}/pdf`;
    expect(routes.find("POST", supplementPath)?.route.handleKey).toBeTypeOf(
      "function",
    );
    expect(routes.find("POST", supplementPath)?.route.handleWeb).toBeTypeOf(
      "function",
    );
    const pdf1 = Buffer.from(workbenchPdf("10.5555/web-key-supplement-1"));
    const pdf2 = Buffer.from(workbenchPdf("10.5555/web-key-supplement-2"));
    const upload = (tokenValue: string, bytes: Buffer, name = "paper.pdf") =>
      fetch(server.origin + supplementPath, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenValue}`,
          "Content-Type": "application/pdf",
          "X-Sciretriever-Protocol-Version": "1",
          "X-Sciretriever-File-Name": encodeURIComponent(name),
        },
        body: new Uint8Array(bytes),
      });

    const retired = await upload("srd1_retired_token", pdf1);
    expect(retired.status).toBe(401);
    expect((await retired.json()).code).toBe("login-failed");

    const first = await upload(WORKBENCH_TEST_PASSWORD, pdf1, "中文论文.pdf");
    expect(first.status).toBe(200);
    const firstBody = (await first.json()).result as {
      batch_id: string;
      file: { status: string; sha256: string; reason: string | null };
    };
    expect(firstBody.file).toMatchObject({ status: "uploaded", reason: null });
    expect((await app.library.detail(litId)).collected).toBe(true);
    expect((await app.library.detail(litId)).primary_pdf?.asset.sha256).toBe(
      firstBody.file.sha256,
    );

    const status = await fetch(
      server.origin + `/api/v1/intake/batches/${firstBody.batch_id}/status`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Content-Type": "application/json",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: JSON.stringify({ protocol_version: 1, request: {} }),
      },
    );
    expect(status.status).toBe(200);
    expect((await status.json()).result.batch).toMatchObject({
      batch_id: firstBody.batch_id,
      confirmation: "per-item",
      initiated_by: "web-key",
    });

    const same = await upload(WORKBENCH_TEST_PASSWORD, pdf1);
    expect(same.status).toBe(200);
    expect((await same.json()).result).toMatchObject({
      batch_id: firstBody.batch_id,
      file: {
        status: "existing",
        sha256: firstBody.file.sha256,
        reason: null,
      },
    });

    const attached = await upload(
      WORKBENCH_TEST_PASSWORD,
      pdf2,
      "supplement.pdf",
    );
    expect(attached.status).toBe(200);
    expect((await attached.json()).result).toMatchObject({
      batch_id: firstBody.batch_id,
      file: { status: "attached", reason: null },
    });
    expect((await app.library.detail(litId)).primary_pdf?.asset.sha256).toBe(
      firstBody.file.sha256,
    );
    const listedAttachments = (await app.attachments.query({
      operation: "list",
      request: { literature_id: litId },
    })) as import("@sciretriever/contracts").AttachmentListResult;
    expect(listedAttachments.files).toHaveLength(1);
    expect(listedAttachments.files[0]).toMatchObject({
      label: "supplement.pdf",
      media_type: "application/pdf",
    });

    // Uploading the same differing PDF again recognizes it as already attached.
    const sameAttached = await upload(
      WORKBENCH_TEST_PASSWORD,
      pdf2,
      "supplement.pdf",
    );
    expect(sameAttached.status).toBe(200);
    expect((await sameAttached.json()).result).toMatchObject({
      batch_id: firstBody.batch_id,
      file: { status: "existing", reason: null },
    });
    expect(
      (
        (await app.attachments.query({
          operation: "list",
          request: { literature_id: litId },
        })) as import("@sciretriever/contracts").AttachmentListResult
      ).files,
    ).toHaveLength(1);
  } finally {
    await server.close();
    await session.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
