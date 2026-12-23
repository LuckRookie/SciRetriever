import { syntheticCaptureRequest } from "./intake-page-fixture.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
} from "@sciretriever/contracts";
import { DirectPdfSource } from "../src/acquisition/sources/public.js";
import { createApplication } from "../src/bootstrap/application.js";
import { CaptureService } from "../src/entry/capture.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { finishIntake, startIntake } from "../src/literature/intake.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { encodePortalHeaderValue } from "../src/workbench/access.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";
async function fixture(failing = false) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-"));
  let now = new Date(2026, 10, 10, 23, 59).getTime(),
    calls = 0;
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false, now: () => now },
    capture: { now: () => now },
    metadata: {
      lookup_ports: [
        {
          provider_name: "crossref",
          open_lookup(key) {
            calls++;
            if (failing) throw new Error("Synthetic metadata unavailable");
            let sent = false;
            return {
              pull_raw_item: () =>
                sent
                  ? null
                  : ((sent = true),
                    { raw_item: {}, source_exhausted_after: true }),
              convert_raw_item: () => ({
                relations: [],
                observations: [
                  parseMetadataObservation({
                    observation_id: randomUUID(),
                    provenance: {
                      provenance_id: randomUUID(),
                      source_kind: "metadata-provider",
                      source_name: "crossref",
                      source_record_id: JSON.stringify(key.identifiers),
                      observed_at: new Date(now).toISOString(),
                      input_sha256: "a".repeat(64),
                      parameters_sha256: null,
                    },
                    metadata: {
                      ...EMPTY_METADATA,
                      title: "Provider title",
                      abstract: "Provider abstract",
                      identifiers: key.identifiers,
                    },
                    source_type: null,
                    source_type_mapping_version: null,
                    version_role: null,
                    version_links: [],
                    declared_keywords: [],
                    reference_texts: [],
                    reference_count: null,
                    cited_by_count: null,
                    asset_hints: [],
                  }),
                ],
              }),
            };
          },
        },
      ],
    },
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    assets: new Map([
      ["/", { contentType: "text/html", body: "fixture" }],
      ["/auth", { contentType: "text/html", body: "login" }],
    ]),
    access: workbenchTestAccess,
    machine: {
      routes: machineBusinessRoutes(app, undefined, pathToFileURL(home + "/")),
    },
  });
  const send = (
    token: string,
    path: string,
    request: unknown = {},
    contentType = "application/json",
  ) =>
    fetch(server.origin + "/api/v1/intake/" + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "chrome-extension://synthetic",
        "Content-Type": contentType,
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({
        protocol_version: 1,
        request: path.startsWith("pages/")
          ? syntheticCaptureRequest(request)
          : request,
      }),
    });
  const call = async (
    token: string,
    path: string,
    request: unknown = {},
    contentType = "application/json",
  ) => {
    const response = await send(token, path, request, contentType);
    const value = await response.json();
    expect(response.status, JSON.stringify(value)).toBe(200);
    return value.result;
  };
  const sql = (query: string) => {
    const db = new DatabaseSync(join(home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare(query).all();
    } finally {
      db.close();
    }
  };
  return {
    home,
    app,
    server,
    key: WORKBENCH_TEST_PASSWORD,
    send,
    call,
    sql,
    setNow: (value: number) => {
      now = value;
    },
    calls: () => calls,
    async close() {
      await server.close();
      await session.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}
function request(doi = "10.5555/captured", file = true) {
  return {
    request_id: randomUUID(),
    metadata: {
      title: "Captured page title",
      authors: [
        {
          kind: "person",
          display_name: "Ada Example",
          given_name: "Ada",
          family_name: "Example",
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [{ namespace: "doi", value: doi }],
      keywords: ["Page keyword"],
    },
    ...(file ? { file: { file_name: "paper.pdf" } } : {}),
  };
}
async function* chunks(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length; i += 1024)
    yield bytes.subarray(i, i + 1024);
}
it("admits Web key for page capture, refuses Web login with 403 intake-key-required, and never persists or logs secrets", async () => {
  const f = await fixture();
  const logs: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    logs.push(String(chunk));
    return true;
  });
  try {
    expect(
      (
        await fetch(f.server.origin + "/api/v1/intake/pages/save", {
          method: "POST",
        })
      ).status,
    ).toBe(401);
    const retired = await f.send("srd1_retired_token", "pages/save", {});
    expect(retired.status).toBe(401);
    expect((await retired.json()).code).toBe("login-failed");

    // Web login calling /pages/save or /pages/preview is rejected with 403 intake-key-required.
    const login = await workbenchLogin(f.server.origin);
    const root = await fetch(f.server.origin, { headers: { Cookie: login } });
    const cookie =
      login +
      "; " +
      root.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; ");
    const grant = (await (
      await fetch(f.server.origin + "/api/clients", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: f.server.origin,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: "{}",
      })
    ).json()) as { client_id: string; csrf: string };
    for (const pagePath of ["pages/save", "pages/preview"]) {
      const viaWeb = await fetch(
        `${f.server.origin}/api/v1/intake/${pagePath}?client_id=${grant.client_id}`,
        {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: f.server.origin,
            "X-Workbench-Csrf": grant.csrf,
            "Content-Type": "application/json",
            "X-Sciretriever-Protocol-Version": "1",
          },
          body: JSON.stringify({
            protocol_version: 1,
            request: syntheticCaptureRequest(request()),
          }),
        },
      );
      expect(viaWeb.status, pagePath).toBe(403);
      expect((await viaWeb.json()).code).toBe("intake-key-required");
    }

    expect(
      (
        await f.send(f.key, "pages/save", {
          request_id: randomUUID(),
          metadata: {},
        })
      ).status,
    ).toBe(400);
    expect(f.sql("SELECT * FROM intake_page_requests")).toEqual([]);
    const arxiv = await f.call(f.key, "pages/save", {
      request_id: randomUUID(),
      metadata: {
        identifiers: [{ namespace: "arxiv", value: "2601.12345v2" }],
      },
    });
    expect(
      await f.call(f.key, "pages/preview", {
        metadata: {
          identifiers: [{ namespace: "arxiv", value: "2601.12345" }],
        },
      }),
    ).toMatchObject({
      found: true,
      matched_by: "identity",
      literature_id: arxiv.literature_id,
    });
    const saved = await f.call(f.key, "pages/save", request());
    for (const path of [
      "/api/v1/import/sessions/list",
      "/api/clients",
      "/api/v1/device-connections",
      "/api/configuration/read",
    ]) {
      const denied = await fetch(f.server.origin + path, {
        method: "POST",
        headers: { Authorization: `Bearer ${f.key}` },
      });
      expect(denied.status, path).toBe(403);
      expect((await denied.json()).code).toBe("bearer-not-allowed");
    }
    const urlCred = await fetch(
      f.server.origin +
        "/api/v1/intake/lookup?token=" +
        encodeURIComponent(f.key),
      { headers: { Authorization: `Bearer ${f.key}` } },
    );
    expect(urlCred.status).toBe(400);
    expect((await urlCred.json()).code).toBe("credential-in-url");
    const persisted =
      JSON.stringify(f.sql("SELECT * FROM intake_page_requests")) +
      JSON.stringify(f.sql("SELECT * FROM intake_batches")) +
      JSON.stringify(f.sql("SELECT * FROM metadata_observations"));
    expect(persisted).not.toContain(f.key);
    expect(JSON.stringify(saved)).not.toContain(f.key);
    expect(logs.join("")).not.toContain(f.key);
  } finally {
    spy.mockRestore();
    await f.close();
  }
}, 30000);
it("saves page provenance, uses the existing metadata task, merges concurrent retries and groups server-local days under web-key", async () => {
  const f = await fixture();
  try {
    const folder = (await f.app.folders.manage({
      operation: "create",
      request: { name: "Chosen", parent_id: null, position: null },
    })) as { folder_id: string };
    const r = {
      ...request(undefined, false),
      folder_ids: [folder.folder_id, "00000000-0000-4000-8000-000000000007"],
    };
    const before = await f.call(f.key, "pages/preview", {
      metadata: r.metadata,
    });
    expect(before.found).toBe(false);
    expect(before.matched_by).toBeNull();
    expect(before.possible_duplicates).toEqual([]);

    const [a, b] = await Promise.all([
      f.call(f.key, "pages/save", r),
      f.call(f.key, "pages/save", r),
    ]);
    expect(a).toEqual(b);
    expect(a.missing_folder_ids).toEqual([
      "00000000-0000-4000-8000-000000000007",
    ]);
    expect(a.metadata).toEqual({
      status: "pending",
      job_id: null,
      code: null,
    });
    let completed: Awaited<ReturnType<typeof f.call>> | undefined;
    await vi.waitFor(
      async () => {
        const next = await f.call(f.key, "pages/save", r);
        expect(next.metadata).toMatchObject({
          status: "completed",
          job_id: expect.any(String),
        });
        completed = next;
      },
      { timeout: 20000 },
    );
    expect(f.calls()).toBe(1);
    expect(
      f.sql(
        `SELECT actor FROM job_origins WHERE job_id='${completed.metadata.job_id}'`,
      ),
    ).toEqual([{ actor: "web-key" }]);
    const detail = await f.app.library.detail(a.literature_id);
    expect(detail.collected).toBe(true);
    expect(detail.literature.metadata).toMatchObject({
      title: "Captured page title",
      abstract: "Provider abstract",
    });
    expect(
      detail.metadata_observations.filter(
        (o) => o.provenance.source_name === "web-capture",
      ),
    ).toHaveLength(1);
    expect(
      detail.metadata_observations.find(
        (o) => o.provenance.source_name === "web-capture",
      )!.metadata.abstract,
    ).toBeNull();
    expect(f.sql("SELECT * FROM folder_members")).toHaveLength(1);
    expect(
      await f.call(f.key, "pages/preview", {
        metadata: r.metadata,
      }),
    ).toMatchObject({
      found: true,
      collected: true,
      matched_by: "identity",
      literature_id: a.literature_id,
      library_title: "Captured page title",
      has_pdf: false,
    });
    expect(
      (
        await f.send(f.key, "pages/save", {
          ...r,
          metadata: { ...r.metadata, title: "Changed" },
        })
      ).status,
    ).toBe(409);
    await executeMaintenance(f.app, "intake-batch-rename", {
      batch_id: a.batch_id,
      label: "Renamed day",
    });
    const sameDay = await f.call(
      f.key,
      "pages/save",
      request("10.5555/second", false),
    );
    expect(sameDay.batch_id).toBe(a.batch_id);
    const batch = await f.app.library.intakeBatches({
      operation: "get",
      request: { batch_id: a.batch_id },
    });
    expect(batch).toMatchObject({
      label: "Renamed day",
      state: "running",
      result: null,
      confirmation: "per-item",
      initiated_by: "web-key",
      counts: { hits: 2, created: 2 },
    });
    f.setNow(new Date(2026, 10, 11, 0, 1).getTime());
    expect((await f.call(f.key, "pages/save", r)).batch_id).toBe(a.batch_id);
    await vi.waitFor(() => expect(f.calls()).toBe(2), { timeout: 20000 });
    const next = await f.call(
      f.key,
      "pages/save",
      request("10.5555/fourth", false),
    );
    expect(next.batch_id).not.toBe(a.batch_id);
    expect(f.sql("SELECT * FROM intake_open_batches")).toHaveLength(2);
    await f.app.importSessions.sweep();
    expect(await f.app.importSessions.status(a.batch_id)).toMatchObject({
      state: "finished",
      result: "completed",
    });
    expect(await f.app.importSessions.status(next.batch_id)).toMatchObject({
      state: "running",
      result: null,
    });
  } finally {
    await f.close();
  }
}, 30000);
it("recovers a committed identity and its original batch classification after the capture checkpoint is interrupted", async () => {
  const f = await fixture();
  try {
    const value = request("10.5555/checkpoint", false);
    const original = f.app.database.run.bind(f.app.database);
    let interrupt = true;
    const spy = vi
      .spyOn(f.app.database, "run")
      .mockImplementation(async (command, signal) => {
        if (
          interrupt &&
          command.kind === "capture_write" &&
          command.action.op === "accepted"
        ) {
          interrupt = false;
          throw new Error("Synthetic capture checkpoint interruption");
        }
        return original(command, signal);
      });
    await expect(
      f.app.capture.save(syntheticCaptureRequest(value)),
    ).rejects.toThrow("Synthetic capture checkpoint interruption");
    spy.mockRestore();
    expect(f.sql("SELECT disposition FROM intake_batch_members")).toEqual([
      { disposition: "created" },
    ]);
    const result = await f.call(f.key, "pages/save", value);
    expect(result.disposition).toBe("created");
    expect(result.metadata.status).toBe("pending");
    await vi.waitFor(() => expect(f.calls()).toBe(1), { timeout: 20000 });
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    expect(
      await f.app.library.intakeBatches({
        operation: "get",
        request: { batch_id: result.batch_id },
      }),
    ).toMatchObject({ counts: { hits: 1, created: 1, matched: 0 } });
  } finally {
    await f.close();
  }
}, 30000);

it("streams valid unverified PDFs through the shared import channel and never replaces an existing primary PDF", async () => {
  const f = await fixture();
  try {
    const first = await f.call(
      f.key,
      "pages/save",
      request(),
      "Application/JSON; CHARSET=UTF-8",
    );
    expect(first.file.action).toBe("upload");
    const bytes = workbenchPdf(),
      sha = createHash("sha256").update(bytes).digest("hex");
    for (const contentType of [
      "application/json; charset=gbk",
      "application/json; foo=bar",
    ]) {
      const response = await f.send(
        f.key,
        "pages/preview",
        { metadata: request().metadata },
        contentType,
      );
      expect(response.status).toBe(415);
      expect((await response.json()).code).toBe("content-type-unsupported");
    }
    for (const contentType of [
      "text/plain",
      "application/pdf; charset=utf-8",
      "application/octet-stream; foo=bar",
    ]) {
      const response = await fetch(
        `${f.server.origin}/api/v1/intake/batches/${first.batch_id}/files/${first.file.file_id}/bytes`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${f.key}`,
            "Content-Type": contentType,
            "X-Sciretriever-Protocol-Version": "1",
          },
          body: Buffer.from(bytes),
        },
      );
      expect(response.status).toBe(415);
      expect((await response.json()).code).toBe("content-type-unsupported");
    }
    const invalid = await fetch(
      `${f.server.origin}/api/v1/intake/batches/${first.batch_id}/files/${first.file.file_id}/bytes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.key}`,
          "Content-Type": "application/pdf",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: Buffer.from("not a PDF"),
      },
    );
    expect(invalid.status).toBe(422);
    const delivery = await fetch(
      `${f.server.origin}/api/v1/intake/batches/${first.batch_id}/files/${first.file.file_id}/bytes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.key}`,
          "Content-Type": "Application/Octet-Stream",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: Buffer.from(bytes),
      },
    );
    expect(delivery.status).toBe(200);
    const uploaded = (await delivery.json()).result.file;
    expect(uploaded.status).toBe("uploaded");
    expect(
      (
        await f.app.importSessions.upload(
          first.batch_id,
          first.file.file_id,
          chunks(bytes),
        )
      ).sha256,
    ).toBe(sha);
    const detail = await f.app.library.detail(first.literature_id),
      asset = detail.primary_pdf!.asset.asset_id;
    expect(detail.primary_pdf!.article_identity_status).toBe("unverified");
    expect(detail.primary_pdf!.literature_asset.provenance.source_name).toBe(
      "web-capture",
    );
    expect(detail.primary_pdf!.literature_asset.provenance).toMatchObject({
      source_kind: "user",
      source_record_id: null,
      input_sha256: sha,
    });
    const receipt = f.sql(
      "SELECT intent_json FROM execution_receipts WHERE json_extract(intent_json,'$.literature_id')='" +
        first.literature_id +
        "'",
    );
    expect(receipt).toHaveLength(1);
    expect(JSON.parse(String(receipt[0]!.intent_json)).source_url).toBe(
      "https://synthetic.invalid/download/paper.pdf",
    );
    const repeat = await f.call(f.key, "pages/save", request());
    expect(
      (
        await f.app.library.detail(first.literature_id)
      ).metadata_observations.filter(
        (o) => o.provenance.source_name === "web-capture",
      ),
    ).toHaveLength(1);
    expect(repeat.file.action).toBe("hash");
    // ADR 0080 / commit 9cdacfab: a differing PDF on an existing literature is
    // requested for upload so it becomes an attachment instead of a conflict,
    // while leaving the primary PDF untouched.
    const hashed = await f.call(
      f.key,
      `batches/${repeat.batch_id}/files/${repeat.file.file_id}/hash`,
      {
        sha256: "b".repeat(64),
      },
    );
    expect(hashed.file).toMatchObject({
      status: "pending",
      action: "upload",
    });
    const otherDelivery = await fetch(
      `${f.server.origin}/api/v1/intake/batches/${repeat.batch_id}/files/${repeat.file.file_id}/bytes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.key}`,
          "Content-Type": "application/pdf",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: Buffer.from(workbenchPdf("10.5555/capture-other")),
      },
    );
    expect(otherDelivery.status).toBe(200);
    expect((await otherDelivery.json()).result.file).toMatchObject({
      status: "attached",
      reason: null,
    });
    expect(
      (await f.app.library.detail(first.literature_id)).primary_pdf!.asset
        .asset_id,
    ).toBe(asset);
    const again = await f.call(f.key, "pages/save", request());
    expect(
      (
        await f.call(
          f.key,
          `batches/${again.batch_id}/files/${again.file.file_id}/hash`,
          {
            sha256: sha,
          },
        )
      ).file.status,
    ).toBe("existing");
    const fresh = await f.call(
      f.key,
      "pages/save",
      request("10.5555/cancelled"),
    );
    const controller = new AbortController();
    let reading!: () => void;
    const started = new Promise<void>((r) => {
      reading = r;
    });
    const stream = {
      async *[Symbol.asyncIterator]() {
        reading();
        await new Promise<void>(() => {});
        yield bytes;
      },
    };
    const pending = f.app.importSessions.upload(
      fresh.batch_id,
      fresh.file.file_id,
      stream,
      controller.signal,
    );
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "intake-upload-cancelled",
    });
    expect(
      (await f.app.library.detail(fresh.literature_id)).primary_pdf,
    ).toBeNull();
  } finally {
    await f.close();
  }
}, 30000);
it("keeps captured facts when metadata fails and serves the fixed extension artifact to Web key or authenticated Web", async () => {
  const f = await fixture(true);
  try {
    const req = request(undefined, false);
    const r = await f.call(f.key, "pages/save", req);
    expect(r.metadata).toEqual({ status: "pending", job_id: null, code: null });
    await vi.waitFor(
      async () =>
        expect((await f.call(f.key, "pages/save", req)).metadata.status).toBe(
          "failed",
        ),
      { timeout: 20000 },
    );
    expect(
      (await f.app.library.detail(r.literature_id)).literature.metadata.title,
    ).toBe("Captured page title");
    const url = f.server.origin + "/api/v1/intake/extension",
      keyHeader = { Authorization: `Bearer ${f.key}` };
    expect((await fetch(url, { headers: keyHeader })).status).toBe(503);
    await writeFile(
      join(f.home, "browser-extension.zip"),
      Buffer.from([80, 75, 3, 4]),
    );
    const response = await fetch(url, { headers: keyHeader });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    const login = await workbenchLogin(f.server.origin),
      root = await fetch(f.server.origin, { headers: { Cookie: login } }),
      cookie =
        login +
        "; " +
        root.headers
          .getSetCookie()
          .map((v) => v.split(";")[0])
          .join("; ");
    const grant = await (
      await fetch(f.server.origin + "/api/clients", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: f.server.origin,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: "{}",
      })
    ).json();
    expect(
      (
        await fetch(url + "?client_id=" + grant.client_id, {
          headers: { Cookie: cookie, Origin: f.server.origin },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(url + "?client_id=" + grant.client_id, {
          headers: { Cookie: cookie, Origin: "https://outside.invalid" },
        })
      ).status,
    ).toBe(403);
    expect((await fetch(url)).status).toBe(401);
    expect(
      (
        await fetch(url + "?client_id=" + grant.client_id, {
          headers: {
            Cookie: cookie,
            Authorization: "Bearer invalid",
            Origin: f.server.origin,
          },
        })
      ).status,
    ).toBe(400);
    await rm(join(f.home, "browser-extension.zip"));
    await symlink(
      join(f.home, "catalog.sqlite"),
      join(f.home, "browser-extension.zip"),
    );
    expect((await fetch(url, { headers: keyHeader })).status).toBe(503);
    await rm(join(f.home, "browser-extension.zip"));
    await writeFile(
      join(f.home, "browser-extension.zip"),
      Buffer.alloc(16 * 1024 * 1024 + 1),
    );
    expect((await fetch(url, { headers: keyHeader })).status).toBe(503);
  } finally {
    await f.close();
  }
}, 30000);

it("saves a title-only page into the shared open batch and rejects an empty item", async () => {
  const f = await fixture();
  try {
    const empty = await f.send(f.key, "pages/save", {
      request_id: randomUUID(),
      metadata: {},
    });
    expect(empty.status).toBe(400);
    expect((await empty.json()).code).toBe("intake-item-empty");
    const preview = await f.call(f.key, "pages/preview", {
      metadata: { title: "A title without identifiers" },
    });
    expect(preview).toMatchObject({
      found: false,
      matched_by: null,
      literature_id: null,
      library_title: null,
      metadata: { title: "A title without identifiers", identifiers: [] },
      has_pdf: false,
      pdf_url: null,
    });
    expect(preview.possible_duplicates).toEqual([]);
    expect(preview).not.toHaveProperty("sha256");
    expect(f.sql("SELECT * FROM intake_batches")).toEqual([]);
    const input = {
      request_id: randomUUID(),
      metadata: { title: "A title without identifiers" },
    };
    const saved = await f.call(f.key, "pages/save", input);
    expect(saved).toMatchObject({
      item_id: expect.any(String),
      batch_id: expect.any(String),
      literature_id: expect.any(String),
      disposition: "created",
      matched_by: null,
      library_title: null,
    });
    expect(
      (await f.app.library.detail(saved.literature_id)).literature.metadata,
    ).toMatchObject({ title: "A title without identifiers", identifiers: [] });
    const settled = {
      ...saved,
      metadata: {
        status: "partial",
        job_id: null,
        code: "intake-needs-metadata",
      },
    };
    await vi.waitFor(
      async () =>
        expect(await f.call(f.key, "pages/save", input)).toEqual(settled),
      { timeout: 20000 },
    );
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(1);
    expect(
      f.sql("SELECT result_json FROM intake_page_requests")[0]!.result_json,
    ).not.toBeNull();
    expect(
      f.sql(
        "SELECT name FROM sqlite_master WHERE name IN ('capture_items','capture_daily_batches')",
      ),
    ).toEqual([]);
    for (const path of [
      "/api/v1/capture/save",
      "/api/v1/import/sessions",
      "/api/v1/device-connections/instructions",
      "/api/v1/device-connections/skill",
    ]) {
      const response = await fetch(f.server.origin + path, {
        method:
          path.endsWith("instructions") || path.endsWith("skill")
            ? "GET"
            : "POST",
        headers: { Authorization: `Bearer ${f.key}` },
      });
      expect(response.status).toBe(403);
    }
  } finally {
    await f.close();
  }
}, 30000);

it("creates a new literature for suspected duplicates in page capture with possible_duplicates, leaves existing papers untouched, surfaces on detail and duplicates list, and rejects duplicate_decision", async () => {
  const f = await fixture();
  try {
    // Reject removed duplicate_decision field on /pages/save.
    const rejected = await f.send(f.key, "pages/save", {
      request_id: randomUUID(),
      metadata: { title: "Rejected decision payload" },
      duplicate_decision: { kind: "new" },
    });
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).code).toBe("intake-input-invalid");

    // Seed two equally similar candidate papers (collected = false) without identifiers
    // to verify both candidate collection and smallest-literature_id tie-breaking.
    const baseTitle = "Solid electrolytes: a comprehensive review";
    const topicBatch = await startIntake(
      f.app.database,
      "topic",
      "Topic candidates",
      {},
      "cli",
    );
    const makeCandidate = async (year: number) => {
      const obs = parseMetadataObservation({
        observation_id: randomUUID(),
        provenance: {
          provenance_id: randomUUID(),
          source_kind: "metadata-provider",
          source_name: "crossref",
          source_record_id: `cand-${year}`,
          observed_at: "2026-11-01T00:00:00Z",
          input_sha256: "b".repeat(64),
          parameters_sha256: null,
        },
        metadata: {
          ...EMPTY_METADATA,
          title: baseTitle,
          publication_year: year,
          authors: [
            {
              kind: "person",
              display_name: "Jane Doe",
              given_name: "Jane",
              family_name: "Doe",
              orcid: null,
              affiliations: [],
            },
          ],
        },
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
      const res = await f.app.identity.observe(obs, {
        intake_batch_id: topicBatch,
      });
      if (res.disposition !== "accepted") throw new Error("expected accepted");
      return res.literature_id;
    };
    const candA = await makeCandidate(2020);
    const candB = await makeCandidate(2021);
    await finishIntake(f.app.database, topicBatch, "completed");
    const expectedWinner = candA < candB ? candA : candB;
    expect((await f.app.library.detail(expectedWinner)).collected).toBe(false);

    const parentFolder = (await f.app.folders.manage({
      operation: "create",
      request: { name: "Similarity parent", parent_id: null, position: null },
    })) as { folder_id: string };
    const targetFolder = (await f.app.folders.manage({
      operation: "create",
      request: {
        name: "Similarity target",
        parent_id: parentFolder.folder_id,
        position: null,
      },
    })) as { folder_id: string };
    const missingFolder = "00000000-0000-4000-8000-000000000099";

    const similarMetadata = {
      title: baseTitle + "s",
      authors: [
        {
          kind: "person",
          display_name: "Jane Doe",
          given_name: "Jane",
          family_name: "Doe",
          orcid: null,
          affiliations: [],
        },
      ],
    };

    const preview = await f.call(f.key, "pages/preview", {
      metadata: similarMetadata,
    });
    // Under 2-D4 (revoking ADR 0079 §3): similarity-only match does NOT treat
    // the page as already in the library; it reports possible_duplicates so a
    // save creates a new literature and links suspected duplicates.
    expect(preview).toMatchObject({
      found: false,
      collected: false,
      folder_ids: [],
      matched_by: null,
      literature_id: null,
      library_title: null,
      has_pdf: false,
    });
    expect(preview.possible_duplicates).toHaveLength(2);
    expect(preview.possible_duplicates[0]).toMatchObject({
      literature_id: expectedWinner,
      title: baseTitle,
    });
    // Not found and not similar has empty possible_duplicates.
    expect(
      await f.call(f.key, "pages/preview", {
        metadata: { title: "An unrelated synthetic page about catalysts" },
      }),
    ).toMatchObject({
      found: false,
      collected: false,
      folder_ids: [],
      possible_duplicates: [],
    });

    const saved = await f.call(f.key, "pages/save", {
      request_id: randomUUID(),
      metadata: similarMetadata,
      folder_ids: [targetFolder.folder_id, missingFolder],
      file: { file_name: "supplement.pdf" },
    });
    expect(saved.literature_id).not.toBe(expectedWinner);
    expect(saved.literature_id).not.toBe(candA);
    expect(saved.literature_id).not.toBe(candB);
    expect(saved).toMatchObject({
      disposition: "created",
      matched_by: null,
      library_title: null,
      missing_folder_ids: [missingFolder],
      file: { action: "upload", status: "pending" },
    });
    expect(saved.possible_duplicates).toHaveLength(2);
    expect(saved.possible_duplicates[0]).toMatchObject({
      literature_id: expectedWinner,
      title: baseTitle,
    });

    // Upload attaches the PDF as the primary PDF on the NEW literature, leaving candidates untouched.
    const bytes = workbenchPdf();
    const delivery = await fetch(
      `${f.server.origin}/api/v1/intake/batches/${saved.batch_id}/files/${saved.file.file_id}/bytes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.key}`,
          "Content-Type": "application/pdf",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: Buffer.from(bytes),
      },
    );
    expect(delivery.status).toBe(200);
    expect((await delivery.json()).result.file.status).toBe("uploaded");

    // Existing candidate stays uncollected, with no web-capture observation, no PDF, and no folder.
    const existingDetail = await f.app.library.detail(expectedWinner);
    expect(existingDetail.collected).toBe(false);
    expect(existingDetail.primary_pdf).toBeNull();
    expect(
      existingDetail.metadata_observations.some(
        (o) => o.provenance.source_name === "web-capture",
      ),
    ).toBe(false);
    expect(
      existingDetail.possible_duplicates?.map((d) => d.literature_id),
    ).toContain(saved.literature_id);

    // Newly created paper owns the web-capture observation, primary PDF, folder, and possible_duplicates.
    const createdDetail = await f.app.library.detail(saved.literature_id);
    expect(createdDetail.collected).toBe(true);
    expect(createdDetail.primary_pdf).not.toBeNull();
    expect(
      createdDetail.metadata_observations.some(
        (o) => o.provenance.source_name === "web-capture",
      ),
    ).toBe(true);
    expect(
      createdDetail.possible_duplicates?.map((d) => d.literature_id),
    ).toEqual([expectedWinner, candA === expectedWinner ? candB : candA]);
    expect(
      f.sql(
        `SELECT folder_id, literature_id FROM folder_members WHERE literature_id='${saved.literature_id}'`,
      ),
    ).toEqual([
      { folder_id: targetFolder.folder_id, literature_id: saved.literature_id },
    ]);
    expect(
      f.sql(
        `SELECT folder_id, literature_id FROM folder_members WHERE literature_id='${expectedWinner}'`,
      ),
    ).toEqual([]);
    expect(f.sql("SELECT * FROM literatures")).toHaveLength(3);

    // Suspected duplicate relation is immediately queryable in duplicates_query (before any full scan) and mergeable.
    const dupList = await f.app.duplicates.query({});
    const dupPair = dupList.items.find(
      (pair) =>
        pair.literatures.some((s) => s.literature_id === saved.literature_id) &&
        pair.literatures.some((s) => s.literature_id === expectedWinner),
    );
    expect(dupPair).toBeDefined();
    await f.app.duplicates.merge({
      pair_id: dupPair!.pair_id,
      keep: expectedWinner,
    });
    expect(
      (await f.app.library.detail(expectedWinner)).possible_duplicates?.some(
        (d) => d.literature_id === saved.literature_id,
      ),
    ).toBe(false);
    expect(
      (await f.app.duplicates.query({})).items.some(
        (pair) => pair.pair_id === dupPair!.pair_id,
      ),
    ).toBe(false);
  } finally {
    await f.close();
  }
}, 30000);

it("completes identified captures in the background, replays the final status, deduplicates pending work, and waits/cancels on close()", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-bg-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: { lookup_ports: [] },
  });
  let finishFirst!: (
    v: Awaited<ReturnType<CaptureService["save"]>>["metadata"],
  ) => void;
  let startedFirst!: () => void;
  let startedSecond!: () => void;
  let secondAborted = false;
  let finishSecond!: () => void;
  const firstStarted = new Promise<void>((r) => {
    startedFirst = r;
  });
  const secondStarted = new Promise<void>((r) => {
    startedSecond = r;
  });
  const calls: string[] = [];
  const capture = new CaptureService(
    app.database,
    app.writes,
    app.identity,
    app.folders,
    async (literatureId, captureId, signal) => {
      calls.push(`${literatureId}:${captureId}`);
      if (calls.length === 1) {
        startedFirst();
        return await new Promise((resolve) => {
          finishFirst = resolve;
        });
      }
      startedSecond();
      return await new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            secondAborted = true;
            setTimeout(() => {
              finishSecond?.();
              resolve({ status: "failed", job_id: null, code: "cancelled" });
            }, 30);
          },
          { once: true },
        );
      });
    },
    {},
    app.importSessions,
  );
  try {
    const req1 = syntheticCaptureRequest(request("10.5555/bg-1", false));
    const initial = await capture.save(req1);
    expect(initial.metadata).toEqual({
      status: "pending",
      job_id: null,
      code: null,
    });
    await firstStarted;
    // Replay while still pending returns pending and does NOT launch a second completion.
    expect((await capture.save(req1)).metadata.status).toBe("pending");
    expect(calls).toHaveLength(1);
    finishFirst({ status: "completed", job_id: "job-bg-1", code: null });
    await vi.waitFor(async () =>
      expect((await capture.save(req1)).metadata).toEqual({
        status: "completed",
        job_id: "job-bg-1",
        code: null,
      }),
    );
    expect(calls).toHaveLength(1);

    // Second capture stays in flight while close() is called: close() aborts signal and waits for settle.
    const req2 = syntheticCaptureRequest(request("10.5555/bg-2", false));
    expect((await capture.save(req2)).metadata.status).toBe("pending");
    await secondStarted;
    let settled = false;
    finishSecond = () => {
      settled = true;
    };
    await capture.close();
    expect(secondAborted).toBe(true);
    expect(settled).toBe(true);
  } finally {
    await capture.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("records non-PDF page pdf_url as an AssetHint visible to DirectPdfSource, and omits it for PDF pages", async () => {
  const f = await fixture();
  try {
    const pdfHintUrl = "https://journal.test/papers/hinted-article.pdf";
    const saved = await f.app.capture.save({
      request_id: randomUUID(),
      page: {
        url: "https://journal.test/articles/hinted",
        title: "Hinted Article",
        meta: [
          {
            attribute: "name",
            key: "citation_title",
            content: "Hinted Article",
          },
          {
            attribute: "name",
            key: "citation_doi",
            content: "10.5555/hinted",
          },
          {
            attribute: "name",
            key: "citation_pdf_url",
            content: pdfHintUrl,
          },
        ],
        json_ld: [],
        is_pdf: false,
      },
    });
    const detail = await f.app.library.detail(saved.literature_id!);
    const captureObs = detail.metadata_observations.find(
      (o) => o.provenance.source_name === "web-capture",
    );
    expect(captureObs?.asset_hints).toEqual([
      {
        url: pdfHintUrl,
        kind: "direct-file",
        media_type: "application/pdf",
        asset_role: "primary-pdf",
        version_role: null,
        access_status: null,
        license: null,
      },
    ]);
    // Offline check: direct PDF route sees the hint via the same request shape pdf-acquisition.ts uses.
    const candidates = await new DirectPdfSource().discover({
      identifiers: detail.literature.metadata.identifiers,
      observations: detail.metadata_observations,
      asset_hints: detail.metadata_observations.flatMap((o) => o.asset_hints),
      target_version: detail.literature.version_role,
    });
    expect(candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          locator: pdfHintUrl,
          requester: "web-capture",
        }),
      ]),
    );

    // Current page IS a PDF: no AssetHint is recorded on its observation.
    const bytes = workbenchPdf("10.5555/direct-pdf-page");
    const pdfReq = {
      request_id: randomUUID(),
      page: {
        url: "https://repository.test/files/10.5555/direct-pdf-page.pdf",
        title: null,
        meta: [],
        json_ld: [],
        is_pdf: true,
      },
      file: {
        file_name: "direct-pdf-page.pdf",
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        source_url: "https://repository.test/files/10.5555/direct-pdf-page.pdf",
      },
    };
    const pendingPdf = await f.app.capture.save(pdfReq);
    const upload = await fetch(
      `${f.server.origin}/api/v1/intake/batches/${pendingPdf.batch_id}/files/${pendingPdf.file!.file_id}/bytes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.key}`,
          "Content-Type": "application/pdf",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: Buffer.from(bytes),
      },
    );
    expect(upload.status).toBe(200);
    const finalPdf = await f.app.capture.save(pdfReq);
    const pdfDetail = await f.app.library.detail(finalPdf.literature_id!);
    const pdfObs = pdfDetail.metadata_observations.find(
      (o) => o.provenance.source_name === "web-capture",
    );
    expect(pdfObs?.asset_hints).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);

it("attributes portal-forwarded capture metadata jobs to the Agent key actor while keeping batch initiated_by as web-key", async () => {
  const f = await fixture();
  const socketPath = join(f.home, "portal-capture.sock");
  const portalServer = await startWorkbenchHttp({
    session: new ProductionWorkbenchSession(null, undefined),
    assets: new Map([["/", { contentType: "text/html", body: "fixture" }]]),
    portal: {
      socketPath,
      accountId: "acct-42",
      role: "member",
      externalHost: "127.0.0.1",
      externalPort: 4174,
    },
    machine: { routes: machineBusinessRoutes(f.app) },
  });
  const portalActor = "account:acct-42/agent:浏览器扩展 · Chrome";
  const postUnix = (body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>(
      (resolveReq, rejectReq) => {
        const payload = JSON.stringify({
          protocol_version: 1,
          request: syntheticCaptureRequest(body),
        });
        const req = httpRequest(
          {
            socketPath,
            path: "/api/v1/intake/pages/save",
            method: "POST",
            headers: {
              Host: "127.0.0.1:4174",
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(payload)),
              "X-Sciretriever-Protocol-Version": "1",
              "x-sciretriever-bearer": "1",
              "x-sciretriever-key-tier": "organize-intake",
              "x-sciretriever-account": "acct-42",
              "x-sciretriever-role": "member",
              "x-sciretriever-actor": encodePortalHeaderValue(portalActor),
            },
          },
          (res) => {
            const out: Buffer[] = [];
            res.on("data", (c) => out.push(Buffer.from(c)));
            res.on("end", () =>
              resolveReq({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(out).toString("utf8")),
              }),
            );
          },
        );
        req.on("error", rejectReq);
        req.end(payload);
      },
    );
  try {
    const reqBody = request("10.5555/portal-actor", false);
    const saved = await postUnix(reqBody);
    expect(saved.status).toBe(200);
    const first = saved.body.result as {
      batch_id: string;
      metadata: { status: string; job_id: string | null };
    };
    expect(first.metadata.status).toBe("pending");
    let jobId = "";
    await vi.waitFor(
      async () => {
        const replay = await postUnix(reqBody);
        const r = replay.body.result as {
          metadata: { status: string; job_id: string | null };
        };
        expect(r.metadata.status).toBe("completed");
        jobId = r.metadata.job_id!;
      },
      { timeout: 20000 },
    );
    expect(
      f.sql(`SELECT actor FROM job_origins WHERE job_id='${jobId}'`),
    ).toEqual([{ actor: portalActor }]);
    expect(
      await f.app.library.intakeBatches({
        operation: "get",
        request: { batch_id: first.batch_id },
      }),
    ).toMatchObject({ initiated_by: "web-key" });
  } finally {
    await portalServer.close();
    await f.close();
  }
}, 30000);

it("waits for an item's in-flight background completion before accepting its PDF upload, including when completion fails", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-capture-wait-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    metadata: { lookup_ports: [] },
  });
  let startedOk!: () => void;
  let releaseOk!: () => void;
  let startedFail!: () => void;
  let releaseFail!: () => void;
  const okStarted = new Promise<void>((r) => {
    startedOk = r;
  });
  const okGate = new Promise<void>((r) => {
    releaseOk = r;
  });
  const failStarted = new Promise<void>((r) => {
    startedFail = r;
  });
  const failGate = new Promise<void>((r) => {
    releaseFail = r;
  });
  let completionWroteMetadata = false;
  let runIndex = 0;
  const capture = new CaptureService(
    app.database,
    app.writes,
    app.identity,
    app.folders,
    async (literatureId) => {
      runIndex++;
      if (runIndex === 1) {
        startedOk();
        await okGate;
        // Advance metadata_revision while the PDF upload is already waiting.
        const current = await app.metadataFields.read(literatureId);
        await app.metadataFields.edit({
          literature_id: literatureId,
          expected_revision: current.metadata_revision,
          set: [{ field: "abstract", value: "Completed before PDF accept" }],
          unlock: [],
        });
        completionWroteMetadata = true;
        return { status: "completed", job_id: "job-wait-1", code: null };
      }
      startedFail();
      await failGate;
      throw new Error("Synthetic completion failure");
    },
    {},
    app.importSessions,
  );
  try {
    // 1) Successful completion writes metadata while upload is waiting -> upload waits, then succeeds as uploaded.
    const saved1 = await capture.save(
      syntheticCaptureRequest(request("10.5555/wait-ok", true)),
    );
    await okStarted;
    let upload1Done = false;
    const upload1Promise = app.importSessions
      .upload(saved1.batch_id, saved1.file!.file_id, chunks(workbenchPdf()))
      .then((res) => {
        upload1Done = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 40));
    expect(upload1Done).toBe(false);
    expect(completionWroteMetadata).toBe(false);
    releaseOk();
    const uploaded1 = await upload1Promise;
    expect(completionWroteMetadata).toBe(true);
    expect(uploaded1.status).toBe("uploaded");
    expect(
      (await app.library.detail(saved1.literature_id!)).literature.metadata
        .abstract,
    ).toBe("Completed before PDF accept");

    // 2) Failed completion -> upload still waits until failure settles, then succeeds as uploaded.
    const saved2 = await capture.save(
      syntheticCaptureRequest(request("10.5555/wait-fail", true)),
    );
    await failStarted;
    let upload2Done = false;
    const upload2Promise = app.importSessions
      .upload(
        saved2.batch_id,
        saved2.file!.file_id,
        chunks(workbenchPdf("10.5555/wait-fail")),
      )
      .then((res) => {
        upload2Done = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 40));
    expect(upload2Done).toBe(false);
    releaseFail();
    const uploaded2 = await upload2Promise;
    expect(uploaded2.status).toBe("uploaded");
  } finally {
    await capture.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
