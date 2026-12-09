import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  httpServers.push(server);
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

interface FakeDelayedMinerU {
  readonly baseUrl: string;
  readonly getStats: () => {
    inFlightParses: number;
    maxInFlightParses: number;
    totalParses: number;
  };
}

async function startFakeDelayedMinerU(
  holdMs: number,
): Promise<FakeDelayedMinerU> {
  let inFlightParses = 0;
  let maxInFlightParses = 0;
  let totalParses = 0;
  const tasks = new Map<
    string,
    { profile: RawParseProfile; readyAt: number; finished: boolean }
  >();

  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") {
      response.end(
        JSON.stringify({
          status: "healthy",
          version: "3.4.4",
          protocol_version: 2,
          queued_tasks: 0,
          processing_tasks: inFlightParses,
          completed_tasks: totalParses - inFlightParses,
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
      const id = `synthetic-${tasks.size}`;
      inFlightParses++;
      totalParses++;
      maxInFlightParses = Math.max(maxInFlightParses, inFlightParses);
      tasks.set(id, {
        profile,
        readyAt: Date.now() + holdMs,
        finished: false,
      });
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
    const match = /^\/tasks\/(synthetic-\d+)(\/result)?$/u.exec(
      request.url ?? "",
    );
    const task = match && tasks.get(match[1]!);
    if (!task) {
      response.writeHead(404);
      response.end("{}");
      return;
    }
    if (!match![2]) {
      const done = Date.now() >= task.readyAt;
      response.end(
        JSON.stringify({
          task_id: match![1],
          backend: task.profile,
          status: done ? "completed" : "processing",
          error: null,
        }),
      );
      return;
    }
    if (!task.finished) {
      task.finished = true;
      inFlightParses--;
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
    getStats: () => ({ inFlightParses, maxInFlightParses, totalParses }),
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

describe("Portal resource gate end-to-end integration (spec §11.2)", () => {
  it("caps unified model_concurrency and parsing_concurrency across real forked member workers", async () => {
    const systemLlm = await startFakeModelServer({
      holdFirstWave: true,
      replyPrefix: "sys",
    });
    const systemMineru = await startFakeDelayedMinerU(250);

    const home = await mkdtemp(join(tmpdir(), "sciretriever-gate-home-"));
    const dataRoot = await mkdtemp(join(tmpdir(), "sciretriever-gate-data-"));
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    const systemConfig = [
      "[paths]",
      `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
      `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
      "",
      "[accounts]",
      `data_root = ${JSON.stringify(dataRoot)}`,
      "model_concurrency = 2",
      "parsing_concurrency = 1",
      "browser_sessions = 2",
      "",
      "[parsing]",
      'connection_mode = "loopback"',
      `base_url = ${JSON.stringify(systemMineru.baseUrl)}`,
      'model_identity = "synthetic"',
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
    ].join("\n");
    await writeFile(join(home, ".sciretriever", "config.toml"), systemConfig, {
      mode: 0o600,
    });

    const server = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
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
    const adminClient = await attachClient(origin, adminAuth);
    const createAccount = async (
      username: string,
      displayName: string,
      initialPassword: string,
    ) => {
      const res = await adminClient.call("/api/accounts", {
        username,
        display_name: displayName,
        role: "member",
        initial_password: initialPassword,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { account: { id: string } }).account.id;
    };

    await createAccount("alice", "Alice", "init-alice-1234");
    await createAccount("bob", "Bob", "init-bob-1234");
    const carolId = await createAccount("carol", "Carol", "init-carol-1234");

    // Pre-configure Carol with a valid HTTPS account-layer Agents service to
    // verify her worker boots with services.agents === "account" alongside Alice & Bob.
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
    const ingestPaperAndPdf = async (
      client: Awaited<ReturnType<typeof attachClient>>,
      doi: string,
      title: string,
    ): Promise<{
      readonly litId: string;
      readonly assetId: string;
      readonly sha256: string;
    }> => {
      const imp = await client.call("/api/import", {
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
      const searchRes = await client.call(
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
      const pdfBytes = workbenchPdf();
      const upload = await fetch(
        `${origin}/api/maintenance/ingest-pdf?client_id=${client.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: origin,
            Cookie: client.cookie,
            "Content-Type": "application/pdf",
            "X-Workbench-Csrf": client.grant.csrf,
            "X-Sciretriever-Protocol-Version": "1",
            "X-Literature-Id": litId,
          },
          body: Buffer.from(pdfBytes),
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

    const [alicePaper, bobPaper] = await Promise.all([
      ingestPaperAndPdf(
        alice,
        "10.5555/gate-parse-alice",
        "Alice Concurrent Parse Paper",
      ),
      ingestPaperAndPdf(
        bob,
        "10.5555/gate-parse-bob",
        "Bob Concurrent Parse Paper",
      ),
    ]);

    const parsePaper = (
      client: Awaited<ReturnType<typeof attachClient>>,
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
