import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApplication,
  type ApplicationOptions,
} from "../src/bootstrap/application.js";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import {
  INTERNAL_SHARED_PROVIDER_PREFIX,
  LayeredConfigurationOwner,
  readAccountLayerConfig,
  resolveAccountServiceAssignments,
  synthesizeTwoLayerConfiguration,
  toInternalSharedProvider,
} from "../src/configuration/account-layer.js";
import { configuredAgentModels } from "../src/bootstrap/agent-models.js";
import { parseCredentialText } from "../src/configuration/credentials.js";
import { parseConfiguration } from "../src/configuration/index.js";
import { recordServiceProbeResult } from "../src/configuration/service-probe-state.js";
import type {
  AdminDefaultModelState,
  AvailableModelEntry,
  ModelAssignmentEntry,
  ParsingAssignmentState,
} from "../src/configuration/owner.js";
import type {
  PortalQuotaClient,
  PortalResourceGate,
  PortalResourcePool,
  PortalUsageReport,
} from "../src/application/portal-gate.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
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
  return {
    cookie,
    grant,
    call: (path: string, body?: unknown) => {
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
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
  };
}

async function loginAndChangePassword(
  origin: string,
  username: string,
  tempPassword: string,
  newPassword: string,
): Promise<string> {
  const loginRes = await fetch(`${origin}/auth/login`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Workbench-Init": "1",
    },
    body: JSON.stringify({ username, password: tempPassword }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = loginRes.headers
    .getSetCookie()
    .map((s) => s.split(";")[0]!)
    .join("; ");
  const pwRes = await fetch(`${origin}/api/account/password`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: cookie,
      "Content-Type": "application/json",
      "X-Workbench-Init": "1",
    },
    body: JSON.stringify({
      current_password: tempPassword,
      new_password: newPassword,
    }),
  });
  expect(pwRes.status).toBe(200);
  return cookie;
}

async function waitFor<T>(
  check: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await check();
    if (val !== undefined) return val;
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 60));
  }
}

async function startMockLoopbackLlm(): Promise<{
  readonly baseUrl: string;
  close(): Promise<void>;
}> {
  const srv = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          model: "mock",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({ ok: true }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise<void>((done) => srv.listen(0, "127.0.0.1", done));
  const addr = srv.address() as { port: number };
  const close = () =>
    new Promise<void>((done) => {
      srv.closeAllConnections?.();
      srv.close(() => done());
    });
  cleanups.push(close);
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, close };
}

interface ConfigReadResponse {
  snapshot: {
    revision: string;
    configuration: Record<string, unknown>;
    assignments?: ModelAssignmentEntry[];
    parsing?: ParsingAssignmentState;
    available_models?: AvailableModelEntry[];
  };
  assignments: ModelAssignmentEntry[];
  admin_default?: AdminDefaultModelState;
  parsing: ParsingAssignmentState;
  available_models: AvailableModelEntry[];
  services: { parsing: string; agents: string };
  runtime_services: { parsing: string; agents: string };
  runtime_capabilities: {
    parsing: { assembled: boolean; unavailable_reason: string | null };
  } | null;
}

describe("ADR 0082: Admin shares services, members choose (share-and-choose)", () => {
  it("shares two models and hides a third, follows admin when unchosen, handles unsharing with selection-unavailable, handles parsing shared/own, updates [accounts] live, and enforces reset scopes", async () => {
    const home = await makeTempDir("sr-adr0082-home-");
    const dataRoot = await makeTempDir("sr-adr0082-data-");
    const mockLlm = await startMockLoopbackLlm();

    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    const configPath = join(home, ".sciretriever", "config.toml");
    await writeFile(
      configPath,
      [
        "[execution]",
        "max_concurrency = 1",
        "",
        "[sources.acquisition]",
        'mode = "custom"',
        "providers = []",
        "",
        "[accounts]",
        `data_root = ${JSON.stringify(dataRoot)}`,
        "default_agents_quota = 10000",
        "default_parsing_quota = 500",
        "model_concurrency = 4",
        "parsing_concurrency = 2",
        "browser_sessions = 2",
        "",
        "[accounts.model_weights]",
        '"sys/model-a" = 1.5',
        "",
        "[parsing]",
        'connection_mode = "loopback"',
        'base_url = "http://127.0.0.1:18089"',
        'model_identity = "sys-mineru-v1"',
        "shared = false",
        "",
        "[providers.sys]",
        'api = "openai-chat-completions"',
        `base_url = ${JSON.stringify(mockLlm.baseUrl)}`,
        "",
        '[models."sys/model-a"]',
        'reasoning = "medium"',
        "image = true",
        "stream = false",
        "shared = true",
        "",
        '[models."sys/model-b"]',
        'reasoning = "low"',
        "image = false",
        "stream = true",
        "shared = true",
        "",
        '[models."sys/model-private"]',
        'reasoning = "high"',
        "image = false",
        "stream = true",
        "shared = false",
        "",
        "[analyze]",
        'model = "sys/model-a"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    // Seed admin's recent probe result for sys/model-a (no secrets/URLs).
    await recordServiceProbeResult(home, {
      models: {
        "sys/model-a": {
          outcome: "passed",
          tested_at: "2026-12-09T09:00:00.000Z",
        },
      },
    });

    const diagnostics: {
      code: string;
      generation: number;
      account_id?: string;
      pid?: number;
    }[] = [];

    const server: WebSupervisor = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      readMountInfo: async () =>
        "1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n",
      onDiagnostic: (d) => diagnostics.push(d),
    });
    cleanups.push(() => server.close());

    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    // Login as admin and create member Alice.
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);

    const createAlice = await admin.call("/api/accounts", {
      username: "alice",
      display_name: "Alice",
      role: "member",
      initial_password: "alice-temp-password-1",
    });
    expect(createAlice.status).toBe(201);
    const aliceId = ((await createAlice.json()) as { account: { id: string } })
      .account.id;

    // 1. Admin read view includes all 3 models with `shared` flag.
    const adminRead = (await (
      await admin.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    const adminModels = adminRead.snapshot.configuration.models as Record<
      string,
      { shared: boolean }
    >;
    expect(adminModels["sys/model-a"]?.shared).toBe(true);
    expect(adminModels["sys/model-b"]?.shared).toBe(true);
    expect(adminModels["sys/model-private"]?.shared).toBe(false);
    expect(
      (adminRead.snapshot.configuration.parsing as { shared: boolean }).shared,
    ).toBe(false);

    // 2. Alice logs in with NO choices -> sees ONLY the 2 shared models, NO base_url/secrets,
    //    follows admin's shared analyze model (`shared:sys/model-a`), and parsing is `not-shared`.
    const aliceCookie = await loginAndChangePassword(
      origin,
      "alice",
      "alice-temp-password-1",
      "alice-real-password-1",
    );
    const alice = await attachClient(origin, aliceCookie);

    const aliceRead1 = (await (
      await alice.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    const rawAliceJson = JSON.stringify(aliceRead1);
    expect(rawAliceJson).not.toContain(mockLlm.baseUrl);
    expect(rawAliceJson).not.toContain("127.0.0.1:18089");
    expect(rawAliceJson).not.toContain("model-private");
    expect(rawAliceJson).not.toContain(INTERNAL_SHARED_PROVIDER_PREFIX);

    expect(aliceRead1.available_models).toEqual([
      {
        reference: "shared:sys/model-a",
        source: "shared",
        provider: "sys",
        model: "model-a",
        image: true,
        stream: false,
        reasoning: "medium",
        last_test: {
          outcome: "passed",
          tested_at: "2026-12-09T09:00:00.000Z",
        },
      },
      {
        reference: "shared:sys/model-b",
        source: "shared",
        provider: "sys",
        model: "model-b",
        image: false,
        stream: true,
        reasoning: "low",
        last_test: null,
      },
    ]);
    // Unchosen works follow admin's shared analyze (`sys/model-a`) and implicit admin default (`sys/model-a`).
    expect(
      aliceRead1.assignments.find((a) => a.work === "default"),
    ).toMatchObject({
      work: "default",
      model: "shared:sys/model-a",
      source: "shared",
      via: "admin-default",
      problem: null,
    });
    expect(
      aliceRead1.assignments.find((a) => a.work === "analyze"),
    ).toMatchObject({
      work: "analyze",
      model: "shared:sys/model-a",
      source: "shared",
      via: "admin-work",
      problem: null,
    });
    expect(aliceRead1.assignments.find((a) => a.work === "tags")).toMatchObject(
      {
        work: "tags",
        model: "shared:sys/model-a",
        source: "shared",
        via: "admin-default",
        problem: null,
      },
    );
    expect(aliceRead1.admin_default).toEqual({
      model: "shared:sys/model-a",
      problem: null,
    });
    // System parsing is shared = false -> Alice's parsing is unavailable with reason `not-shared`.
    expect(aliceRead1.parsing).toMatchObject({
      source: null,
      desired_source: "shared",
      problem: "not-shared",
      shared_available: false,
      shared_connection_mode: null,
    });
    expect(aliceRead1.runtime_capabilities?.parsing.assembled).toBe(false);

    // Member CANNOT probe a shared model (403 admin-only).
    expect(
      (
        await alice.call("/api/configuration/probe", {
          owner: "model",
          target: "shared:sys/model-a",
          image: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.call("/api/configuration/probe", {
          owner: "analyze",
          target: null,
          image: false,
        })
      ).status,
    ).toBe(403);

    // 3. Alice picks `shared:sys/model-a` for analyze AND adds her own provider/model for tags
    //    (mixed-use!) PLUS her own remote parsing service (`source = "own"`).
    const saveMixed = await alice.call("/api/configuration/publish-json", {
      configuration: {
        ...aliceRead1.snapshot.configuration,
        providers: {
          myown: {
            api: "openai-chat-completions",
            base_url: "https://alice-own-llm.example/v1",
          },
        },
        models: {
          "myown/tagger": {
            reasoning: "default",
            image: false,
            stream: true,
          },
        },
        analyze: {
          ...(aliceRead1.snapshot.configuration.analyze as object),
          model: "shared:sys/model-a",
        },
        tags: {
          ...(aliceRead1.snapshot.configuration.tags as object),
          model: "myown/tagger",
          backfill_model: "myown/tagger",
        },
        parsing: {
          source: "own",
          connection_mode: "remote",
          base_url: "https://alice-mineru.example/api",
          model_identity: "alice-mineru-v1",
          remote_upload_authorized: true,
        },
      },
      baseline: aliceRead1.snapshot.revision,
      sections: ["providers", "models", "analyze", "tags", "parsing"],
    });
    expect(saveMixed.status).toBe(200);
    const mixedBody = (await saveMixed.json()) as ConfigReadResponse;
    expect(
      mixedBody.assignments.find((a) => a.work === "analyze"),
    ).toMatchObject({
      model: "shared:sys/model-a",
      source: "shared",
      via: "own-work",
      problem: null,
    });
    expect(mixedBody.assignments.find((a) => a.work === "tags")).toMatchObject({
      model: "myown/tagger",
      source: "own",
      via: "own-work",
      problem: null,
    });
    expect(
      mixedBody.assignments.find((a) => a.work === "tag_backfill"),
    ).toMatchObject({
      model: "myown/tagger",
      source: "own",
      via: "own-work",
      problem: null,
    });
    expect(mixedBody.parsing).toMatchObject({
      source: "own",
      desired_source: "own",
      problem: null,
    });
    expect(mixedBody.available_models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: "shared:sys/model-a",
          source: "shared",
        }),
        expect.objectContaining({
          reference: "myown/tagger",
          source: "own",
          base_url: "https://alice-own-llm.example/v1",
          credential_present: false,
        }),
      ]),
    );

    // Save Alice's own provider key & MinerU token so apply preflight passes.
    expect(
      (
        await alice.call("/api/configuration/credential", {
          edit: {
            namespace: "model",
            target: "myown",
            kind: "set",
            value: "sk-alice-own-key",
          },
          baseline: mixedBody.snapshot.revision,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await alice.call("/api/configuration/credential", {
          edit: {
            namespace: "mineru",
            target: "mineru",
            kind: "set",
            value: "alice-mineru-token",
          },
          baseline: mixedBody.snapshot.revision,
        })
      ).status,
    ).toBe(200);

    // Apply Alice's mixed config -> Alice's worker restarts (gen 2) cleanly!
    const aliceDir = (await (
      await alice.call("/api/configuration/sources")
    ).json()) as {
      result: { binding_revision: string; runtime: { runtime_id: string } };
    };
    const applyAlice = await alice.call("/api/configuration/apply", {
      request_id: randomUUID(),
      runtime_id: aliceDir.result.runtime.runtime_id,
      target_binding_revision: aliceDir.result.binding_revision,
    });
    expect(applyAlice.status).toBe(202);
    await waitFor(() =>
      diagnostics.find(
        (d) =>
          d.code === "web-worker-ready" &&
          d.account_id === aliceId &&
          d.generation >= 2,
      ),
    );
    const aliceGen2 = await attachClient(origin, aliceCookie);
    const readGen2 = (await (
      await aliceGen2.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    expect(readGen2.parsing.source).toBe("own");
    expect(readGen2.runtime_capabilities?.parsing.assembled).toBe(true);

    // 4. Admin stops sharing `sys/model-a` and switches admin analyze to `sys/model-b` (still shared):
    //    Portal recycles Alice's idle library; Alice's library reopens cleanly, analyze falls back
    //    to `shared:sys/model-b` via `follow-admin`, and reports `problem: "selection-unavailable"`.
    const adminRead2 = (await (
      await admin.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    const unshareRes = await admin.call("/api/configuration/publish-json", {
      configuration: {
        ...adminRead2.snapshot.configuration,
        models: {
          ...(adminRead2.snapshot.configuration.models as Record<
            string,
            object
          >),
          "sys/model-a": {
            reasoning: "medium",
            image: true,
            stream: false,
            shared: false,
          },
        },
        analyze: {
          ...(adminRead2.snapshot.configuration.analyze as object),
          model: "sys/model-b",
        },
      },
      baseline: adminRead2.snapshot.revision,
      sections: ["models", "analyze"],
    });
    expect(unshareRes.status).toBe(200);

    // Next request from Alice reopens her library automatically with the new system state!
    const aliceAfterUnshare = await attachClient(origin, aliceCookie);
    const readAfterUnshare = (await (
      await aliceAfterUnshare.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    expect(
      readAfterUnshare.available_models.some(
        (m) => m.reference === "shared:sys/model-a",
      ),
    ).toBe(false);
    expect(
      readAfterUnshare.available_models.some(
        (m) => m.reference === "shared:sys/model-b",
      ),
    ).toBe(true);
    expect(
      readAfterUnshare.assignments.find((a) => a.work === "analyze"),
    ).toMatchObject({
      work: "analyze",
      model: "shared:sys/model-b",
      source: "shared",
      via: "admin-work",
      problem: "selection-unavailable",
      selected: "shared:sys/model-a",
    });
    // Alice's own tagger is untouched!
    expect(
      readAfterUnshare.assignments.find((a) => a.work === "tags"),
    ).toMatchObject({
      work: "tags",
      model: "myown/tagger",
      source: "own",
      via: "own-work",
      problem: null,
    });

    // 5. Web editing of `[accounts]` default quotas & concurrency limits (spec §11.1):
    //    - Member attempting to write `accounts` -> 403 admin-only.
    expect(
      (
        await aliceAfterUnshare.call("/api/configuration/publish-json", {
          configuration: {
            ...readAfterUnshare.snapshot.configuration,
            accounts: {
              default_agents_quota: 999999,
              default_parsing_quota: 9999,
              model_concurrency: 16,
              parsing_concurrency: 4,
              browser_sessions: 4,
            },
          },
          baseline: readAfterUnshare.snapshot.revision,
          sections: ["accounts"],
        })
      ).status,
    ).toBe(403);

    //    - Admin attempting to change `data_root` or `model_weights` via web publish -> 400.
    const adminRead3 = (await (
      await admin.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    expect(
      (
        await admin.call("/api/configuration/publish-json", {
          configuration: {
            ...adminRead3.snapshot.configuration,
            accounts: {
              ...(adminRead3.snapshot.configuration.accounts as object),
              data_root: "/tmp/forbidden-change",
            },
          },
          baseline: adminRead3.snapshot.revision,
          sections: ["accounts"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.call("/api/configuration/publish-json", {
          configuration: {
            ...adminRead3.snapshot.configuration,
            accounts: {
              ...(adminRead3.snapshot.configuration.accounts as object),
              model_weights: { "sys/model-a": 9.0 },
            },
          },
          baseline: adminRead3.snapshot.revision,
          sections: ["accounts"],
        })
      ).status,
    ).toBe(400);

    //    - Admin updates default quotas & model_concurrency -> takes effect IMMEDIATELY in portal!
    const updateAccounts = await admin.call("/api/configuration/publish-json", {
      configuration: {
        ...adminRead3.snapshot.configuration,
        accounts: {
          default_agents_quota: 77777,
          default_parsing_quota: 333,
          model_concurrency: 12,
          parsing_concurrency: 3,
          browser_sessions: 3,
        },
      },
      baseline: adminRead3.snapshot.revision,
      sections: ["accounts"],
    });
    expect(updateAccounts.status).toBe(200);

    // Verify `data_root` and `model_weights` were preserved in system config.toml!
    const persistedSys = parseConfiguration(await readFile(configPath));
    expect(persistedSys.accounts.data_root).toBe(dataRoot);
    expect(persistedSys.accounts.model_weights).toEqual({ "sys/model-a": 1.5 });
    expect(persistedSys.accounts.default_agents_quota).toBe(77777);
    expect(persistedSys.accounts.default_parsing_quota).toBe(333);
    expect(persistedSys.accounts.model_concurrency).toBe(12);
    expect(persistedSys.accounts.parsing_concurrency).toBe(3);
    expect(persistedSys.accounts.browser_sessions).toBe(3);

    // Portal immediately serves the new default quotas on `/api/account/usage`!
    const aliceUsage = (await (
      await aliceAfterUnshare.call("/api/account/usage")
    ).json()) as {
      categories: {
        category: string;
        limit: number | null;
        limit_source: string;
      }[];
      assignments: ModelAssignmentEntry[];
      parsing: ParsingAssignmentState;
    };
    expect(
      aliceUsage.categories.find((c) => c.category === "agents"),
    ).toMatchObject({ limit: 77777, limit_source: "default" });
    expect(
      aliceUsage.categories.find((c) => c.category === "parsing"),
    ).toMatchObject({ limit: 333, limit_source: "default" });
    expect(aliceUsage.parsing.source).toBe("own");
    expect(
      aliceUsage.assignments.find((a) => a.work === "analyze")?.source,
    ).toBe("shared");

    // 6. Reset scopes (spec §10.4):
    //    - `category: "agents"` removes Alice's own providers/models, provider keys, & work choices,
    //      while keeping Alice's `[parsing]` & `[mineru]` intact.
    const aliceHome = join(dataRoot, aliceId);
    const resetAgents = await aliceAfterUnshare.call(
      "/api/account/services/reset",
      { category: "agents" },
    );
    expect(resetAgents.status).toBe(200);
    const layerAfterAgentsReset = await readAccountLayerConfig(aliceHome);
    expect(layerAfterAgentsReset.layer?.providers).toBeUndefined();
    expect(layerAfterAgentsReset.layer?.models).toBeUndefined();
    expect(layerAfterAgentsReset.layer?.analyze).toBeUndefined();
    expect(layerAfterAgentsReset.layer?.tags).toBeUndefined();
    expect(layerAfterAgentsReset.layer?.parsing?.source).toBe("own");
    expect(layerAfterAgentsReset.layer?.parsing?.base_url).toBe(
      "https://alice-mineru.example/api",
    );

    //    - `category: "parsing"` removes Alice's `[parsing]` (including `source`) & `[mineru]` token.
    const aliceAfterAgentsReset = await attachClient(origin, aliceCookie);
    const resetParsing = await aliceAfterAgentsReset.call(
      "/api/account/services/reset",
      { category: "parsing" },
    );
    expect(resetParsing.status).toBe(200);
    await expect(
      stat(join(aliceHome, ".sciretriever", "config.toml")),
    ).rejects.toThrow();
    await expect(
      stat(join(aliceHome, ".sciretriever", "credentials.toml")),
    ).rejects.toThrow();
  }, 60_000);

  it("in mixed-use runtime (analyze=shared:sys/a, tags=own/tagger), only shared calls use portalGate and report unified usage, while own calls bypass quota even when exhausted", async () => {
    const sysHome = await makeTempDir("sr-mix-sys-");
    const accHome = await makeTempDir("sr-mix-acc-");
    await mkdir(join(sysHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    await mkdir(join(accHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });

    const systemConfigText = `
[providers.sys]
api = "openai-chat-completions"
base_url = "https://sys-llm.example/v1"

[models."sys/a"]
stream = false
shared = true

[analyze]
model = "sys/a"
`;
    const systemCredentialsText = `
[providers.sys]
api_key = "sys-secret-key"
origin = "https://sys-llm.example"
`;
    await writeFile(
      join(sysHome, ".sciretriever", "config.toml"),
      systemConfigText,
      { mode: 0o600 },
    );
    await writeFile(
      join(sysHome, ".sciretriever", "credentials.toml"),
      systemCredentialsText,
      { mode: 0o600 },
    );
    const systemConfig = parseConfiguration(systemConfigText);
    const systemCredentials = parseCredentialText(systemCredentialsText);
    await writeFile(
      join(accHome, ".sciretriever", "config.toml"),
      [
        "[providers.own]",
        'api = "openai-chat-completions"',
        'base_url = "https://own-llm.example/v1"',
        "",
        '[models."own/tagger"]',
        "stream = false",
        "",
        "[analyze]",
        'model = "shared:sys/a"',
        "",
        "[tags]",
        'model = "own/tagger"',
        'backfill_model = "own/tagger"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    await writeFile(
      join(accHome, ".sciretriever", "credentials.toml"),
      [
        "[providers.own]",
        'api_key = "own-secret-key"',
        'origin = "https://own-llm.example"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const synth = await synthesizeTwoLayerConfiguration({
      systemConfiguration: systemConfig,
      systemRevision: "a".repeat(64),
      systemCredentials,
      accountHome: accHome,
    });
    expect(synth.assignments.find((a) => a.work === "analyze")?.source).toBe(
      "shared",
    );
    expect(synth.assignments.find((a) => a.work === "tags")?.source).toBe(
      "own",
    );

    const acquiredPools: PortalResourcePool[] = [];
    const portalGate: PortalResourceGate = {
      acquire: async (pool) => {
        acquiredPools.push(pool);
        return {
          pool,
          lease_id: `lease-${acquiredPools.length}`,
          release: () => {},
        };
      },
    };
    const usageReports: PortalUsageReport[] = [];
    const portalQuota: PortalQuotaClient = {
      checkQuota: async () => ({ allowed: false, used: 999, limit: 100 }),
      reportUsage: (report) => {
        usageReports.push(report);
      },
      onQuotaAvailable: () => () => {},
    };

    const transportCalls: { provider: string; origin: string }[] = [];
    const agentTransportFactory: NonNullable<
      ApplicationOptions["agentTransportFactory"]
    > = (providerName, originUrl) => {
      return async (request) => {
        transportCalls.push({ provider: providerName, origin: originUrl });
        const reqJson = JSON.parse(new TextDecoder().decode(request.body)) as {
          model?: string;
        };
        return {
          status: 200,
          headers: [["content-type", "application/json"]],
          body: new TextEncoder().encode(
            JSON.stringify({
              id: "chatcmpl-test",
              object: "chat.completion",
              model: reqJson.model ?? "m",
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: JSON.stringify({ ok: true }),
                  },
                },
              ],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
              },
            }),
          ),
        };
      };
    };

    const app = await createApplication(accHome, {
      systemHome: sysHome,
      isIsolatedLibrary: true,
      configurationOwner: new LayeredConfigurationOwner(sysHome, accHome),
      configurationSnapshot: {
        revision: synth.revision,
        configuration: synth.configuration,
        services: synth.services,
        assignments: synth.assignments,
        parsing: synth.parsing,
      },
      startupCredentials: synth.credentials,
      internalToSharedModels: synth.internalToSharedModels,
      systemConfiguration: systemConfig,
      systemCredentials,
      portalGate,
      portalQuota,
      agentTransportFactory,
      indexRefreshIntervalMs: null,
    });
    cleanups.push(() => app.close());

    // 1. Tagging uses member's own model `own/tagger`:
    //    - Does NOT acquire portalGate("model")
    //    - Does NOT report unified usage
    const tagIdentity = app.agents.effectiveIdentity("tagging");
    expect(tagIdentity.provider).toBe("own");
    expect(tagIdentity.model).toBe("tagger");
    const tagRes = await app.agents.execute({
      role: "tagging",
      messages: [
        {
          role: "user",
          parts: [{ media_type: "text/plain", text: "tag this" }],
        },
      ],
      input_sha256: "b".repeat(64),
      required_capabilities: ["structured_text"],
      response_schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    });
    expect(tagRes.kind).toBe("structured");
    expect(acquiredPools).toEqual([]);
    expect(usageReports).toEqual([]);

    // 2. Analysis uses admin's shared model `shared:sys/a`:
    //    - Public identity is `shared:sys` / `a` (NEVER exposes internal `sr-sys-shared-*`)
    //    - DOES acquire portalGate("model")
    //    - DOES report unified usage under `model_ref: "sys/a"`
    const analyzeIdentity = app.agents.effectiveIdentity("analysis");
    expect(analyzeIdentity.provider).toBe("shared:sys");
    expect(analyzeIdentity.model).toBe("a");
    expect(analyzeIdentity.provider).not.toContain(
      INTERNAL_SHARED_PROVIDER_PREFIX,
    );
    const analyzeRes = await app.agents.execute({
      role: "analysis",
      messages: [
        {
          role: "user",
          parts: [{ media_type: "text/plain", text: "analyze this" }],
        },
      ],
      input_sha256: "c".repeat(64),
      required_capabilities: ["structured_text"],
      response_schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    });
    expect(analyzeRes.kind).toBe("structured");
    expect(acquiredPools).toEqual(["model"]);
    expect(usageReports).toEqual([
      expect.objectContaining({
        category: "agents",
        model_ref: "sys/a",
        input_tokens: 100,
        output_tokens: 50,
      }),
    ]);
  }, 30_000);

  it("uses member's own [defaults].model for every work without an explicit per-work selection", async () => {
    const sysHome = await makeTempDir("sr-def-own-sys-");
    const accHome = await makeTempDir("sr-def-own-acc-");
    await mkdir(join(sysHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    await mkdir(join(accHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });

    const systemConfigText = `
[providers.sys]
api = "openai-chat-completions"
base_url = "https://sys-llm.example/v1"

[models."sys/admin-default"]
image = true
stream = true
shared = true

[models."sys/admin-tags"]
image = false
stream = true
shared = true

[defaults]
model = "sys/admin-default"

[tags]
model = "sys/admin-tags"
`;
    const systemCredentialsText = `
[providers.sys]
api_key = "sys-secret-key"
origin = "https://sys-llm.example"
`;
    await writeFile(
      join(sysHome, ".sciretriever", "config.toml"),
      systemConfigText,
      { mode: 0o600 },
    );
    await writeFile(
      join(sysHome, ".sciretriever", "credentials.toml"),
      systemCredentialsText,
      { mode: 0o600 },
    );
    await writeFile(
      join(accHome, ".sciretriever", "credentials.toml"),
      `[providers.own]\napi_key = "own-secret"\norigin = "https://own-llm.example"\n`,
      { mode: 0o600 },
    );

    const owner = new LayeredConfigurationOwner(sysHome, accHome);
    const before = await owner.readPublicSnapshot();
    // Before member sets [defaults].model, unchosen works follow admin-work (tags) or admin-default (others).
    expect(before.assignments?.find((a) => a.work === "default")).toMatchObject(
      {
        model: "shared:sys/admin-default",
        source: "shared",
        via: "admin-default",
        problem: null,
      },
    );
    expect(before.assignments?.find((a) => a.work === "tags")).toMatchObject({
      model: "shared:sys/admin-tags",
      source: "shared",
      via: "admin-work",
      problem: null,
    });
    expect(before.assignments?.find((a) => a.work === "analyze")).toMatchObject(
      {
        model: "shared:sys/admin-default",
        source: "shared",
        via: "admin-default",
        problem: null,
      },
    );

    // Member adds own image-capable model and sets it as [defaults].model without setting any per-work model.
    await owner.publishConfiguration(
      {
        ...before.configuration,
        providers: {
          own: {
            api: "openai-chat-completions",
            base_url: "https://own-llm.example/v1",
          },
        },
        models: {
          "own/default-vlm": {
            reasoning: "medium",
            image: true,
            stream: true,
          },
        },
        defaults: { model: "own/default-vlm" },
      },
      before.revision,
      ["providers", "models", "defaults"],
    );

    const after = await owner.readPublicSnapshot();
    expect(after.configuration.defaults.model).toBe("own/default-vlm");
    expect(after.admin_default).toEqual({
      model: "shared:sys/admin-default",
      problem: null,
    });
    for (const work of [
      "default",
      "analyze",
      "proofread",
      "tags",
      "tag_consolidation",
      "tag_backfill",
    ] as const) {
      expect(after.assignments?.find((a) => a.work === work)).toMatchObject({
        work,
        model: "own/default-vlm",
        source: "own",
        via: "own-default",
        problem: null,
      });
    }
    expect(after.services).toEqual({ parsing: "system", agents: "account" });

    // Synthesized runtime binds every role to own/default-vlm.
    const synth = await owner.synthesizeCurrent();
    const roles = configuredAgentModels(synth.configuration);
    for (const role of [
      "analysis",
      "proofreading",
      "tagging",
      "tag-consolidation",
      "tag-backfill",
    ] as const) {
      expect(roles.find((r) => r.role === role)?.reference).toBe(
        "own/default-vlm",
      );
    }

    // Resetting `agents` removes `[defaults].model` as well.
    await owner.resetAccountService("agents", after.revision);
    const layerAfterReset = await readAccountLayerConfig(accHome);
    expect(layerAfterReset.layer?.defaults).toBeUndefined();
  });

  it("skips a non-image default model for proofread and falls through to the next capable step", async () => {
    const sysWithAdminProofread = parseConfiguration(`
[providers.sys]
api = "openai-chat-completions"
base_url = "https://sys-llm.example/v1"

[models."sys/text"]
image = false
stream = true
shared = true

[models."sys/vision"]
image = true
stream = true
shared = true

[defaults]
model = "sys/text"

[proofread]
model = "sys/vision"
`);

    const memberTextDefaultLayer = {
      providers: {
        own: {
          api: "openai-chat-completions",
          base_url: "https://own-llm.example/v1",
        },
      },
      models: {
        "own/text-only": {
          reasoning: "default",
          image: false,
          stream: true,
        },
      },
      defaults: { model: "own/text-only" },
    };

    // Case 1: Member's default model lacks `image` -> text works use `own/text-only` (`own-default`),
    //         while `proofread` skips step 2 and falls through to step 3 (`admin-work`: `shared:sys/vision`).
    const planToAdminWork = resolveAccountServiceAssignments(
      sysWithAdminProofread,
      memberTextDefaultLayer,
    );
    expect(
      planToAdminWork.assignments.find((a) => a.work === "default"),
    ).toMatchObject({
      model: "own/text-only",
      source: "own",
      via: "own-default",
      problem: null,
    });
    for (const textWork of [
      "analyze",
      "tags",
      "tag_consolidation",
      "tag_backfill",
    ] as const) {
      expect(
        planToAdminWork.assignments.find((a) => a.work === textWork),
      ).toMatchObject({
        model: "own/text-only",
        source: "own",
        via: "own-default",
        problem: null,
      });
    }
    expect(
      planToAdminWork.assignments.find((a) => a.work === "proofread"),
    ).toMatchObject({
      work: "proofread",
      model: "shared:sys/vision",
      source: "shared",
      via: "admin-work",
      problem: "selection-unavailable",
      selected: null,
    });
    expect(planToAdminWork.runtimeWorkModels.proofread).toBe(
      `${toInternalSharedProvider("sys")}/vision`,
    );

    // Case 2: No admin proofread override, but admin's default model (via implicit [analyze].model,
    //         no [defaults] written) is shared & image-capable -> `proofread` skips step 2 and step 3,
    //         and falls through to step 4 (`admin-default`).
    const sysImplicitVisionDefault = parseConfiguration(`
[providers.sys]
api = "openai-chat-completions"
base_url = "https://sys-llm.example/v1"

[models."sys/vision"]
image = true
stream = true
shared = true

[analyze]
model = "sys/vision"
`);
    const planToAdminDefault = resolveAccountServiceAssignments(
      sysImplicitVisionDefault,
      memberTextDefaultLayer,
    );
    expect(
      planToAdminDefault.assignments.find((a) => a.work === "proofread"),
    ).toMatchObject({
      work: "proofread",
      model: "shared:sys/vision",
      source: "shared",
      via: "admin-default",
      problem: "selection-unavailable",
    });

    // Case 3: Neither member nor admin has a shared image-capable candidate -> `proofread` ends at step 5 (`none`),
    //         and runtime agent bindings do NOT bind `proofreading` to the text-only default model.
    const sysTextOnly = parseConfiguration(`
[providers.sys]
api = "openai-chat-completions"
base_url = "https://sys-llm.example/v1"

[models."sys/text"]
image = false
stream = true
shared = true

[defaults]
model = "sys/text"
`);
    const accHome = await makeTempDir("sr-def-noimg-acc-");
    await mkdir(join(accHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(accHome, ".sciretriever", "config.toml"),
      [
        "[providers.own]",
        'api = "openai-chat-completions"',
        'base_url = "https://own-llm.example/v1"',
        "",
        '[models."own/text-only"]',
        "image = false",
        "stream = true",
        "",
        "[defaults]",
        'model = "own/text-only"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const synthNoImg = await synthesizeTwoLayerConfiguration({
      systemConfiguration: sysTextOnly,
      systemRevision: "d".repeat(64),
      systemCredentials: parseCredentialText(
        `[providers.sys]\napi_key = "sys-k"\norigin = "https://sys-llm.example"\n`,
      ),
      accountHome: accHome,
    });
    expect(
      synthNoImg.assignments.find((a) => a.work === "proofread"),
    ).toMatchObject({
      work: "proofread",
      model: null,
      source: null,
      via: "none",
      problem: "selection-unavailable",
    });
    expect(synthNoImg.configuration.proofread.model).toBeNull();
    const rolesNoImg = configuredAgentModels(synthNoImg.configuration);
    expect(rolesNoImg.find((r) => r.role === "analysis")?.reference).toBe(
      "own/text-only",
    );
    expect(rolesNoImg.find((r) => r.role === "proofreading")).toBeUndefined();
  });

  it("recovers a failed member library automatically after admin saves missing provider credentials (no portal restart), and exposes admin_default & parsing.shared_connection_mode without leaking URLs or secrets", async () => {
    const home = await makeTempDir("sr-bug57-home-");
    const dataRoot = await makeTempDir("sr-bug57-data-");
    const mockLlm = await startMockLoopbackLlm();

    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      [
        "[execution]",
        "max_concurrency = 1",
        "",
        "[sources.acquisition]",
        'mode = "custom"',
        "providers = []",
        "",
        "[accounts]",
        `data_root = ${JSON.stringify(dataRoot)}`,
        "",
        "[parsing]",
        'connection_mode = "loopback"',
        'base_url = "http://127.0.0.1:18089"',
        'model_identity = "sys-mineru-v1"',
        "shared = true",
        "",
        "[providers.local]",
        'api = "openai-chat-completions"',
        `base_url = ${JSON.stringify(mockLlm.baseUrl)}`,
        "",
        '[models."local/ok"]',
        "image = true",
        "stream = false",
        "shared = false",
        "",
        "[analyze]",
        'model = "local/ok"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const server: WebSupervisor = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      readMountInfo: async () =>
        "1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n",
    });
    cleanups.push(() => server.close());

    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);

    const createAlice = await admin.call("/api/accounts", {
      username: "alice",
      display_name: "Alice",
      role: "member",
      initial_password: "alice-temp-password-1",
    });
    expect(createAlice.status).toBe(201);

    const aliceCookie = await loginAndChangePassword(
      origin,
      "alice",
      "alice-temp-password-1",
      "alice-real-password-1",
    );

    // 1. Admin adds a remote HTTPS provider + shared default model WITHOUT saving its API key yet.
    const adminRead1 = (await (
      await admin.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    const publishMissingKey = await admin.call(
      "/api/configuration/publish-json",
      {
        configuration: {
          ...adminRead1.snapshot.configuration,
          providers: {
            ...(adminRead1.snapshot.configuration.providers as Record<
              string,
              object
            >),
            remote: {
              api: "openai-chat-completions",
              base_url: "https://remote-shared-llm.example/v1",
            },
          },
          models: {
            ...(adminRead1.snapshot.configuration.models as Record<
              string,
              object
            >),
            "remote/gpt": {
              reasoning: "medium",
              image: true,
              stream: false,
              shared: true,
            },
          },
          defaults: { model: "remote/gpt" },
        },
        baseline: adminRead1.snapshot.revision,
        sections: ["providers", "models", "defaults"],
      },
    );
    expect(publishMissingKey.status).toBe(200);
    const publishedBody =
      (await publishMissingKey.json()) as ConfigReadResponse;

    // 2. Alice hits her library -> startup fails because `providers.remote` lacks an API key -> 503.
    const firstAttempt = await fetch(`${origin}/api/configuration/read`, {
      headers: { Cookie: aliceCookie },
    });
    expect(firstAttempt.status).toBe(503);
    const failedAccount = (await (
      await fetch(`${origin}/api/account`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as {
      library?: { failed: boolean; failure_code?: string };
    };
    expect(failedAccount.library?.failed).toBe(true);
    expect(failedAccount.library?.failure_code).toBe(
      "configuration-credential-missing",
    );

    // 3. Admin saves the missing provider API key via `/api/configuration/credential` (NO portal restart!).
    const saveKey = await admin.call("/api/configuration/credential", {
      edit: {
        namespace: "model",
        target: "remote",
        kind: "set",
        value: "sk-remote-secret-999",
      },
      baseline: publishedBody.snapshot.revision,
    });
    expect(saveKey.status).toBe(200);

    // Failed flag is cleared immediately; Alice's very next request succeeds without restarting the portal!
    const recoveredAccount = (await (
      await fetch(`${origin}/api/account`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as {
      library?: { failed: boolean; failure_code?: string };
    };
    expect(recoveredAccount.library?.failed).toBe(false);

    const alice = await attachClient(origin, aliceCookie);
    const aliceRead = (await (
      await alice.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;

    // 4. Verify `admin_default` and `parsing.shared_connection_mode` with zero URL/secret leaks.
    expect(aliceRead.admin_default).toEqual({
      model: "shared:remote/gpt",
      problem: null,
    });
    expect(aliceRead.parsing).toMatchObject({
      source: "shared",
      shared_available: true,
      shared_connection_mode: "loopback",
      problem: null,
    });
    const rawRead = JSON.stringify(aliceRead);
    expect(rawRead).not.toContain("https://remote-shared-llm.example");
    expect(rawRead).not.toContain("127.0.0.1:18089");
    expect(rawRead).not.toContain("sk-remote-secret-999");

    // 5. Alice sets her own `[defaults].model`, yet `admin_default` still shows admin's shared default.
    const saveAliceOwn = await alice.call("/api/configuration/publish-json", {
      configuration: {
        ...aliceRead.snapshot.configuration,
        providers: {
          own: {
            api: "openai-chat-completions",
            base_url: "https://alice-own.example/v1",
          },
        },
        models: {
          "own/default": {
            reasoning: "default",
            image: true,
            stream: true,
          },
        },
        defaults: { model: "own/default" },
      },
      baseline: aliceRead.snapshot.revision,
      sections: ["providers", "models", "defaults"],
    });
    expect(saveAliceOwn.status).toBe(200);
    const ownRead = (await saveAliceOwn.json()) as ConfigReadResponse;
    expect(ownRead.assignments.find((a) => a.work === "default")).toMatchObject(
      {
        model: "own/default",
        source: "own",
        via: "own-default",
      },
    );
    expect(ownRead.admin_default).toEqual({
      model: "shared:remote/gpt",
      problem: null,
    });

    // 6. Admin unshares `remote/gpt` and switches shared parsing to remote HTTPS (with token):
    //    `admin_default` reports `{ model: null, problem: "not-shared" }`,
    //    `parsing.shared_connection_mode` reports `"remote"`, and neither URL nor token leaks.
    const adminRead2 = (await (
      await admin.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    const unshareAndRemoteParse = await admin.call(
      "/api/configuration/publish-json",
      {
        configuration: {
          ...adminRead2.snapshot.configuration,
          models: {
            ...(adminRead2.snapshot.configuration.models as Record<
              string,
              object
            >),
            "remote/gpt": {
              reasoning: "medium",
              image: true,
              stream: false,
              shared: false,
            },
          },
          parsing: {
            ...(adminRead2.snapshot.configuration.parsing as object),
            connection_mode: "remote",
            base_url: "https://sys-remote-mineru.example/api",
            model_identity: "sys-mineru-remote",
            remote_upload_authorized: true,
            shared: true,
          },
        },
        baseline: adminRead2.snapshot.revision,
        sections: ["models", "parsing"],
      },
    );
    expect(unshareAndRemoteParse.status).toBe(200);
    const afterRemoteParse =
      (await unshareAndRemoteParse.json()) as ConfigReadResponse;
    expect(
      (
        await admin.call("/api/configuration/credential", {
          edit: {
            namespace: "mineru",
            target: "mineru",
            kind: "set",
            value: "mineru-secret-token-777",
          },
          baseline: afterRemoteParse.snapshot.revision,
        })
      ).status,
    ).toBe(200);
    // Also save Alice's own provider key so her worker boots cleanly with `own/default`.
    await writeFile(
      join(
        dataRoot,
        (
          (await (
            await fetch(`${origin}/api/account`, {
              headers: { Cookie: aliceCookie },
            })
          ).json()) as { id: string }
        ).id,
        ".sciretriever",
        "credentials.toml",
      ),
      `[providers.own]\napi_key = "sk-alice-own"\norigin = "https://alice-own.example"\n`,
      { mode: 0o600 },
    );

    const aliceReopened = await attachClient(origin, aliceCookie);
    const readFinal = (await (
      await aliceReopened.call("/api/configuration/read")
    ).json()) as ConfigReadResponse;
    expect(readFinal.admin_default).toEqual({
      model: null,
      problem: "not-shared",
    });
    expect(readFinal.parsing).toMatchObject({
      source: "shared",
      shared_available: true,
      shared_connection_mode: "remote",
      problem: null,
    });
    const rawFinal = JSON.stringify(readFinal);
    expect(rawFinal).not.toContain("https://sys-remote-mineru.example");
    expect(rawFinal).not.toContain("mineru-secret-token-777");
    expect(rawFinal).not.toContain("sk-remote-secret-999");
  }, 60_000);
});
