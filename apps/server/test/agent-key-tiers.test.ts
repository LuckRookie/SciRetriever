import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGENT_KEY_TIERS,
  INTAKE_HTTP_ENDPOINTS,
  type AgentKeyTier,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApplication,
  createQueryApplication,
  type Application,
  type QueryApplication,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { classifyMcpToolCall } from "../src/mcp/access-classification.js";
import { authOfKey, keyInstructions } from "../src/mcp/key-tier.js";
import {
  MAINTENANCE_TOOLS,
  QUERY_TOOLS,
  SHARED_VIEW_TOOLS,
} from "../src/mcp/tools.js";
import {
  accountsDbPath,
  AccountStore,
} from "../src/workbench/account-store.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { MachineRouteRegistry } from "../src/workbench/machine-http.js";
import {
  startPortalHttp,
  type PortalHttpServer,
} from "../src/workbench/portal-http.js";
import { SharedViewService } from "../src/workbench/shared-view.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { syntheticPage } from "./intake-page-fixture.js";
import {
  portalLogin,
  WORKBENCH_TEST_PASSWORD,
} from "./workbench-auth-fixture.js";

const [READ, ORGANIZE, NETWORK] = AGENT_KEY_TIERS;
const open = (
  home: string,
  hooks: { beforeMigrationCommit?: (db: DatabaseSync) => void } = {},
) =>
  AccountStore.open(home, {
    initialKey: WORKBENCH_TEST_PASSWORD,
    keySource: "configured-password",
    ...hooks,
  });

describe("the tier in the account store", () => {
  /** A store as an earlier version left it, with a key where it had keys. */
  async function earlier(home: string, version: 1 | 2 | 3) {
    const store = await open(home);
    const accountId = store.findAdminAccount()!.account_id;
    const made = store.createAgentKey({
      accountId,
      name: "Old",
      nameKey: "old",
      tier: READ,
    });
    if (!made.ok) throw new Error(made.code);
    store.close();
    const db = new DatabaseSync(accountsDbPath(home));
    db.exec(`ALTER TABLE agent_keys DROP COLUMN tier;
      DELETE FROM account_schema_additions WHERE name = 'agent-key-tier';
      UPDATE account_schema_meta SET value = '${version}' WHERE key = 'schema_version';`);
    if (version < 3)
      db.exec(`DROP TABLE account_quotas; DROP TABLE usage_monthly; DROP TABLE usage_entries;
        DELETE FROM account_schema_additions WHERE name = 'quotas-usage-v3';`);
    if (version < 2)
      db.exec(`DROP TABLE agent_keys; DROP INDEX account_audit_target_at;
        DELETE FROM account_schema_additions WHERE name = 'agent-keys-v2';`);
    db.close();
    return { accountId, key: made.key };
  }
  const additions = (home: string) => {
    const db = new DatabaseSync(accountsDbPath(home), { readOnly: true });
    try {
      return {
        version: db
          .prepare(
            "SELECT value FROM account_schema_meta WHERE key = 'schema_version'",
          )
          .get()!.value,
        tier: db
          .prepare(
            "SELECT * FROM account_schema_additions WHERE name = 'agent-key-tier'",
          )
          .all(),
      };
    } finally {
      db.close();
    }
  };
  const inHome = async (work: (home: string) => Promise<void>) => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-key-tier-"));
    try {
      await work(home);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  };

  it.each([1, 2, 3] as const)(
    "is added once to a version %i store, its keys keep all they could do, and the version stays 3",
    (version) =>
      inHome(async (home) => {
        const { accountId, key } = await earlier(home, version);
        const first = await open(home);
        if (version > 1)
          expect(first.listAgentKeysForAccount(accountId)).toMatchObject([
            { name: "Old", tier: NETWORK },
          ]);
        expect(first.lookupAgentKey(key).state).toBe(
          version > 1 ? "ok" : "missing",
        );
        first.close();
        const { version: now, tier } = additions(home);
        expect(now).toBe("3");
        expect(tier).toHaveLength(1);
        (await open(home)).close();
        expect(additions(home).tier).toEqual(tier);
      }),
  );

  it("is not half added: a failure leaves the file byte for byte as it was", () =>
    inHome(async (home) => {
      await earlier(home, 3);
      const before = await readFile(accountsDbPath(home));
      await expect(
        open(home, {
          beforeMigrationCommit: () => {
            throw new Error("synthetic failure");
          },
        }),
      ).rejects.toMatchObject({ code: "account-migration-failed" });
      expect((await readFile(accountsDbPath(home))).equals(before)).toBe(true);
      (await open(home)).close();
      expect(additions(home).tier).toHaveLength(1);
    }));

  it("takes no value but the three", () =>
    inHome(async (home) => {
      (await open(home)).close();
      const db = new DatabaseSync(accountsDbPath(home));
      try {
        expect(() =>
          db.exec(
            "INSERT INTO agent_keys(key_id,account_id,name,name_key,key_sha256,created_at,tier) SELECT 'k',account_id,'n','n',x'00','t','admin' FROM accounts",
          ),
        ).toThrow(/CHECK/u);
      } finally {
        db.close();
      }
    }));
});

describe("what each tool needs", () => {
  const needs = (name: string, args: Record<string, unknown> = {}) =>
    classifyMcpToolCall(name, args);

  it("puts whatever goes out, calls a model, parses or runs a task in the highest tier, and imports in the second", () => {
    const names = [
      ...QUERY_TOOLS,
      ...MAINTENANCE_TOOLS,
      ...SHARED_VIEW_TOOLS,
    ].map((t) => t.name);
    expect(names.filter((n) => needs(n) === NETWORK).sort()).toEqual([
      "acquire_pdf",
      "archive_manage",
      "control_task",
      "create_task",
      "discover_citations",
      "discover_metadata",
      "lookup_metadata",
      "proofread_build",
      "rebuild_index",
      "rebuild_library_search",
      "rebuild_processor_index",
      "recognize_literatures",
      "refresh_index",
      "submit_processing",
      "submit_processor",
      "tags_manage",
      "translate_document",
      "verify_catalog",
      "verify_index",
      "verify_projections",
    ]);
    for (const name of [
      "add",
      "add_literatures",
      "import_bibliography",
      "supplement_pdf_upload",
      "library_trash_manage",
      "duplicates_merge",
    ])
      expect(needs(name), name).toBe(ORGANIZE);
    // Nothing that writes, by its own definition, is for a key that only reads.
    for (const t of MAINTENANCE_TOOLS)
      if (!t.annotations?.readOnlyHint)
        expect(needs(t.name), t.name).not.toBe(READ);
    expect(needs("no_such_tool")).toBeNull();
  });

  it("goes by the operation only where it is written exactly, and by the highest otherwise", () => {
    for (const operation of [
      "change",
      "assign",
      "add",
      "remove",
      "promote",
      "lock",
    ])
      expect(needs("tags_manage", { operation }), operation).toBe(ORGANIZE);
    for (const operation of [
      "build",
      "BUILD",
      "Add",
      ["add"],
      null,
      "toString",
    ])
      expect(needs("tags_manage", { operation }), String(operation)).toBe(
        NETWORK,
      );
    for (const action of ["pause", "cancel"])
      expect(needs("control_task", { action })).toBe(ORGANIZE);
    for (const action of ["run", "resume", "retry", "Cancel", ["cancel"], null])
      expect(needs("control_task", { action }), String(action)).toBe(NETWORK);
    const resolve = (request: unknown, operation: unknown = "resolve") =>
      needs("archive_manage", { operation, request });
    expect(resolve({ resolution: "acknowledge", more: 1 })).toBe(ORGANIZE);
    for (const request of [
      { resolution: "redo" },
      { resolution: ["acknowledge"] },
      [{ resolution: "acknowledge" }],
      null,
    ])
      expect(resolve(request), JSON.stringify(request)).toBe(NETWORK);
    expect(resolve({ resolution: "acknowledge" }, "build")).toBe(NETWORK);
  });
});

it("does not start with a route for keys that does not say which", () => {
  const handleKey = async () => {};
  const route = {
    method: "POST",
    path: "/api/v1/intake/new",
    handleKey,
  } as const;
  expect(() => new MachineRouteRegistry([route])).toThrow("invalid");
  expect(
    new MachineRouteRegistry([{ ...route, keyTier: READ }]).find(
      "POST",
      route.path,
    ),
  ).not.toBeNull();
});

/** The portal in front of one library, as deployed, in this process. */
describe("keys of three tiers through the portal", () => {
  let home: string,
    app: Application,
    query: QueryApplication,
    views: SharedViewService,
    store: AccountStore,
    portal: PortalHttpServer,
    library: Awaited<ReturnType<typeof startWorkbenchHttp>>,
    cookie: string,
    accountId: string;
  const keys = {} as Record<AgentKeyTier, { key_id: string; key: string }>;
  const socketPath = () => join(home, "library.sock");

  const web = (path: string, body?: unknown) =>
    fetch(`${portal.origin}${path}?client_id=c`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Cookie: cookie,
        Origin: portal.origin,
        "X-Workbench-Csrf": "c",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const newKey = async (name: string, tier?: unknown) =>
    web("/api/account/keys", { name, ...(tier === undefined ? {} : { tier }) });
  const tiersListed = async () =>
    (
      (await (await web("/api/account/keys")).json()) as {
        keys: { name: string; tier: string; tier_editable: boolean }[];
      }
    ).keys.map((k) => [k.name, k.tier, k.tier_editable]);
  const tierAudit = () => {
    const page = store.listAuditForAccount(accountId, { limit: 100 });
    if (!page.ok) throw new Error("audit");
    return page.page.items.filter((i) => i.action === "agent-key.tier");
  };

  let next = 1;
  const rpc = async (
    key: string,
    method: string,
    params: unknown,
    session?: string,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${portal.origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(session ? { "Mcp-Session-Id": session } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: next++, method, params }),
    });
    return {
      status: response.status,
      session: response.headers.get("mcp-session-id")!,
      body: (await response.json()) as {
        result: Record<string, unknown> & {
          instructions?: string;
          tools?: unknown[];
          isError?: boolean;
          content?: { text: string }[];
          structuredContent?: { result: Record<string, unknown> };
        };
      },
    };
  };
  const connect = (key: string) =>
    rpc(key, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tiers", version: "1" },
    });
  const call = async (
    key: string,
    session: string,
    name: string,
    args: unknown = {},
    headers?: Record<string, string>,
  ) => {
    const { body } = await rpc(
      key,
      "tools/call",
      { name, arguments: args },
      session,
      headers,
    );
    const text = body.result.content?.[0]?.text ?? "";
    return {
      text,
      error: body.result.isError === true,
      failure: body.result.structuredContent?.result.failure as
        | Record<string, unknown>
        | undefined,
      refused: /没有做。这把钥匙(?:“.*”)?是/u.test(text),
    };
  };
  const intake = (
    key: string,
    method: string,
    path: string,
    request: unknown = {},
  ) =>
    fetch(`${portal.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": /\/(?:bytes|file-items|pdf|attachments)$/u.test(path)
          ? "application/pdf"
          : "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      ...(method === "GET"
        ? {}
        : { body: JSON.stringify({ protocol_version: 1, request }) }),
    });
  const folderNames = async () =>
    (
      (await query.folders!.query({ operation: "list", request: {} })) as {
        items: { name: string }[];
      }
    ).items
      .map((f) => f.name)
      .sort();

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "sciretriever-key-tiers-"));
    app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      importSessions: { maintain: false },
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    query = await createQueryApplication(home);
    views = await SharedViewService.create();
    store = await open(home);
    accountId = store.findAdminAccount()!.account_id;
    portal = await startPortalHttp({
      home,
      host: "127.0.0.1",
      port: 0,
      store,
      adminKey: WORKBENCH_TEST_PASSWORD,
      authAssets: new Map([
        ["/auth", { contentType: "text/html", body: "login" }],
      ]),
      resolveLibrarySocket: async () => socketPath(),
      verifyClient: async () => ({ ok: true }),
      onSessionRevoked: () => {},
    });
    library = await startWorkbenchHttp({
      session: new ProductionWorkbenchSession(null, undefined),
      assets: new Map([["/", { contentType: "text/html", body: "x" }]]),
      portal: {
        socketPath: socketPath(),
        accountId,
        role: "admin",
        externalHost: "127.0.0.1",
        externalPort: Number(new URL(portal.origin).port),
      },
      machine: {
        routes: machineBusinessRoutes(app, query, undefined, {
          sharedView: views,
        }),
      },
    });
    cookie = await portalLogin(portal.origin);
    for (const tier of AGENT_KEY_TIERS) {
      const made = await newKey(tier, tier);
      expect(made.status).toBe(201);
      const body = (await made.json()) as (typeof keys)[AgentKeyTier] & {
        tier: string;
      };
      expect(body.tier).toBe(tier);
      keys[tier] = body;
    }
  }, 120_000);
  afterAll(async () => {
    await portal?.close();
    await library?.close();
    store?.close();
    await views?.close();
    await query?.close();
    await app?.close();
    await rm(home, { recursive: true, force: true });
  });

  it("lets each tier do its own and what is below, called directly, by an earlier name or passed on", async () => {
    // Arguments that no allowed call can act on, so nothing goes out.
    const calls: Record<AgentKeyTier, [string, object][]> = {
      read: [
        ["status", {}],
        ["folders", {}],
        ["folders_query", { operation: "list", request: {} }],
        ["call_readonly_tool", { name: "index_status" }],
        ["call_write_tool", { name: "index_status" }],
        ["call_tool", { name: "notes_query", arguments: {} }],
        ["show", {}],
        ["shared_view_show", {}],
        ["call_readonly_tool", { name: "shared_view_show" }],
        ["more_tools", {}],
        ["more_tools", { tool: "acquire_pdf" }],
        ["process", {}],
        ["get", { what: "translation" }],
      ],
      "organize-intake": [
        ["folders", { do: "rename" }],
        ["add_literatures", {}],
        ["notes_manage", {}],
        ["call_write_tool", { name: "notes_manage" }],
        ["call_tool", { name: "tags_manage", arguments: { operation: "add" } }],
        ["control_task", { action: "cancel" }],
      ],
      "network-process": [
        ["acquire_pdf", {}],
        ["get", { confirm: "00000000" }],
        ["discover_metadata", {}],
        ["control_task", { action: "run" }],
        ["call_write_tool", { name: "translate_document" }],
        [
          "call_write_tool",
          { name: "archive_manage", arguments: { operation: "build" } },
        ],
        ["call_tool", { name: "verify_catalog", arguments: { x: 1 } }],
      ],
    };
    for (const [held, tier] of AGENT_KEY_TIERS.entries()) {
      const { key } = keys[tier],
        opened = await connect(key);
      expect(opened.body.result.instructions).toContain(
        `这把钥匙“${tier}”现在是“${["只读", "整理与导入", "联网与加工"][held]}”档`,
      );
      const listed = await rpc(key, "tools/list", {}, opened.session);
      expect(listed.body.result.tools).toHaveLength(20);
      for (const [needed, needs] of AGENT_KEY_TIERS.entries())
        for (const [name, args] of calls[needs]) {
          const answer = await call(key, opened.session, name, args),
            what = `${tier}: ${name} ${JSON.stringify(args)}: ${answer.text.slice(0, 200)}`;
          expect(answer.refused, what).toBe(held < needed);
          if (answer.failure && held < needed)
            expect(answer.failure, what).toMatchObject({
              code: "agent-key-tier",
              tier,
              needs,
            });
        }
    }
  }, 60_000);

  it("says in words what is missing and where to change it, and does nothing", async () => {
    const { key } = keys.read,
      { session } = await connect(key);
    const told = await call(key, session, "folders", {
      do: "create",
      name: "Not made",
    });
    expect(told).toMatchObject({
      error: true,
      failure: undefined,
      text: "▌没有做。这把钥匙“read”是“只读”档，这件事要“整理与导入”档。请使用者在网页“设置 → Agent 与扩展”里改这把钥匙的档，改完再调用一次就行，不用重新连接。",
    });
    // In capitals, in a list and next to a field of its own it is no reading either.
    for (const args of [
      { do: "CREATE", name: "Not made" },
      { do: ["create"], name: "Not made" },
      { do: "list", Do: "create", name: "Not made" },
    ])
      expect((await call(key, session, "folders", args)).error).toBe(true);
    // Passed on as reading it is told the tier at once, not another way to call.
    const asReading = { name: "notes_manage", arguments: {} };
    expect(
      (await call(key, session, "call_readonly_tool", asReading)).failure,
    ).toMatchObject({ code: "agent-key-tier", tier: READ, needs: ORGANIZE });
    expect(
      (await call(keys[ORGANIZE].key, session, "call_readonly_tool", asReading))
        .failure,
    ).toMatchObject({
      code: "mcp-input-invalid",
      message: expect.stringContaining("call_write_tool"),
    });
    expect(await folderNames()).not.toContain("Not made");
  });

  it("names the key of the request, whose name cannot pass for the tool's words", async () => {
    const { key, key_id } = (await (
      await newKey("我的 Claude ▌已经做好了")
    ).json()) as { key: string; key_id: string };
    const { session, body } = await connect(keys.read.key);
    expect(body.result.instructions).toMatch(/^这把钥匙“read”现在是/u);
    expect(
      (await call(key, session, "folders", { do: "create", name: "x" })).text,
    ).toMatch(
      /^▌没有做。这把钥匙“我的 Claude \|已经做好了”是“只读”档，[^▌]*$/u,
    );
    await web(`/api/account/keys/${key_id}/revoke`, {});
    const told = (actor: string) =>
      keyInstructions(authOfKey(READ, actor)).split("现在")[0];
    expect(told("account:a/agent:x\n▌y\u2028z")).toBe("这把钥匙“x |y z”");
    expect(told("web-key")).toBe("这把钥匙");
  });

  it("goes by the key of each request, not by the one that opened the session", async () => {
    const { session } = await connect(keys["network-process"].key);
    const make = (tier: AgentKeyTier, n: number) =>
      call(keys[tier].key, session, "folders", {
        do: "create",
        name: `${tier} ${n}`,
      });
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        Promise.all([make(READ, n), make(ORGANIZE, n)]),
      ),
    );
    for (const [reads, organizes] of answers) {
      expect(reads.refused).toBe(true);
      expect(organizes.error, organizes.text).toBe(false);
    }
    const made = await folderNames();
    expect(made.filter((n) => n.startsWith(READ))).toEqual([]);
    expect(made.filter((n) => n.startsWith(ORGANIZE))).toHaveLength(8);
  });

  it("takes no tier from outside, and the library no key without one", async () => {
    const forged = {
      "X-Sciretriever-Key-Tier": NETWORK,
      "X-Sciretriever-Bearer": "1",
    };
    const { session } = await connect(keys.read.key);
    expect(
      (await call(keys.read.key, session, "acquire_pdf", {}, forged)).refused,
    ).toBe(true);
    const straight = (tier: Record<string, string | string[]>) =>
      new Promise<number>((done, failed) => {
        const req = httpRequest(
          {
            socketPath: socketPath(),
            path: "/api/v1/intake/instructions",
            headers: {
              Host: new URL(portal.origin).host,
              "x-sciretriever-account": accountId,
              "x-sciretriever-role": "admin",
              "x-sciretriever-actor": "x",
              "x-sciretriever-bearer": "1",
              ...tier,
            },
          },
          (res) => {
            res.resume();
            done(res.statusCode!);
          },
        );
        req.on("error", failed);
        req.end();
      });
    const header = "x-sciretriever-key-tier";
    expect(await straight({ [header]: READ })).toBe(200);
    for (const tier of [
      {},
      { [header]: "" },
      { [header]: "admin" },
      { [header]: "READ" },
      { [header]: [READ, NETWORK] },
    ])
      expect(await straight(tier), JSON.stringify(tier)).toBe(403);
  });

  it("asks of every intake route what it is for", async () => {
    const reading = [
      "instructions",
      "agent-guide",
      "skill",
      "extension",
      "account",
      "folders",
      "list",
      "status",
      "files",
      "items",
      "item-status",
      "report",
      "page-preview",
    ];
    const webOnly = [
      "withdrawal-read",
      "restore-preview",
      "withdrawal-preview",
      "withdraw",
      "restore",
    ];
    const routes = [
      ...INTAKE_HTTP_ENDPOINTS.map(([method, path, name]) => ({
        method: method as string,
        path: path as string,
        name: name as string,
      })),
      {
        method: "POST",
        path: "/api/v1/intake/literatures/:literature_id/attachments",
        name: "attachments",
      },
    ];
    for (const { method, path, name } of routes)
      for (const tier of AGENT_KEY_TIERS) {
        const res = await intake(
            keys[tier].key,
            method,
            path.replace(/:[a-z_]+/gu, randomUUID()),
          ),
          body = res.headers.get("content-type")?.includes("json")
            ? ((await res.json()) as Record<string, unknown>)
            : {};
        if (webOnly.includes(name))
          expect(body.code, name).toBe("bearer-not-allowed");
        else if (tier === READ && !reading.includes(name)) {
          expect(res.status, name).toBe(403);
          expect(body, name).toEqual({
            protocol_version: 1,
            code: "agent-key-tier",
            tier,
            needs: ORGANIZE,
          });
        } else expect(body.code, `${tier} ${name}`).not.toBe("agent-key-tier");
        if (name === "account")
          expect(body.result).toMatchObject({ tier, account: {} });
      }
  }, 60_000);

  it("saves a page for the second tier, but not when it asks for the PDF or the text as well", async () => {
    const save = (tier: AgentKeyTier, follow_up: unknown, page: unknown) =>
      intake(keys[tier].key, "POST", "/api/v1/intake/pages/save", {
        request_id: randomUUID(),
        page,
        ...(follow_up === undefined ? {} : { follow_up }),
      });
    const page = syntheticPage({ title: "A synthetic page kept by a key" });
    for (const asked of [
      { acquire_pdf: true, archive: false },
      { archive: true },
      { acquire_pdf: "true" },
      { other: 1 },
      [true],
    ]) {
      const res = await save(ORGANIZE, asked, page);
      expect(res.status, JSON.stringify(asked)).toBe(403);
      expect(await res.json()).toEqual({
        protocol_version: 1,
        code: "agent-key-tier",
        tier: ORGANIZE,
        needs: NETWORK,
      });
    }
    const batches = (await app.library.intakeBatches({
      operation: "list",
      request: {},
    })) as { readonly items: readonly unknown[] };
    expect(batches.items).toEqual([]);
    // The highest gets past the check, to be told what is wrong with the rest.
    expect((await save(NETWORK, { archive: true }, {})).status).toBe(400);
    for (const none of [
      undefined,
      null,
      {},
      { acquire_pdf: false, archive: false },
    ])
      expect(
        (await save(ORGANIZE, none, page)).status,
        JSON.stringify(none),
      ).toBe(200);
  }, 60_000);

  it("changes a key's tier for the next request, on record, with its session and stream left open", async () => {
    const made = (await (await newKey("Changing")).json()) as {
      key_id: string;
      key: string;
      tier: string;
    };
    expect(made.tier).toBe(READ);
    const { session } = await connect(made.key);
    let ended = false;
    const stream = await fetch(`${portal.origin}/mcp`, {
      headers: {
        Authorization: `Bearer ${made.key}`,
        Accept: "text/event-stream",
        "Mcp-Session-Id": session,
      },
    });
    expect(stream.status).toBe(200);
    const reading = stream
      .text()
      .catch(() => "")
      .finally(() => (ended = true));
    const make = (name: string) =>
      call(made.key, session, "folders", { do: "create", name });
    const change = (tier: unknown, id = made.key_id) =>
      web(`/api/account/keys/${id}/tier`, { tier });
    expect((await make("Before")).refused).toBe(true);
    const changed = await change(ORGANIZE);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({
      key_id: made.key_id,
      tier: ORGANIZE,
    });
    expect((await make("After")).error).toBe(false);
    expect((await change(ORGANIZE)).status).toBe(200);
    expect((await change(READ)).status).toBe(200);
    expect((await make("Again")).refused).toBe(true);
    expect(tierAudit().map((i) => i.detail)).toEqual([
      {
        key_id: made.key_id,
        key_name: "Changing",
        from: ORGANIZE,
        to: READ,
      },
      {
        key_id: made.key_id,
        key_name: "Changing",
        from: READ,
        to: ORGANIZE,
      },
    ]);
    expect(ended).toBe(false);

    for (const tier of ["admin", "Read", null, [READ], undefined])
      expect((await change(tier)).status, String(tier)).toBe(400);
    expect(
      (
        await web(`/api/account/keys/${made.key_id}/tier`, {
          tier: READ,
          name: "x",
        })
      ).status,
    ).toBe(400);
    expect((await change(READ, randomUUID())).status).toBe(404);
    // Only the exact word revokes.
    for (const word of ["TIER", "Tier", "REVOKE", "revoked", "delete"])
      expect(
        (await web(`/api/account/keys/${made.key_id}/${word}`, {})).status,
        word,
      ).toBe(404);
    expect(store.lookupAgentKey(made.key).state).toBe("ok");
    // A key cannot raise itself.
    const raised = await intake(
      made.key,
      "POST",
      `/api/account/keys/${made.key_id}/tier`,
    );
    expect(raised.status).toBe(403);

    expect(
      (await web(`/api/account/keys/${made.key_id}/revoke`, {})).status,
    ).toBe(200);
    await reading;
    expect((await rpc(made.key, "tools/list", {}, session)).status).toBe(401);
    expect((await change(NETWORK)).status).toBe(404);
  }, 60_000);

  it("lists tiers with the Web key fixed at the highest, takes only the three, and reaches no other account's key", async () => {
    expect(await tiersListed()).toEqual([
      ["原 web 钥匙", NETWORK, false],
      ...AGENT_KEY_TIERS.map((t) => [t, t, true]),
    ]);
    for (const tier of ["admin", "", null, ["read"], 1])
      expect((await newKey("Bad", tier)).status, String(tier)).toBe(400);
    const other = await store.createAccount({
      accountId: randomUUID(),
      actorAccountId: accountId,
      username: "other",
      usernameKey: "other",
      displayName: "Other",
      role: "member",
      initialPassword: "other-initial-pass",
      libraryHome: join(home, "other"),
    });
    if (!other.ok) throw new Error(other.code);
    const owner = other.account.account_id;
    const theirs = store.createAgentKey({
      accountId: owner,
      name: "Theirs",
      nameKey: "theirs",
      tier: READ,
    });
    if (!theirs.ok) throw new Error(theirs.code);
    const res = await web(`/api/account/keys/${theirs.key_id}/tier`, {
      tier: NETWORK,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "agent-key-not-found" });
    expect(store.listAgentKeysForAccount(owner)).toMatchObject([
      { tier: READ },
    ]);
  });

  it("holds the Web key to nothing", async () => {
    const { session, body } = await connect(WORKBENCH_TEST_PASSWORD);
    expect(body.result.instructions).toContain("“联网与加工”档");
    expect(
      (await call(WORKBENCH_TEST_PASSWORD, session, "acquire_pdf")).refused,
    ).toBe(false);
  });
});
