import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startWebSupervisor } from "../src/cli/web-supervisor.js";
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

interface FakeModelServer {
  readonly baseUrl: string;
  readonly getStats: () => {
    inFlight: number;
    maxInFlight: number;
    totalCalls: number;
  };
  waitForInFlight(count: number, timeoutMs?: number): Promise<void>;
  releaseBarrier(): void;
}

async function startFakeModelServer(options: {
  readonly holdFirstWave?: boolean;
  readonly replyPrefix: string;
}): Promise<FakeModelServer> {
  let inFlight = 0;
  let maxInFlight = 0;
  let totalCalls = 0;
  let barrierReleased = !options.holdFirstWave;
  let releaseGate!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const waiters: { count: number; resolve: () => void }[] = [];

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (inFlight >= waiters[i]!.count) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve();
      }
    }
  };

  const server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) chunks.push(chunk as Uint8Array);
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end("{}");
      return;
    }
    inFlight++;
    totalCalls++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    notifyWaiters();
    try {
      if (!barrierReleased) {
        await barrier;
      } else {
        await new Promise((r) => setTimeout(r, 40));
      }
      const reqJson = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
      };
      const id = totalCalls;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${id}`,
          object: "chat.completion",
          model: reqJson.model ?? "shared-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  translation: `${options.replyPrefix}-${id}`,
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 6,
          },
        }),
      );
    } finally {
      inFlight--;
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.trackServer(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake model server failed to bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getStats: () => ({ inFlight, maxInFlight, totalCalls }),
    waitForInFlight(count: number, timeoutMs = 5_000) {
      if (inFlight >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for inFlight >= ${count} (current=${inFlight}, total=${totalCalls})`,
            ),
          );
        }, timeoutMs);
        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    releaseBarrier() {
      barrierReleased = true;
      releaseGate();
    },
  };
}

describe("Portal resource gate end-to-end integration (spec §11.2)", () => {
  it("caps unified model_concurrency and parsing_concurrency across real forked member workers", async () => {
    const systemLlm = await startFakeModelServer({
      holdFirstWave: true,
      replyPrefix: "sys",
    });
    const systemMineru = await startFakePortalMinerU({
      holdMs: 250,
      taskPrefix: "synthetic",
    });
    cleanup.trackServer(systemMineru.server);

    const home = await mkdtemp(join(tmpdir(), "sciretriever-gate-home-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-gate-data-"));
    await writePortalSystemConfig(home, {
      dataRoot,
      mineruBaseUrl: systemMineru.baseUrl,
      mineruModelIdentity: "synthetic",
      llmBaseUrl: systemLlm.baseUrl,
      accountsLines: [
        "model_concurrency = 2",
        "parsing_concurrency = 1",
        "browser_sessions = 2",
      ],
    });

    const server = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
    });
    cleanup.trackSupervisor(server, [home, dataRoot]);
    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const adminClient = await attachClient(origin, adminAuth);

    await createPortalMemberAccount(adminClient, {
      username: "alice",
      displayName: "Alice",
      initialPassword: "init-alice-1234",
    });
    await createPortalMemberAccount(adminClient, {
      username: "bob",
      displayName: "Bob",
      initialPassword: "init-bob-1234",
    });
    const carolId = await createPortalMemberAccount(adminClient, {
      username: "carol",
      displayName: "Carol",
      initialPassword: "init-carol-1234",
    });

    // Pre-configure Carol with a valid HTTPS account-layer Agents service to
    // verify her worker boots with services.agents === "account" alongside Alice & Bob.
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
    const bobAuth = await loginMember(
      origin,
      "bob",
      "init-bob-1234",
      "bob-pass-1234",
    );
    const carolAuth = await loginMember(
      origin,
      "carol",
      "init-carol-1234",
      "carol-pass-1234",
    );

    const [alice, bob, carol] = await Promise.all([
      attachClient(origin, aliceAuth),
      attachClient(origin, bobAuth),
      attachClient(origin, carolAuth),
    ]);

    const carolCfg = await carol.call("/api/configuration/read");
    expect(carolCfg.status).toBe(200);
    const carolCfgBody = (await carolCfg.json()) as {
      runtime_services: { agents: string; parsing: string };
    };
    expect(carolCfgBody.runtime_services.agents).toBe("account");

    // 1. Unified `model` pool cap (model_concurrency = 2) across Alice & Bob.
    const unifiedPromises = [
      alice.call("/api/translation", {
        text: "Alice sentence one",
        target_language: "zh-Hans",
        model: null,
        force: true,
      }),
      alice.call("/api/translation", {
        text: "Alice sentence two",
        target_language: "zh-Hans",
        model: null,
        force: true,
      }),
      bob.call("/api/translation", {
        text: "Bob sentence one",
        target_language: "zh-Hans",
        model: null,
        force: true,
      }),
      bob.call("/api/translation", {
        text: "Bob sentence two",
        target_language: "zh-Hans",
        model: null,
        force: true,
      }),
    ];

    // Wait until both slots of the unified `model` pool are actively held.
    await systemLlm.waitForInFlight(2);
    await new Promise((r) => setTimeout(r, 120));
    expect(systemLlm.getStats().inFlight).toBe(2);
    expect(systemLlm.getStats().maxInFlight).toBe(2);

    // Release barrier so all 4 unified calls drain under the cap of 2.
    systemLlm.releaseBarrier();
    const unifiedResponses = await Promise.all(unifiedPromises);
    for (const res of unifiedResponses) {
      expect(res.status).toBe(200);
    }
    expect(systemLlm.getStats().totalCalls).toBe(4);
    expect(systemLlm.getStats().maxInFlight).toBeLessThanOrEqual(2);

    // 2. Unified `parsing` pool cap (parsing_concurrency = 1) across Alice & Bob.
    const [alicePaper, bobPaper] = await Promise.all([
      ingestPortalPaperWithPdf(origin, alice, {
        doi: "10.5555/gate-parse-alice",
        title: "Alice Concurrent Parse Paper",
      }),
      ingestPortalPaperWithPdf(origin, bob, {
        doi: "10.5555/gate-parse-bob",
        title: "Bob Concurrent Parse Paper",
      }),
    ]);

    const parsePaper = (
      client: PortalClient,
      paper: {
        readonly litId: string;
        readonly assetId: string;
        readonly sha256: string;
      },
    ) =>
      client.call(
        "/api/maintenance/parse-document",
        {
          literature_id: paper.litId,
          asset_id: paper.assetId,
          asset_sha256: paper.sha256,
          profiles: ["pipeline"],
        },
        { "X-Sciretriever-Protocol-Version": "1" },
      );

    const [aliceParse, bobParse] = await Promise.all([
      parsePaper(alice, alicePaper),
      parsePaper(bob, bobPaper),
    ]);
    expect(aliceParse.status).toBe(200);
    expect(bobParse.status).toBe(200);
    expect(systemMineru.getStats().totalParses).toBe(2);
    expect(systemMineru.getStats().maxInFlightParses).toBe(1);
  }, 60_000);
});
