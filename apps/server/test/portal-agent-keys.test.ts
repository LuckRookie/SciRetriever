import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  ACCOUNTS_SCHEMA_VERSION,
  AccountStore,
  accountsDbPath,
  enterAccountMaintenance,
} from "../src/workbench/account-store.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const servers: { server: WebSupervisor; dirs: string[] }[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const item of servers.splice(0)) {
    await item.server.close();
    for (const dir of item.dirs) {
      await rm(dir, { recursive: true, force: true });
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startPortalWithDataRoot(
  options: Partial<Parameters<typeof startWebSupervisor>[0]> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-ak-home-"));
  const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-ak-data-"));
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  const configPath = join(home, ".sciretriever", "config.toml");
  const initialConfig = [
    "[paths]",
    `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
    `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
    "[execution]",
    "max_concurrency = 1",
    "[sources.acquisition]",
    'mode = "custom"',
    "providers = []",
    "[accounts]",
    `data_root = ${JSON.stringify(dataRoot)}`,
    "",
  ].join("\n");
  await writeFile(configPath, initialConfig, { mode: 0o600 });
  const server = await startWebSupervisor({
    home,
    port: 0,
    access: workbenchTestAccess,
    workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
    ...options,
  });
  servers.push({ server, dirs: [home, dataRoot] });
  const origin = new URL(
    server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
  ).origin;
  return { home, dataRoot, configPath, server, origin };
}

async function attachClient(origin: string, authCookie: string) {
  const root = await fetch(origin, { headers: { Cookie: authCookie } });
  expect(root.status).toBe(200);
  const wbCookie = root.headers
    .getSetCookie()
    .map((s) => s.split(";")[0]!)
    .join("; ");
  const cookie = `${authCookie}; ${wbCookie}`;
  const init = await fetch(`${origin}/api/clients`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: cookie,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(init.status).toBe(201);
  const grant = (await init.json()) as { client_id: string; csrf: string };
  const call = (
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) => {
    const sep = path.includes("?") ? "&" : "?";
    return fetch(`${origin}${path}${sep}client_id=${grant.client_id}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        ...(body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "X-Workbench-Csrf": grant.csrf,
            }),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  return { authCookie, cookie, grant, call };
}

async function loginAndChangeInitialPassword(
  origin: string,
  username: string,
  initialPassword: string,
  nextPassword: string,
): Promise<string> {
  const authCookie = await portalLogin(origin, username, initialPassword);
  const res = await fetch(`${origin}/api/account/password`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: authCookie,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      current_password: initialPassword,
      new_password: nextPassword,
    }),
  });
  expect(res.status).toBe(200);
  return authCookie;
}

async function createMember(
  adminCall: Awaited<ReturnType<typeof attachClient>>["call"],
  username: string,
  displayName: string,
  initialPassword: string,
): Promise<string> {
  const res = await adminCall("/api/accounts", {
    username,
    display_name: displayName,
    role: "member",
    initial_password: initialPassword,
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { account: { id: string } };
  return body.account.id;
}

async function mcpPost(
  origin: string,
  bearer: string,
  payload: Record<string, unknown>,
  sessionId?: string,
) {
  return fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify(payload),
  });
}

async function openMcpSse(
  origin: string,
  bearer: string,
  sessionId: string,
): Promise<{ closed: Promise<void>; destroy: () => void }> {
  const url = new URL(`${origin}/mcp`);
  return new Promise((resolveOpen, rejectOpen) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "GET",
        headers: {
          Authorization: `Bearer ${bearer}`,
          Accept: "text/event-stream",
          "Mcp-Session-Id": sessionId,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          rejectOpen(new Error(`Expected SSE 200, got ${res.statusCode}`));
          res.resume();
          return;
        }
        const closed = new Promise<void>((resolveClosed) => {
          res.on("end", () => resolveClosed());
          res.on("close", () => resolveClosed());
          res.on("error", () => resolveClosed());
        });
        res.resume();
        resolveOpen({
          closed,
          destroy: () => {
            req.destroy();
          },
        });
      },
    );
    req.on("error", (err) => rejectOpen(err));
    req.end();
  });
}

function seedPaperBibtex(title: string, doi: string): string {
  return `@article{k_${doi.replace(/[^a-z0-9]/gi, "_")}, title={${title}}, author={Author, A.}, year={2024}, doi={${doi}}}\n`;
}

async function* stdinBytes(text: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(text, "utf8");
}

describe("Accounts Phase 2: Agent keys & maintenance audit", () => {
  it("atomically upgrades an existing v1 accounts.sqlite to v2 without losing accounts or sessions", async () => {
    const home = await makeTempDir("sciretriever-v1-upgrade-");
    const dbPath = accountsDbPath(home);
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });

    const adminId = randomUUID();
    const memberId = randomUUID();
    const sessionId = randomUUID();
    const sessionToken = randomBytes(32).toString("base64url");
    const salt = randomBytes(16);
    const hash = scryptSync("v1-admin-pass-123", salt, 32, {
      N: 16384,
      r: 8,
      p: 1,
    });
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 86_400_000).toISOString();

    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE account_schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE account_schema_additions(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;
      CREATE TABLE accounts(
        account_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_key TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','member')),
        status TEXT NOT NULL CHECK(status IN ('active','disabled')),
        library_home TEXT NOT NULL UNIQUE,
        password_salt BLOB NOT NULL,
        password_hash BLOB NOT NULL,
        must_change_password INTEGER NOT NULL CHECK(must_change_password IN (0,1)),
        created_at TEXT NOT NULL,
        password_changed_at TEXT NOT NULL,
        last_login_at TEXT
      ) STRICT;
      CREATE TABLE account_sessions(
        session_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        token_sha256 BLOB NOT NULL UNIQUE,
        browser TEXT, os TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE account_audit(
        audit_id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        actor_account_id TEXT,
        action TEXT NOT NULL,
        target_account_id TEXT,
        detail_json TEXT NOT NULL
      ) STRICT;
      INSERT INTO account_schema_meta(key, value) VALUES('schema_version', '1');
    `);
    v1.prepare(`INSERT INTO accounts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
      adminId,
      "admin",
      "admin",
      "管理员",
      "admin",
      "active",
      resolve(home),
      salt,
      hash,
      0,
      nowIso,
      nowIso,
    );
    v1.prepare(`INSERT INTO accounts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
      memberId,
      "alice",
      "alice",
      "Alice",
      "member",
      "active",
      join(home, "alice-lib"),
      salt,
      hash,
      0,
      nowIso,
      nowIso,
    );
    v1.prepare(
      `INSERT INTO account_sessions VALUES(?,?,?,NULL,NULL,?,?,?)`,
    ).run(
      sessionId,
      memberId,
      createHash("sha256").update(sessionToken).digest(),
      nowIso,
      nowIso,
      expiresIso,
    );
    v1.close();
    await chmod(dbPath, 0o600);

    const store = await AccountStore.open(home, {
      initialKey: "unused-existing-db",
      keySource: "configured-password",
    });
    try {
      expect(store.schemaVersion).toBe(ACCOUNTS_SCHEMA_VERSION);
      expect(store.schemaVersion).toBeGreaterThanOrEqual(2);
      expect(
        store
          .listAccounts()
          .map((a) => a.username)
          .sort(),
      ).toEqual(["admin", "alice"]);
      const lookedUp = store.lookupSession(sessionToken);
      expect(lookedUp.state).toBe("ok");
      if (lookedUp.state === "ok") {
        expect(lookedUp.authenticated.account.account_id).toBe(memberId);
      }

      const created = store.createAgentKey({
        accountId: memberId,
        name: "My-Agent",
        nameKey: "my-agent",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error("expected ok");
      expect(created.key).toMatch(/^sra_[A-Za-z0-9_-]{43}$/u);
      const lookedUpKey = store.lookupAgentKey(created.key);
      expect(lookedUpKey.state).toBe("ok");
      if (lookedUpKey.state === "ok") {
        expect(lookedUpKey.authenticated.key.key_id).toBe(created.key_id);
      }
    } finally {
      store.close();
    }

    // Verify DB schema artifacts and that plaintext is not persisted.
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const additions = check
        .prepare("SELECT name FROM account_schema_additions")
        .all() as { name: string }[];
      expect(additions.map((r) => r.name)).toContain("agent-keys-v2");
      const indexes = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('agent_keys_active_name','account_audit_target_at')",
        )
        .all() as { name: string }[];
      expect(indexes.map((r) => r.name).sort()).toEqual([
        "account_audit_target_at",
        "agent_keys_active_name",
      ]);
      const keyRow = check
        .prepare("SELECT key_sha256 FROM agent_keys")
        .get() as { key_sha256: Uint8Array };
      expect(keyRow.key_sha256.byteLength).toBe(32);
    } finally {
      check.close();
    }
  });

  it("manages Agent keys (limits, case-insensitive names, legacy admin row, Bearer refusal) and paginated self-scoped audit", async () => {
    const { origin } = await startPortalWithDataRoot();
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);

    // Admin sees non-revocable "原 web 钥匙" row.
    const adminKeysRes = await admin.call("/api/account/keys");
    expect(adminKeysRes.status).toBe(200);
    const adminKeysBody = (await adminKeysRes.json()) as {
      keys: {
        kind?: string;
        name: string;
        key_file?: string;
        revocable: boolean;
      }[];
    };
    expect(adminKeysBody.keys).toHaveLength(1);
    expect(adminKeysBody.keys[0]).toMatchObject({
      kind: "key-file",
      name: "原 web 钥匙",
      revocable: false,
    });
    expect(adminKeysBody.keys[0]!.key_file).toMatch(/web-key$/u);

    const aliceId = await createMember(
      admin.call,
      "alice",
      "Alice",
      "alice-init-pass-1",
    );
    await createMember(admin.call, "bob", "Bob", "bob-init-pass-1");

    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-pass-1",
      "alice-real-pass-1",
    );
    const alice = await attachClient(origin, aliceCookie);

    // Member does NOT see admin's legacy web key.
    const emptyList = await alice.call("/api/account/keys");
    expect(emptyList.status).toBe(200);
    expect((await emptyList.json()) as { keys: unknown[] }).toEqual({
      keys: [],
    });

    // Invalid names rejected.
    for (const badName of ["", "   ", "a".repeat(65), "bad\nname"]) {
      const r = await alice.call("/api/account/keys", { name: badName });
      expect(r.status).toBe(400);
    }

    // Create key & verify plaintext only appears on creation.
    const createRes = await alice.call("/api/account/keys", {
      name: "Lab-Bot",
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      key_id: string;
      name: string;
      key: string;
    };
    expect(created.name).toBe("Lab-Bot");
    expect(created.key).toMatch(/^sra_[A-Za-z0-9_-]{43}$/u);

    const listRes = await alice.call("/api/account/keys");
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.key);
    const listJson = JSON.parse(listText) as {
      keys: {
        key_id: string;
        name: string;
        created_at: string;
        last_used_at: string | null;
      }[];
    };
    expect(listJson.keys).toHaveLength(1);
    expect(listJson.keys[0]!.key_id).toBe(created.key_id);
    expect(listJson.keys[0]!.last_used_at).toBeNull();

    // Case-insensitive duplicate active name rejected.
    const dupRes = await alice.call("/api/account/keys", { name: "lab-bot" });
    expect(dupRes.status).toBe(409);
    expect((await dupRes.json()) as { code: string }).toEqual({
      code: "agent-key-name-exists",
    });

    // Bearer key cannot create/list/revoke keys or read audit.
    for (const [method, path] of [
      ["GET", "/api/account/keys"],
      ["POST", "/api/account/keys"],
      ["POST", `/api/account/keys/${created.key_id}/revoke`],
      ["GET", "/api/account/audit"],
    ] as const) {
      const blocked = await fetch(`${origin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${created.key}`,
          ...(method === "POST"
            ? { "Content-Type": "application/json", Origin: origin }
            : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(blocked.status).toBe(403);
      expect((await blocked.json()) as { code: string }).toMatchObject({
        code: "bearer-not-allowed",
      });
    }

    // Admin cannot revoke Alice's key via /api/account/keys/<id>/revoke.
    const crossRevoke = await admin.call(
      `/api/account/keys/${created.key_id}/revoke`,
      {},
    );
    expect(crossRevoke.status).toBe(404);

    // Fill up to 20 active keys -> 21st rejected -> revoke one -> can create & reuse name.
    for (let i = 2; i <= 20; i++) {
      const r = await alice.call("/api/account/keys", { name: `key-${i}` });
      expect(r.status).toBe(201);
    }
    const overLimit = await alice.call("/api/account/keys", { name: "key-21" });
    expect(overLimit.status).toBe(409);
    expect((await overLimit.json()) as { code: string }).toEqual({
      code: "agent-key-limit",
    });

    const revokeRes = await alice.call(
      `/api/account/keys/${created.key_id}/revoke`,
      {},
    );
    expect(revokeRes.status).toBe(200);
    const reuseName = await alice.call("/api/account/keys", {
      name: "lab-bot",
    });
    expect(reuseName.status).toBe(201);

    // Audit records: admin disables, re-enables, resets password for Alice (and Bob).
    expect(
      (await admin.call(`/api/accounts/${aliceId}/disable`, {})).status,
    ).toBe(200);
    expect(
      (await admin.call(`/api/accounts/${aliceId}/enable`, {})).status,
    ).toBe(200);
    expect(
      (
        await admin.call(`/api/accounts/${aliceId}/reset-password`, {
          new_password: "alice-reset-pass-2",
        })
      ).status,
    ).toBe(200);

    const aliceCookie2 = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-reset-pass-2",
      "alice-real-pass-2",
    );
    const alice2 = await attachClient(origin, aliceCookie2);

    const seenActions: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs = cursor
        ? `limit=2&cursor=${encodeURIComponent(cursor)}`
        : "limit=2";
      const pageRes = await alice2.call(`/api/account/audit?${qs}`);
      expect(pageRes.status).toBe(200);
      const page = (await pageRes.json()) as {
        items: {
          audit_id: string;
          at: string;
          action: string;
          actor_name: string | null;
          detail: Record<string, unknown>;
        }[];
        next_cursor: string | null;
      };
      expect(page.items.length).toBeLessThanOrEqual(2);
      for (const item of page.items) {
        seenActions.push(item.action);
        // Never leaks Bob's creation audit (which has username: "bob").
        expect(item.detail.username).not.toBe("bob");
      }
      cursor = page.next_cursor;
      pages++;
    } while (cursor && pages < 20);

    expect(pages).toBeGreaterThanOrEqual(3);
    expect(seenActions).toContain("account.disable");
    expect(seenActions).toContain("account.enable");
    expect(seenActions).toContain("account.reset-password");
    expect(seenActions).toContain("account.change-password");
    expect(seenActions).toContain("account.create");
  }, 60_000);

  it("authenticates sra_ keys on /mcp & /api/v1/intake/*, isolates libraries, tracks actor & last_used_at, and severs SSE streams on revoke/disable", async () => {
    const { origin } = await startPortalWithDataRoot();
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);

    const aliceId = await createMember(
      admin.call,
      "alice",
      "Alice",
      "alice-init-pass-1",
    );
    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-pass-1",
      "alice-real-pass-1",
    );
    const alice = await attachClient(origin, aliceCookie);

    const key1Body = (await (
      await alice.call("/api/account/keys", { name: "科研助手" })
    ).json()) as { key_id: string; key: string };
    const key2Body = (await (
      await alice.call("/api/account/keys", { name: "第二钥匙" })
    ).json()) as { key_id: string; key: string };

    const intakePost = (path: string, bearer: string, request: unknown) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: JSON.stringify({ protocol_version: 1, request }),
      });

    // Admin imports 1 paper via admin's original web key (proves legacy key still works!).
    const adminBatchRes = await intakePost(
      "/api/v1/intake/batches",
      WORKBENCH_TEST_PASSWORD,
      { format: "bibtex", source: null, scope: "admin-seed" },
    );
    expect(adminBatchRes.status).toBe(200);
    const adminBatchId = (
      (await adminBatchRes.json()) as {
        result: { batch: { batch_id: string } };
      }
    ).result.batch.batch_id;
    expect(
      (
        await intakePost(
          `/api/v1/intake/batches/${adminBatchId}/data`,
          WORKBENCH_TEST_PASSWORD,
          {
            sequence: 0,
            data: seedPaperBibtex("Admin Only Paper", "10.1000/admin-only-1"),
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await intakePost(
          `/api/v1/intake/batches/${adminBatchId}/preview`,
          WORKBENCH_TEST_PASSWORD,
          {},
        )
      ).status,
    ).toBe(200);

    // Alice uses key1 on /api/v1/intake/* & /mcp (starts library on demand if needed).
    const instrRes = await fetch(`${origin}/api/v1/intake/instructions`, {
      headers: { Authorization: `Bearer ${key1Body.key}` },
    });
    expect(instrRes.status).toBe(200);

    // Alice creates an intake batch via key1 -> succeeds and writes into Alice's library.
    const aliceBatchRes = await intakePost(
      "/api/v1/intake/batches",
      key1Body.key,
      { format: "bibtex", source: null, scope: "alice-seed" },
    );
    expect(aliceBatchRes.status).toBe(200);
    const aliceBatchId = (
      (await aliceBatchRes.json()) as {
        result: { batch: { batch_id: string } };
      }
    ).result.batch.batch_id;
    expect(
      (
        await intakePost(
          `/api/v1/intake/batches/${aliceBatchId}/data`,
          key1Body.key,
          {
            sequence: 0,
            data: seedPaperBibtex(
              "Alice Private Paper",
              "10.1000/alice-priv-1",
            ),
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await intakePost(
          `/api/v1/intake/batches/${aliceBatchId}/preview`,
          key1Body.key,
          {},
        )
      ).status,
    ).toBe(200);

    // Check key1 last_used_at was persisted.
    const aliceKeys = (await (
      await alice.call("/api/account/keys")
    ).json()) as {
      keys: { key_id: string; last_used_at: string | null }[];
    };
    const key1Meta = aliceKeys.keys.find((k) => k.key_id === key1Body.key_id);
    expect(key1Meta?.last_used_at).toBeTruthy();

    // Verify isolation & actor attribution via MCP: Alice's key sees Alice's paper, NOT admin's paper.
    const init1 = await mcpPost(origin, key1Body.key, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    expect(init1.status).toBe(200);
    const sid1 = init1.headers.get("mcp-session-id")!;
    expect(sid1).toBeTruthy();

    expect(
      (
        await mcpPost(
          origin,
          key1Body.key,
          { jsonrpc: "2.0", method: "notifications/initialized" },
          sid1,
        )
      ).status,
    ).toBeLessThan(300);

    // Perform an MCP write (folders_manage create) and verify operation-history records `account:<aliceId>/agent:科研助手`.
    const folderCreate = await mcpPost(
      origin,
      key1Body.key,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "folders_manage",
          arguments: {
            operation: "create",
            request: { name: "AgentFolder", parent_id: null },
          },
        },
      },
      sid1,
    );
    expect(folderCreate.status).toBe(200);
    expect(await folderCreate.text()).not.toContain('"isError":true');

    const opsRes = await alice.call(
      "/api/v1/query/operation-history",
      {
        protocol_version: 1,
        request: { limit: 20 },
      },
      { "X-Sciretriever-Protocol-Version": "1" },
    );
    expect(opsRes.status).toBe(200);
    const opsJson = (await opsRes.json()) as {
      result: { items: { actor: string }[] };
    };
    expect(opsJson.result.items.map((item) => item.actor)).toContain(
      `account:${aliceId}/agent:科研助手`,
    );

    // Wait briefly for intake batch completion, then search via MCP.
    let foundAlicePaper = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const searchRes = await mcpPost(
        origin,
        key1Body.key,
        {
          jsonrpc: "2.0",
          id: 10 + attempt,
          method: "tools/call",
          params: {
            name: "search_library",
            arguments: { query: {} },
          },
        },
        sid1,
      );
      expect(searchRes.status).toBe(200);
      const bodyText = await searchRes.text();
      expect(bodyText).not.toContain("Admin Only Paper");
      if (bodyText.includes("Alice Private Paper")) {
        foundAlicePaper = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(foundAlicePaper).toBe(true);

    // Open MCP SSE stream with key1, revoke key1 -> SSE disconnects immediately & key1 becomes 401.
    const sse1 = await openMcpSse(origin, key1Body.key, sid1);
    const revokeRes = await alice.call(
      `/api/account/keys/${key1Body.key_id}/revoke`,
      {},
    );
    expect(revokeRes.status).toBe(200);
    await Promise.race([
      sse1.closed,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("SSE did not close on key revoke")),
          3000,
        ),
      ),
    ]);
    sse1.destroy();

    const afterRevoke = await fetch(`${origin}/api/v1/intake/instructions`, {
      headers: { Authorization: `Bearer ${key1Body.key}` },
    });
    expect(afterRevoke.status).toBe(401);
    expect((await afterRevoke.json()) as { code: string }).toMatchObject({
      code: "login-failed",
    });

    // Open MCP SSE stream with key2, admin disables Alice -> SSE disconnects immediately & key2 becomes 401.
    const init2 = await mcpPost(origin, key2Body.key, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test2", version: "1" },
      },
    });
    expect(init2.status).toBe(200);
    const sid2 = init2.headers.get("mcp-session-id")!;
    const sse2 = await openMcpSse(origin, key2Body.key, sid2);

    expect(
      (await admin.call(`/api/accounts/${aliceId}/disable`, {})).status,
    ).toBe(200);
    await Promise.race([
      sse2.closed,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("SSE did not close on account disable")),
          3000,
        ),
      ),
    ]);
    sse2.destroy();

    const whileDisabled = await fetch(`${origin}/api/v1/intake/instructions`, {
      headers: { Authorization: `Bearer ${key2Body.key}` },
    });
    expect(whileDisabled.status).toBe(401);

    // Re-enable Alice -> key2 works again, revoked key1 stays 401!
    expect(
      (await admin.call(`/api/accounts/${aliceId}/enable`, {})).status,
    ).toBe(200);
    const afterEnable = await fetch(`${origin}/api/v1/intake/instructions`, {
      headers: { Authorization: `Bearer ${key2Body.key}` },
    });
    expect(afterEnable.status).toBe(200);

    const key1StillDead = await fetch(`${origin}/api/v1/intake/instructions`, {
      headers: { Authorization: `Bearer ${key1Body.key}` },
    });
    expect(key1StillDead.status).toBe(401);
  }, 60_000);

  it("tells a key whose account it belongs to, and nothing else, for the browser extension (technical 10 §9.4)", async () => {
    const { origin } = await startPortalWithDataRoot();
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);
    const adminSelf = (await (await admin.call("/api/account")).json()) as {
      username: string;
      display_name: string;
    };
    await createMember(admin.call, "alice", "爱丽丝", "alice-init-pass-1");
    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-pass-1",
      "alice-real-pass-1",
    );
    const alice = await attachClient(origin, aliceCookie);
    const key = (await (
      await alice.call("/api/account/keys", { name: "浏览器扩展" })
    ).json()) as { key_id: string; key: string };
    const whose = (bearer: string, request: unknown = {}) =>
      fetch(`${origin}/api/v1/intake/account`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: JSON.stringify({ protocol_version: 1, request }),
      });

    // A member's own key: that member, display name and username only.
    const member = await whose(key.key);
    expect(member.status).toBe(200);
    expect(await member.json()).toEqual({
      protocol_version: 1,
      result: { account: { display_name: "爱丽丝", username: "alice" } },
    });
    // The operator's Web key belongs to the administrator.
    const operator = await whose(WORKBENCH_TEST_PASSWORD);
    expect(operator.status).toBe(200);
    expect(await operator.json()).toEqual({
      protocol_version: 1,
      result: {
        account: {
          display_name: adminSelf.display_name,
          username: "admin",
        },
      },
    });
    expect((await whose(key.key, { username: "admin" })).status).toBe(400);
    // A wrong or revoked key is refused like any intake request.
    for (const bearer of ["sra_not-a-real-key", "wrong-web-key"]) {
      const refused = await whose(bearer);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({
        protocol_version: 1,
        code: "login-failed",
      });
    }
    expect(
      (await alice.call(`/api/account/keys/${key.key_id}/revoke`, {})).status,
    ).toBe(200);
    expect((await whose(key.key)).status).toBe(401);
    // A Web session does not use it: the Web asks /api/account.
    expect((await alice.call("/api/v1/intake/account", {})).status).toBe(403);
  }, 60_000);

  it("runs CLI and stdio MCP with --account, records maintenance-enter audit without argument values, and refuses on audit failure", async () => {
    const systemHome = await makeTempDir("sciretriever-cli-sys-");
    const aliceLibrary = await makeTempDir("sciretriever-cli-alice-");
    await mkdir(join(systemHome, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(systemHome, ".sciretriever", "config.toml"),
      [
        "[paths]",
        `catalog_path = ${JSON.stringify(join(systemHome, ".sciretriever", "catalog.sqlite"))}`,
        `artifact_root = ${JSON.stringify(join(systemHome, ".sciretriever", "artifacts"))}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const store = await AccountStore.open(systemHome, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    const admin = store.findAdminAccount()!;
    const aliceCreated = await store.createAccount({
      accountId: randomUUID(),
      actorAccountId: admin.account_id,
      username: "alice",
      usernameKey: "alice",
      displayName: "Alice",
      role: "member",
      initialPassword: "alice-init-pass-1",
      libraryHome: aliceLibrary,
    });
    if (!aliceCreated.ok) throw new Error("failed to create alice");
    const aliceId = aliceCreated.account.account_id;
    store.close();

    // Seed 1 paper in admin's library and 2 papers in Alice's library.
    const seedAdmin = await runCli(
      ["import", "metadata", "bibtex", "-", "--json"],
      {
        home: systemHome,
        stdin: stdinBytes(
          seedPaperBibtex("Admin CLI Paper", "10.1000/cli-admin-1"),
        ),
      },
    );
    expect(seedAdmin.code).toBe(0);

    const seedAlice = await runCli(
      ["--account", "alice", "import", "metadata", "bibtex", "-", "--json"],
      {
        home: systemHome,
        stdin: stdinBytes(
          seedPaperBibtex("Alice CLI Paper One", "10.1000/cli-alice-1") +
            seedPaperBibtex("Alice CLI Paper Two", "10.1000/cli-alice-2"),
        ),
      },
    );
    expect(seedAlice.code).toBe(0);

    // 1. Default CLI (no --account) accesses admin's library (1 paper) and adds NO maintenance-enter row.
    let err = "";
    const adminCli = await runCli(
      ["literature", "counts", "--request", "-", "--json"],
      {
        home: systemHome,
        stdin: stdinBytes(JSON.stringify({ query: {} })),
        stdout: () => {},
        stderr: (t) => {
          err += t;
        },
      },
    );
    expect(adminCli.code, err).toBe(0);
    expect((adminCli.value as { result: { total: number } }).result.total).toBe(
      1,
    );

    // 2. CLI with --account alice accesses Alice's library (2 papers) and writes maintenance-enter.
    err = "";
    const aliceCli = await runCli(
      [
        "--account",
        "alice",
        "literature",
        "counts",
        "--request",
        "-",
        "--json",
      ],
      {
        home: systemHome,
        stdin: stdinBytes(JSON.stringify({ query: {} })),
        stdout: () => {},
        stderr: (t) => {
          err += t;
        },
      },
    );
    expect(aliceCli.code, err).toBe(0);
    expect((aliceCli.value as { result: { total: number } }).result.total).toBe(
      2,
    );

    // 3. CLI search with --account does NOT record query argument text in audit detail.
    err = "";
    const searchCli = await runCli(
      [
        "--account",
        "alice",
        "literature",
        "search",
        "sensitive-secret-argument-xyz",
        "--json",
      ],
      {
        home: systemHome,
        stdout: () => {},
        stderr: (t) => {
          err += t;
        },
      },
    );
    expect(searchCli.code, err).toBe(0);

    // 4. Non-existent account fails with account-not-found.
    err = "";
    const missingCli = await runCli(
      [
        "--account",
        "nobody",
        "literature",
        "counts",
        "--request",
        "-",
        "--json",
      ],
      {
        home: systemHome,
        stdin: stdinBytes(JSON.stringify({ query: {} })),
        stderr: (t) => {
          err += t;
        },
      },
    );
    expect(missingCli.code).toBe(4);
    expect(JSON.parse(err).code).toBe("account-not-found");

    // Verify maintenance-enter audit rows in accounts.sqlite.
    const auditStore = await AccountStore.open(systemHome, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    try {
      const page = auditStore.listAuditForAccount(aliceId, { limit: 20 });
      expect(page.ok).toBe(true);
      if (!page.ok) throw new Error("expected ok");
      const maintRows = page.page.items.filter(
        (item) => item.action === "maintenance-enter",
      );
      expect(maintRows).toHaveLength(3);
      expect(maintRows.map((r) => r.detail.command).sort()).toEqual([
        "import metadata",
        "literature counts",
        "literature search",
      ]);
      for (const row of maintRows) {
        expect(typeof row.detail.os_user).toBe("string");
        expect(String(row.detail.os_user).length).toBeGreaterThan(0);
        expect(JSON.stringify(row.detail)).not.toContain(
          "sensitive-secret-argument-xyz",
        );
      }

      // Admin has no maintenance-enter row.
      const adminAudit = auditStore.listAuditForAccount(admin.account_id, {
        limit: 20,
      });
      expect(adminAudit.ok).toBe(true);
      if (adminAudit.ok) {
        expect(
          adminAudit.page.items.filter((r) => r.action === "maintenance-enter"),
        ).toHaveLength(0);
      }
    } finally {
      auditStore.close();
    }

    // 5. Stdio MCP with --account context reads Alice's library with system config.
    const target = await enterAccountMaintenance({
      systemHome,
      username: "alice",
      command: "mcp",
    });
    const mcp = createMcpServer({
      home: target.libraryHome,
      systemHome: target.systemHome,
    });
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "cli-account-test", version: "1" });
    await mcp.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    try {
      const searchResult = await mcpClient.callTool({
        name: "search_library",
        arguments: { query: {} },
      });
      const text = JSON.stringify(searchResult);
      expect(text).toContain("Alice CLI Paper One");
      expect(text).toContain("Alice CLI Paper Two");
      expect(text).not.toContain("Admin CLI Paper");
    } finally {
      await mcpClient.close();
      await mcp.close();
    }

    // 6. Audit write failure (read-only accounts.sqlite) refuses to run command.
    const dbPath = accountsDbPath(systemHome);
    const dbDir = join(systemHome, ".sciretriever");
    await chmod(dbPath, 0o400);
    await chmod(dbDir, 0o500);
    try {
      err = "";
      let out = "";
      const refused = await runCli(
        [
          "--account",
          "alice",
          "literature",
          "counts",
          "--request",
          "-",
          "--json",
        ],
        {
          home: systemHome,
          stdin: stdinBytes(JSON.stringify({ query: {} })),
          stdout: (t) => {
            out += t;
          },
          stderr: (t) => {
            err += t;
          },
        },
      );
      expect(refused.code).toBe(4);
      expect(out).toBe("");
      expect(JSON.parse(err).code).toBe("maintenance-audit-failed");
    } finally {
      await chmod(dbDir, 0o700);
      await chmod(dbPath, 0o600);
    }
  }, 60_000);
});
