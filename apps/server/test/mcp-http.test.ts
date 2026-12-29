import { executeQuery } from "../src/entry/query-operations.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { agentTools } from "../src/mcp/agent-tools.js";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";
import { mcpHttpFixture as fixture } from "./mcp-http-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

/** What a tool answers in words. */
const words = (result: unknown) =>
  (result as { content: { text: string }[] }).content[0]!.text;

it("status says which bibliographic sources are in use over Web-key HTTP MCP", async () => {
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
    expect(words(result)).toMatch(/^▌文献库可以用。/u);
    expect(words(result).match(/没有可问的来源/gu)).toHaveLength(2);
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

it("has drafts and saved filters as operations while refusing Bearer on direct query/maintenance HTTP", async () => {
  const f = await fixture();
  try {
    const selector = {
      kind: "query",
      query: {},
      sort: "title-asc",
      limit: null,
    };
    expect(
      await executeQuery(f.query, "form-drafts-preview", { selector }),
    ).toMatchObject({ matched: 0, process: 0, process_parts: 0 });
    expect(
      await executeMaintenance(f.app, "form-drafts", {
        selector,
        idempotency_key: "draft-web-key",
      }),
    ).toMatchObject({
      selector: { goal: "draft", scope: { counts: { process: 0 } } },
    });
    await executeMaintenance(f.app, "filters", {
      operation: "import",
      request: { items: [{ name: "Synthetic", query: {}, sort: "title-asc" }] },
    });
    expect(
      await executeQuery(f.query, "filters", {
        operation: "list",
        request: {},
      }),
    ).toMatchObject({ items: [{ name: "Synthetic" }] });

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

it("uses the official HTTP client, and lists and answers the same as over stdio", async () => {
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
    expect(tools.map((t) => t.name)).toEqual(
      agentTools({}).map(({ tool }) => tool.name),
    );
    expect(localTools.slice(0, tools.length)).toEqual(tools);
    for (const [name, args] of [
      ["status", {}],
      ["find", { query: "nothing like it" }],
      ["jobs", {}],
    ] as const) {
      const response = await remote.client.callTool({ name, arguments: args });
      expect(response.isError).not.toBe(true);
      expect(response).toEqual(await local.callTool({ name, arguments: args }));
    }
    await remote.transport.terminateSession();
    await remote.client.close();
  } finally {
    await local.close();
    await stdio.close();
    await f.close();
  }
}, 30000);

it("reads an import without opening the library to write, and its report in parts", async () => {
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
    const remote = await f.connect(),
      asked = { name: "jobs", arguments: { job: s.batch_id } },
      told = await remote.client.callTool(asked);
    expect(told.isError).not.toBe(true);
    expect(words(told)).toContain("新加入 2 篇");
    expect(told).toEqual(await local.callTool(asked));
    const first = await f.query.importSessions!.report(s.batch_id, null, 1);
    expect(first.items).toHaveLength(1);
    expect(first.next_cursor).toBeTypeOf("string");
    expect(
      await f.query.importSessions!.report(s.batch_id, first.next_cursor, 1),
    ).toMatchObject({ items: [expect.any(Object)], next_cursor: null });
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
      name: "folders",
      arguments: { do: "create", name: "Safe folder" },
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
    // A source counts as usable once all it can do is there.
    lookup_ports: [{ provider_name: "crossref", open_lookup: open }],
    reference_query_ports: [
      { provider_name: "crossref", open_reference_query: open },
    ],
  });
  try {
    const remote = await f.connect();
    const response = await remote.client.callTool({
      name: "discover",
      arguments: { topic: "synthetic-only", limit: 1 },
    });
    expect(response.isError, words(response)).not.toBe(true);
    expect(words(response)).toContain("已经找完");
    const { job_id } = (await f.app.jobs!.listJobs(1))[0]!;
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

it.each(["password", "api-key"] as const)(
  "authenticates HTTP MCP with the Web %s, grants what the highest tier may do, issues no Web Cookie and leaks no secret",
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
      expect(tools.map((t) => t.name)).toEqual(
        agentTools({}).map(({ tool }) => tool.name),
      );

      const status = await remote.client.callTool({
        name: "status",
        arguments: {},
      });
      expect(status.isError).not.toBe(true);
      expect(words(status)).toMatch(/^▌文献库可以用。/u);

      const created = await remote.client.callTool({
        name: "folders",
        arguments: { do: "create", name: "Web-key folder" },
      });
      expect(created.isError).not.toBe(true);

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
