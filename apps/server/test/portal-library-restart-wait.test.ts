import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { openLockedAccountStore } from "../src/cli/accounts.js";
import {
  waitForLibrarySocket,
  type LibrarySocketWaitHandle,
} from "../src/cli/library-ready-wait.js";
import {
  startPortalHttp,
  type PortalHttpServer,
} from "../src/workbench/portal-http.js";
import { portalLogin } from "./workbench-auth-fixture.js";

const AUTH_ASSETS = new Map([
  [
    "/auth",
    { contentType: "text/html; charset=utf-8", body: "<main>login</main>" },
  ],
]);
const ADMIN_PASS = "synthetic-restart-wait-pass";
const MEMBER_PASS = "synthetic-member-pass-123";

interface TestCleanup {
  close(): Promise<void>;
}

const cleanups: TestCleanup[] = [];

afterEach(async () => {
  for (const item of cleanups.splice(0).reverse()) {
    await item.close();
  }
});

async function startMockLibrary(socketPath: string): Promise<{
  readonly server: Server;
  readonly wss: WebSocketServer;
  close(): Promise<void>;
}> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.stringify({
        ok: true,
        url: req.url,
        method: req.method,
        echo: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (ws) => {
    ws.on("message", (data) => ws.send(`echo:${String(data)}`));
  });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) =>
      wss.emit("connection", ws, req),
    );
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(socketPath, () => {
      server.off("error", fail);
      done();
    });
  });
  const close = async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise<void>((done) => server.close(() => done()));
  };
  cleanups.push({ close });
  return { server, wss, close };
}

async function createPortalFixture(
  resolveLibrarySocket: Parameters<
    typeof startPortalHttp
  >[0]["resolveLibrarySocket"],
  extra?: {
    readonly isLibraryRestarting?: (accountId: string) => boolean;
  },
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-restart-wait-"));
  const opened = await openLockedAccountStore(home, {
    initialKey: ADMIN_PASS,
    keySource: "configured-password",
  });
  const admin = opened.store.findAdminAccount()!;
  const created = await opened.store.createAccount({
    accountId: randomUUID(),
    username: "member1",
    usernameKey: "member1",
    displayName: "Member One",
    role: "member",
    libraryHome: join(home, "member1"),
    initialPassword: MEMBER_PASS,
    actorAccountId: admin.account_id,
  });
  if (!created.ok) throw new Error("failed to create member1");
  const member = created.account;
  await opened.store.changePassword({
    accountId: member.account_id,
    currentSessionId: "",
    newPassword: MEMBER_PASS,
  });
  const portal: PortalHttpServer = await startPortalHttp({
    home,
    host: "127.0.0.1",
    port: 0,
    store: opened.store,
    adminKey: ADMIN_PASS,
    authAssets: AUTH_ASSETS,
    resolveLibrarySocket,
    ...(extra?.isLibraryRestarting
      ? { isLibraryRestarting: extra.isLibraryRestarting }
      : {}),
    verifyClient: async () => ({ ok: true }),
    onSessionRevoked: () => undefined,
  });
  cleanups.push({
    close: async () => {
      await portal.close();
      opened.store.close();
      await opened.lock.release();
      await rm(home, { recursive: true, force: true });
    },
  });
  const adminCookie = await portalLogin(portal.origin, "admin", ADMIN_PASS);
  const memberCookie = await portalLogin(portal.origin, "member1", MEMBER_PASS);
  return { home, portal, admin, member, adminCookie, memberCookie };
}

function wsUpgradeRaw(
  origin: string,
  path: string,
  cookie: string,
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}> {
  return new Promise((done, fail) => {
    const req = httpRequest(origin + path, {
      method: "GET",
      headers: {
        Origin: origin,
        Cookie: cookie,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        done({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      done({ status: 101, headers: {}, body: "" });
    });
    req.on("error", fail);
    req.end();
  });
}

function wsEcho(origin: string, path: string, cookie: string): Promise<string> {
  return new Promise((done, fail) => {
    const wsUrl = `${origin.replace(/^http/u, "ws")}${path}`;
    const ws = new WebSocket(wsUrl, {
      headers: { Origin: origin, Cookie: cookie },
    });
    ws.once("open", () => ws.send("ping"));
    ws.once("message", (data) => {
      ws.close();
      done(String(data));
    });
    ws.once("error", fail);
  });
}

describe("Portal wait-for-ready during library restart", () => {
  it("waits for a restarting library on HTTP and WebSocket without returning 503 or blocking other accounts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-restart-sock-"));
    cleanups.push({
      close: () => rm(dir, { recursive: true, force: true }),
    });
    const adminSock = join(dir, "admin.sock");
    const memberSock = join(dir, "member.sock");
    await startMockLibrary(adminSock);
    await startMockLibrary(memberSock);

    let resolveAdminStart!: (socket: string | null) => void;
    const adminHandle: {
      failed: boolean;
      failureCode: string | null;
      failureReason: string | null;
      alwaysOn: boolean;
      isOpen: boolean;
      isStarting: boolean;
      isClosing: boolean;
      socketPath: string;
      startupWaiter: Promise<string | null> | undefined;
      touch(): void;
      waitClosing(): Promise<void>;
      waitChildExit(): Promise<void>;
    } = {
      failed: false,
      failureCode: null,
      failureReason: null,
      alwaysOn: true,
      isOpen: false,
      isStarting: true,
      isClosing: false,
      socketPath: adminSock,
      startupWaiter: new Promise<string | null>((done) => {
        resolveAdminStart = done;
      }),
      touch: () => undefined,
      waitClosing: () => Promise.resolve(),
      waitChildExit: () => Promise.resolve(),
    };
    const memberHandle: LibrarySocketWaitHandle = {
      failed: false,
      failureCode: null,
      failureReason: null,
      alwaysOn: false,
      isOpen: true,
      isStarting: false,
      isClosing: false,
      socketPath: memberSock,
      startupWaiter: undefined,
      touch: () => undefined,
      waitClosing: () => Promise.resolve(),
      waitChildExit: () => Promise.resolve(),
    };

    const { portal, admin, adminCookie, memberCookie } =
      await createPortalFixture((accountId, signal, opts) =>
        waitForLibrarySocket({
          waitTimeoutMs: 5_000,
          ...(signal ? { signal } : {}),
          ...(opts?.afterConnectError ? { afterConnectError: true } : {}),
          isStopping: () => false,
          isAccountActive: () => true,
          getLibrary: () =>
            accountId === admin.account_id ? adminHandle : memberHandle,
          admitAndStart: async () => ({
            kind: "error",
            code: "library-unavailable",
          }),
        }),
      );

    // Start HTTP + WebSocket requests for the restarting admin library.
    const adminHttpPromise = fetch(`${portal.origin}/api/workspace`, {
      headers: { Cookie: adminCookie },
    });
    const adminWsPromise = wsEcho(portal.origin, "/api/ws", adminCookie);

    // Meanwhile, member account is NOT blocked by admin waiting.
    const memberStarted = Date.now();
    const memberRes = await fetch(`${portal.origin}/api/workspace`, {
      headers: { Cookie: memberCookie },
    });
    expect(memberRes.status).toBe(200);
    expect(Date.now() - memberStarted).toBeLessThan(1_000);

    // Admin finishes restarting after 200ms: both HTTP and WS succeed with zero 503.
    await new Promise((done) => setTimeout(done, 200));
    adminHandle.isOpen = true;
    adminHandle.isStarting = false;
    adminHandle.startupWaiter = undefined;
    resolveAdminStart(adminSock);

    const adminHttpRes = await adminHttpPromise;
    expect(adminHttpRes.status).toBe(200);
    expect(await adminHttpRes.json()).toMatchObject({
      ok: true,
      url: "/api/workspace",
    });
    expect(await adminWsPromise).toBe("echo:ping");
  });

  it("returns 503 library-restarting with Retry-After on HTTP and WebSocket when wait exceeds timeout", async () => {
    const neverReady = new Promise<string | null>(() => undefined);
    const handle: LibrarySocketWaitHandle = {
      failed: false,
      failureCode: null,
      failureReason: null,
      alwaysOn: true,
      isOpen: false,
      isStarting: true,
      isClosing: false,
      socketPath: "/tmp/never.sock",
      startupWaiter: neverReady,
      touch: () => undefined,
      waitClosing: () => Promise.resolve(),
      waitChildExit: () => Promise.resolve(),
    };
    const { portal, adminCookie } = await createPortalFixture(
      (_accountId, signal) =>
        waitForLibrarySocket({
          waitTimeoutMs: 120,
          ...(signal ? { signal } : {}),
          isStopping: () => false,
          isAccountActive: () => true,
          getLibrary: () => handle,
          admitAndStart: async () => ({
            kind: "error",
            code: "library-unavailable",
          }),
        }),
    );

    const httpRes = await fetch(`${portal.origin}/api/workspace`, {
      headers: { Cookie: adminCookie },
    });
    expect(httpRes.status).toBe(503);
    expect(Number(httpRes.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await httpRes.json()).toMatchObject({ code: "library-restarting" });

    const wsRes = await wsUpgradeRaw(portal.origin, "/api/ws", adminCookie);
    expect(wsRes.status).toBe(503);
    expect(Number(wsRes.headers["retry-after"])).toBeGreaterThan(0);
    expect(JSON.parse(wsRes.body)).toMatchObject({
      code: "library-restarting",
    });
  });

  it("returns 503 library-unavailable immediately when startup fails", async () => {
    let failStart!: (socket: string | null) => void;
    const handle = {
      failed: false,
      failureCode: null as string | null,
      failureReason: null as string | null,
      alwaysOn: true,
      isOpen: false,
      isStarting: true,
      isClosing: false,
      socketPath: "/tmp/failed.sock",
      startupWaiter: new Promise<string | null>((done) => {
        failStart = done;
      }) as Promise<string | null> | undefined,
      touch: () => undefined,
      waitClosing: () => Promise.resolve(),
      waitChildExit: () => Promise.resolve(),
    };
    const { portal, adminCookie } = await createPortalFixture(
      (_accountId, signal) =>
        waitForLibrarySocket({
          waitTimeoutMs: 10_000,
          ...(signal ? { signal } : {}),
          isStopping: () => false,
          isAccountActive: () => true,
          getLibrary: () => handle,
          admitAndStart: async () => ({
            kind: "error",
            code: "library-unavailable",
          }),
        }),
    );

    const startedAt = Date.now();
    const httpPromise = fetch(`${portal.origin}/api/workspace`, {
      headers: { Cookie: adminCookie },
    });
    const wsPromise = wsUpgradeRaw(portal.origin, "/api/ws", adminCookie);
    await new Promise((done) => setTimeout(done, 60));
    handle.failed = true;
    handle.failureCode = "web-startup-failed";
    handle.failureReason = "Synthetic startup failure";
    handle.isStarting = false;
    handle.startupWaiter = undefined;
    failStart(null);

    const httpRes = await httpPromise;
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(httpRes.status).toBe(503);
    expect(httpRes.headers.get("retry-after")).toBeNull();
    expect(await httpRes.json()).toMatchObject({
      code: "library-unavailable",
      failure_code: "web-startup-failed",
    });

    const wsRes = await wsPromise;
    expect(wsRes.status).toBe(503);
    expect(JSON.parse(wsRes.body)).toEqual({ code: "library-unavailable" });
  });

  it("retries once on pre-connect socket error (ENOENT/ECONNREFUSED) for POST with body and WebSocket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-race-sock-"));
    cleanups.push({
      close: () => rm(dir, { recursive: true, force: true }),
    });
    const deadSock = join(dir, "dead.sock");
    const liveSock = join(dir, "live.sock");
    await startMockLibrary(liveSock);

    let afterErrorCalls = 0;
    const { portal, adminCookie } = await createPortalFixture(
      async (_accountId, _signal, opts) => {
        if (opts?.afterConnectError) {
          afterErrorCalls++;
          await new Promise((done) => setTimeout(done, 50));
          return { ok: true, socketPath: liveSock };
        }
        return { ok: true, socketPath: deadSock };
      },
    );

    const postRes = await fetch(`${portal.origin}/api/v1/query/status`, {
      method: "POST",
      headers: {
        Origin: portal.origin,
        Cookie: adminCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toMatchObject({
      ok: true,
      method: "POST",
      echo: JSON.stringify({ hello: "world" }),
    });
    expect(await wsEcho(portal.origin, "/api/ws", adminCookie)).toBe(
      "echo:ping",
    );
    expect(afterErrorCalls).toBe(2);
  });

  it("returns library-unavailable (not library-restarting) when a POST drops with ECONNRESET after connecting, and delivers it only once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-post-reset-"));
    cleanups.push({
      close: () => rm(dir, { recursive: true, force: true }),
    });
    const resetSock = join(dir, "reset.sock");
    let receivedCount = 0;
    const server = createServer((req) => {
      req.resume();
      req.once("end", () => {
        receivedCount++;
        // Simulate worker restarting/dying after receiving the write request body.
        req.socket.destroy();
      });
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(resetSock, () => {
        server.off("error", fail);
        done();
      });
    });
    cleanups.push({
      close: () => new Promise<void>((done) => server.close(() => done())),
    });

    const { portal, adminCookie } = await createPortalFixture(
      async () => ({ ok: true, socketPath: resetSock }),
      { isLibraryRestarting: () => true },
    );

    const postRes = await fetch(`${portal.origin}/api/v1/maintenance/write`, {
      method: "POST",
      headers: {
        Origin: portal.origin,
        Cookie: adminCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "write-once" }),
    });
    expect(postRes.status).toBe(503);
    expect(postRes.headers.get("retry-after")).toBeNull();
    expect(await postRes.json()).toEqual({ code: "library-unavailable" });
    expect(receivedCount).toBe(1);
  });
});
