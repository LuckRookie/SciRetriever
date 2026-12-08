import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  isQuotaExhaustedError,
  QuotaExhaustedError,
  type PortalQuotaClient,
  type PortalUsageReport,
  type QuotaCategory,
} from "../src/application/portal-gate.js";
import { ArchiveOrchestrator } from "../src/archive/orchestrator.js";
import { createApplication } from "../src/bootstrap/application.js";
import {
  AccountConfigurationError,
  validateAccountLayerObject,
} from "../src/configuration/account-layer.js";
import {
  ConfigurationBoundaryError,
  parseConfiguration,
  parseToml,
} from "../src/configuration/index.js";
import { renderConfigurationText } from "../src/configuration/owner.js";
import {
  ACCOUNTS_SCHEMA_VERSION,
  AccountStore,
  accountsDbPath,
  computeAgentsUsageAmount,
  localYearMonth,
  summarizeUsageCategory,
} from "../src/workbench/account-store.js";
import {
  startPortalHttp,
  type PortalHttpServer,
} from "../src/workbench/portal-http.js";
import { IpcPortalResourceClient } from "../src/cli/portal-resource-ipc.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
} from "./workbench-auth-fixture.js";

const tempDirs: string[] = [];
const openStores: AccountStore[] = [];
const openPortals: PortalHttpServer[] = [];

afterEach(async () => {
  for (const portal of openPortals.splice(0)) {
    await portal.close();
  }
  for (const store of openStores.splice(0)) {
    store.close();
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

describe("Account quota configuration (spec §11.1)", () => {
  it("defaults default_agents_quota and default_parsing_quota to null and omits unset keys on render", () => {
    const cfg = parseConfiguration("");
    expect(cfg.accounts.default_agents_quota).toBeNull();
    expect(cfg.accounts.default_parsing_quota).toBeNull();
    expect(renderConfigurationText(cfg)).not.toContain("[accounts]");
  });

  it("parses non-negative integers including 0 and round-trips through render", () => {
    const cfg = parseConfiguration(`
[accounts]
default_agents_quota = 20000000
default_parsing_quota = 0

[accounts.model_weights]
"openai/gpt-5" = 2.0
`);
    expect(cfg.accounts.default_agents_quota).toBe(20_000_000);
    expect(cfg.accounts.default_parsing_quota).toBe(0);
    expect(cfg.accounts.model_weights["openai/gpt-5"]).toBe(2.0);
    const rendered = renderConfigurationText(cfg);
    expect(rendered).toContain('"default_agents_quota" = 20000000');
    expect(rendered).toContain('"default_parsing_quota" = 0');
    const reparsed = parseConfiguration(rendered);
    expect(reparsed.accounts.default_agents_quota).toBe(20_000_000);
    expect(reparsed.accounts.default_parsing_quota).toBe(0);
  });

  it("rejects invalid default quota values and forbids [accounts] in member account-layer config", () => {
    for (const bad of [
      "[accounts]\ndefault_agents_quota = -1\n",
      "[accounts]\ndefault_parsing_quota = -5\n",
      "[accounts]\ndefault_agents_quota = 1.5\n",
      '[accounts]\ndefault_agents_quota = "100"\n',
    ]) {
      expect(() => parseConfiguration(bad)).toThrow(ConfigurationBoundaryError);
    }
    expect(() =>
      validateAccountLayerObject(
        parseToml("[accounts]\ndefault_agents_quota = 100\n"),
      ),
    ).toThrow(AccountConfigurationError);
  });
});

describe("AccountStore v2 -> v3 upgrade, conversion & warning math (spec §11.3)", () => {
  it("upgrades an existing v2 accounts.sqlite to v3 in one transaction without losing existing rows", async () => {
    const home = await makeTempDir("sciretriever-acct-v2-");
    const dotDir = join(home, ".sciretriever");
    await mkdir(dotDir, { recursive: true, mode: 0o700 });
    const dbPath = accountsDbPath(home);

    // Build an authentic v2 database directly via DatabaseSync.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE account_schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE account_schema_additions(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;
      CREATE TABLE accounts(
        account_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_key TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
        status TEXT NOT NULL CHECK(status IN ('active', 'disabled')),
        library_home TEXT NOT NULL UNIQUE,
        password_salt BLOB NOT NULL,
        password_hash BLOB NOT NULL,
        must_change_password INTEGER NOT NULL CHECK(must_change_password IN (0, 1)),
        created_at TEXT NOT NULL,
        password_changed_at TEXT NOT NULL,
        last_login_at TEXT
      ) STRICT;
      CREATE TABLE account_sessions(
        session_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        token_sha256 BLOB NOT NULL UNIQUE,
        browser TEXT,
        os TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE account_audit(
        audit_id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        actor_account_id TEXT REFERENCES accounts(account_id),
        action TEXT NOT NULL,
        target_account_id TEXT REFERENCES accounts(account_id),
        detail_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE agent_keys(
        key_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        key_sha256 BLOB NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      ) STRICT;
    `);
    const now = "2026-11-01T00:00:00.000Z";
    raw
      .prepare(
        "INSERT INTO account_schema_meta(key, value) VALUES('schema_version', '2')",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO account_schema_additions(name, applied_at) VALUES('agent-keys-v2', ?)",
      )
      .run(now);
    raw
      .prepare(
        `INSERT INTO accounts(
           account_id, username, username_key, display_name, role, status,
           library_home, password_salt, password_hash, must_change_password,
           created_at, password_changed_at, last_login_at
         ) VALUES(?, 'admin', 'admin', 'Admin', 'admin', 'active', ?, ?, ?, 0, ?, ?, NULL)`,
      )
      .run(
        "00000000-0000-4000-8000-000000000001",
        home,
        Buffer.alloc(16, 1),
        Buffer.alloc(32, 2),
        now,
        now,
      );
    raw.close();

    const store = await AccountStore.open(home, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    openStores.push(store);

    expect(store.schemaVersion).toBe(ACCOUNTS_SCHEMA_VERSION);
    expect(store.schemaVersion).toBe(3);
    const admin = store.findAdminAccount();
    expect(admin?.account_id).toBe("00000000-0000-4000-8000-000000000001");
    expect(admin?.username).toBe("admin");

    // Verify new tables, schema_version, and additions directly on SQLite.
    store.close();
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const version = verify
        .prepare(
          "SELECT value FROM account_schema_meta WHERE key = 'schema_version'",
        )
        .get() as { value: string };
      expect(version.value).toBe("3");
      const additions = (
        verify
          .prepare("SELECT name FROM account_schema_additions ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(additions).toEqual(["agent-keys-v2", "quotas-usage-v3"]);
      const tables = (
        verify
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('account_quotas','usage_monthly','usage_entries') ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toEqual([
        "account_quotas",
        "usage_entries",
        "usage_monthly",
      ]);
    } finally {
      verify.close();
    }
  });

  it("converts agents token usage with weight (weight 2.0, 100+50 -> 300) and rounds fractions up", () => {
    expect(computeAgentsUsageAmount(100, 50, 2.0)).toBe(300);
    expect(computeAgentsUsageAmount(100, 50, 1.0)).toBe(150);
    expect(computeAgentsUsageAmount(1, 0, 1.5)).toBe(2);
    expect(computeAgentsUsageAmount(100, 0, 1.1)).toBe(110);
    expect(computeAgentsUsageAmount(0, 0, 2.0)).toBe(0);
  });

  it("reports warning: true at 80% and exhausted: true at 100% or limit 0", () => {
    expect(summarizeUsageCategory("agents", 79, 100)).toEqual({
      category: "agents",
      used: 79,
      limit: 100,
      limit_source: "default",
      warning: false,
      exhausted: false,
    });
    expect(summarizeUsageCategory("agents", 80, 100, "account")).toEqual({
      category: "agents",
      used: 80,
      limit: 100,
      limit_source: "account",
      warning: true,
      exhausted: false,
    });
    expect(summarizeUsageCategory("agents", 100, 100)).toEqual({
      category: "agents",
      used: 100,
      limit: 100,
      limit_source: "default",
      warning: true,
      exhausted: true,
    });
    expect(summarizeUsageCategory("parsing", 0, 0)).toEqual({
      category: "parsing",
      used: 0,
      limit: 0,
      limit_source: "default",
      warning: false,
      exhausted: true,
    });
    expect(summarizeUsageCategory("agents", 99999, null, "account")).toEqual({
      category: "agents",
      used: 99999,
      limit: null,
      limit_source: "account",
      warning: false,
      exhausted: false,
    });
  });

  it("records usage_entries + usage_monthly atomically and supports override, null unlimited, and reset", async () => {
    const home = await makeTempDir("sciretriever-acct-v3-");
    const store = await AccountStore.open(home, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    openStores.push(store);
    const admin = store.findAdminAccount()!;

    const month = localYearMonth(new Date(2026, 10, 15)); // 2026-11 local
    expect(month).toBe("2026-11");

    const rec1 = store.recordUsage({
      accountId: admin.account_id,
      month,
      at: "2026-11-15T10:00:00.000Z",
      category: "agents",
      amount: computeAgentsUsageAmount(100, 50, 2.0),
      jobId: "job-1",
      literatureId: "lit-1",
      step: "archive-metadata",
      modelRef: "openai/gpt-5",
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(rec1.used).toBe(300);

    const rec2 = store.recordUsage({
      accountId: admin.account_id,
      month,
      at: "2026-11-15T10:05:00.000Z",
      category: "agents",
      amount: 100,
      modelRef: "openai/gpt-5",
      inputTokens: 50,
      outputTokens: 0,
    });
    expect(rec2.used).toBe(400);

    // Default limit 500 -> 400/500 = 80% -> warning: true, exhausted: false.
    const summaryDefault = store.getUsageSummary(admin.account_id, month, {
      agents: 500,
      parsing: 10,
    });
    expect(summaryDefault.categories[0]).toEqual({
      category: "agents",
      used: 400,
      limit: 500,
      limit_source: "default",
      warning: true,
      exhausted: false,
    });

    // Explicit NULL override -> unlimited despite system default 500, limit_source === "account".
    const setUnlimited = store.setAccountQuotas({
      targetAccountId: admin.account_id,
      actorAccountId: admin.account_id,
      agents: null,
    });
    expect(setUnlimited).toEqual({ ok: true, changed: ["agents"] });
    expect(
      store.getUsageSummary(admin.account_id, month, {
        agents: 500,
        parsing: 10,
      }).categories[0],
    ).toMatchObject({
      category: "agents",
      limit: null,
      limit_source: "account",
    });
    expect(store.checkQuota(admin.account_id, month, "agents", 500)).toEqual({
      allowed: true,
      used: 400,
      limit: null,
    });

    // Reset falls back to system default 500, limit_source === "default".
    const resetRes = store.setAccountQuotas({
      targetAccountId: admin.account_id,
      actorAccountId: admin.account_id,
      reset: ["agents"],
    });
    expect(resetRes).toEqual({ ok: true, changed: ["agents"] });
    expect(
      store.getUsageSummary(admin.account_id, month, {
        agents: 500,
        parsing: 10,
      }).categories[0],
    ).toMatchObject({
      category: "agents",
      limit: 500,
      limit_source: "default",
    });
    expect(store.checkQuota(admin.account_id, month, "agents", 500)).toEqual({
      allowed: true,
      used: 400,
      limit: 500,
    });

    // Audit recorded `account.set-quota`.
    const audit = store.listAuditForAccount(admin.account_id, { limit: 10 });
    expect(audit.ok).toBe(true);
    if (audit.ok) {
      const actions = audit.page.items.map((item) => item.action);
      expect(actions.filter((a) => a === "account.set-quota").length).toBe(2);
    }
  });
});

describe("Portal HTTP quota routes, audit & member 403 (spec §11.4)", () => {
  it("serves GET /api/account/usage, adds usage to GET /api/accounts, enforces admin-only on POST /api/accounts/<id>/quota, and writes audit", async () => {
    const home = await makeTempDir("sciretriever-portal-quota-http-");
    const memberHome = await makeTempDir("sciretriever-portal-quota-member-");
    const store = await AccountStore.open(home, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    openStores.push(store);
    const admin = store.findAdminAccount()!;

    const createdMember = await store.createAccount({
      accountId: "00000000-0000-4000-8000-000000000010",
      username: "alice",
      usernameKey: "alice",
      displayName: "Alice",
      role: "member",
      libraryHome: memberHome,
      initialPassword: "alice-init-password",
      actorAccountId: admin.account_id,
    });
    expect(createdMember.ok).toBe(true);
    const aliceId = "00000000-0000-4000-8000-000000000010";
    // Clear must_change_password for Alice so she can access normal endpoints.
    await store.changePassword({
      accountId: aliceId,
      currentSessionId: "none",
      newPassword: "alice-next-password",
    });

    const month = localYearMonth();
    store.recordUsage({
      accountId: aliceId,
      month,
      at: new Date().toISOString(),
      category: "agents",
      amount: 80,
      modelRef: "openai/gpt-5",
      inputTokens: 40,
      outputTokens: 0,
    });

    const quotaChangedCalls: Array<{
      accountId: string;
      categories: readonly string[];
    }> = [];

    const portal = await startPortalHttp({
      home,
      host: "127.0.0.1",
      port: 0,
      store,
      adminKey: WORKBENCH_TEST_PASSWORD,
      authAssets: new Map(),
      resolveLibrarySocket: async () => null,
      verifyClient: async (_accountId, _sessionId, clientId, csrf) => {
        if (clientId !== "test-client") {
          return { ok: false, reason: "client-required" };
        }
        if (csrf !== undefined && csrf !== "test-csrf") {
          return { ok: false, reason: "csrf-required" };
        }
        return { ok: true };
      },
      onSessionRevoked: () => undefined,
      getAccountUsage: async (accountId) => ({
        ...store.getUsageSummary(accountId, month, {
          agents: 100,
          parsing: 10,
        }),
        services: { parsing: "system", agents: "system" },
      }),
      onQuotaChanged: (accountId, categories) => {
        quotaChangedCalls.push({ accountId, categories });
      },
      accounts: {
        getLibraryStatus: async () => ({
          open: false,
          busy: false,
          failed: false,
        }),
        prepareNewMemberLibrary: async () => ({
          ok: false,
          code: "accounts-data-root-unsupported",
        }),
        cleanupFailedLibraryDir: async () => undefined,
        closeLibraryNow: async () => undefined,
        reopenLibrary: async () => ({
          open: false,
          busy: false,
          failed: false,
        }),
      },
    });
    openPortals.push(portal);

    const adminCookie = await portalLogin(
      portal.origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const aliceCookie = await portalLogin(
      portal.origin,
      "alice",
      "alice-next-password",
    );

    // 1. Alice reads GET /api/account/usage -> 80/100 => warning: true, exhausted: false.
    const aliceUsageRes = await fetch(`${portal.origin}/api/account/usage`, {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceUsageRes.status).toBe(200);
    const aliceUsage = (await aliceUsageRes.json()) as {
      month: string;
      categories: Array<{
        category: string;
        used: number;
        limit: number | null;
        warning: boolean;
        exhausted: boolean;
      }>;
      services: { agents: string; parsing: string };
    };
    expect(aliceUsage.month).toBe(month);
    expect(aliceUsage.services).toEqual({
      agents: "system",
      parsing: "system",
    });
    expect(aliceUsage.categories).toEqual([
      {
        category: "agents",
        used: 80,
        limit: 100,
        limit_source: "default",
        warning: true,
        exhausted: false,
      },
      {
        category: "parsing",
        used: 0,
        limit: 10,
        limit_source: "default",
        warning: false,
        exhausted: false,
      },
    ]);

    // 2. Member calling POST /api/accounts/<id>/quota returns 403.
    const memberForbidden = await fetch(
      `${portal.origin}/api/accounts/${aliceId}/quota?client_id=test-client`,
      {
        method: "POST",
        headers: {
          Origin: portal.origin,
          Cookie: aliceCookie,
          "Content-Type": "application/json",
          "X-Workbench-Csrf": "test-csrf",
        },
        body: JSON.stringify({ agents: 1000 }),
      },
    );
    expect(memberForbidden.status).toBe(403);
    expect(await memberForbidden.json()).toEqual({ code: "admin-only" });

    // 3. Admin missing CSRF returns 403.
    const missingCsrf = await fetch(
      `${portal.origin}/api/accounts/${aliceId}/quota?client_id=test-client`,
      {
        method: "POST",
        headers: {
          Origin: portal.origin,
          Cookie: adminCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ agents: 1000 }),
      },
    );
    expect(missingCsrf.status).toBe(403);

    // 4. Admin updates Alice's quota to { agents: 500, parsing: null }.
    const setRes = await fetch(
      `${portal.origin}/api/accounts/${aliceId}/quota?client_id=test-client`,
      {
        method: "POST",
        headers: {
          Origin: portal.origin,
          Cookie: adminCookie,
          "Content-Type": "application/json",
          "X-Workbench-Csrf": "test-csrf",
        },
        body: JSON.stringify({ agents: 500, parsing: null }),
      },
    );
    expect(setRes.status).toBe(200);
    const setBody = (await setRes.json()) as {
      account_id: string;
      usage: {
        categories: Array<{
          category: string;
          limit: number | null;
          limit_source: string;
          warning: boolean;
        }>;
      };
    };
    expect(setBody.account_id).toBe(aliceId);
    expect(setBody.usage.categories[0]!.limit).toBe(500);
    expect(setBody.usage.categories[0]!.limit_source).toBe("account");
    expect(setBody.usage.categories[0]!.warning).toBe(false);
    expect(setBody.usage.categories[1]!.limit).toBeNull();
    expect(setBody.usage.categories[1]!.limit_source).toBe("account");
    expect(quotaChangedCalls).toEqual([
      { accountId: aliceId, categories: ["agents", "parsing"] },
    ]);

    // 5. GET /api/accounts includes `usage` with `limit_source` on each row.
    const listRes = await fetch(
      `${portal.origin}/api/accounts?client_id=test-client`,
      { headers: { Cookie: adminCookie } },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      accounts: Array<{
        id: string;
        usage: {
          month: string;
          categories: Array<{
            category: string;
            used: number;
            limit: number | null;
            limit_source: string;
          }>;
        };
      }>;
    };
    const aliceRow = listBody.accounts.find((a) => a.id === aliceId);
    expect(aliceRow?.usage.month).toBe(month);
    expect(aliceRow?.usage.categories[0]).toMatchObject({
      category: "agents",
      used: 80,
      limit: 500,
      limit_source: "account",
    });
    expect(aliceRow?.usage.categories[1]).toMatchObject({
      category: "parsing",
      used: 0,
      limit: null,
      limit_source: "account",
    });
    const adminRow = listBody.accounts.find((a) => a.id === admin.account_id);
    expect(adminRow?.usage.categories[0]!.limit_source).toBe("default");
    expect(adminRow?.usage.categories[1]!.limit_source).toBe("default");

    // GET /api/account/usage for Alice also reflects `limit_source: "account"`.
    const aliceUsageSet = (await (
      await fetch(`${portal.origin}/api/account/usage`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as {
      categories: Array<{ category: string; limit_source: string }>;
    };
    expect(aliceUsageSet.categories[0]!.limit_source).toBe("account");
    expect(aliceUsageSet.categories[1]!.limit_source).toBe("account");

    // 6. Audit for Alice contains `account.set-quota`.
    const auditRes = await fetch(
      `${portal.origin}/api/account/audit?client_id=test-client`,
      { headers: { Cookie: aliceCookie } },
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      items: Array<{ action: string; detail: Record<string, unknown> }>;
    };
    expect(
      auditBody.items.some(
        (item) =>
          item.action === "account.set-quota" &&
          item.detail.agents === 500 &&
          item.detail.parsing === null,
      ),
    ).toBe(true);

    // 7. Reset reverts back to defaults.
    const resetRes = await fetch(
      `${portal.origin}/api/accounts/${aliceId}/quota?client_id=test-client`,
      {
        method: "POST",
        headers: {
          Origin: portal.origin,
          Cookie: adminCookie,
          "Content-Type": "application/json",
          "X-Workbench-Csrf": "test-csrf",
        },
        body: JSON.stringify({ reset: ["agents", "parsing"] }),
      },
    );
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      usage: {
        categories: Array<{
          category: string;
          limit: number | null;
          limit_source: string;
        }>;
      };
    };
    expect(resetBody.usage.categories[0]!.limit).toBe(100);
    expect(resetBody.usage.categories[0]!.limit_source).toBe("default");
    expect(resetBody.usage.categories[1]!.limit).toBe(10);
    expect(resetBody.usage.categories[1]!.limit_source).toBe("default");

    const aliceUsageAfterReset = (await (
      await fetch(`${portal.origin}/api/account/usage`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as {
      categories: Array<{ category: string; limit_source: string }>;
    };
    expect(aliceUsageAfterReset.categories[0]!.limit_source).toBe("default");
    expect(aliceUsageAfterReset.categories[1]!.limit_source).toBe("default");
  });
});

describe("Worker-side self-configured Agents bypass & Archive step quota boundary (spec §11.3)", () => {
  it("member using account-layer Agents service records zero unified usage and is not quota-limited", async () => {
    const home = await makeTempDir("sciretriever-self-agents-");
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    const configToml = [
      "[paths]",
      `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
      `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
      "",
      "[providers.ownllm]",
      'api = "openai-chat-completions"',
      'base_url = "https://own-llm.example/v1"',
      "",
      '[models."ownllm/my-model"]',
      "stream = false",
      "",
      "[analyze]",
      'model = "ownllm/my-model"',
      "",
    ].join("\n");
    await writeFile(join(home, ".sciretriever", "config.toml"), configToml, {
      mode: 0o600,
    });
    await writeFile(
      join(home, ".sciretriever", "credentials.toml"),
      [
        "[providers.ownllm]",
        'api_key = "own-secret"',
        'origin = "https://own-llm.example"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const quotaChecks: QuotaCategory[] = [];
    const usageReports: PortalUsageReport[] = [];
    const portalQuota: PortalQuotaClient = {
      checkQuota: async (category) => {
        quotaChecks.push(category);
        return { allowed: false, used: 0, limit: 0 };
      },
      reportUsage: (entry) => {
        usageReports.push(entry);
      },
      onQuotaAvailable: () => () => undefined,
    };

    const parsedConfig = parseConfiguration(configToml);
    const app = await createApplication(home, {
      portalQuota,
      configurationSnapshot: {
        configuration: parsedConfig,
        revision: "test-rev",
        services: { agents: "account", parsing: "system" },
      },
      agentTransportFactory: () => async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({
            id: "chatcmpl-own-1",
            object: "chat.completion",
            model: "my-model",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({ translation: "own-ok" }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50 },
          }),
        ),
      }),
    });

    try {
      // Execute through the traced DshAgentRuntime directly.
      const res = await app.agents!.execute({
        role: "analysis",
        messages: [
          {
            role: "user",
            parts: [{ media_type: "text/plain", text: "Hello" }],
          },
        ],
        input_sha256: "a".repeat(64),
        required_capabilities: ["structured_text"],
        response_schema: {
          type: "object",
          properties: { translation: { type: "string" } },
          required: ["translation"],
          additionalProperties: false,
        },
      });
      expect(res.kind).toBe("structured");
      expect(quotaChecks).toEqual([]);
      expect(usageReports).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("IPC client forwards quota-check, usage, and quota-available cleanly", async () => {
    const sent: unknown[] = [];
    const client = new IpcPortalResourceClient((event) => {
      sent.push(event);
      if (event.event === "quota-check") {
        queueMicrotask(() => {
          client.handleCommand({
            command: "quota-check-result",
            request_id: event.request_id,
            allowed: false,
            used: 300,
            limit: 200,
          });
        });
      }
    });

    const check = await client.checkQuota("agents");
    expect(check).toEqual({ allowed: false, used: 300, limit: 200 });

    client.reportUsage({
      category: "agents",
      model_ref: "openai/gpt-5",
      input_tokens: 100,
      output_tokens: 50,
      job_id: "job-1",
      literature_id: "lit-1",
      step: "archive-metadata",
    });
    expect(sent.at(-1)).toMatchObject({
      event: "usage",
      category: "agents",
      model_ref: "openai/gpt-5",
      input_tokens: 100,
      output_tokens: 50,
    });

    const available: QuotaCategory[] = [];
    const unsub = client.onQuotaAvailable((cat) => available.push(cat));
    client.handleCommand({ command: "quota-available", category: "agents" });
    expect(available).toEqual(["agents"]);
    unsub();
    client.close();
  });

  it("ArchiveOrchestrator propagates QuotaExhaustedError between steps without marking the step failed", async () => {
    let checks = 0;
    const savedSteps: Array<{ step: string; status: string }> = [];
    const fakeDb = {
      archive: async (action: string, payload: Record<string, unknown>) => {
        if (action === "state") {
          return {
            status: "IN_PROGRESS",
            mode: "full",
            article_kind: "research-article",
            running: false,
            issues: [],
            parts: [
              {
                part: "main",
                asset_id: "asset-1",
                asset_sha256: "a".repeat(64),
                raw_profiles: ["vlm-engine"],
                format: "arranged-v2",
                text_level: "proofread",
                structure_satisfied: true,
                proofread_id: "pr-1",
                proofread_complete: true,
                document_version_id: "doc-1",
                structure_annotation_id: "ann-1",
                content_version: "cv-1",
                steps: [],
              },
            ],
          };
        }
        if (action === "step") {
          const receipt = payload.receipt as { step: string; status: string };
          savedSteps.push({ step: receipt.step, status: receipt.status });
        }
        return {};
      },
    } as unknown as import("../src/storage/sqlite/worker.js").SqliteWorker;

    let tagsCalled = false;
    const orchestrator = new ArchiveOrchestrator(fakeDb, {
      method_sha256: "b".repeat(64),
      checkQuota: async (category) => {
        checks++;
        if (checks >= 2) {
          throw new QuotaExhaustedError(category, 300, 200);
        }
      },
      text: {
        arrange: async () => ({ ok: true }),
        proofread: async () => ({ ok: true }),
        render: async () => ({ structure_satisfied: true }),
      },
      proofread: { build: async () => ({}) as never },
      documents: { publish: async () => ({}) as never },
      structure: { build: async () => ({}) as never },
      metadata: {
        build: async () =>
          ({ status: "ok", updated: [], missing: [] }) as never,
      },
      references: { build: async () => ({ total: 1 }) as never },
      tags: {
        state: async () => ({ version: 1 }) as never,
        assignment: async () =>
          ({
            items: [{ tag_id: "t1" }],
            assignment_sha256: "c".repeat(64),
          }) as never,
        build: async () => {
          tagsCalled = true;
          return {} as never;
        },
        consolidate: async () => ({}) as never,
      },
      metadataFields: {
        read: async () =>
          ({
            metadata_revision: 1,
            metadata_sha256: "d".repeat(64),
            literature: { metadata: {} },
          }) as never,
      },
    });

    await expect(
      orchestrator.buildLane1({
        schema_version: 2,
        literature_id: "00000000-0000-4000-8000-000000000001",
        mode: "full",
      }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExhaustedError(err));

    expect(tagsCalled).toBe(false);
    // metadata succeeded, tags did not even start or get recorded as failed!
    expect(
      savedSteps.some((s) => s.step === "metadata" && s.status === "done"),
    ).toBe(true);
    expect(
      savedSteps.some((s) => s.step === "tags" && s.status === "failed"),
    ).toBe(false);
  });
});
