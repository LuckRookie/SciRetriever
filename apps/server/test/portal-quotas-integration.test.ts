import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseRawParseProfile,
  type RawParseProfile,
} from "@sciretriever/contracts";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { rawParseArchive } from "./raw-parse-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const servers: { server: WebSupervisor; dirs: string[] }[] = [];
const httpServers: Server[] = [];

afterEach(async () => {
  for (const item of servers.splice(0)) {
    await item.server.close();
    for (const dir of item.dirs) {
      await rm(dir, { recursive: true, force: true });
    }
  }
  for (const srv of httpServers.splice(0)) {
    await new Promise<void>((done) => srv.close(() => done()));
  }
});

async function startFakeBibliographyModelServer(options: {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly delayMs?: number;
}) {
  let totalCalls = 0;
  let completedCalls = 0;
  const server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) chunks.push(chunk as Uint8Array);
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end("{}");
      return;
    }
    totalCalls++;
    const callId = totalCalls;
    if (options.delayMs) {
      await new Promise((r) => setTimeout(r, options.delayMs));
    }
    const reqJson = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      model?: string;
    };
    completedCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl-quota-${callId}`,
        object: "chat.completion",
        model: reqJson.model ?? "shared-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify({
                title: `Extracted Paper ${callId}`,
                authors: [{ family_name: "Tester", given_name: "Quota" }],
                venue: "Quota Journal",
                publication_year: 2026,
                volume: null,
                issue: null,
                pages: null,
                doi: null,
                publication_form: "journal-article",
                language: "en",
              }),
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: options.promptTokens,
          completion_tokens: options.completionTokens,
        },
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  httpServers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake model server failed to bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getStats: () => ({ totalCalls, completedCalls }),
  };
}

async function startFakeMinerU() {
  let totalParses = 0;
  const tasks = new Map<string, { profile: RawParseProfile }>();

  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") {
      response.end(
        JSON.stringify({
          status: "healthy",
          version: "3.4.4",
          protocol_version: 2,
          queued_tasks: 0,
          processing_tasks: 0,
          completed_tasks: totalParses,
          failed_tasks: 0,
          max_concurrent_requests: 4,
          processing_window_size: 64,
          task_retention_seconds: 86400,
          task_cleanup_interval_seconds: 300,
        }),
      );
      return;
    }
    if (request.method === "POST" && request.url === "/tasks") {
      const parts: Uint8Array[] = [];
      for await (const p of request) parts.push(p as Uint8Array);
      const fields = Buffer.concat(parts).toString("latin1");
      let profile: RawParseProfile;
      try {
        profile = parseRawParseProfile(
          /name="backend"\r\n\r\n([^\r]+)/u.exec(fields)?.[1],
        );
      } catch {
        response.writeHead(400);
        response.end("{}");
        return;
      }
      totalParses++;
      const id = `quota-parse-${totalParses}`;
      tasks.set(id, { profile });
      response.writeHead(202);
      response.end(
        JSON.stringify({
          task_id: id,
          status: "pending",
          backend: profile,
          file_names: ["synthetic"],
          queued_ahead: 0,
        }),
      );
      return;
    }
    const match = /^\/tasks\/(quota-parse-\d+)(\/result)?$/u.exec(
      request.url ?? "",
    );
    const task = match && tasks.get(match[1]!);
    if (!task) {
      response.writeHead(404);
      response.end("{}");
      return;
    }
    if (!match![2]) {
      response.end(
        JSON.stringify({
          task_id: match![1],
          backend: task.profile,
          status: "completed",
          error: null,
        }),
      );
      return;
    }
    const zip = rawParseArchive(task.profile);
    response.writeHead(200, { "content-type": "application/zip" });
    response.end(Buffer.from(zip));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  httpServers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake mineru server failed to bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getStats: () => ({ totalParses }),
  };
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

interface TaskDetailSnapshot {
  readonly job: { readonly status: string };
  readonly progress: { readonly total: number; readonly done: number };
  readonly targets: ReadonlyArray<{
    readonly stage: string;
    readonly disposition: string;
  }>;
  readonly failures: readonly unknown[];
  readonly pause_reason?: string;
  readonly pause_category?: string;
}

async function waitForTask(
  client: Awaited<ReturnType<typeof attachClient>>,
  jobId: string,
  predicate: (task: TaskDetailSnapshot) => boolean,
  timeoutMs = 15_000,
): Promise<TaskDetailSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    const res = await client.call(`/api/tasks/${encodeURIComponent(jobId)}`);
    if (res.status === 200) {
      const { task } = (await res.json()) as { task: TaskDetailSnapshot };
      last = task;
      if (predicate(task)) return task;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(
    `Timed out waiting for task ${jobId}; last state=${JSON.stringify(last)}`,
  );
}

describe("Portal quota, ledger, pause & auto-resume integration (spec §11.3, §11.4)", () => {
  it("pauses between steps on quota exhaustion, resumes on admin raise and on month rollover, bounds overshoot to one step, and exposes member self-configured services", async () => {
    const systemLlm = await startFakeBibliographyModelServer({
      promptTokens: 100,
      completionTokens: 50,
      delayMs: 30,
    });
    const systemMineru = await startFakeMinerU();

    const home = await mkdtemp(join(tmpdir(), "sciretriever-quota-home-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-quota-data-"));
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      [
        "[paths]",
        `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
        `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
        "",
        "[accounts]",
        `data_root = ${JSON.stringify(dataRoot)}`,
        "default_agents_quota = 200",
        "default_parsing_quota = 1",
        "model_concurrency = 4",
        "parsing_concurrency = 2",
        "",
        "[accounts.model_weights]",
        '"sysllm/shared-model" = 2.0',
        "",
        "[parsing]",
        'connection_mode = "loopback"',
        `base_url = ${JSON.stringify(systemMineru.baseUrl)}`,
        'model_identity = "mineru-test-v1"',
        'archive_profile = "pipeline"',
        "shared = true",
        "",
        "[providers.sysllm]",
        'api = "openai-chat-completions"',
        `base_url = ${JSON.stringify(systemLlm.baseUrl)}`,
        "",
        '[models."sysllm/shared-model"]',
        "stream = false",
        "shared = true",
        "",
        "[analyze]",
        'model = "sysllm/shared-model"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    // Controllable portal wall clock starting in 2026-11.
    let currentTime = new Date(2026, 10, 15, 12, 0, 0);

    const sup = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      now: () => currentTime,
      monthCheckIntervalMs: 50,
      readMountInfo: async () =>
        "1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n",
    });
    servers.push({ server: sup, dirs: [home, dataRoot] });

    const origin = `http://127.0.0.1:${sup.ready.port}`;
    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminAuth);

    const createMember = async (
      username: string,
      displayName: string,
      initialPassword: string,
    ) => {
      const res = await admin.call("/api/accounts", {
        username,
        display_name: displayName,
        role: "member",
        initial_password: initialPassword,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { account: { id: string } }).account.id;
    };

    const aliceId = await createMember("alice", "Alice", "init-alice-1234");
    const carolId = await createMember("carol", "Carol", "init-carol-1234");

    // Pre-configure Carol with her own HTTPS Agents service -> services.agents === "account".
    const carolDotDir = join(dataRoot, carolId, ".sciretriever");
    await writeFile(
      join(carolDotDir, "config.toml"),
      [
        "[providers.carolllm]",
        'api = "openai-chat-completions"',
        'base_url = "https://carol-llm.example/v1"',
        "",
        '[models."carolllm/own-model"]',
        "image = true",
        "stream = false",
        "",
        "[defaults]",
        'model = "carolllm/own-model"',
        "",
        "[analyze]",
        'model = "carolllm/own-model"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    await writeFile(
      join(carolDotDir, "credentials.toml"),
      [
        "[providers.carolllm]",
        'api_key = "carol-own-key"',
        'origin = "https://carol-llm.example"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const aliceAuth = await loginMember(
      origin,
      "alice",
      "init-alice-1234",
      "alice-pass-1234",
    );
    const carolAuth = await loginMember(
      origin,
      "carol",
      "init-carol-1234",
      "carol-pass-1234",
    );
    const [alice, carol] = await Promise.all([
      attachClient(origin, aliceAuth),
      attachClient(origin, carolAuth),
    ]);

    // Verify Carol's GET /api/account/usage reports services.agents === "account".
    const carolUsageRes = await fetch(`${origin}/api/account/usage`, {
      headers: { Cookie: carolAuth },
    });
    expect(carolUsageRes.status).toBe(200);
    const carolUsage = (await carolUsageRes.json()) as {
      month: string;
      services: { agents: string; parsing: string };
      categories: Array<{ category: string; used: number }>;
    };
    expect(carolUsage.month).toBe("2026-11");
    expect(carolUsage.services).toEqual({
      agents: "account",
      parsing: "system",
    });
    expect(carolUsage.categories[0]!.used).toBe(0);
    // Keep carol's client referenced so her worker stays verified open.
    expect(carol.grant.client_id).toBeTruthy();

    // Helper: ingest a synthetic paper + PDF into Alice's library.
    const ingestPaper = async (doi: string, title: string) => {
      const imp = await alice.call("/api/import", {
        format: "csl-json",
        content: JSON.stringify([
          {
            id: doi,
            type: "article-journal",
            title,
            DOI: doi,
            issued: { "date-parts": [[2026]] },
          },
        ]),
      });
      expect(imp.status).toBe(200);
      const searchRes = await alice.call(
        "/api/v1/query/search",
        {
          protocol_version: 1,
          request: { query: { collection_scope: "all", text: title } },
        },
        { "X-Sciretriever-Protocol-Version": "1" },
      );
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as {
        page: { items: { literature: { literature_id: string } }[] };
      };
      const litId = searchBody.page.items[0]!.literature.literature_id;
      const upload = await fetch(
        `${origin}/api/maintenance/ingest-pdf?client_id=${alice.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: origin,
            Cookie: alice.cookie,
            "Content-Type": "application/pdf",
            "X-Workbench-Csrf": alice.grant.csrf,
            "X-Sciretriever-Protocol-Version": "1",
            "X-Literature-Id": litId,
          },
          body: Buffer.from(workbenchPdf(doi, "published", true)),
        },
      );
      expect(upload.status).toBe(200);
      const uploadBody = (await upload.json()) as {
        receipt: { asset_id: string; sha256: string };
      };
      return {
        litId,
        assetId: uploadBody.receipt.asset_id,
        sha256: uploadBody.receipt.sha256,
      };
    };

    const p1 = await ingestPaper("10.5555/quota-p1", "Quota Agents Paper One");
    const p2 = await ingestPaper("10.5555/quota-p2", "Quota Agents Paper Two");
    const p3 = await ingestPaper(
      "10.5555/quota-p3",
      "Quota Rollover Paper Three",
    );
    const p4 = await ingestPaper(
      "10.5555/quota-p4",
      "Quota Rollover Paper Four",
    );

    // Mark p1..p4 as needing bibliography extraction so `read-bibliography-from-text`
    // invokes the unified Agents model for each step.
    const aliceCatalog = new DatabaseSync(
      join(dataRoot, aliceId, ".sciretriever", "catalog.sqlite"),
    );
    try {
      aliceCatalog.exec("PRAGMA busy_timeout = 5000;");
      const mark = aliceCatalog.prepare(
        "INSERT OR REPLACE INTO literature_needs_metadata(literature_id, set_at, batch_id) VALUES(?, ?, NULL)",
      );
      const ts = new Date().toISOString();
      for (const p of [p1, p2, p3, p4]) {
        mark.run(p.litId, ts);
      }
    } finally {
      aliceCatalog.close();
    }

    // 1. Two-step Agents task: default_agents_quota = 200, weight 2.0, 100+50 -> 300/step.
    // Step 1 starts at used=0 (<200), completes without interruption (overshoot <= 1 step -> used=300).
    // Step 2 does NOT start; task pauses with reason `quota-exhausted` (not failed).
    const submitAgents = await alice.call("/api/tasks", {
      kind: "processing",
      request: {
        schema_version: 1,
        idempotency_key: "quota-agents-two-steps",
        operations: [
          {
            operation: "read-bibliography-from-text",
            request: { literature_id: p1.litId },
          },
          {
            operation: "read-bibliography-from-text",
            request: { literature_id: p2.litId },
          },
        ],
      },
    });
    expect(submitAgents.status).toBe(201);
    const agentsJobId = (
      (await submitAgents.json()) as { task: { job_id: string } }
    ).task.job_id;
    const startAgents = await alice.call(
      `/api/tasks/${encodeURIComponent(agentsJobId)}/start`,
      {},
    );
    expect(startAgents.status).toBe(202);

    const pausedAgents = await waitForTask(
      alice,
      agentsJobId,
      (t) => t.job.status === "paused",
    );
    expect(pausedAgents.pause_reason).toBe("quota-exhausted");
    expect(pausedAgents.pause_category).toBe("agents");
    // Quota-exhausted pause must NOT count as a failure in detail or list progress:
    // 1 done, 0 failed, 1 still pending/queued.
    expect(pausedAgents.failures).toEqual([]);
    expect(pausedAgents.progress).toEqual({ total: 2, done: 1 });
    expect(
      pausedAgents.targets.filter((t) => t.stage === "failed").length,
    ).toBe(0);
    expect(
      pausedAgents.targets.filter((t) => t.stage === "completed").length,
    ).toBe(1);
    expect(
      pausedAgents.targets.filter(
        (t) => t.stage === "queued" && t.disposition === "pending",
      ).length,
    ).toBe(1);
    const pausedListRes = await alice.call("/api/tasks");
    expect(pausedListRes.status).toBe(200);
    const pausedList = (await pausedListRes.json()) as {
      tasks: Array<{
        job_id: string;
        status: string;
        pause_reason?: string;
        progress: { total: number; done: number };
      }>;
    };
    const pausedRow = pausedList.tasks.find((t) => t.job_id === agentsJobId);
    expect(pausedRow).toMatchObject({
      job_id: agentsJobId,
      status: "paused",
      pause_reason: "quota-exhausted",
      progress: { total: 2, done: 1 },
    });
    // Step 1 completed fully (not interrupted); Step 2 never called the model!
    expect(systemLlm.getStats()).toEqual({ totalCalls: 1, completedCalls: 1 });

    // Verify GET /api/account/usage shows 300 / 200 (converted with weight 2.0), limit_source: "default", warning & exhausted!
    const aliceUsageAfterStep1 = (await (
      await fetch(`${origin}/api/account/usage`, {
        headers: { Cookie: aliceAuth },
      })
    ).json()) as {
      month: string;
      categories: Array<{
        category: string;
        used: number;
        limit: number | null;
        limit_source: string;
        warning: boolean;
        exhausted: boolean;
      }>;
      services: { agents: string; parsing: string };
    };
    expect(aliceUsageAfterStep1.month).toBe("2026-11");
    expect(aliceUsageAfterStep1.services).toEqual({
      agents: "system",
      parsing: "system",
    });
    expect(aliceUsageAfterStep1.categories[0]).toEqual({
      category: "agents",
      used: 300,
      limit: 200,
      limit_source: "default",
      warning: true,
      exhausted: true,
    });

    // Verify GET /api/accounts includes Alice's usage with limit_source.
    const accountsList = (await (await admin.call("/api/accounts")).json()) as {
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
    const aliceAccountRow = accountsList.accounts.find((a) => a.id === aliceId);
    expect(aliceAccountRow?.usage.categories[0]).toMatchObject({
      category: "agents",
      used: 300,
      limit: 200,
      limit_source: "default",
    });

    // Verify member cannot call POST /api/accounts/<id>/quota -> 403.
    const memberQuotaRes = await alice.call(`/api/accounts/${aliceId}/quota`, {
      agents: 1000,
    });
    expect(memberQuotaRes.status).toBe(403);

    // 2. Admin raises Alice's agents quota to 700 -> writes audit `account.set-quota`
    //    -> portal sends `quota-available` -> paused task automatically resumes and completes Step 2!
    const raiseRes = await admin.call(`/api/accounts/${aliceId}/quota`, {
      agents: 700,
    });
    expect(raiseRes.status).toBe(200);

    const completedAgents = await waitForTask(
      alice,
      agentsJobId,
      (t) => t.job.status === "completed",
    );
    expect(completedAgents.job.status).toBe("completed");
    expect(completedAgents.failures).toEqual([]);
    expect(completedAgents.progress).toEqual({ total: 2, done: 2 });
    expect(
      completedAgents.targets.filter((t) => t.stage === "completed").length,
    ).toBe(2);
    const completedList = (await (await alice.call("/api/tasks")).json()) as {
      tasks: Array<{
        job_id: string;
        status: string;
        progress: { total: number; done: number };
      }>;
    };
    expect(
      completedList.tasks.find((t) => t.job_id === agentsJobId),
    ).toMatchObject({
      status: "completed",
      progress: { total: 2, done: 2 },
    });
    expect(systemLlm.getStats()).toEqual({ totalCalls: 2, completedCalls: 2 });

    // Usage is now 600 / 700 -> limit_source: "account", 85.7% >= 80% -> warning: true, exhausted: false!
    const aliceUsageAfterResume = (await (
      await fetch(`${origin}/api/account/usage`, {
        headers: { Cookie: aliceAuth },
      })
    ).json()) as {
      categories: Array<{
        category: string;
        used: number;
        limit: number | null;
        limit_source: string;
        warning: boolean;
        exhausted: boolean;
      }>;
    };
    expect(aliceUsageAfterResume.categories[0]).toEqual({
      category: "agents",
      used: 600,
      limit: 700,
      limit_source: "account",
      warning: true,
      exhausted: false,
    });

    // Audit records `account.set-quota`.
    const aliceAudit = (await (
      await alice.call("/api/account/audit")
    ).json()) as {
      items: Array<{ action: string; detail: Record<string, unknown> }>;
    };
    expect(
      aliceAudit.items.some(
        (item) =>
          item.action === "account.set-quota" && item.detail.agents === 700,
      ),
    ).toBe(true);

    // 3. Month rollover: submit another 2-step Agents task while used=600 < 700.
    //    Step 1 finishes (used=900 >= 700), Step 2 pauses with `quota-exhausted`.
    //    Advance portal clock to 2026-12-01 -> monthly usage resets to 0 & task auto-resumes!
    const submitRollover = await alice.call("/api/tasks", {
      kind: "processing",
      request: {
        schema_version: 1,
        idempotency_key: "quota-agents-rollover",
        operations: [
          {
            operation: "read-bibliography-from-text",
            request: { literature_id: p3.litId },
          },
          {
            operation: "read-bibliography-from-text",
            request: { literature_id: p4.litId },
          },
        ],
      },
    });
    expect(submitRollover.status).toBe(201);
    const rolloverJobId = (
      (await submitRollover.json()) as { task: { job_id: string } }
    ).task.job_id;
    expect(
      (
        await alice.call(
          `/api/tasks/${encodeURIComponent(rolloverJobId)}/start`,
          {},
        )
      ).status,
    ).toBe(202);

    const pausedRollover = await waitForTask(
      alice,
      rolloverJobId,
      (t) => t.job.status === "paused",
    );
    expect(pausedRollover.pause_reason).toBe("quota-exhausted");
    expect(systemLlm.getStats().totalCalls).toBe(3);

    // Advance portal wall clock into the next month (2026-12).
    currentTime = new Date(2026, 11, 1, 0, 5, 0);

    const resumedRollover = await waitForTask(
      alice,
      rolloverJobId,
      (t) => t.job.status === "completed",
    );
    expect(resumedRollover.job.status).toBe("completed");
    expect(systemLlm.getStats().totalCalls).toBe(4);

    // In 2026-12, only Step 2's usage (300) was recorded — prior month's 900 reset to 0!
    const decUsage = (await (
      await fetch(`${origin}/api/account/usage`, {
        headers: { Cookie: aliceAuth },
      })
    ).json()) as {
      month: string;
      categories: Array<{
        category: string;
        used: number;
        limit: number | null;
        warning: boolean;
        exhausted: boolean;
      }>;
    };
    expect(decUsage.month).toBe("2026-12");
    expect(decUsage.categories[0]).toEqual({
      category: "agents",
      used: 300,
      limit: 700,
      limit_source: "account",
      warning: false,
      exhausted: false,
    });

    // 4. Two-step Parsing task (default_parsing_quota = 1):
    //    Step 1 parses 1 page (used=1 >= 1), Step 2 pauses with `quota-exhausted` (category=parsing),
    //    admin clears parsing quota to null (unlimited) -> task auto-resumes & completes!
    const submitParse = await alice.call("/api/tasks", {
      kind: "processing",
      request: {
        schema_version: 1,
        idempotency_key: "quota-parsing-two-steps",
        operations: [
          {
            operation: "parse-documents",
            request: {
              literature_id: p1.litId,
              asset_id: p1.assetId,
              asset_sha256: p1.sha256,
              profiles: ["pipeline"],
            },
          },
          {
            operation: "parse-documents",
            request: {
              literature_id: p2.litId,
              asset_id: p2.assetId,
              asset_sha256: p2.sha256,
              profiles: ["pipeline"],
            },
          },
        ],
      },
    });
    expect(submitParse.status).toBe(201);
    const parseJobId = (
      (await submitParse.json()) as { task: { job_id: string } }
    ).task.job_id;
    expect(
      (
        await alice.call(
          `/api/tasks/${encodeURIComponent(parseJobId)}/start`,
          {},
        )
      ).status,
    ).toBe(202);

    const pausedParse = await waitForTask(
      alice,
      parseJobId,
      (t) => t.job.status === "paused",
    );
    expect(pausedParse.pause_reason).toBe("quota-exhausted");
    expect(pausedParse.pause_category).toBe("parsing");
    expect(pausedParse.failures).toEqual([]);
    expect(pausedParse.progress).toEqual({ total: 2, done: 1 });
    expect(systemMineru.getStats().totalParses).toBe(1);

    // Clear parsing limit to unlimited (null) -> task resumes and parses p2.
    expect(
      (
        await admin.call(`/api/accounts/${aliceId}/quota`, {
          parsing: null,
        })
      ).status,
    ).toBe(200);

    const completedParse = await waitForTask(
      alice,
      parseJobId,
      (t) => t.job.status === "completed",
    );
    expect(completedParse.job.status).toBe("completed");
    expect(completedParse.failures).toEqual([]);
    expect(completedParse.progress).toEqual({ total: 2, done: 2 });
    expect(systemMineru.getStats().totalParses).toBe(2);
  }, 60_000);
});
