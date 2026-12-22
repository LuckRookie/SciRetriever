import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  SHARED_VIEW_LIMITS,
  type SharedShow,
  type SharedViewQueryResult,
  type SharedViewSettings,
} from "@sciretriever/contracts";
import {
  createApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { createMcpServer } from "../src/mcp/server.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  SHARED_VIEW_READ_WRITE_INTERVAL_MS,
  SharedViewService,
  createSharedShowValidator,
  webSharedViewPath,
} from "../src/workbench/shared-view.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";

const PASSWORD = "synthetic-shared-view-password";
const assets = new Map([
  ["/", { contentType: "text/html", body: "workspace" }],
  ["/auth", { contentType: "text/html", body: "login" }],
]);

const tempHomes: string[] = [];
async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-shared-view-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempHomes.length)
    await rm(tempHomes.pop()!, { recursive: true, force: true });
});

function httpCall(
  origin: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: import("node:http").IncomingHttpHeaders;
  text: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      origin + path,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

function cookiePair(
  res: Awaited<ReturnType<typeof httpCall>>,
  prefix: string,
): string {
  return (res.headers["set-cookie"] ?? [])
    .find((v) => v.startsWith(prefix))!
    .split(";")[0]!;
}

async function loginWebClient(origin: string, userAgent: string) {
  const login = await httpCall(origin, "/auth/login", {
    method: "POST",
    headers: {
      Origin: origin,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(login.status).toBe(200);
  const authCookie = cookiePair(login, "sr_auth_");
  const root = await httpCall(origin, "/", { headers: { Cookie: authCookie } });
  expect(root.status).toBe(200);
  const cookie = `${authCookie}; ${cookiePair(root, "sr_workbench_")}`;
  const attached = await httpCall(origin, "/api/clients", {
    method: "POST",
    headers: {
      Origin: origin,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: "{}",
  });
  expect(attached.status).toBe(201);
  const grant = JSON.parse(attached.text) as {
    client_id: string;
    csrf: string;
  };
  return {
    cookie,
    grant,
    get: (path: string) =>
      httpCall(origin, `${path}?client_id=${grant.client_id}`, {
        headers: { Cookie: cookie },
      }),
    post: (path: string, body: unknown) =>
      httpCall(origin, `${path}?client_id=${grant.client_id}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "X-Workbench-Csrf": grant.csrf,
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
  };
}

async function createHttpMcpSession(origin: string) {
  const init = await httpCall(origin, "/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PASSWORD}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "shared-view-test", version: "1" },
      },
    }),
  });
  expect(init.status).toBe(200);
  const sid = String(init.headers["mcp-session-id"]);
  await httpCall(origin, "/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PASSWORD}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": sid,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  });
  let rpcId = 2;
  const rpc = async (method: string, params: unknown = {}) => {
    const res = await httpCall(origin, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PASSWORD}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": sid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    expect(res.status).toBe(200);
    return JSON.parse(res.text) as {
      result?: {
        tools?: { name: string }[];
        isError?: boolean;
        structuredContent?: { protocol_version: number; result: unknown };
      };
      error?: unknown;
    };
  };
  return {
    listTools: async () =>
      ((await rpc("tools/list")).result?.tools ?? []).map((t) => t.name),
    callTool: async (name: string, args: Record<string, unknown> = {}) => {
      const reply = await rpc("tools/call", { name, arguments: args });
      return {
        isError: reply.result?.isError === true,
        result: reply.result?.structuredContent?.result,
      };
    },
    close: async () => {
      await httpCall(origin, "/mcp", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${PASSWORD}`,
          "Mcp-Session-Id": sid,
        },
      });
    },
  };
}

async function startSharedViewFixture(options: {
  home: string;
  app?: Application;
  now?: () => number;
}) {
  const ownsApp = !options.app;
  const app =
    options.app ??
    (await createApplication(options.home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    }));
  const sharedView = await SharedViewService.create({
    home: options.home,
    validator: createSharedShowValidator(app),
    ...(options.now ? { now: options.now } : {}),
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    assets,
    sharedView,
    access: { host: "127.0.0.1", password: PASSWORD, home: options.home },
    machine: {
      routes: machineBusinessRoutes(app, undefined, undefined, { sharedView }),
    },
  });
  return {
    app,
    sharedView,
    server,
    async close() {
      await server.close();
      await sharedView.close();
      await session.close();
      if (ownsApp) await app.close();
    },
  };
}

describe("Shared view (Web routes, settings file, HTTP MCP, and SharedShow)", () => {
  it("tracks open views, heartbeats, 3-min TTL, 16-view cap eviction, unique current, client_id stripping (preserving session), and server-filled browser", async () => {
    const home = await makeTempHome();
    let now = Date.UTC(2026, 11, 5, 6, 0, 0);
    const f = await startSharedViewFixture({ home, now: () => now });
    const mcp = await createHttpMcpSession(f.server.origin);
    try {
      const chrome = await loginWebClient(
        f.server.origin,
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      );
      const firefox = await loginWebClient(
        f.server.origin,
        "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
      );

      // Page cannot spoof browser or current; >64 KiB body rejected with 413
      const spoof = await chrome.post("/api/shared-view", {
        view_id: randomUUID(),
        view: { page: "lib", browser: "Spoofed" },
      });
      expect(spoof.status).toBe(400);
      const tooBig = await chrome.post(
        "/api/shared-view",
        JSON.stringify({
          view_id: randomUUID(),
          view: { page: "lib", address: `/?q=${"a".repeat(70 * 1024)}` },
        }),
      );
      expect(tooBig.status).toBe(413);

      // Send two views; client_id stripped on save while batch session param is kept; server fills browser
      const view1 = randomUUID();
      const view2 = randomUUID();
      expect(
        (
          await chrome.post("/api/shared-view", {
            view_id: view1,
            view: {
              interacted_at: new Date(now - 5000).toISOString(),
              page: "lib",
              address:
                "/?view=lib&session=batch-42&client_id=secret-tab-id&sort=intake-desc",
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await firefox.post("/api/shared-view", {
            view_id: view2,
            view: {
              interacted_at: new Date(now).toISOString(),
              page: "set",
              address: "/?view=set&setting=agents",
              settings: "agents",
            },
          })
        ).status,
      ).toBe(200);

      const firstRead = await mcp.callTool("shared_view_query", {});
      expect(firstRead.isError).toBe(false);
      const q1 = firstRead.result as SharedViewQueryResult;
      expect(q1.enabled).toBe(true);
      expect(q1.views).toHaveLength(2);
      expect(q1.views[0]).toMatchObject({
        view_id: view2,
        browser: "Firefox · Linux",
        current: true,
        page: "set",
        settings: "agents",
      });
      expect(q1.views[1]).toMatchObject({
        view_id: view1,
        browser: "Chrome · macOS",
        current: false,
        address: "/?view=lib&session=batch-42&sort=intake-desc",
      });
      const initialUpdatedAt = q1.views[1]!.updated_at;

      // Heartbeat after 2 minutes keeps view1 alive without changing updated_at; view2 expires after 3 minutes
      now += 2 * 60 * 1000;
      await chrome.post("/api/shared-view", {
        view_id: view1,
        view: {
          interacted_at: new Date(
            Date.UTC(2026, 11, 5, 6, 0, 0) - 5000,
          ).toISOString(),
          page: "lib",
          address: "/?view=lib&session=batch-42&sort=intake-desc",
        },
      });
      now += 61 * 1000; // total 3m01s since view2's last heartbeat, 1m01s since view1's heartbeat
      const q2 = (await mcp.callTool("shared_view_query", {}))
        .result as SharedViewQueryResult;
      expect(q2.views).toHaveLength(1);
      expect(q2.views[0]!.view_id).toBe(view1);
      expect(q2.views[0]!.current).toBe(true);
      expect(q2.views[0]!.updated_at).toBe(initialUpdatedAt);

      // Fill up to 16 views and insert 17th -> evicts oldest interacted_at (view1)
      const ids: string[] = [view1];
      for (let i = 1; i <= SHARED_VIEW_LIMITS.views; i++) {
        const id = randomUUID();
        ids.push(id);
        await chrome.post("/api/shared-view", {
          view_id: id,
          view: {
            interacted_at: new Date(now + i * 1000).toISOString(),
            page: "lib",
            address: "/?view=lib",
          },
        });
      }
      const q3 = (await mcp.callTool("shared_view_query", {}))
        .result as SharedViewQueryResult;
      expect(q3.views).toHaveLength(SHARED_VIEW_LIMITS.views);
      expect(q3.views.some((v) => v.view_id === view1)).toBe(false);
      expect(q3.views.filter((v) => v.current)).toHaveLength(1);
      expect(q3.views[0]!.view_id).toBe(ids[ids.length - 1]);

      // Closing a view removes it immediately
      const closeRes = await chrome.post("/api/shared-view/close", {
        view_id: ids[ids.length - 1],
      });
      expect(closeRes.status).toBe(200);
      const q4 = (await mcp.callTool("shared_view_query", {}))
        .result as SharedViewQueryResult;
      expect(q4.views).toHaveLength(SHARED_VIEW_LIMITS.views - 1);
      expect(q4.views.some((v) => v.view_id === ids[ids.length - 1])).toBe(
        false,
      );
    } finally {
      await mcp.close();
      await f.close();
    }
  });

  it("persists settings with 0600, throttles last_read_at writes to 1 min, clears views when disabled, tolerates corrupt file, enforces Bearer 403, and hides tools on stdio MCP", async () => {
    const home = await makeTempHome();
    const settingsFile = webSharedViewPath(home);
    // Pre-populate corrupt web-shared-view.json -> startup succeeds and defaults to enabled
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    await writeFile(settingsFile, "{corrupt json", { mode: 0o600 });

    let now = Date.UTC(2026, 11, 5, 7, 0, 0);
    const f = await startSharedViewFixture({ home, now: () => now });
    const mcp = await createHttpMcpSession(f.server.origin);
    try {
      // HTTP MCP lists look and show; the tools they replace answer by name
      const httpTools = await mcp.listTools();
      expect(httpTools).toContain("look");
      expect(httpTools).toContain("show");
      expect(httpTools).not.toContain("shared_view_query");
      expect(httpTools).not.toContain("shared_view_show");

      // stdio MCP does NOT expose shared_view_query or shared_view_show
      const stdioHost = createMcpServer({ home, maintenance: true });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const stdioClient = new Client({ name: "stdio-test", version: "1" });
      await stdioHost.connect(sT);
      await stdioClient.connect(cT);
      try {
        const stdioTools = (await stdioClient.listTools()).tools.map(
          (t) => t.name,
        );
        expect(stdioTools).not.toContain("look");
        expect(stdioTools).not.toContain("show");
        expect(stdioTools).not.toContain("shared_view_query");
        expect(stdioTools).not.toContain("shared_view_show");
      } finally {
        await stdioClient.close();
        await stdioHost.close();
      }

      // Bearer Web key MUST get 403 bearer-not-allowed on ALL Web shared-view routes
      for (const [method, path, body] of [
        ["GET", "/api/shared-view/settings", undefined],
        ["GET", "/api/shared-view/shows", undefined],
        [
          "POST",
          "/api/shared-view",
          JSON.stringify({ view_id: randomUUID(), view: {} }),
        ],
        [
          "POST",
          "/api/shared-view/close",
          JSON.stringify({ view_id: randomUUID() }),
        ],
        [
          "POST",
          "/api/shared-view/settings",
          JSON.stringify({ enabled: false }),
        ],
        [
          "POST",
          "/api/shared-view/shows/resolve",
          JSON.stringify({ show_id: randomUUID(), action: "opened" }),
        ],
      ] as const) {
        const res = await httpCall(f.server.origin, path, {
          method,
          headers: {
            Authorization: `Bearer ${PASSWORD}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body } : {}),
        });
        expect(res.status).toBe(403);
        expect(JSON.parse(res.text)).toMatchObject({
          code: "bearer-not-allowed",
        });
      }

      const web = await loginWebClient(
        f.server.origin,
        "Mozilla/5.0 Chrome/131.0",
      );
      // Missing CSRF on POST -> 403 csrf-required
      const noCsrf = await httpCall(
        f.server.origin,
        `/api/shared-view/settings?client_id=${web.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: f.server.origin,
            "Content-Type": "application/json",
            Cookie: web.cookie,
          },
          body: JSON.stringify({ enabled: false }),
        },
      );
      expect(noCsrf.status).toBe(403);
      expect(JSON.parse(noCsrf.text)).toEqual({ code: "csrf-required" });

      // Default after corrupt file is enabled=true, last_read_at=null
      const initSettings = JSON.parse(
        (await web.get("/api/shared-view/settings")).text,
      ) as SharedViewSettings;
      expect(initSettings).toEqual({
        enabled: true,
        last_read_at: null,
        last_read_by: null,
      });

      // Push a view, read via MCP -> records last_read_at & writes 0600 file
      const viewId = randomUUID();
      await web.post("/api/shared-view", {
        view_id: viewId,
        view: { page: "lib" },
      });
      await mcp.callTool("shared_view_query", {});
      expect((await stat(settingsFile)).mode & 0o777).toBe(0o600);
      const disk1 = JSON.parse(await readFile(settingsFile, "utf8")) as {
        enabled: boolean;
        last_read_at: string;
        last_read_by: string;
      };
      expect(disk1).toMatchObject({
        enabled: true,
        last_read_at: new Date(now).toISOString(),
        last_read_by: "mcp:web-key",
      });

      // Second read 20s later: in-memory settings updates immediately, disk file NOT rewritten yet
      now += 20_000;
      await mcp.callTool("shared_view_query", {});
      const memSettings = JSON.parse(
        (await web.get("/api/shared-view/settings")).text,
      ) as SharedViewSettings;
      expect(memSettings.last_read_at).toBe(new Date(now).toISOString());
      const diskStill = JSON.parse(await readFile(settingsFile, "utf8")) as {
        last_read_at: string;
      };
      expect(diskStill.last_read_at).toBe(disk1.last_read_at);

      // Third read after >= 60s: disk file updates!
      now += SHARED_VIEW_READ_WRITE_INTERVAL_MS;
      await mcp.callTool("shared_view_query", {});
      const disk2 = JSON.parse(await readFile(settingsFile, "utf8")) as {
        last_read_at: string;
      };
      expect(disk2.last_read_at).toBe(new Date(now).toISOString());

      // Turn off shared view -> immediately clears views, persists enabled=false, POST /api/shared-view returns {enabled:false}
      const offRes = await web.post("/api/shared-view/settings", {
        enabled: false,
      });
      expect(offRes.status).toBe(200);
      expect(JSON.parse(offRes.text)).toMatchObject({ enabled: false });
      const postWhileOff = await web.post("/api/shared-view", {
        view_id: viewId,
        view: { page: "lib" },
      });
      expect(postWhileOff.status).toBe(200);
      expect(JSON.parse(postWhileOff.text)).toEqual({ enabled: false });
      const afterOff = (await mcp.callTool("shared_view_query", {}))
        .result as SharedViewQueryResult;
      expect(afterOff.enabled).toBe(false);
      expect(afterOff.views).toEqual([]);
      expect(
        (
          JSON.parse(await readFile(settingsFile, "utf8")) as {
            enabled: boolean;
          }
        ).enabled,
      ).toBe(false);
    } finally {
      await mcp.close();
      await f.close();
    }
  });

  it("validates all SharedShow targets, rejects missing targets/bad anchors/bad addresses, enforces 10-item cap and 24h expiry, and resolves idempotently across pages", async () => {
    const cf = await coreProcessingFixture({ offline: true });
    let now = Date.UTC(2026, 11, 5, 8, 0, 0);
    const f = await startSharedViewFixture({
      home: cf.home,
      app: cf.app,
      now: () => now,
    });
    const mcp = await createHttpMcpSession(f.server.origin);
    try {
      // Seed real parsed document version on FIXTURE_LITERATURE + mark, folder, saved filter, and intake batch.
      const litId = FIXTURE_LITERATURE.literature_id;
      const pdfSha = cf.asset.sha256;
      const parsed = await cf.app.documentProcessing.parseDocuments({
        ...cf.rawParseRequest,
        profiles: ["vlm-engine"],
      });
      if (parsed.draft.status !== "formed")
        throw new Error("Synthetic draft missing");
      const docVersionId = parsed.draft.document_version_id;
      const segments = await cf.app.documentRead.segments({
        document_version_id: docVersionId,
        section_id: null,
        limit: 100,
        cursor: null,
      });
      const textSegment = segments.segments.find((s) => s.kind === "text")!;
      const mark = await cf.app.marks.manage({
        operation: "create",
        request: {
          literature_id: litId,
          kind: "highlight",
          color: "yellow",
          note: "important",
          quote: "test quote",
          pdf: { sha256: pdfSha, page: 1, rects: [[10, 10, 50, 10]] },
          document: {
            document_version_id: docVersionId,
            start_utf8: textSegment.start_utf8,
            end_utf8: textSegment.end_utf8,
          },
        },
      });
      const folder = (await cf.app.folders.manage({
        operation: "create",
        request: { name: "Show Folder", parent_id: null, position: null },
      })) as { folder_id: string };
      const filter = (await cf.app.filters.manage({
        operation: "create",
        request: {
          name: "Show Filter",
          query: { text: "Synthetic" },
          sort: "intake-desc",
        },
      })) as { filter_id: string };
      const batch = await cf.app.importSessions.create(
        { format: "file", source: null, scope: "Show Batch" },
        { kind: "web-key" },
      );

      // Register one open web page so open_pages=1
      const pageA = await loginWebClient(
        f.server.origin,
        "Mozilla/5.0 Chrome/131.0",
      );
      const pageB = await loginWebClient(
        f.server.origin,
        "Mozilla/5.0 Firefox/132.0",
      );
      await pageA.post("/api/shared-view", {
        view_id: randomUUID(),
        view: { page: "lib" },
      });

      // Missing targets & invalid anchors & invalid addresses
      const missingCases: [unknown, string][] = [
        [
          { kind: "literature", literature_id: randomUUID() },
          "literature-not-found",
        ],
        [
          {
            kind: "literature",
            literature_id: litId,
            location: { mark_id: randomUUID() },
          },
          "mark-not-found",
        ],
        [
          {
            kind: "literature",
            literature_id: litId,
            location: {
              pdf: { sha256: "f".repeat(64), page: 1, rects: [[1, 1, 10, 10]] },
            },
          },
          "mark-anchor-invalid",
        ],
        [
          {
            kind: "literature",
            literature_id: litId,
            location: {
              document: {
                document_version_id: docVersionId,
                start_utf8: 0,
                end_utf8: 10_000_000,
              },
            },
          },
          "mark-anchor-invalid",
        ],
        [{ kind: "scope", folder_id: randomUUID() }, "folder-not-found"],
        [{ kind: "scope", batch_id: randomUUID() }, "batch-not-found"],
        [{ kind: "scope", filter_id: randomUUID() }, "filter-not-found"],
        [
          { kind: "address", address: "https://other.host/?view=lib" },
          "shared-view-address-invalid",
        ],
        [
          { kind: "address", address: "/?view=lib&client_id=abc" },
          "shared-view-address-invalid",
        ],
        [
          { kind: "address", address: "/?view=lib&token=xyz" },
          "shared-view-address-invalid",
        ],
      ];
      for (const [target, expectedCode] of missingCases) {
        const err = await mcp.callTool("shared_view_show", {
          target,
          note: "Check this",
        });
        expect(err.isError).toBe(true);
        expect((err.result as { failure: { code: string } }).failure.code).toBe(
          expectedCode,
        );
      }

      // Valid shows for all target variants: literature (mark, pdf, doc), scope (folder, batch, filter, query), address
      const validTargets = [
        {
          kind: "literature",
          literature_id: litId,
          location: { mark_id: mark.mark_id },
        },
        {
          kind: "literature",
          literature_id: litId,
          location: {
            pdf: { sha256: pdfSha, page: 1, rects: [[10, 10, 50, 10]] },
          },
        },
        {
          kind: "literature",
          literature_id: litId,
          location: {
            document: {
              document_version_id: docVersionId,
              start_utf8: textSegment.start_utf8,
              end_utf8: textSegment.end_utf8,
            },
          },
        },
        { kind: "scope", folder_id: folder.folder_id },
        { kind: "scope", batch_id: batch.batch_id },
        { kind: "scope", filter_id: filter.filter_id },
        { kind: "scope", query: { text: "Synthetic" } },
        {
          kind: "address",
          address: `/?view=lib&session=${batch.batch_id}&sort=intake-desc`,
        },
      ];
      const createdIds: string[] = [];
      for (let i = 0; i < validTargets.length; i++) {
        const res = await mcp.callTool("shared_view_show", {
          target: validTargets[i],
          note: `Valid show #${i + 1}`,
        });
        expect(res.isError).toBe(false);
        const body = res.result as { show_id: string; open_pages: number };
        expect(body.open_pages).toBe(1);
        createdIds.push(body.show_id);
      }

      // Add 4 more to exceed cap of 10 -> only most recent 10 remain
      for (let i = 0; i < 4; i++) {
        const res = await mcp.callTool("shared_view_show", {
          target: { kind: "address", address: "/?view=task" },
          note: `Extra #${i + 1}`,
        });
        expect(res.isError).toBe(false);
        createdIds.push((res.result as { show_id: string }).show_id);
      }
      const listA = JSON.parse(
        (await pageA.get("/api/shared-view/shows")).text,
      ) as {
        shows: SharedShow[];
      };
      expect(listA.shows).toHaveLength(SHARED_VIEW_LIMITS.shows);
      expect(listA.shows.some((s) => s.show_id === createdIds[0])).toBe(false);
      expect(listA.shows.some((s) => s.show_id === createdIds[1])).toBe(false);

      // Resolve on pageA is idempotent and immediately reflected on pageB
      const newestId = createdIds[createdIds.length - 1]!;
      const r1 = await pageA.post("/api/shared-view/shows/resolve", {
        show_id: newestId,
        action: "opened",
      });
      expect(r1.status).toBe(200);
      expect(JSON.parse(r1.text).show.status).toBe("opened");
      // Second resolve with different action stays "opened" (idempotent)
      const r2 = await pageB.post("/api/shared-view/shows/resolve", {
        show_id: newestId,
        action: "dismissed",
      });
      expect(r2.status).toBe(200);
      expect(JSON.parse(r2.text).show.status).toBe("opened");
      const listB = JSON.parse(
        (await pageB.get("/api/shared-view/shows")).text,
      ) as {
        shows: SharedShow[];
      };
      expect(listB.shows.find((s) => s.show_id === newestId)?.status).toBe(
        "opened",
      );

      // Unknown show_id -> 404 shared-view-show-not-found
      const missingResolve = await pageA.post(
        "/api/shared-view/shows/resolve",
        { show_id: randomUUID(), action: "dismissed" },
      );
      expect(missingResolve.status).toBe(404);
      expect(JSON.parse(missingResolve.text)).toEqual({
        code: "shared-view-show-not-found",
      });

      // Advance clock 24h -> remaining waiting shows become expired while resolved stays opened
      now += SHARED_VIEW_LIMITS.show_ttl_ms;
      const after24h = JSON.parse(
        (await pageA.get("/api/shared-view/shows")).text,
      ) as { shows: SharedShow[] };
      expect(after24h.shows.find((s) => s.show_id === newestId)?.status).toBe(
        "opened",
      );
      expect(
        after24h.shows
          .filter((s) => s.show_id !== newestId)
          .every((s) => s.status === "expired"),
      ).toBe(true);
    } finally {
      await mcp.close();
      await f.close();
      await cf.close();
    }
  }, 30_000);
});
