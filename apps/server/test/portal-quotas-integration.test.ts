import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { startWebSupervisor } from "../src/cli/web-supervisor.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import {
  attachPortalClient as attachClient,
  createPortalCleanup,
  createPortalMemberAccount,
  ingestPortalPaperWithPdf,
  loginAndChangeInitialPassword as loginMember,
  startFakePortalMinerU,
  writePortalAccountAgentsService,
  writePortalSystemConfig,
  type PortalClient,
} from "./portal-client-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const cleanup = createPortalCleanup();

afterEach(async () => {
  await cleanup.closeAll();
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
  cleanup.trackServer(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake model server failed to bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getStats: () => ({ totalCalls, completedCalls }),
  };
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
  client: PortalClient,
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
    const systemMineru = await startFakePortalMinerU({
      taskPrefix: "quota-parse",
    });
    cleanup.trackServer(systemMineru.server);

    const home = await mkdtemp(join(tmpdir(), "sciretriever-quota-home-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-quota-data-"));
    await writePortalSystemConfig(home, {
      dataRoot,
      mineruBaseUrl: systemMineru.baseUrl,
      mineruModelIdentity: "mineru-test-v1",
      llmBaseUrl: systemLlm.baseUrl,
      accountsLines: [
        "default_agents_quota = 200",
        "default_parsing_quota = 1",
        "model_concurrency = 4",
        "parsing_concurrency = 2",
      ],
      extraSections: [
        "[accounts.model_weights]",
        '"sysllm/shared-model" = 2.0',
        "",
      ],
    });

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
    cleanup.trackSupervisor(sup, [home, dataRoot]);

    const origin = `http://127.0.0.1:${sup.ready.port}`;
    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminAuth);

    const aliceId = await createPortalMemberAccount(admin, {
      username: "alice",
      displayName: "Alice",
      initialPassword: "init-alice-1234",
    });
    const carolId = await createPortalMemberAccount(admin, {
      username: "carol",
      displayName: "Carol",
      initialPassword: "init-carol-1234",
    });

    // Pre-configure Carol with her own HTTPS Agents service -> services.agents === "account".
    await writePortalAccountAgentsService(dataRoot, carolId, {
      providerName: "carolllm",
      modelName: "own-model",
      origin: "https://carol-llm.example",
      apiKey: "carol-own-key",
    });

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
    const ingestPaper = (doi: string, title: string) =>
      ingestPortalPaperWithPdf(origin, alice, {
        doi,
        title,
        pdfBytes: workbenchPdf(doi, "published", true),
      });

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
