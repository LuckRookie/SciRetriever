import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configuredAgentModels } from "../src/bootstrap/agent-models.js";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import {
  AccountConfigurationError,
  INTERNAL_SHARED_PROVIDER_PREFIX,
  synthesizeTwoLayerConfiguration,
  toInternalSharedProvider,
} from "../src/configuration/account-layer.js";
import {
  bundlePreview,
  parseCredentialText,
} from "../src/configuration/credentials.js";
import { parseConfiguration } from "../src/configuration/index.js";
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

async function startPortal(
  systemConfigToml: string,
  options: Partial<Parameters<typeof startWebSupervisor>[0]> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-2l-home-"));
  const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-2l-data-"));
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  const configPath = join(home, ".sciretriever", "config.toml");
  const fullConfig = [
    "[paths]",
    `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
    `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
    "[accounts]",
    `data_root = ${JSON.stringify(dataRoot)}`,
    systemConfigToml,
    "",
  ].join("\n");
  await writeFile(configPath, fullConfig, { mode: 0o600 });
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
  initialPassword: string,
): Promise<string> {
  const res = await adminCall("/api/accounts", {
    username,
    display_name: `User ${username}`,
    role: "member",
    initial_password: initialPassword,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { account: { id: string } }).account.id;
}

async function waitFor<T>(
  fn: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val !== undefined) return val;
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 80));
  }
}

describe("Accounts Phase 3: Two-layer configuration (parsing & Agents)", () => {
  it("synthesizes account-only [parsing], account-only Agents (without falling back to system models), and rejects invalid account layers", async () => {
    const systemConfig = parseConfiguration(`
[parsing]
connection_mode = "remote"
base_url = "https://sys-mineru.example/api"
model_identity = "sys-mineru"
remote_upload_authorized = true
shared = true

[providers.sys]
api = "openai-responses"
base_url = "https://sys-llm.example/v1"

[models."sys/m"]
reasoning = "default"
image = false
stream = true
shared = true

[models."sys/vlm"]
reasoning = "default"
image = true
stream = true

[analyze]
model = "sys/m"
max_input_bytes = 200000

[proofread]
model = "sys/m"
max_concurrent_pages = 4

[tags]
model = "sys/m"
consolidation_model = "sys/m"
backfill_model = "sys/m"
max_per_literature = 8

[browser]
enabled = true
profile = "default"
model = "sys/vlm"
`);
    const systemCredentials = parseCredentialText(`
[mineru]
bearer_token = "sys-mineru-token"
origin = "https://sys-mineru.example"

[providers.sys]
api_key = "sys-api-key"
origin = "https://sys-llm.example"
`);
    const sysRev = "a".repeat(64);

    // 1. Account layer has ONLY [parsing] -> parsing uses account, Agents uses system.
    const accParsing = await makeTempDir("sciretriever-2l-parsing-");
    await mkdir(join(accParsing, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(accParsing, ".sciretriever", "config.toml"),
      `[parsing]\nconnection_mode = "remote"\nbase_url = "https://alice-mineru.example/api"\nmodel_identity = "alice-mineru"\nremote_upload_authorized = true\n`,
      { mode: 0o600 },
    );
    const res1 = await synthesizeTwoLayerConfiguration({
      systemConfiguration: systemConfig,
      systemRevision: sysRev,
      systemCredentials,
      accountHome: accParsing,
    });
    expect(res1.services).toEqual({ parsing: "account", agents: "system" });
    expect(res1.configuration.parsing.base_url).toBe(
      "https://alice-mineru.example/api",
    );
    expect(res1.configuration.parsing.model_identity).toBe("alice-mineru");
    expect(res1.configuration.parsing.connection_mode).toBe("remote");
    // A member's own services must be remote: loopback parsing and plain-http
    // providers would point the server at services on the server itself.
    for (const [name, text] of [
      [
        "loopback-parsing",
        `[parsing]\nconnection_mode = "loopback"\nbase_url = "http://127.0.0.1:9001"\nmodel_identity = "m"\n`,
      ],
      [
        "http-provider",
        `[providers.x]\napi = "openai-responses"\nbase_url = "http://127.0.0.1:8080/v1"\n`,
      ],
    ] as const) {
      const home = await makeTempDir(`sciretriever-2l-${name}-`);
      await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
      await writeFile(join(home, ".sciretriever", "config.toml"), text, {
        mode: 0o600,
      });
      await expect(
        synthesizeTwoLayerConfiguration({
          systemConfiguration: systemConfig,
          systemRevision: sysRev,
          systemCredentials,
          accountHome: home,
        }),
      ).rejects.toMatchObject({ code: "account-configuration-invalid" });
    }
    const internalSys = toInternalSharedProvider("sys");
    expect(res1.configuration.providers[internalSys]?.base_url).toBe(
      "https://sys-llm.example/v1",
    );
    expect(res1.configuration.analyze.model).toBe(`${internalSys}/m`);
    expect(res1.assignments.find((a) => a.work === "analyze")).toMatchObject({
      model: "shared:sys/m",
      source: "shared",
      via: "admin-work",
      problem: null,
    });
    // System mineru credential is NOT leaked when parsing is account-owned;
    // system LLM key is bound under the internal shared provider name.
    const prev1 = bundlePreview(res1.credentials).sections;
    expect(prev1.some((s) => s.section === "mineru")).toBe(false);
    expect(prev1.some((s) => s.section === `providers.${internalSys}`)).toBe(
      true,
    );

    // 2. Account layer has [providers.x], [models."x/m"] (image = true), [defaults].model = "x/m":
    //    Per ADR 0082, every unchosen work uses member's own default model (`x/m`, via `own-default`),
    //    and system browser.model stays valid without polluting account models.
    const accAgents = await makeTempDir("sciretriever-2l-agents-");
    await mkdir(join(accAgents, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(accAgents, ".sciretriever", "config.toml"),
      `[providers.x]\napi = "openai-responses"\nbase_url = "https://x.example/v1"\n\n[models."x/m"]\nimage = true\nstream = true\n\n[defaults]\nmodel = "x/m"\n`,
      { mode: 0o600 },
    );
    await writeFile(
      join(accAgents, ".sciretriever", "credentials.toml"),
      `[providers.x]\napi_key = "x-secret"\norigin = "https://x.example"\n`,
      { mode: 0o600 },
    );
    const unsharedSystemConfig = parseConfiguration(`
[parsing]
connection_mode = "remote"
base_url = "https://sys-mineru.example/api"
model_identity = "sys-mineru"
remote_upload_authorized = true
shared = true

[providers.sys]
api = "openai-responses"
base_url = "https://sys-llm.example/v1"

[models."sys/m"]
reasoning = "default"
image = false
stream = true

[models."sys/vlm"]
reasoning = "default"
image = true
stream = true

[analyze]
model = "sys/m"
max_input_bytes = 200000

[proofread]
model = "sys/m"
max_concurrent_pages = 4

[tags]
model = "sys/m"
consolidation_model = "sys/m"
backfill_model = "sys/m"
max_per_literature = 8

[browser]
enabled = true
profile = "default"
model = "sys/vlm"
`);
    const res2 = await synthesizeTwoLayerConfiguration({
      systemConfiguration: unsharedSystemConfig,
      systemRevision: sysRev,
      systemCredentials,
      accountHome: accAgents,
    });
    expect(res2.services).toEqual({ parsing: "system", agents: "account" });
    expect(Object.keys(res2.configuration.providers)).toEqual(["x"]);
    expect(Object.keys(res2.configuration.models)).toEqual(["x/m"]);
    expect(res2.configuration.analyze.model).toBe("x/m");
    expect(res2.configuration.analyze.max_input_bytes).toBe(200000);
    expect(res2.configuration.tags.model).toBe("x/m");
    expect(res2.configuration.tags.max_per_literature).toBe(8);
    expect(res2.configuration.proofread.model).toBe("x/m");
    expect(res2.configuration.proofread.max_concurrent_pages).toBe(4);
    expect(res2.configuration.browser.model).toBe("sys/vlm");
    const agentRoles = configuredAgentModels(res2.configuration);
    expect(agentRoles.find((r) => r.role === "analysis")?.reference).toBe(
      "x/m",
    );
    expect(agentRoles.find((r) => r.role === "tagging")?.reference).toBe("x/m");
    expect(
      agentRoles.find((r) => r.role === "tag-consolidation")?.reference,
    ).toBe("x/m");
    expect(agentRoles.find((r) => r.role === "tag-backfill")?.reference).toBe(
      "x/m",
    );
    expect(agentRoles.find((r) => r.role === "proofreading")?.reference).toBe(
      "x/m",
    );
    const prev2 = bundlePreview(res2.credentials).sections;
    expect(prev2.some((s) => s.section === "providers.x")).toBe(true);
    expect(prev2.some((s) => s.section === "providers.sys")).toBe(false);
    expect(prev2.some((s) => s.section === "mineru")).toBe(true);

    // 3. Account layer referencing an unprefixed non-own model marks selection-unavailable
    //    without blocking boot (spec §10.3), while disallowed sections/fields/creds/modes/symlinks fail.
    const accMissingRef = await makeTempDir("sciretriever-2l-missingref-");
    await mkdir(join(accMissingRef, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(accMissingRef, ".sciretriever", "config.toml"),
      `[providers.x]\napi = "openai-responses"\nbase_url = "https://x.example/v1"\n[models."x/m"]\n[tags]\nmodel = "sys/m"\n`,
      { mode: 0o600 },
    );
    const resMissingRef = await synthesizeTwoLayerConfiguration({
      systemConfiguration: systemConfig,
      systemRevision: sysRev,
      systemCredentials,
      accountHome: accMissingRef,
    });
    expect(
      resMissingRef.assignments.find((a) => a.work === "tags"),
    ).toMatchObject({
      problem: "selection-unavailable",
      model: "shared:sys/m",
      via: "admin-work",
    });
    const expectInvalid = async (
      setup: (dir: string) => Promise<void>,
      expectedSubstring: string,
    ) => {
      const dir = await makeTempDir("sciretriever-2l-bad-");
      await mkdir(join(dir, ".sciretriever"), { mode: 0o700 });
      await setup(dir);
      await expect(
        synthesizeTwoLayerConfiguration({
          systemConfiguration: systemConfig,
          systemRevision: sysRev,
          systemCredentials,
          accountHome: dir,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof AccountConfigurationError &&
          err.code === "account-configuration-invalid" &&
          err.reason.includes(expectedSubstring),
      );
    };

    await expectInvalid(
      (dir) =>
        writeFile(
          join(dir, ".sciretriever", "config.toml"),
          `[network]\nproxy = "http://127.0.0.1:8888"\n`,
          { mode: 0o600 },
        ),
      "不允许自己配置的一节：network",
    );
    await expectInvalid(
      (dir) =>
        writeFile(
          join(dir, ".sciretriever", "config.toml"),
          `[providers.x]\napi = "openai-responses"\nbase_url = "https://x.example/v1"\n[models."x/m"]\n[analyze]\nmodel = "x/m"\nmax_input_bytes = 999\n`,
          { mode: 0o600 },
        ),
      "不允许自己配置的项：analyze.max_input_bytes",
    );
    await expectInvalid(
      (dir) =>
        writeFile(
          join(dir, ".sciretriever", "config.toml"),
          `[providers.x]\napi = "openai-responses"\nbase_url = "https://x.example/v1"\n[models."x/m"]\nshared = true\n`,
          { mode: 0o600 },
        ),
      "不允许自己配置的项：models.x/m.shared",
    );
    await expectInvalid(
      (dir) =>
        writeFile(
          join(dir, ".sciretriever", "credentials.toml"),
          `[proxy]\nbasic_auth = "u:p"\norigin = "http://127.0.0.1:8888"\n`,
          { mode: 0o600 },
        ),
      "不允许自己保存的密钥一节：proxy",
    );
    await expectInvalid(async (dir) => {
      const p = join(dir, ".sciretriever", "config.toml");
      await writeFile(p, `[parsing]\nmodel_identity = "m"\n`, { mode: 0o600 });
      await chmod(p, 0o644);
    }, "文件安全检查");
    await expectInvalid(async (dir) => {
      const real = join(dir, "real.toml");
      await writeFile(real, `[parsing]\nmodel_identity = "m"\n`, {
        mode: 0o600,
      });
      await symlink(real, join(dir, ".sciretriever", "config.toml"));
    }, "文件安全检查");
  });

  it("refuses worker startup on invalid account config, exposes failure reason in /api/accounts and /api/account without affecting other libraries", async () => {
    const { dataRoot, origin } = await startPortal("");
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);

    const aliceId = await createMember(admin.call, "alice", "alice-init-123");
    await createMember(admin.call, "bob", "bob-init-123");

    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-123",
      "alice-real-123",
    );
    const bobCookie = await loginAndChangeInitialPassword(
      origin,
      "bob",
      "bob-init-123",
      "bob-real-123",
    );

    // Put a disallowed [network] section into Alice's account config.toml.
    const aliceConfigPath = join(
      dataRoot,
      aliceId,
      ".sciretriever",
      "config.toml",
    );
    await writeFile(
      aliceConfigPath,
      `[network]\nproxy = "http://127.0.0.1:9999"\n`,
      { mode: 0o600 },
    );

    // Alice tries to open her library -> rejected with 503 + account-configuration-invalid.
    const aliceOpen = await fetch(`${origin}/api/view`, {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceOpen.status).toBe(503);
    const errBody = (await aliceOpen.json()) as {
      code: string;
      failure_code?: string;
      failure_reason?: string;
    };
    expect(errBody.code).toBe("library-unavailable");
    expect(errBody.failure_code).toBe("account-configuration-invalid");
    expect(errBody.failure_reason).toContain("不允许自己配置的一节：network");

    // Both GET /api/account (Alice) and GET /api/accounts (Admin) report the failure reason.
    const aliceAccount = (await (
      await fetch(`${origin}/api/account`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as {
      library?: {
        failed: boolean;
        failure_code?: string;
        failure_reason?: string;
      };
    };
    expect(aliceAccount.library).toMatchObject({
      open: false,
      busy: false,
      failed: true,
      failure_code: "account-configuration-invalid",
    });
    expect(aliceAccount.library?.failure_reason).toContain("network");

    const accountsRes = await admin.call("/api/accounts");
    expect(accountsRes.status).toBe(200);
    const accountsBody = (await accountsRes.json()) as {
      accounts: {
        id: string;
        library: {
          open: boolean;
          failed: boolean;
          failure_code?: string;
          failure_reason?: string;
        };
      }[];
    };
    const aliceEntry = accountsBody.accounts.find((a) => a.id === aliceId);
    expect(aliceEntry?.library).toMatchObject({
      open: false,
      failed: true,
      failure_code: "account-configuration-invalid",
    });

    // Admin and Bob's libraries are completely unaffected.
    expect((await admin.call("/api/configuration/read")).status).toBe(200);
    const bob = await attachClient(origin, bobCookie);
    expect((await bob.call("/api/configuration/read")).status).toBe(200);

    // Fix Alice's config, admin reopens -> Alice's library starts normally.
    await rm(aliceConfigPath);
    expect(
      (await admin.call(`/api/accounts/${aliceId}/reopen`, {})).status,
    ).toBe(200);
    const aliceOk = await attachClient(origin, aliceCookie);
    expect((await aliceOk.call("/api/configuration/read")).status).toBe(200);
  }, 60_000);

  it("lets a member save own Agents service & 0600 credentials, enforces admin-only on system fields/probes, applies only own worker (leaving admin & Bob PIDs unchanged), and resets back to unified config", async () => {
    const diagnostics: {
      code: string;
      generation: number;
      account_id?: string;
      pid?: number;
    }[] = [];
    const { dataRoot, configPath, origin, server } = await startPortal(
      `
[parsing]
connection_mode = "loopback"
base_url = "http://127.0.0.1:18081"
model_identity = "sys-mineru"
shared = true

[providers.sys]
api = "openai-responses"
base_url = "http://127.0.0.1:18080/v1"

[models."sys/m"]
reasoning = "default"
image = false
stream = true
shared = true

[analyze]
model = "sys/m"
max_input_bytes = 250000
`,
      {
        onDiagnostic: (d) => diagnostics.push(d),
      },
    );
    const systemConfigHashBefore = createHash("sha256")
      .update(await readFile(configPath))
      .digest("hex");

    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);
    const adminId = server.accountId;
    const adminPidBefore = server.ready.pid;

    const aliceId = await createMember(admin.call, "alice", "alice-init-123");
    const bobId = await createMember(admin.call, "bob", "bob-init-123");

    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-123",
      "alice-real-123",
    );
    const bobCookie = await loginAndChangeInitialPassword(
      origin,
      "bob",
      "bob-init-123",
      "bob-real-123",
    );
    const alice = await attachClient(origin, aliceCookie);
    const bob = await attachClient(origin, bobCookie);

    const latestReadyPid = (accountId: string) =>
      [...diagnostics]
        .reverse()
        .find(
          (d) => d.code === "web-worker-ready" && d.account_id === accountId,
        )?.pid;
    const alicePidGen1 = latestReadyPid(aliceId)!;
    const bobPidBefore = latestReadyPid(bobId)!;
    expect(alicePidGen1).toBeGreaterThan(0);
    expect(bobPidBefore).toBeGreaterThan(0);
    expect(alicePidGen1).not.toBe(adminPidBefore);
    expect(bobPidBefore).not.toBe(adminPidBefore);

    // 1. Initially Alice sees unified system config + services={parsing:"system", agents:"system"}.
    const read1 = (await (
      await alice.call("/api/configuration/read")
    ).json()) as {
      snapshot: {
        revision: string;
        configuration: Record<string, unknown>;
        services: { parsing: string; agents: string };
      };
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
      runtime_configuration_current: boolean;
    };
    expect(read1.services).toEqual({ parsing: "system", agents: "system" });
    expect(read1.runtime_services).toEqual({
      parsing: "system",
      agents: "system",
    });
    expect(read1.runtime_configuration_current).toBe(true);

    // 2. Member cannot save system-only sections, system-only fields, or probe unified services.
    expect(
      (
        await alice.call("/api/configuration/publish-json", {
          configuration: read1.snapshot.configuration,
          baseline: read1.snapshot.revision,
          sections: ["network"],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.call("/api/configuration/publish-json", {
          configuration: {
            ...read1.snapshot.configuration,
            analyze: {
              ...(read1.snapshot.configuration.analyze as object),
              max_input_bytes: 123456,
            },
          },
          baseline: read1.snapshot.revision,
          sections: ["analyze"],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.call("/api/configuration/probe", {
          owner: "parse",
          target: null,
          image: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.call("/api/configuration/probe", {
          owner: "provider",
          target: "sys",
          image: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.call("/api/configuration/credential", {
          edit: {
            namespace: "mineru",
            target: "mineru",
            kind: "set",
            value: "nope",
          },
          baseline: read1.snapshot.revision,
        })
      ).status,
    ).toBe(403);

    // 3. Alice saves her own Agents service (loopback provider + HTTPS provider) -> writes account layer only!
    const aliceCandidate = {
      ...read1.snapshot.configuration,
      providers: {
        myprov: {
          api: "openai-responses",
          base_url: "https://api.alice-model.example/v1",
        },
      },
      models: {
        "myprov/chat": {
          reasoning: "default",
          image: false,
          stream: true,
        },
      },
      defaults: {
        model: "myprov/chat",
      },
      analyze: {
        ...(read1.snapshot.configuration.analyze as object),
        model: "myprov/chat",
      },
    };
    const saveAgents = await alice.call("/api/configuration/publish-json", {
      configuration: aliceCandidate,
      baseline: read1.snapshot.revision,
      sections: ["providers", "models", "defaults", "analyze"],
    });
    expect(saveAgents.status).toBe(200);
    const savedBody = (await saveAgents.json()) as {
      snapshot: {
        revision: string;
        configuration: {
          providers: Record<string, { base_url: string }>;
          analyze: { model: string | null };
          tags: { model: string | null };
        };
        services: { parsing: string; agents: string };
      };
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
      runtime_configuration_current: boolean;
    };
    expect(savedBody.services).toEqual({
      parsing: "system",
      agents: "account",
    });
    expect(savedBody.runtime_services).toEqual({
      parsing: "system",
      agents: "system",
    });
    expect(savedBody.runtime_configuration_current).toBe(false);
    expect(Object.keys(savedBody.snapshot.configuration.providers)).toEqual([
      "myprov",
    ]);
    expect(savedBody.snapshot.configuration.analyze.model).toBe("myprov/chat");
    expect(savedBody.snapshot.configuration.tags.model).toBeNull();

    // Verify account config.toml exists with 0600 and system config.toml is untouched!
    const aliceConfigPath = join(
      dataRoot,
      aliceId,
      ".sciretriever",
      "config.toml",
    );
    const aliceCredPath = join(
      dataRoot,
      aliceId,
      ".sciretriever",
      "credentials.toml",
    );
    if (process.platform !== "win32") {
      expect((await stat(aliceConfigPath)).mode & 0o777).toBe(0o600);
    }
    expect(
      createHash("sha256")
        .update(await readFile(configPath))
        .digest("hex"),
    ).toBe(systemConfigHashBefore);

    // 4. Alice saves API key for her own provider -> 0600 credentials.toml, never echoed!
    const credRes = await alice.call("/api/configuration/credential", {
      edit: {
        namespace: "model",
        target: "myprov",
        kind: "set",
        value: "sk-alice-test-secret-value",
      },
      baseline: savedBody.snapshot.revision,
    });
    expect(credRes.status).toBe(200);
    const credText = await credRes.text();
    expect(credText).not.toContain("sk-alice-test-secret-value");
    if (process.platform !== "win32") {
      expect((await stat(aliceCredPath)).mode & 0o777).toBe(0o600);
    }

    // 5. Alice can probe her own Agents model (offline check: image=true on non-image model returns 200 blocked without network!),
    //    but STILL cannot probe system parsing or browser-model (403 admin-only).
    const ownProbe = await alice.call("/api/configuration/probe", {
      owner: "model",
      target: "myprov/chat",
      image: true,
    });
    expect(ownProbe.status).toBe(200);
    const ownProbeBody = (await ownProbe.json()) as {
      result: { outcome: string; reason: string };
    };
    expect(ownProbeBody.result.outcome).toBe("blocked");
    expect(ownProbeBody.result.reason).toBe("model-image-unsupported");

    expect(
      (
        await alice.call("/api/configuration/probe", {
          owner: "browser-model",
          target: null,
          image: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.call("/api/configuration/probe", {
          owner: "parse",
          target: null,
          image: false,
        })
      ).status,
    ).toBe(403);

    // 6. Alice applies configuration -> ONLY Alice's library worker restarts (gen 2);
    //    Admin's and Bob's worker PIDs stay identical!
    const dirBeforeApply = (await (
      await alice.call("/api/configuration/sources")
    ).json()) as {
      result: { binding_revision: string; runtime: { runtime_id: string } };
    };
    const applyRes = await alice.call("/api/configuration/apply", {
      request_id: randomUUID(),
      runtime_id: dirBeforeApply.result.runtime.runtime_id,
      target_binding_revision: dirBeforeApply.result.binding_revision,
    });
    expect(applyRes.status).toBe(202);

    const aliceGen2 = await waitFor(() =>
      diagnostics.find(
        (d) =>
          d.code === "web-worker-ready" &&
          d.account_id === aliceId &&
          d.generation >= 2,
      ),
    );
    expect(aliceGen2.pid).toBeGreaterThan(0);
    expect(aliceGen2.pid).not.toBe(alicePidGen1);
    // Admin and Bob had NO exits and retain their exact OS PIDs.
    expect(
      diagnostics.filter(
        (d) =>
          (d.account_id === adminId || d.account_id === bobId) &&
          (d.code === "web-apply-exit" || d.code === "web-worker-exit"),
      ),
    ).toHaveLength(0);
    expect(() => process.kill(adminPidBefore, 0)).not.toThrow();
    expect(() => process.kill(bobPidBefore, 0)).not.toThrow();

    // Re-attach client after Alice's worker restarted (new worker = fresh tab grant).
    const aliceAfterApply = await attachClient(origin, aliceCookie);
    const readAfterApply = (await (
      await aliceAfterApply.call("/api/configuration/read")
    ).json()) as {
      snapshot: {
        revision: string;
        configuration: { providers: Record<string, unknown> };
      };
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
      runtime_configuration_current: boolean;
    };
    expect(readAfterApply.services).toEqual({
      parsing: "system",
      agents: "account",
    });
    expect(readAfterApply.runtime_services).toEqual({
      parsing: "system",
      agents: "account",
    });
    expect(readAfterApply.runtime_configuration_current).toBe(true);

    const workspaceAfterApply = (await (
      await aliceAfterApply.call("/api/workspace")
    ).json()) as {
      workspace: { services: { parsing: string; agents: string } };
    };
    expect(workspaceAfterApply.workspace.services).toEqual({
      parsing: "system",
      agents: "account",
    });

    // Bob still sees unified system config.
    const bobRead = (await (
      await bob.call("/api/configuration/read")
    ).json()) as {
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
    };
    expect(bobRead.services).toEqual({ parsing: "system", agents: "system" });
    expect(bobRead.runtime_services).toEqual({
      parsing: "system",
      agents: "system",
    });

    // 7. Alice switches Agents back to unified config -> account config & credentials deleted;
    //    after apply (gen 3), Alice runs on unified config again!
    const resetRes = await aliceAfterApply.call(
      "/api/configuration/account-service/reset",
      {
        category: "agents",
        baseline: readAfterApply.snapshot.revision,
      },
    );
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
      runtime_configuration_current: boolean;
    };
    expect(resetBody.services).toEqual({ parsing: "system", agents: "system" });
    expect(resetBody.runtime_services).toEqual({
      parsing: "system",
      agents: "account",
    });
    expect(resetBody.runtime_configuration_current).toBe(false);
    await expect(stat(aliceConfigPath)).rejects.toThrow();
    await expect(stat(aliceCredPath)).rejects.toThrow();

    const dirBeforeResetApply = (await (
      await aliceAfterApply.call("/api/configuration/sources")
    ).json()) as {
      result: { binding_revision: string; runtime: { runtime_id: string } };
    };
    const applyResetRes = await aliceAfterApply.call(
      "/api/configuration/apply",
      {
        request_id: randomUUID(),
        runtime_id: dirBeforeResetApply.result.runtime.runtime_id,
        target_binding_revision: dirBeforeResetApply.result.binding_revision,
      },
    );
    expect(applyResetRes.status).toBe(202);

    await waitFor(() =>
      diagnostics.find(
        (d) =>
          d.code === "web-worker-ready" &&
          d.account_id === aliceId &&
          d.generation >= 3,
      ),
    );
    const aliceAfterReset = await attachClient(origin, aliceCookie);
    const readFinal = (await (
      await aliceAfterReset.call("/api/configuration/read")
    ).json()) as {
      snapshot: {
        configuration: {
          providers: Record<string, unknown>;
          analyze: { model: string | null };
        };
      };
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
      assignments: {
        work: string;
        model: string | null;
        source: string | null;
        via: string | null;
        problem: string | null;
      }[];
      available_models: {
        reference: string;
        source: string;
        base_url?: string;
      }[];
      runtime_configuration_current: boolean;
    };
    expect(readFinal.services).toEqual({ parsing: "system", agents: "system" });
    expect(readFinal.runtime_services).toEqual({
      parsing: "system",
      agents: "system",
    });
    expect(readFinal.runtime_configuration_current).toBe(true);
    // Member read view never exposes system providers or internal shared provider names.
    expect(Object.keys(readFinal.snapshot.configuration.providers)).toEqual([]);
    expect(JSON.stringify(readFinal)).not.toContain(
      INTERNAL_SHARED_PROVIDER_PREFIX,
    );
    expect(JSON.stringify(readFinal)).not.toContain("127.0.0.1:18080");
    expect(
      readFinal.assignments.find((a) => a.work === "analyze"),
    ).toMatchObject({
      model: "shared:sys/m",
      source: "shared",
      via: "admin-work",
      problem: null,
    });
    expect(readFinal.available_models).toEqual([
      expect.objectContaining({
        reference: "shared:sys/m",
        source: "shared",
      }),
    ]);

    // Admin and Bob PIDs STILL untouched, and system config.toml untouched!
    expect(() => process.kill(adminPidBefore, 0)).not.toThrow();
    expect(() => process.kill(bobPidBefore, 0)).not.toThrow();
    expect(
      createHash("sha256")
        .update(await readFile(configPath))
        .digest("hex"),
    ).toBe(systemConfigHashBefore);
  }, 60_000);
});
