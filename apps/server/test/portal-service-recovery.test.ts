import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const servers: { server: WebSupervisor; dirs: string[] }[] = [];

afterEach(async () => {
  for (const item of servers.splice(0)) {
    await item.server.close();
    for (const dir of item.dirs) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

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

async function loginMember(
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

describe("Task 53: pre-apply validation, startup failure reasons, and portal service reset", () => {
  it("blocks apply before restart when credentials are missing, exposes failure reasons, and allows member & admin recovery", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-53-home-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-53-data-"));
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    const systemConfigPath = join(home, ".sciretriever", "config.toml");
    await writeFile(
      systemConfigPath,
      [
        "[paths]",
        `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
        `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
        "",
        "[accounts]",
        `data_root = ${JSON.stringify(dataRoot)}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const diagnostics: {
      code: string;
      generation: number;
      account_id?: string;
      pid?: number;
    }[] = [];
    const server = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      onDiagnostic: (d) => diagnostics.push(d),
    });
    servers.push({ server, dirs: [home, dataRoot] });
    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminAuth);

    const createMember = async (username: string, initialPassword: string) => {
      const res = await admin.call("/api/accounts", {
        username,
        display_name: `Member ${username}`,
        role: "member",
        initial_password: initialPassword,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { account: { id: string } }).account.id;
    };

    const aliceId = await createMember("alice", "init-alice-1234");
    const bobId = await createMember("bob", "init-bob-1234");
    const carolId = await createMember("carol", "init-carol-1234");
    const daveId = await createMember("dave", "init-dave-1234");

    // -------------------------------------------------------------------------
    // 1. Pre-apply validation: Alice configures Agents provider+model+analyze
    //    WITHOUT setting api_key -> apply is rejected, PID stays unchanged!
    // -------------------------------------------------------------------------
    const aliceAuth = await loginMember(
      origin,
      "alice",
      "init-alice-1234",
      "alice-pass-5678",
    );
    const alice = await attachClient(origin, aliceAuth);
    const aliceReady = diagnostics.find(
      (d) => d.code === "web-worker-ready" && d.account_id === aliceId,
    );
    expect(aliceReady?.pid).toBeGreaterThan(0);
    const alicePidBefore = aliceReady!.pid!;

    const readBefore = (await (
      await alice.call("/api/configuration/read")
    ).json()) as {
      snapshot: { revision: string; configuration: Record<string, unknown> };
    };

    // Save-time check: incomplete remote parsing (missing model_identity) rejected at save with readable reason.
    const badParsingSave = await alice.call("/api/configuration/publish-json", {
      baseline: readBefore.snapshot.revision,
      sections: ["parsing"],
      configuration: {
        ...readBefore.snapshot.configuration,
        parsing: {
          connection_mode: "remote",
          base_url: "https://alice-mineru.example/api",
          model_identity: null,
          remote_upload_authorized: true,
          archive_profile: "pipeline",
        },
      },
    });
    expect(badParsingSave.status).toBe(400);
    const badParsingBody = (await badParsingSave.json()) as {
      code: string;
      reason?: string;
    };
    expect(badParsingBody.code).toBe("configuration-invalid");
    expect(badParsingBody.reason).toContain("model_identity");

    // Save Agents provider + model + analyze WITHOUT setting api_key.
    const saveAgents = await alice.call("/api/configuration/publish-json", {
      baseline: readBefore.snapshot.revision,
      sections: ["providers", "models", "analyze"],
      configuration: {
        ...readBefore.snapshot.configuration,
        providers: {
          myllm: {
            api: "openai-chat-completions",
            base_url: "https://alice-llm.example/v1",
          },
        },
        models: {
          "myllm/gpt": {
            reasoning: "default",
            image: false,
            stream: false,
          },
        },
        analyze: {
          model: "myllm/gpt",
        },
      },
    });
    expect(saveAgents.status).toBe(200);

    const sourcesBeforeApply = (await (
      await alice.call("/api/configuration/sources")
    ).json()) as {
      result: { binding_revision: string; runtime: { runtime_id: string } };
    };
    const applyMissingKey = await alice.call("/api/configuration/apply", {
      request_id: randomUUID(),
      runtime_id: sourcesBeforeApply.result.runtime.runtime_id,
      target_binding_revision: sourcesBeforeApply.result.binding_revision,
    });
    expect(applyMissingKey.status).toBe(400);
    const applyBody = (await applyMissingKey.json()) as {
      code: string;
      reason: string;
    };
    expect(applyBody.code).toBe("configuration-credential-missing");
    expect(applyBody.reason).toContain("myllm");
    expect(applyBody.reason).toContain("myllm/gpt");

    // Alice's worker NEVER exited and keeps serving on the exact same PID.
    expect(
      diagnostics.filter(
        (d) =>
          d.account_id === aliceId &&
          (d.code === "web-apply-exit" || d.code === "web-worker-exit"),
      ),
    ).toHaveLength(0);
    expect(() => process.kill(alicePidBefore, 0)).not.toThrow();
    expect((await alice.call("/api/workspace")).status).toBe(200);

    // Also test remote parsing missing bearer_token rejected before apply!
    const readAfterAgents = (await (
      await alice.call("/api/configuration/read")
    ).json()) as {
      snapshot: { revision: string; configuration: Record<string, unknown> };
    };
    const resetAgents = await alice.call(
      "/api/configuration/account-service/reset",
      {
        category: "agents",
        baseline: readAfterAgents.snapshot.revision,
      },
    );
    expect(resetAgents.status).toBe(200);
    const resetAgentsBody = (await resetAgents.json()) as {
      snapshot: { revision: string; configuration: Record<string, unknown> };
    };
    const saveRemoteParsing = await alice.call(
      "/api/configuration/publish-json",
      {
        baseline: resetAgentsBody.snapshot.revision,
        sections: ["parsing"],
        configuration: {
          ...resetAgentsBody.snapshot.configuration,
          parsing: {
            connection_mode: "remote",
            base_url: "https://alice-mineru.example/api",
            model_identity: "alice-mineru",
            remote_upload_authorized: true,
            archive_profile: "pipeline",
          },
        },
      },
    );
    expect(saveRemoteParsing.status).toBe(200);
    const sourcesBeforeParseApply = (await (
      await alice.call("/api/configuration/sources")
    ).json()) as {
      result: { binding_revision: string; runtime: { runtime_id: string } };
    };
    const applyMissingToken = await alice.call("/api/configuration/apply", {
      request_id: randomUUID(),
      runtime_id: sourcesBeforeParseApply.result.runtime.runtime_id,
      target_binding_revision: sourcesBeforeParseApply.result.binding_revision,
    });
    expect(applyMissingToken.status).toBe(400);
    const applyTokenBody = (await applyMissingToken.json()) as {
      code: string;
      reason: string;
    };
    expect(applyTokenBody.code).toBe("configuration-credential-missing");
    expect(applyTokenBody.reason).toContain("bearer token");
    expect(() => process.kill(alicePidBefore, 0)).not.toThrow();

    // -------------------------------------------------------------------------
    // 2. Corrupted/incomplete account layer while library is closed -> boot fails
    //    with structured failure_code & failure_reason in /api/account and
    //    /api/accounts; member self-resets via portal route and recovers!
    // -------------------------------------------------------------------------
    const bobConfigPath = join(dataRoot, bobId, ".sciretriever", "config.toml");
    await writeFile(
      bobConfigPath,
      [
        "[providers.bobllm]",
        'api = "openai-chat-completions"',
        'base_url = "https://bob-llm.example/v1"',
        "",
        '[models."bobllm/m1"]',
        "stream = false",
        "",
        "[analyze]",
        'model = "bobllm/m1"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const bobAuth = await loginMember(
      origin,
      "bob",
      "init-bob-1234",
      "bob-pass-5678",
    );
    // Attempting to open Bob's library fails with structured reason.
    const bobPage = await fetch(origin, {
      headers: { Cookie: bobAuth },
      redirect: "manual",
    });
    expect(bobPage.status).toBe(303);
    expect(bobPage.headers.get("location")).toBe(
      "/auth?next=%2F&library=library-unavailable",
    );
    const bobRootFail = await fetch(`${origin}/api/view`, {
      headers: { Cookie: bobAuth },
    });
    expect(bobRootFail.status).toBe(503);
    const bobRootFailBody = (await bobRootFail.json()) as {
      code: string;
      failure_code: string;
      failure_reason: string;
    };
    expect(bobRootFailBody.code).toBe("library-unavailable");
    expect(bobRootFailBody.failure_code).toBe(
      "configuration-credential-missing",
    );
    expect(bobRootFailBody.failure_reason).toContain("bobllm");

    // GET /api/account exposes failure_code and failure_reason to Bob.
    const bobAccountRes = await fetch(`${origin}/api/account`, {
      headers: { Cookie: bobAuth },
    });
    expect(bobAccountRes.status).toBe(200);
    const bobAccountBody = (await bobAccountRes.json()) as {
      library: {
        open: boolean;
        failed: boolean;
        failure_code?: string;
        failure_reason?: string;
      };
    };
    expect(bobAccountBody.library.failed).toBe(true);
    expect(bobAccountBody.library.failure_code).toBe(
      "configuration-credential-missing",
    );
    expect(bobAccountBody.library.failure_reason).toContain("bobllm");

    // GET /api/accounts exposes the same failure_code & failure_reason to Admin.
    const adminListBefore = (await (
      await admin.call("/api/accounts")
    ).json()) as {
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
    const bobRow = adminListBefore.accounts.find((a) => a.id === bobId);
    expect(bobRow?.library.failed).toBe(true);
    expect(bobRow?.library.failure_code).toBe(
      "configuration-credential-missing",
    );
    expect(bobRow?.library.failure_reason).toContain("bobllm");

    // Bob calls portal self-service reset WITHOUT needing a live library or client_id!
    const bobResetRes = await fetch(`${origin}/api/account/services/reset`, {
      method: "POST",
      headers: {
        Origin: origin,
        Cookie: bobAuth,
        "X-Workbench-Init": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ category: "agents" }),
    });
    expect(bobResetRes.status).toBe(200);
    const bobResetBody = (await bobResetRes.json()) as {
      reset: boolean;
      category: string;
      library: { open: boolean; failed: boolean };
    };
    expect(bobResetBody.reset).toBe(true);
    expect(bobResetBody.category).toBe("agents");
    expect(bobResetBody.library.open).toBe(true);
    expect(bobResetBody.library.failed).toBe(false);

    // Bob's library is now live on unified system config!
    const bobClient = await attachClient(origin, bobAuth);
    const bobCfg = (await (
      await bobClient.call("/api/configuration/read")
    ).json()) as {
      services: { parsing: string; agents: string };
      runtime_services: { parsing: string; agents: string };
    };
    expect(bobCfg.services).toEqual({ parsing: "system", agents: "system" });
    expect(bobCfg.runtime_services).toEqual({
      parsing: "system",
      agents: "system",
    });

    // Unparseable TOML on Carol's library also reports failure reason and self-recovers.
    const carolConfigPath = join(
      dataRoot,
      carolId,
      ".sciretriever",
      "config.toml",
    );
    await writeFile(carolConfigPath, "[[not valid toml\n", { mode: 0o600 });
    const carolAuth = await loginMember(
      origin,
      "carol",
      "init-carol-1234",
      "carol-pass-5678",
    );
    expect(
      (await fetch(`${origin}/api/view`, { headers: { Cookie: carolAuth } }))
        .status,
    ).toBe(503);
    const carolAcct = (await (
      await fetch(`${origin}/api/account`, { headers: { Cookie: carolAuth } })
    ).json()) as {
      library: {
        failed: boolean;
        failure_code?: string;
        failure_reason?: string;
      };
    };
    expect(carolAcct.library.failed).toBe(true);
    expect(carolAcct.library.failure_code).toBe(
      "account-configuration-invalid",
    );
    expect(carolAcct.library.failure_reason).toBeTruthy();

    const carolReset = await fetch(`${origin}/api/account/services/reset`, {
      method: "POST",
      headers: {
        Origin: origin,
        Cookie: carolAuth,
        "X-Workbench-Init": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ category: "all" }),
    });
    expect(carolReset.status).toBe(200);
    expect(
      ((await carolReset.json()) as { library: { open: boolean } }).library
        .open,
    ).toBe(true);

    // -------------------------------------------------------------------------
    // 3. Admin resets Dave's broken account-layer config -> library recovers,
    //    system config cannot be reset, and Dave's audit log records the action.
    // -------------------------------------------------------------------------
    const daveConfigPath = join(
      dataRoot,
      daveId,
      ".sciretriever",
      "config.toml",
    );
    await writeFile(daveConfigPath, "[accounts]\nmodel_concurrency = 99\n", {
      mode: 0o600,
    });
    const daveAuth = await loginMember(
      origin,
      "dave",
      "init-dave-1234",
      "dave-pass-5678",
    );
    expect(
      (await fetch(`${origin}/api/view`, { headers: { Cookie: daveAuth } }))
        .status,
    ).toBe(503);

    // Primary admin's own system library cannot be reset.
    const adminRow = adminListBefore.accounts.find(
      (a) => a.id === server.accountId,
    );
    expect(adminRow).toBeDefined();
    const refuseAdminReset = await admin.call(
      `/api/accounts/${server.accountId}/reset-services`,
      { category: "all" },
    );
    expect(refuseAdminReset.status).toBe(400);
    expect(((await refuseAdminReset.json()) as { code: string }).code).toBe(
      "system-library-not-resettable",
    );
    await expect(stat(systemConfigPath)).resolves.toBeDefined();

    // Admin recovers Dave's account.
    const adminResetDave = await admin.call(
      `/api/accounts/${daveId}/reset-services`,
      { category: "all" },
    );
    expect(adminResetDave.status).toBe(200);
    const adminResetBody = (await adminResetDave.json()) as {
      reset: boolean;
      category: string;
      library: { open: boolean; failed: boolean };
    };
    expect(adminResetBody.reset).toBe(true);
    expect(adminResetBody.category).toBe("all");
    expect(adminResetBody.library.open).toBe(true);
    expect(adminResetBody.library.failed).toBe(false);
    await expect(stat(daveConfigPath)).rejects.toThrow();

    // Dave's maintenance audit log contains a row recorded by admin!
    const daveClient = await attachClient(origin, daveAuth);
    const daveAuditRes = await daveClient.call("/api/account/audit");
    expect(daveAuditRes.status).toBe(200);
    const daveAudit = (await daveAuditRes.json()) as {
      items: {
        action: string;
        actor_username: string | null;
        detail: Record<string, unknown>;
      }[];
    };
    const resetEntry = daveAudit.items.find(
      (item) =>
        item.action === "account.service-reset" &&
        item.actor_username === "admin",
    );
    expect(resetEntry).toBeDefined();
    expect(resetEntry?.detail).toEqual({ category: "all" });
  }, 60_000);
});
