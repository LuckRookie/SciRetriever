import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { encodePortalHeaderValue } from "../src/workbench/access.js";
import {
  accountsDbPath,
  portalRunDir,
} from "../src/workbench/account-store.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const servers: { server: WebSupervisor; home: string }[] = [];

afterEach(async () => {
  for (const item of servers.splice(0)) {
    await item.server.close();
    await rm(item.home, { recursive: true, force: true });
  }
});

async function startPortal(
  options: Partial<Parameters<typeof startWebSupervisor>[0]> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "sr-portal-e2e-"));
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  await writeFile(
    join(home, ".sciretriever", "config.toml"),
    '[execution]\nmax_concurrency=1\n[sources.acquisition]\nmode="custom"\nproviders=[]\n',
    { mode: 0o600 },
  );
  const server = await startWebSupervisor({
    home,
    port: 0,
    access: workbenchTestAccess,
    workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
    retryDelays: [300, 600, 1200],
    ...options,
  });
  servers.push({ server, home });
  const origin = new URL(
    server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
  ).origin;
  return { home, server, origin };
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
  return { cookie, wbCookie, grant };
}

function unixSocketHttp(
  socketPath: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; text: string }> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      { socketPath, path, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          done({
            status: res.statusCode!,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", fail);
    req.end();
  });
}

describe("Portal supervisor end-to-end with Unix socket library worker", () => {
  it("runs worker on private Unix socket, propagates session-revoked IPC, forwards Bearer & /agent/install.md, and returns 503 during worker crash restart", async () => {
    const { home, server, origin } = await startPortal();

    // 1. Verify filesystem layout and permissions: accounts.sqlite (0600), run/ (0700), <account>.sock (0600).
    if (process.platform !== "win32") {
      expect((await stat(accountsDbPath(home))).mode & 0o777).toBe(0o600);
      expect((await stat(portalRunDir(home))).mode & 0o777).toBe(0o700);
      const sockStat = await stat(server.socketPath);
      expect(sockStat.isSocket()).toBe(true);
      expect(sockStat.mode & 0o777).toBe(0o600);
    }

    // 2. Public /agent/install.md works without authentication.
    const install = await fetch(`${origin}/agent/install.md`);
    expect(install.status).toBe(200);
    expect(await install.text()).toContain("SciRetriever");

    // 3. Bearer key works on /mcp and Bearer-enabled /api/v1/intake/*, rejected on non-Bearer routes.
    const intake = await fetch(`${origin}/api/v1/intake/agent-guide`, {
      headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
    });
    expect(intake.status).toBe(200);
    const mcpInit = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "portal-test", version: "1.0.0" },
        },
      }),
    });
    expect(mcpInit.status).toBe(200);
    const badBearer = await fetch(`${origin}/api/account`, {
      headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
    });
    expect(badBearer.status).toBe(403);

    // 4. Two sessions attach tab clients to the library worker; revoking session B via portal
    //    delivers session-revoked IPC so the worker drops session B's client grant and ends its SSE stream.
    const authA = await portalLogin(origin, "admin", WORKBENCH_TEST_PASSWORD);
    const authB = await portalLogin(origin, "admin", WORKBENCH_TEST_PASSWORD);
    const clientA = await attachClient(origin, authA);
    const clientB = await attachClient(origin, authB);

    const sessionsRes = await fetch(
      `${origin}/api/auth/sessions?client_id=${clientA.grant.client_id}`,
      { headers: { Cookie: clientA.cookie } },
    );
    expect(sessionsRes.status).toBe(200);
    const sessionsBody = (await sessionsRes.json()) as {
      sessions: { id: string; current: boolean }[];
    };
    expect(sessionsBody.sessions).toHaveLength(2);
    const sessionB = sessionsBody.sessions.find((s) => !s.current)!;

    // Open an SSE stream for session B and verify first event arrives immediately.
    let sseEnded = false;
    let resolveSseEnded!: () => void;
    const sseEndedPromise = new Promise<void>((done) => {
      resolveSseEnded = done;
    });
    const sseFirstChunk = await new Promise<string>((done) => {
      const req = httpRequest(
        `${origin}/api/events?client_id=${clientB.grant.client_id}`,
        { headers: { Cookie: clientB.cookie } },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.once("data", (chunk: Buffer) => done(chunk.toString("utf8")));
          res.on("end", () => {
            sseEnded = true;
            resolveSseEnded();
          });
          res.on("close", () => {
            sseEnded = true;
            resolveSseEnded();
          });
        },
      );
      req.on("error", () => {
        sseEnded = true;
        resolveSseEnded();
      });
      req.end();
    });
    expect(sseFirstChunk).toContain("event: view");

    // Verify directly on the Unix socket that session B's client grant is active before revocation.
    const hostHeader = new URL(origin).host;
    const beforeRevoke = await unixSocketHttp(
      server.socketPath,
      `/api/view?client_id=${clientB.grant.client_id}`,
      {
        Host: hostHeader,
        Cookie: clientB.wbCookie,
        "x-sciretriever-account": server.accountId,
        "x-sciretriever-role": "admin",
        "x-sciretriever-actor": encodePortalHeaderValue(
          `account:${server.accountId}/web-session:${sessionB.id}`,
        ),
        "x-sciretriever-session": sessionB.id,
      },
    );
    expect(beforeRevoke.status).toBe(200);

    // Revoke session B through the portal's CSRF-protected revoke endpoint (verified against worker via IPC).
    const revokeRes = await fetch(
      `${origin}/api/auth/sessions/revoke?client_id=${clientA.grant.client_id}`,
      {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: clientA.cookie,
          "X-Workbench-Csrf": clientA.grant.csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: sessionB.id }),
      },
    );
    expect(revokeRes.status).toBe(200);
    await sseEndedPromise;
    expect(sseEnded).toBe(true);

    // Portal rejects session B's cookie (401), AND the library worker itself received
    // `session-revoked` IPC and evicted session B's client grant (401 client-required directly on socket).
    const staleCookie = await fetch(
      `${origin}/api/view?client_id=${clientB.grant.client_id}`,
      { headers: { Cookie: clientB.cookie } },
    );
    expect(staleCookie.status).toBe(401);
    await expect
      .poll(
        async () => {
          const direct = await unixSocketHttp(
            server.socketPath,
            `/api/view?client_id=${clientB.grant.client_id}`,
            {
              Host: hostHeader,
              Cookie: clientB.wbCookie,
              "x-sciretriever-account": server.accountId,
              "x-sciretriever-role": "admin",
              "x-sciretriever-actor": encodePortalHeaderValue(
                `account:${server.accountId}/web-session:${sessionB.id}`,
              ),
              "x-sciretriever-session": sessionB.id,
            },
          );
          return { status: direct.status, body: JSON.parse(direct.text) };
        },
        { timeout: 20_000 },
      )
      .toEqual({ status: 401, body: { code: "client-required" } });

    // Verify operation_records records the portal-supplied x-sciretriever-actor.
    const sessionA = sessionsBody.sessions.find((s) => s.current)!;
    const folderRes = await fetch(
      `${origin}/api/v1/maintenance/folders?client_id=${clientA.grant.client_id}`,
      {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: clientA.cookie,
          "X-Workbench-Csrf": clientA.grant.csrf,
          "X-Sciretriever-Protocol-Version": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          protocol_version: 1,
          request: {
            operation: "create",
            request: { name: "Portal Actor Check" },
          },
        }),
      },
    );
    expect(folderRes.status).toBe(200);
    const catalogDb = new DatabaseSync(server.ready.catalog, {
      readOnly: true,
    });
    try {
      const actors = catalogDb
        .prepare(
          "SELECT actor FROM operation_records ORDER BY sequence DESC LIMIT 5",
        )
        .all() as { actor: string }[];
      expect(actors.map((r) => r.actor)).toContain(
        `account:${server.accountId}/web-session:${sessionA.id}`,
      );
    } finally {
      catalogDb.close();
    }

    // 5. Crash the library worker with SIGKILL: requests during restart backoff return 503,
    //    then recover once generation 2 is ready.
    const oldPid = server.ready.pid;
    process.kill(oldPid, "SIGKILL");
    await expect
      .poll(
        async () => {
          const res = await fetch(
            `${origin}/api/view?client_id=${clientA.grant.client_id}`,
            { headers: { Cookie: clientA.cookie } },
          );
          return { status: res.status, body: await res.json() };
        },
        { timeout: 20_000, interval: 25 },
      )
      .toEqual({ status: 503, body: { code: "library-unavailable" } });

    await expect
      .poll(() => server.ready.generation, { timeout: 20_000 })
      .toBe(2);
    // After recovery, portal session A is still valid and can re-attach a fresh workbench client.
    const clientA2 = await attachClient(origin, authA);
    const recovered = await fetch(
      `${origin}/api/view?client_id=${clientA2.grant.client_id}`,
      { headers: { Cookie: clientA2.cookie } },
    );
    expect(recovered.status).toBe(200);
  }, 45_000);
});
