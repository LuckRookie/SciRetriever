import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import {
  parseRawParseProfile,
  type RawParseProfile,
} from "@sciretriever/contracts";
import { expect } from "vitest";
import type { WebSupervisor } from "../src/cli/web-supervisor.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { rawParseArchive } from "./raw-parse-fixture.js";
import { withOfflineSources } from "./offline-sources.js";
import { portalLogin } from "./workbench-auth-fixture.js";

export interface PortalClient {
  readonly authCookie: string;
  readonly cookie: string;
  readonly grant: { readonly client_id: string; readonly csrf: string };
  readonly call: (
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ) => Promise<Response>;
}

/**
 * Attach one independent workbench tab client grant to a running portal using
 * an already authenticated cookie. Each call allocates its own cookie jar and
 * client grant without sharing mutable state across callers.
 */
export async function attachPortalClient(
  origin: string,
  authCookie: string,
): Promise<PortalClient> {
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
  const call: PortalClient["call"] = (path, body, extraHeaders = {}) => {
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

/**
 * Sign in a newly created member account with its initial password and complete
 * the mandatory first-login password change, returning the authenticated cookie.
 */
export async function loginAndChangeInitialPassword(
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

/** Per-test cleanup bag for portal WebSupervisors, temp dirs, and loopback servers. */
export function createPortalCleanup() {
  const supervisors: { server: WebSupervisor; dirs: readonly string[] }[] = [];
  const httpServers: Server[] = [];
  return {
    trackSupervisor(server: WebSupervisor, dirs: readonly string[]) {
      supervisors.push({ server, dirs });
    },
    trackServer(server: Server) {
      httpServers.push(server);
    },
    async closeAll() {
      for (const item of supervisors.splice(0)) {
        await item.server.close();
        for (const dir of item.dirs) {
          await rm(dir, { recursive: true, force: true });
        }
      }
      for (const srv of httpServers.splice(0)) {
        await new Promise<void>((done) => srv.close(() => done()));
      }
    },
  };
}

/** Start a loopback fake MinerU service with optional per-task delay and stats. */
export async function startFakePortalMinerU(
  options: { readonly holdMs?: number; readonly taskPrefix?: string } = {},
) {
  const holdMs = options.holdMs ?? 0;
  const taskPrefix = options.taskPrefix ?? "synthetic";
  let inFlightParses = 0;
  let maxInFlightParses = 0;
  let totalParses = 0;
  const tasks = new Map<
    string,
    { profile: RawParseProfile; readyAt: number; finished: boolean }
  >();
  const taskPattern = new RegExp(
    `^/tasks/(${taskPrefix}-\\d+)(/result)?$`,
    "u",
  );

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
      const id = `${taskPrefix}-${tasks.size}`;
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
    const match = taskPattern.exec(request.url ?? "");
    const task = match && tasks.get(match[1]!);
    if (!task) {
      response.writeHead(404);
      response.end("{}");
      return;
    }
    if (!match[2]) {
      const done = Date.now() >= task.readyAt;
      response.end(
        JSON.stringify({
          task_id: match[1],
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
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake mineru server failed to bind");
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    getStats: () => ({ inFlightParses, maxInFlightParses, totalParses }),
  };
}

/** Write a portal system-layer `config.toml` wiring shared MinerU and LLM services. */
export async function writePortalSystemConfig(
  home: string,
  options: {
    readonly dataRoot: string;
    readonly mineruBaseUrl: string;
    readonly llmBaseUrl: string;
    readonly accountsLines: readonly string[];
    readonly mineruModelIdentity: string;
    readonly extraSections?: readonly string[];
  },
): Promise<void> {
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  const lines = [
    "[paths]",
    `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
    `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
    "",
    "[accounts]",
    `data_root = ${JSON.stringify(options.dataRoot)}`,
    ...options.accountsLines,
    "",
    ...(options.extraSections ?? []),
    // Auto metadata sources would send post-parse recognition to the real
    // Crossref and OpenAlex, holding each parse for as long as they answer.
    "[sources.metadata]",
    'mode = "custom"',
    "providers = []",
    "",
    "[parsing]",
    'connection_mode = "loopback"',
    `base_url = ${JSON.stringify(options.mineruBaseUrl)}`,
    `model_identity = ${JSON.stringify(options.mineruModelIdentity)}`,
    'archive_profile = "pipeline"',
    "shared = true",
    "",
    "[providers.sysllm]",
    'api = "openai-chat-completions"',
    `base_url = ${JSON.stringify(options.llmBaseUrl)}`,
    "",
    '[models."sysllm/shared-model"]',
    "stream = false",
    "shared = true",
    "",
    "[analyze]",
    'model = "sysllm/shared-model"',
    "",
  ];
  await writeFile(
    join(home, ".sciretriever", "config.toml"),
    withOfflineSources(lines.join("\n")),
    { mode: 0o600 },
  );
}

/** Create one portal member account via an authenticated admin client and return its id. */
export async function createPortalMemberAccount(
  admin: PortalClient,
  input: {
    readonly username: string;
    readonly displayName: string;
    readonly initialPassword: string;
  },
): Promise<string> {
  const res = await admin.call("/api/accounts", {
    username: input.username,
    display_name: input.displayName,
    role: "member",
    initial_password: input.initialPassword,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { account: { id: string } }).account.id;
}

/** Pre-configure a member account with an HTTPS account-layer Agents service. */
export async function writePortalAccountAgentsService(
  dataRoot: string,
  accountId: string,
  options: {
    readonly providerName: string;
    readonly modelName: string;
    readonly origin: string;
    readonly apiKey: string;
  },
): Promise<void> {
  const dotDir = join(dataRoot, accountId, ".sciretriever");
  const modelKey = `${options.providerName}/${options.modelName}`;
  await writeFile(
    join(dotDir, "config.toml"),
    [
      `[providers.${options.providerName}]`,
      'api = "openai-chat-completions"',
      `base_url = ${JSON.stringify(`${options.origin}/v1`)}`,
      "",
      `[models.${JSON.stringify(modelKey)}]`,
      "image = true",
      "stream = false",
      "",
      "[defaults]",
      `model = ${JSON.stringify(modelKey)}`,
      "",
      "[analyze]",
      `model = ${JSON.stringify(modelKey)}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  await writeFile(
    join(dotDir, "credentials.toml"),
    [
      `[providers.${options.providerName}]`,
      `api_key = ${JSON.stringify(options.apiKey)}`,
      `origin = ${JSON.stringify(options.origin)}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
}

/** Import one CSL-JSON paper and upload its PDF bytes through a portal member client. */
export async function ingestPortalPaperWithPdf(
  origin: string,
  client: PortalClient,
  input: {
    readonly doi: string;
    readonly title: string;
    readonly pdfBytes?: Uint8Array;
  },
): Promise<{
  readonly litId: string;
  readonly assetId: string;
  readonly sha256: string;
}> {
  const imp = await client.call("/api/import", {
    format: "csl-json",
    content: JSON.stringify([
      {
        id: input.doi,
        type: "article-journal",
        title: input.title,
        DOI: input.doi,
        issued: { "date-parts": [[2026]] },
      },
    ]),
  });
  expect(imp.status).toBe(200);
  const searchRes = await client.call(
    "/api/v1/query/search",
    {
      protocol_version: 1,
      request: { query: { collection_scope: "all", text: input.title } },
    },
    { "X-Sciretriever-Protocol-Version": "1" },
  );
  expect(searchRes.status).toBe(200);
  const searchBody = (await searchRes.json()) as {
    page: { items: { literature: { literature_id: string } }[] };
  };
  const litId = searchBody.page.items[0]!.literature.literature_id;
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
      body: Buffer.from(input.pdfBytes ?? workbenchPdf()),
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
}
