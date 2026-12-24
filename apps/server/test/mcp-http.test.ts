import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { parseLiterature } from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { McpHttpService, type McpHttpOptions } from "../src/mcp/http.js";
import { SdkTransportAdapter } from "../src/mcp/transport.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  HTTP_CORE_TOOL_NAMES,
  HTTP_DISCOVERY_TOOLS,
  QUERY_TOOLS,
  MAINTENANCE_TOOLS,
  TOOL_STRICT_SCHEMAS,
} from "../src/mcp/tools.js";
import { MachineRouteRegistry } from "../src/workbench/machine-http.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

/** Core tools about open pages and manuscripts, which a library by itself has not. */
const NOT_ALONE = new Set<string>(["look", "show", "manuscript", "suggest"]);

async function fixture(
  options?: McpHttpOptions,
  metadata?: import("../src/bootstrap/application.js").ApplicationOptions["metadata"],
  access: import("../src/workbench/access.js").WorkbenchAccessOptions = workbenchTestAccess,
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-http-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    ...(metadata ? { metadata } : {}),
  });
  const query = await createQueryApplication(home);
  const screen = new ProductionWorkbenchSession(null, undefined);
  const endpoint = options ? new McpHttpService(app, query, options) : null;
  const routes = endpoint
    ? new MachineRouteRegistry(endpoint.routes(), () => endpoint.close())
    : machineBusinessRoutes(app, query);
  const http = await startWorkbenchHttp({
    session: screen,
    access,
    assets: new Map([["/", { contentType: "text/html", body: "test" }]]),
    machine: { routes },
  });
  const clients: {
    client: Client;
    transport: StreamableHTTPClientTransport;
  }[] = [];
  const connect = async (
    secret = WORKBENCH_TEST_PASSWORD,
    name = "synthetic-http-client",
  ) => {
    const transport = new StreamableHTTPClientTransport(
      new URL("/mcp", http.origin),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${secret}`,
            Cookie: `synthetic_cookie=${secret}`,
            Origin: "chrome-extension://synthetic",
          },
        },
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1000,
          maxReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1,
        },
      },
    );
    const client = new Client({ name, version: "1" });
    client.onerror = () => {};
    clients.push({ client, transport });
    await client.connect(new SdkTransportAdapter(transport));
    return { client, transport };
  };
  const rpc = (secret: string | null, body: unknown, sessionId?: string) =>
    fetch(http.origin + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  return {
    home,
    app,
    query,
    http,
    connect,
    rpc,
    async close() {
      await Promise.allSettled(clients.map((c) => c.client.close()));
      await http.close();
      await screen.close();
      await query.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

function structured(result: unknown): unknown {
  return (result as { structuredContent: unknown }).structuredContent;
}

it("status names the bibliographic sources in use over Web-key HTTP MCP, names only", async () => {
  const f = await fixture(undefined, {
    lookup_ports: [],
    topic_search_ports: [],
  });
  try {
    const remote = await f.connect();
    const result = await remote.client.callTool({
      name: "status",
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
    expect(structured(result)).toMatchObject({
      result: {
        status: "ready",
        metadata_sources: { topic_search: [], lookup: [] },
      },
    });
    expect([
      ...f.app.metadata.topic_selection,
      ...f.app.metadata.lookup_selection,
    ]).toEqual([]);
    const configured = (await f.query.metadataSources!()) as {
      topic_search: string[];
      lookup: string[];
    };
    expect(configured.topic_search).toContain("crossref");
    expect(configured.lookup.length).toBeGreaterThan(0);
    for (const name of [...configured.topic_search, ...configured.lookup])
      expect(name).toMatch(/^[a-z][a-z0-9-]*$/u);
  } finally {
    await f.close();
  }
}, 30000);

it("exposes draft and saved-filter tools over HTTP MCP while refusing Bearer on direct query/maintenance HTTP", async () => {
  const f = await fixture();
  try {
    const remote = await f.connect();
    const names = (await remote.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("more_tools");
    expect(names).toContain("call_tool");
    const moreResult = await remote.client.callTool({
      name: "more_tools",
      arguments: {},
    });
    expect(moreResult.isError).not.toBe(true);
    const topicTools = (
      structured(moreResult) as {
        result: { topics: { tools: string[] }[] };
      }
    ).result.topics.flatMap((t) => t.tools);
    for (const expected of [
      "form_drafts_preview",
      "form_drafts",
      "filters_query",
      "filters_manage",
    ])
      expect(topicTools).toContain(expected);

    const selector = {
      kind: "query",
      query: {},
      sort: "title-asc",
      limit: null,
    };
    const preview = await remote.client.callTool({
      name: "form_drafts_preview",
      arguments: { selector },
    });
    expect(preview.isError).not.toBe(true);
    expect(structured(preview)).toMatchObject({
      result: { matched: 0, process: 0, process_parts: 0 },
    });
    const drafted = await remote.client.callTool({
      name: "form_drafts",
      arguments: { selector, idempotency_key: "draft-web-key" },
    });
    expect(drafted.isError).not.toBe(true);
    expect(structured(drafted)).toMatchObject({
      result: {
        selector: { goal: "draft", scope: { counts: { process: 0 } } },
      },
    });

    const listed = await remote.client.callTool({
      name: "filters_query",
      arguments: { operation: "list", request: {} },
    });
    expect(listed.isError).not.toBe(true);
    const imported = await remote.client.callTool({
      name: "filters_manage",
      arguments: {
        operation: "import",
        request: {
          items: [{ name: "Synthetic", query: {}, sort: "title-asc" }],
        },
      },
    });
    expect(imported.isError).not.toBe(true);

    for (const path of [
      "/api/v1/query/form-drafts-preview",
      "/api/v1/maintenance/form-drafts",
      "/api/v1/query/filters",
      "/api/v1/maintenance/filters",
    ]) {
      const denied = await fetch(f.http.origin + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(denied.status, path).toBe(403);
      expect(await denied.json()).toMatchObject({
        code: "bearer-not-allowed",
      });
    }
  } finally {
    await f.close();
  }
}, 60_000);

it("uses the official HTTP client, lists the full tool set and matches the shared stdio implementation", async () => {
  const f = await fixture();
  const stdio = createMcpServer({
    home: f.home,
    maintenance: true,
    sharedApplications: true,
    applicationFactory: async () => f.app,
    queryFactory: async () => f.query,
  });
  const [server, transport] = InMemoryTransport.createLinkedPair();
  const local = new Client({ name: "synthetic-stdio", version: "1" });
  try {
    await stdio.connect(server);
    await local.connect(transport);
    const remote = await f.connect();
    const tools = (await remote.client.listTools()).tools;
    const localTools = (await local.listTools()).tools;
    const expectedHttpNames = [
      ...HTTP_CORE_TOOL_NAMES.filter((n) => !NOT_ALONE.has(n)),
      ...HTTP_DISCOVERY_TOOLS.map((t) => t.name),
    ];
    expect(tools.map((t) => t.name)).toEqual(expectedHttpNames);
    expect(localTools.map((t) => t.name)).toEqual(
      [...QUERY_TOOLS, ...MAINTENANCE_TOOLS].map((t) => t.name),
    );
    expect(JSON.stringify(localTools)).not.toContain("more_tools");
    const localByName = new Map(localTools.map((t) => [t.name, t]));
    for (const t of tools) {
      if (
        t.name === "more_tools" ||
        t.name === "call_readonly_tool" ||
        t.name === "call_write_tool" ||
        t.name === "call_tool"
      )
        continue;
      const localTool = localByName.get(t.name);
      if (TOOL_STRICT_SCHEMAS.has(t.name)) {
        expect(localTool?.inputSchema).toEqual(TOOL_STRICT_SCHEMAS.get(t.name));
        expect(localTool?.description).toBe(t.description);
        expect(localTool?.annotations).toEqual(t.annotations);
      } else {
        expect(t).toEqual(localTool);
      }
    }
    for (const [name, args] of [
      ["status", {}],
      ["search_library", { text: null, limit: 20, cursor: null }],
      ["library_counts", { query: {} }],
    ] as const) {
      const response = await remote.client.callTool({ name, arguments: args });
      expect(response.isError).not.toBe(true);
      expect(structured(response)).toEqual(
        structured(await local.callTool({ name, arguments: args })),
      );
    }
    await remote.transport.terminateSession();
    await remote.client.close();
  } finally {
    await local.close();
    await stdio.close();
    await f.close();
  }
}, 30000);

it("keeps import status/report read-only and shared with stdio, including report continuation", async () => {
  const f = await fixture();
  const localHost = createMcpServer({
    home: f.home,
    applicationFactory: async () => {
      throw new Error("Write application must not open");
    },
    queryFactory: async () => f.query,
    sharedApplications: true,
  });
  const [server, transport] = InMemoryTransport.createLinkedPair(),
    local = new Client({ name: "reader", version: "1" });
  try {
    const s = await f.app.importSessions.create(
      {
        format: "csl-json",
        source: {
          system: "synthetic",
          library_id: "global",
          identity: "global",
          name: "MCP import",
        },
        scope: "two records",
      },
      { kind: "local", origin: "cli" },
    );
    await f.app.importSessions.putData(
      s.batch_id,
      0,
      '[{"id":"one","title":"Paper one"},{"id":"two","title":"Paper two"}]',
    );
    await f.app.importSessions.confirm(s.batch_id);
    const db = new DatabaseSync(join(f.home, "catalog.sqlite"), {
      readOnly: true,
    });
    const before = db.prepare("SELECT * FROM library_state_revision").all();
    await localHost.connect(server);
    await local.connect(transport);
    const remote = await f.connect();
    for (const old of ["import_session_status", "import_session_report"]) {
      expect(
        (
          await local.callTool({
            name: old,
            arguments: { session_id: s.batch_id },
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await remote.client.callTool({
            name: old,
            arguments: { session_id: s.batch_id },
          })
        ).isError,
      ).toBe(true);
    }
    expect(
      (
        await local.callTool({
          name: "intake_batch_status",
          arguments: { session_id: s.batch_id },
        })
      ).isError,
    ).toBe(true);
    for (const name of ["intake_batch_status", "intake_batch_report"]) {
      const args = {
        batch_id: s.batch_id,
        ...(name.endsWith("report") ? { limit: 1 } : {}),
      };
      const actual = await remote.client.callTool({ name, arguments: args });
      expect(actual.isError).not.toBe(true);
      expect(structured(actual)).toEqual(
        structured(await local.callTool({ name, arguments: args })),
      );
      if (name.endsWith("report")) {
        const result = (
          structured(actual) as {
            result: { next_cursor: string; items: unknown[] };
          }
        ).result;
        expect(result.items).toHaveLength(1);
        expect(result.next_cursor).toBeTypeOf("string");
        const second = await remote.client.callTool({
          name,
          arguments: { ...args, cursor: result.next_cursor },
        });
        expect(second.isError).not.toBe(true);
        expect(structured(second)).toMatchObject({
          result: { items: [expect.any(Object)], next_cursor: null },
        });
      }
    }
    expect(db.prepare("SELECT * FROM library_state_revision").all()).toEqual(
      before,
    );
    db.close();
  } finally {
    await local.close();
    await localHost.close();
    await f.close();
  }
}, 30000);

it("refuses missing, invalid, and retired srd1_ credentials on /mcp", async () => {
  const f = await fixture();
  try {
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    };
    for (const secret of [null, "invalid", "srd1_retired_device_token"]) {
      const response = await f.rpc(secret, init);
      expect(response.status).toBe(401);
      expect((await response.json()).code).toBe("login-failed");
    }
    const remote = await f.connect();
    const noToken = await f.rpc(
      null,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      remote.transport.sessionId,
    );
    expect(noToken.status).toBe(401);
    const url = await fetch(
      f.http.origin + "/mcp?token=" + WORKBENCH_TEST_PASSWORD,
      {
        headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
      },
    );
    expect(url.status).toBe(400);
    expect((await url.json()).code).toBe("credential-in-url");
  } finally {
    await f.close();
  }
}, 30000);

it("bounds HTTP sessions at the library level, bounds request bytes, expires idle sessions, and closes active SSE when the service stops", async () => {
  let now = Date.now();
  const f = await fixture({
    now: () => now,
    limits: { sessions: 1, idle_ms: 1000 },
  });
  try {
    const remote = await f.connect();
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    };
    const limited = await f.rpc(WORKBENCH_TEST_PASSWORD, init);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    const refusal = (await limited.json()) as {
      error: { message: string; data: Record<string, unknown> };
    };
    expect(refusal.error.data).toMatchObject({
      code: "mcp-session-limit",
      open_sessions: 1,
      limit: 1,
      scope: "library",
      retry_after_s: 1,
    });
    expect(refusal.error.message).toContain("DELETE /mcp");
    expect(refusal.error.message).toContain("Mcp-Session-Id");
    await remote.client.close();
    now += 2000;
    const replacement = await vi.waitFor(
      async () => {
        now += 2000;
        return f.connect();
      },
      { timeout: 20000, interval: 50 },
    );
    expect(replacement.transport.sessionId).not.toBe(
      remote.transport.sessionId,
    );
    const old = await f.rpc(
      WORKBENCH_TEST_PASSWORD,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      remote.transport.sessionId,
    );
    expect(old.status).toBe(404);
    const huge = await fetch(f.http.origin + "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        "Content-Type": "application/json",
      },
      body: " ".repeat(10 * 1024 * 1024 + 1),
    });
    expect(huge.status).toBe(413);
    await f.http.close();
    await expect(replacement.client.listTools()).rejects.toThrow();
    expect(
      (
        await f.query.query!.search({
          query: {},
          limit: 1,
          cursor: null,
          sort: "intake-desc",
        })
      ).items,
    ).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);

/** A server whose search and one write go on until they are told to stop. */
async function busyFixture() {
  const f = await fixture();
  const calls: { signal: AbortSignal; finish: (value: never) => void }[] = [];
  const waits = (signal?: AbortSignal) =>
    new Promise<never>((resolve, reject) => {
      calls.push({ signal: signal!, finish: resolve });
      signal!.addEventListener("abort", () => reject(signal!.reason));
    });
  vi.spyOn(f.query.unifiedSearch!, "search").mockImplementation(
    (_request, signal) => waits(signal),
  );
  vi.spyOn(f.app.maintenance!, "rebuildLibrarySearch").mockImplementation(
    waits,
  );
  const { transport } = await f.connect();
  const session = transport.sessionId!;
  const start = async (kind: "read" | "write", id: string = kind) => {
    const controller = new AbortController();
    const before = calls.length;
    const answer = fetch(f.http.origin + "/mcp", {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": session,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params:
          kind === "read"
            ? {
                name: "call_readonly_tool",
                arguments: {
                  name: "search_unified",
                  arguments: { request: { query: "H2" } },
                },
              }
            : {
                name: "call_write_tool",
                arguments: { name: "rebuild_library_search", arguments: {} },
              },
      }),
    }).then(
      (response) => response.text(),
      () => null,
    );
    await vi.waitFor(() => expect(calls.length).toBe(before + 1));
    return { ...calls[before]!, answer, leave: () => controller.abort() };
  };
  return { ...f, session, start };
}

it("stops a search whose client is gone, and lets a write go on", async () => {
  const f = await busyFixture();
  try {
    const write = await f.start("write");
    write.leave();
    await write.answer;
    const search = await f.start("read");
    search.leave();
    await vi.waitFor(() => expect(search.signal.aborted).toBe(true));
    expect(write.signal.aborted).toBe(false);
    // The server is not free to restart before the write has ended.
    await vi.waitFor(() =>
      expect(f.http.transportBusy!().activeWrites).toBe(1),
    );
    write.finish({ literatures: 0 } as never);
    await vi.waitFor(() =>
      expect(f.http.transportBusy!().activeWrites).toBe(0),
    );
  } finally {
    await f.close();
  }
}, 30000);

it("refuses an id that is still in use, and never runs that call", async () => {
  const f = await busyFixture();
  try {
    const again = (id: string) =>
      f.rpc(
        WORKBENCH_TEST_PASSWORD,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "call_write_tool",
            arguments: { name: "rebuild_library_search", arguments: {} },
          },
        },
        f.session,
      );
    const refused = async (id: string) => {
      const answer = await again(id);
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({
        error: { code: -32600, data: { code: "mcp-request-id-in-use" } },
      });
    };
    const search = await f.start("read", "same");
    await refused("same");
    search.finish({ items: [] } as never);
    expect(await search.answer).toContain("same");
    // Answered, the id is free; a write without its client still holds it.
    const write = await f.start("write", "same");
    write.leave();
    await write.answer;
    await refused("same");
    write.finish({ literatures: 7 } as never);
    await vi.waitFor(() =>
      expect(f.http.transportBusy!().activeWrites).toBe(0),
    );
    // Only the calls that were let in have run.
    const third = await f.start("write", "same");
    third.finish({ literatures: 8 } as never);
    expect(await third.answer).toContain("8");
  } finally {
    await f.close();
  }
}, 30000);

it.each([
  ["a read is cancelled", "read", "cancel"],
  ["a write is cancelled", "write", "cancel"],
  ["the session is deleted during a read", "read", "delete"],
  ["the client of a read is gone", "read", "leave"],
] as const)(
  "stops in time after %s",
  async (_name, kind, how) => {
    const f = await busyFixture();
    const call = await f.start(kind);
    if (how === "cancel")
      await f.rpc(
        WORKBENCH_TEST_PASSWORD,
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: kind },
        },
        f.session,
      );
    else if (how === "delete")
      await fetch(f.http.origin + "/mcp", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Mcp-Session-Id": f.session,
        },
      });
    else call.leave();
    await vi.waitFor(() => expect(call.signal.aborted).toBe(true));
    const stopped = f.http.close().then(() => "stopped");
    expect(
      await Promise.race([
        stopped,
        new Promise((resolve) => setTimeout(resolve, 5000, "still waiting")),
      ]),
    ).toBe("stopped");
    await f.close();
  },
  30000,
);

it("keeps secret and Cookie material out of SDK context, tool results, audit rows and logs", async () => {
  const f = await fixture();
  const logs: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    logs.push(String(chunk));
    return true;
  });
  try {
    const original = StreamableHTTPServerTransport.prototype.handleRequest;
    const captured: string[] = [];
    vi.spyOn(
      StreamableHTTPServerTransport.prototype,
      "handleRequest",
    ).mockImplementation(function (
      this: StreamableHTTPServerTransport,
      req,
      res,
      body,
    ) {
      captured.push(
        JSON.stringify({ headers: req.headers, rawHeaders: req.rawHeaders }),
      );
      return original.call(this, req, res, body);
    });
    const remote = await f.connect(
      WORKBENCH_TEST_PASSWORD,
      WORKBENCH_TEST_PASSWORD,
    );
    const output = await remote.client.callTool({
      name: "folders_manage",
      arguments: {
        operation: "create",
        request: { name: "Safe folder", parent_id: null },
      },
    });
    expect(output.isError).not.toBe(true);
    const db = new DatabaseSync(join(f.home, "catalog.sqlite"), {
      readOnly: true,
    });
    let auditRows: { actor: string }[];
    try {
      auditRows = db.prepare("SELECT * FROM operation_records").all() as {
        actor: string;
      }[];
    } finally {
      db.close();
    }
    expect(auditRows.some((row) => row.actor === "mcp:web-key")).toBe(true);
    const audit = JSON.stringify(auditRows);
    for (const value of [...captured, JSON.stringify(output), audit, ...logs])
      expect(value.includes(WORKBENCH_TEST_PASSWORD)).toBe(false);
    for (const value of captured) {
      expect(/authorization|cookie/iu.test(value)).toBe(false);
    }
    expect(captured.length).toBeGreaterThan(1);
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
}, 30000);

it("runs a discovery through the existing task owner with MCP/web-key attribution and no external service", async () => {
  const open = vi.fn(() => ({
    pull_raw_item: () => null,
    convert_raw_item: () => ({ observations: [], relations: [] }),
  }));
  const f = await fixture(undefined, {
    topic_search_ports: [
      { provider_name: "crossref", open_topic_search: open },
    ],
  });
  try {
    const remote = await f.connect();
    const response = await remote.client.callTool({
      name: "discover_metadata",
      arguments: {
        query: "synthetic-only",
        year_from: null,
        year_to: null,
        providers: [{ provider_name: "crossref", scan_limit: 1 }],
      },
    });
    expect(response.isError).not.toBe(true);
    const { job_id } = (structured(response) as { result: { job_id: string } })
      .result;
    expect(job_id).toEqual(expect.any(String));
    await vi.waitFor(async () => {
      const detail = await f.app.processingTasks!.read(job_id);
      expect(detail.job.status).toBe("completed");
    });
    expect(open).toHaveBeenCalledOnce();
    const detail = await f.app.processingTasks!.read(job_id);
    const result = (
      detail.results[0] as { result: { intake_batch_id: string } }
    ).result;
    expect(
      await f.app.library.intakeBatches({
        operation: "get",
        request: { batch_id: result.intake_batch_id },
      }),
    ).toMatchObject({
      origin: "mcp",
      kind: "topic",
      state: "finished",
      result: "completed",
      initiated_by: "web-key",
    });
  } finally {
    await f.close();
  }
}, 30000);

it("supplements a candidate literature's primary PDF over HTTP MCP without overwriting", async () => {
  const f = await fixture();
  try {
    const litId = randomUUID();
    await f.app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: litId,
        meta_literature_id: randomUUID(),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          identifiers: [{ namespace: "doi", value: "10.5555/mcp-supplement" }],
        },
      }),
    );
    expect((await f.app.library.detail(litId)).collected).toBe(false);
    const remote = await f.connect();
    const uploadViaMcp = async (pdf: Buffer, name: string) => {
      const sha = createHash("sha256").update(pdf).digest("hex");
      const begin = await remote.client.callTool({
        name: "begin_pdf_upload",
        arguments: {
          literature_id: litId,
          sha256: sha,
          byte_size: pdf.length,
          file_name: name,
        },
      });
      expect(begin.isError, JSON.stringify(begin)).not.toBe(true);
      const { upload_id, max_chunk_bytes } = (
        structured(begin) as {
          result: { upload_id: string; max_chunk_bytes: number };
        }
      ).result;
      for (let offset = 0; offset < pdf.length; offset += max_chunk_bytes) {
        const part = await remote.client.callTool({
          name: "append_pdf_upload",
          arguments: {
            upload_id,
            offset,
            bytes_base64: pdf
              .subarray(offset, offset + max_chunk_bytes)
              .toString("base64"),
          },
        });
        expect(part.isError, JSON.stringify(part)).not.toBe(true);
      }
      const done = await remote.client.callTool({
        name: "supplement_pdf_upload",
        arguments: { upload_id },
      });
      expect(done.isError, JSON.stringify(done)).not.toBe(true);
      return (
        structured(done) as {
          result: {
            batch_id: string;
            file: {
              literature_id: string;
              status: string;
              sha256: string;
              reason: string | null;
            };
          };
        }
      ).result;
    };
    const pdf1 = Buffer.from(workbenchPdf("10.5555/mcp-supplement-1"));
    const pdf2 = Buffer.from(workbenchPdf("10.5555/mcp-supplement-2"));
    const first = await uploadViaMcp(pdf1, "paper.pdf");
    expect(first.file).toMatchObject({
      literature_id: litId,
      status: "uploaded",
      reason: null,
    });
    expect((await f.app.library.detail(litId)).collected).toBe(true);
    expect(
      await f.app.library.intakeBatches({
        operation: "get",
        request: { batch_id: first.batch_id },
      }),
    ).toMatchObject({
      confirmation: "per-item",
      initiated_by: "web-key",
    });
    const same = await uploadViaMcp(pdf1, "paper.pdf");
    expect(same).toMatchObject({
      batch_id: first.batch_id,
      file: { status: "existing", sha256: first.file.sha256, reason: null },
    });
    const attached = await uploadViaMcp(pdf2, "paper-v2.pdf");
    expect(attached).toMatchObject({
      batch_id: first.batch_id,
      file: { status: "attached", reason: null },
    });
    expect((await f.app.library.detail(litId)).primary_pdf?.asset.sha256).toBe(
      first.file.sha256,
    );
    await remote.client.close();
  } finally {
    await f.close();
  }
}, 30000);

it.each(["password", "api-key"] as const)(
  "authenticates HTTP MCP with the Web %s, grants the full maintenance tool set, issues no Web Cookie and leaks no secret",
  async (credentialKind) => {
    const f = await fixture(
      undefined,
      undefined,
      credentialKind === "password"
        ? workbenchTestAccess
        : { host: "127.0.0.1" },
    );
    const logs: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      logs.push(String(chunk));
      return true;
    });
    const captured: string[] = [];
    const original = StreamableHTTPServerTransport.prototype.handleRequest;
    vi.spyOn(
      StreamableHTTPServerTransport.prototype,
      "handleRequest",
    ).mockImplementation(function (
      this: StreamableHTTPServerTransport,
      req,
      res,
      body,
    ) {
      captured.push(
        JSON.stringify({ headers: req.headers, rawHeaders: req.rawHeaders }),
      );
      return original.call(this, req, res, body);
    });
    try {
      const secret =
        credentialKind === "password"
          ? WORKBENCH_TEST_PASSWORD
          : f.http.apiKey!;
      expect(secret).toBeTruthy();

      const initResponse = await f.rpc(secret, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: secret, version: "1" },
        },
      });
      expect(initResponse.status).toBe(200);
      expect(initResponse.headers.get("set-cookie")).toBeNull();
      const rawSessionId = initResponse.headers.get("mcp-session-id");
      expect(rawSessionId).toBeTruthy();
      await fetch(f.http.origin + "/mcp", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Mcp-Session-Id": rawSessionId!,
        },
      });

      const remote = await f.connect(secret, secret);
      const tools = (await remote.client.listTools()).tools;
      const expectedHttpNames = [
        ...HTTP_CORE_TOOL_NAMES.filter((n) => !NOT_ALONE.has(n)),
        ...HTTP_DISCOVERY_TOOLS.map((t) => t.name),
      ];
      expect(tools.map((t) => t.name)).toEqual(expectedHttpNames);
      for (const expected of [
        "status",
        "organize",
        "export",
        "add",
        "more_tools",
        "call_readonly_tool",
        "call_write_tool",
        "call_tool",
      ])
        expect(
          tools.some((t) => t.name === expected),
          expected,
        ).toBe(true);
      expect(tools.some((t) => t.name === "import_bibliography")).toBe(false);
      const topicList = (
        structured(
          await remote.client.callTool({ name: "more_tools", arguments: {} }),
        ) as { result: { topics: { topic: string; tools: string[] }[] } }
      ).result.topics;
      expect(topicList.find((t) => t.topic === "intake")?.tools).toContain(
        "import_bibliography",
      );
      const topics = topicList.flatMap((t) => t.tools);
      for (const onDemand of [
        "verify_catalog",
        "configuration_status",
        "configuration_read",
        "source_statistics",
        "begin_pdf_upload",
        "supplement_pdf_upload",
      ])
        expect(topics, onDemand).toContain(onDemand);
      for (const removed of [
        "configuration_publish",
        "configuration_credential",
      ])
        expect(topics, removed).not.toContain(removed);

      const status = await remote.client.callTool({
        name: "status",
        arguments: {},
      });
      expect(status.isError).not.toBe(true);
      expect(structured(status)).toMatchObject({ result: { status: "ready" } });

      const configStatus = await remote.client.callTool({
        name: "configuration_status",
        arguments: {},
      });
      expect(configStatus.isError).not.toBe(true);

      const created = await remote.client.callTool({
        name: "folders_manage",
        arguments: {
          operation: "create",
          request: { name: "Web-key folder", parent_id: null },
        },
      });
      expect(created.isError).not.toBe(true);

      const verified = await remote.client.callTool({
        name: "verify_catalog",
        arguments: {},
      });
      expect(verified.isError).not.toBe(true);
      expect(structured(verified)).toMatchObject({
        result: { integrity: "ok", foreign_keys: "ok", hashes: "verified" },
      });

      for (let i = 0; i < 12; i++) {
        const repeat = await remote.client.callTool({
          name: "status",
          arguments: {},
        });
        expect(repeat.isError).not.toBe(true);
      }

      // Web key is accepted on intake routes, refused with 403 bearer-not-allowed on Web-only routes.
      const allowedIntake = await fetch(
        f.http.origin + "/api/v1/intake/instructions",
        { headers: { Authorization: `Bearer ${secret}` } },
      );
      expect(allowedIntake.status).toBe(200);
      for (const path of ["/api/workspace", "/api/configuration/read"]) {
        const denied = await fetch(f.http.origin + path, {
          headers: { Authorization: `Bearer ${secret}` },
        });
        expect(denied.status, path).toBe(403);
        expect((await denied.json()).code).toBe("bearer-not-allowed");
      }

      // A Web login Cookie alone never authenticates /mcp.
      const webCookie = await workbenchLogin(f.http.origin, secret);
      const cookieOnly = await fetch(f.http.origin + "/mcp", {
        method: "POST",
        headers: {
          Cookie: webCookie,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/list",
        }),
      });
      expect(cookieOnly.status).toBe(401);

      // Secret never enters SDK headers, results, audit rows or logs.
      const db = new DatabaseSync(join(f.home, "catalog.sqlite"), {
        readOnly: true,
      });
      let audit: string;
      try {
        audit = JSON.stringify(
          db.prepare("SELECT * FROM operation_records").all(),
        );
      } finally {
        db.close();
      }
      for (const value of [
        ...captured,
        JSON.stringify(status),
        JSON.stringify(configStatus),
        JSON.stringify(created),
        audit,
        ...logs,
      ])
        expect(value.includes(secret)).toBe(false);
      for (const value of captured)
        expect(/authorization|cookie/iu.test(value)).toBe(false);

      await remote.transport.terminateSession();
      await remote.client.close();
    } finally {
      vi.restoreAllMocks();
      await f.close();
    }
  },
  30000,
);

it("rejects Web key in query strings, counts failed Web-key MCP attempts toward Web login lockout, and unlocks after the window", async () => {
  const f = await fixture();
  try {
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    };
    for (const query of [
      `?key=${WORKBENCH_TEST_PASSWORD}`,
      `?api_key=${WORKBENCH_TEST_PASSWORD}`,
      `?password=${WORKBENCH_TEST_PASSWORD}`,
      `?token=${WORKBENCH_TEST_PASSWORD}`,
    ]) {
      const bare = await fetch(f.http.origin + "/mcp" + query, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(init),
      });
      expect(bare.status, query).toBe(400);
      expect((await bare.json()).code).toBe("credential-in-url");

      const withHeader = await fetch(f.http.origin + "/mcp" + query, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(init),
      });
      expect(withHeader.status, query).toBe(400);
    }

    const wrong = "wrong-web-secret-0123456789";
    for (let i = 0; i < 10; i++) {
      const response = await f.rpc(wrong, init);
      expect(response.status).toBe(401);
      const text = await response.text();
      expect(text).not.toContain(wrong);
      expect(JSON.parse(text)).toMatchObject({ code: "login-failed" });
    }

    const lockedMcp = await f.rpc(WORKBENCH_TEST_PASSWORD, init);
    expect(lockedMcp.status).toBe(429);
    expect(lockedMcp.headers.get("retry-after")).toBe("60");
    expect(await lockedMcp.json()).toMatchObject({
      code: "login-rate-limited",
    });

    const lockedLogin = await fetch(f.http.origin + "/auth/login", {
      method: "POST",
      headers: {
        Origin: f.http.origin,
        "Content-Type": "application/json",
        "X-Workbench-Init": "1",
      },
      body: JSON.stringify({ password: WORKBENCH_TEST_PASSWORD }),
    });
    expect(lockedLogin.status).toBe(429);

    const future = Date.now() + 60_001;
    vi.spyOn(Date, "now").mockReturnValue(future);
    const unlocked = await f.rpc(WORKBENCH_TEST_PASSWORD, init);
    expect(unlocked.status).toBe(200);
    const sid = unlocked.headers.get("mcp-session-id");
    if (sid)
      await fetch(f.http.origin + "/mcp", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
          "Mcp-Session-Id": sid,
        },
      });
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
}, 30000);
