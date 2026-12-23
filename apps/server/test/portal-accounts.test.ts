import { randomBytes, randomUUID } from "node:crypto";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { openLockedAccountStore } from "../src/cli/accounts.js";
import { runCli } from "../src/cli/main.js";
import {
  decodePortalHeaderValue,
  derivePasswordHash,
} from "../src/workbench/access.js";
import {
  ADMIN_LEGACY_KEY_NAME,
  AccountStore,
  accountsDbPath,
} from "../src/workbench/account-store.js";
import {
  startPortalHttp,
  type PortalClientVerification,
  type PortalHttpServer,
} from "../src/workbench/portal-http.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { resolveWebKeyFile } from "../src/workbench/web-key.js";

const AUTH_ASSETS = new Map([
  [
    "/auth",
    { contentType: "text/html; charset=utf-8", body: "<main>login</main>" },
  ],
  [
    "/auth.js",
    { contentType: "text/javascript; charset=utf-8", body: "// auth" },
  ],
  ["/auth.css", { contentType: "text/css; charset=utf-8", body: "body{}" }],
]);

const INITIAL_KEY = "synthetic-portal-initial-key-2026";
const tempHomes: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sr-portal-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempHomes.length) {
    await rm(tempHomes.pop()!, { recursive: true, force: true });
  }
});

function rawHttp(
  origin: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: import("node:http").IncomingHttpHeaders;
  text: string;
}> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      origin + path,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          done({
            status: res.statusCode!,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", fail);
    req.end(options.body);
  });
}

function cookieHeader(res: {
  headers: import("node:http").IncomingHttpHeaders;
}): string {
  return (res.headers["set-cookie"] ?? [])
    .map((v) => v.split(";")[0]!)
    .join("; ");
}

async function login(
  origin: string,
  username: string,
  password: string,
  extraHeaders: Record<string, string> = {},
) {
  return rawHttp(origin, "/auth/login", {
    method: "POST",
    headers: {
      Origin: origin,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ username, password }),
  });
}

async function insertExtraAccount(
  dbPath: string,
  input: {
    username: string;
    password: string;
    role?: "admin" | "member";
    status?: "active" | "disabled";
    mustChangePassword?: boolean;
    libraryHome: string;
  },
): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derivePasswordHash(input.password, salt);
  const id = randomUUID();
  const now = new Date().toISOString();
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO accounts(
         account_id, username, username_key, display_name, role, status,
         library_home, password_salt, password_hash, must_change_password,
         created_at, password_changed_at, last_login_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      input.username.normalize("NFC"),
      input.username.normalize("NFC").toLowerCase(),
      input.username,
      input.role ?? "member",
      input.status ?? "active",
      input.libraryHome,
      salt,
      hash,
      input.mustChangePassword ? 1 : 0,
      now,
      now,
    );
  } finally {
    db.close();
  }
  return id;
}

async function startUpstreamSocketServer(
  home: string,
  handler: (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void,
) {
  const socketPath = join(home, ".sciretriever", "run", `${randomUUID()}.sock`);
  await mkdir(join(home, ".sciretriever", "run"), {
    recursive: true,
    mode: 0o700,
  });
  const server = createServer(handler);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(socketPath, () => {
      server.off("error", fail);
      done();
    });
  });
  return {
    socketPath,
    server,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

describe("Portal account store, auth, and streaming proxy (ADR 0081)", () => {
  it("migrates admin from web-key file and fixed password, preserves web-sessions.json, and rolls back on failure", async () => {
    // 1. Existing web-key file source
    const home1 = await makeTempHome();
    const resolved1 = await resolveWebKeyFile(home1);
    const legacySessionsPath = join(
      home1,
      ".sciretriever",
      "web-sessions.json",
    );
    await writeFile(legacySessionsPath, '{"legacy":true}\n', { mode: 0o600 });

    const store1 = await AccountStore.open(home1, {
      initialKey: resolved1.key,
      keySource: "web-key-file",
    });
    try {
      const dbPath = accountsDbPath(home1);
      if (process.platform !== "win32") {
        expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      }
      const admin = store1.findAdminAccount();
      expect(admin).not.toBeNull();
      expect(admin!.username).toBe("admin");
      expect(admin!.display_name).toBe("管理员");
      expect(admin!.role).toBe("admin");
      expect(admin!.status).toBe("active");
      expect(admin!.library_home).toBe(resolve(home1));
      expect(admin!.must_change_password).toBe(false);
      expect(await store1.verifyAccountPassword(admin, resolved1.key)).toBe(
        true,
      );
      expect(await store1.verifyAccountPassword(admin, "wrong-password")).toBe(
        false,
      );
      // Old web-sessions.json is kept untouched.
      expect(await readFile(legacySessionsPath, "utf8")).toBe(
        '{"legacy":true}\n',
      );
      // Verify WAL mode and audit row.
      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const mode = inspect.prepare("PRAGMA journal_mode").get() as {
          journal_mode: string;
        };
        expect(mode.journal_mode.toLowerCase()).toBe("wal");
        const audit = inspect
          .prepare(
            "SELECT action, actor_account_id, target_account_id FROM account_audit",
          )
          .all() as {
          action: string;
          actor_account_id: string | null;
          target_account_id: string;
        }[];
        expect(audit).toHaveLength(1);
        expect(audit[0]).toEqual({
          action: "account.migrate-admin",
          actor_account_id: null,
          target_account_id: admin!.account_id,
        });
      } finally {
        inspect.close();
      }
    } finally {
      store1.close();
    }

    // 2. Fixed password source
    const home2 = await makeTempHome();
    const resolved2 = await resolveWebKeyFile(home2, INITIAL_KEY);
    expect(resolved2.key).toBe(INITIAL_KEY);
    const store2 = await AccountStore.open(home2, {
      initialKey: resolved2.key,
      keySource: "configured-password",
    });
    try {
      const admin2 = store2.findAdminAccount();
      expect(await store2.verifyAccountPassword(admin2, INITIAL_KEY)).toBe(
        true,
      );
    } finally {
      store2.close();
    }

    // 3. Migration failure rolls back and removes half-created accounts.sqlite
    const home3 = await makeTempHome();
    await expect(
      AccountStore.open(home3, {
        initialKey: INITIAL_KEY,
        keySource: "configured-password",
        beforeMigrationCommit: () => {
          throw new Error("simulated-migration-crash");
        },
      }),
    ).rejects.toMatchObject({
      name: "AccountStoreError",
      code: "account-migration-failed",
    });
    const exists = await access(accountsDbPath(home3)).then(
      () => true,
      () => false,
    );
    expect(exists).toBe(false);
  });

  it("enforces login-failed uniformity, per-username lockout, must_change_password, and revokes other sessions on password change", async () => {
    const home = await makeTempHome();
    const store = await AccountStore.open(home, {
      initialKey: INITIAL_KEY,
      keySource: "configured-password",
    });
    const revokedEvents: { accountId: string; sessionId: string }[] = [];
    const validClients = new Map<string, { sessionId: string; csrf: string }>();

    const disabledId = await insertExtraAccount(store.dbPath, {
      username: "disabled-user",
      password: "disabled-user-password",
      status: "disabled",
      libraryHome: join(home, "libs", "disabled"),
    });
    expect(disabledId).toBeTruthy();

    const mustChangeId = await insertExtraAccount(store.dbPath, {
      username: "alice",
      password: "initial-alice-password",
      mustChangePassword: true,
      libraryHome: join(home, "libs", "alice"),
    });
    expect(mustChangeId).toBeTruthy();

    const upstream = await startUpstreamSocketServer(home, (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const portal = await startPortalHttp({
      home,
      host: "127.0.0.1",
      port: 0,
      store,
      adminKey: INITIAL_KEY,
      authAssets: AUTH_ASSETS,
      resolveLibrarySocket: async () => upstream.socketPath,
      verifyClient: async (
        _accountId,
        sessionId,
        clientId,
        csrf,
      ): Promise<PortalClientVerification> => {
        const entry = validClients.get(clientId);
        if (!entry || entry.sessionId !== sessionId)
          return { ok: false, reason: "client-required" };
        if (csrf !== undefined && entry.csrf !== csrf)
          return { ok: false, reason: "csrf-required" };
        return { ok: true };
      },
      onSessionRevoked: (accountId, sessionId) => {
        revokedEvents.push({ accountId, sessionId });
      },
    });

    try {
      // The sign-in page learns from /auth/status that it must ask for a user name.
      const status = await fetch(`${portal.origin}/auth/status`);
      expect(await status.json()).toEqual({
        required: true,
        accounts: true,
        authenticated: false,
      });
      // Wrong password, disabled account, and unknown user all return identical 401 login-failed.
      const wrong = await login(portal.origin, "admin", "wrong-password-123");
      const disabled = await login(
        portal.origin,
        "disabled-user",
        "disabled-user-password",
      );
      const missing = await login(
        portal.origin,
        "no-such-user",
        "some-password-123",
      );
      for (const r of [wrong, disabled, missing]) {
        expect(r.status).toBe(401);
        expect(JSON.parse(r.text)).toEqual({ code: "login-failed" });
      }

      // Case-insensitive NFC username login succeeds for admin.
      const adminOk = await login(portal.origin, "ADMIN", INITIAL_KEY);
      expect(adminOk.status).toBe(200);
      expect(JSON.parse(adminOk.text)).toEqual({
        authenticated: true,
        must_change_password: false,
      });

      // must_change_password flow for alice:
      const alice1 = await login(
        portal.origin,
        "alice",
        "initial-alice-password",
      );
      expect(alice1.status).toBe(200);
      expect(JSON.parse(alice1.text)).toEqual({
        authenticated: true,
        must_change_password: true,
      });
      const aliceCookie1 = cookieHeader(alice1);
      const alice2 = await login(
        portal.origin,
        "alice",
        "initial-alice-password",
      );
      expect(alice2.status).toBe(200);
      const aliceCookie2 = cookieHeader(alice2);

      // The workbench page goes to the sign-in page's change step; APIs get 403.
      const blockedRoot = await rawHttp(portal.origin, "/", {
        headers: { Cookie: aliceCookie1 },
      });
      expect(blockedRoot.status).toBe(303);
      expect(blockedRoot.headers.location).toBe("/auth?next=%2F");
      const blockedApi = await rawHttp(portal.origin, "/api/view", {
        headers: { Cookie: aliceCookie1 },
      });
      expect(blockedApi.status).toBe(403);
      expect(JSON.parse(blockedApi.text)).toEqual({
        code: "password-change-required",
      });

      // Allowed routes while must_change_password=true: /api/account and /auth.
      const accountRes = await rawHttp(portal.origin, "/api/account", {
        headers: { Cookie: aliceCookie1 },
      });
      expect(accountRes.status).toBe(200);
      expect(JSON.parse(accountRes.text)).toMatchObject({
        id: mustChangeId,
        username: "alice",
        role: "member",
        must_change_password: true,
      });

      // Password validation: too short, same as username, same as current password.
      for (const badNew of ["short", "ALICE", "initial-alice-password"]) {
        const res = await rawHttp(portal.origin, "/api/account/password", {
          method: "POST",
          headers: {
            Origin: portal.origin,
            Cookie: aliceCookie1,
            "X-Workbench-Init": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            current_password: "initial-alice-password",
            new_password: badNew,
          }),
        });
        expect(res.status).toBe(400);
        expect(JSON.parse(res.text)).toEqual({ code: "password-invalid" });
      }

      // Valid password change clears must_change_password and revokes alice's other session (alice2).
      const changed = await rawHttp(portal.origin, "/api/account/password", {
        method: "POST",
        headers: {
          Origin: portal.origin,
          Cookie: aliceCookie1,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          current_password: "initial-alice-password",
          new_password: "new-alice-strong-password",
        }),
      });
      expect(changed.status).toBe(200);
      expect(JSON.parse(changed.text)).toEqual({
        changed: true,
        must_change_password: false,
        revoked_other_sessions: 1,
      });
      expect(revokedEvents.some((e) => e.accountId === mustChangeId)).toBe(
        true,
      );

      // Session 1 now reaches upstream; session 2 is revoked (401).
      expect(
        (
          await rawHttp(portal.origin, "/api/view", {
            headers: { Cookie: aliceCookie1 },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await rawHttp(portal.origin, "/api/view", {
            headers: { Cookie: aliceCookie2 },
          })
        ).status,
      ).toBe(401);

      // Old password fails; new password logs in with must_change_password=false.
      expect(
        (await login(portal.origin, "alice", "initial-alice-password")).status,
      ).toBe(401);
      const relogin = await login(
        portal.origin,
        "alice",
        "new-alice-strong-password",
      );
      expect(relogin.status).toBe(200);
      expect(JSON.parse(relogin.text)).toEqual({
        authenticated: true,
        must_change_password: false,
      });

      // Normal password change (must_change_password=false) requires client_id + CSRF via worker verification.
      const noClient = await rawHttp(portal.origin, "/api/account/password", {
        method: "POST",
        headers: {
          Origin: portal.origin,
          Cookie: aliceCookie1,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          current_password: "new-alice-strong-password",
          new_password: "third-alice-password",
        }),
      });
      expect(noClient.status).toBe(401);
      expect(JSON.parse(noClient.text)).toEqual({ code: "client-required" });
    } finally {
      await portal.close();
      await upstream.close();
      store.close();
    }

    // Separate portal instance to test clean per-username lockout (10 failures in 60s -> 429).
    const lockHome = await makeTempHome();
    const lockStore = await AccountStore.open(lockHome, {
      initialKey: INITIAL_KEY,
      keySource: "configured-password",
    });
    const lockPortal = await startPortalHttp({
      home: lockHome,
      host: "127.0.0.1",
      port: 0,
      store: lockStore,
      adminKey: INITIAL_KEY,
      authAssets: AUTH_ASSETS,
      resolveLibrarySocket: async () => null,
      verifyClient: async () => ({ ok: false, reason: "client-required" }),
      onSessionRevoked: () => {},
    });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await login(lockPortal.origin, "victim", `wrong-${i}-pass`);
        expect(res.status).toBe(401);
      }
      const locked = await login(lockPortal.origin, "victim", "another-wrong");
      expect(locked.status).toBe(429);
      expect(locked.headers["retry-after"]).toBe("60");
      expect(JSON.parse(locked.text)).toEqual({ code: "login-rate-limited" });
    } finally {
      await lockPortal.close();
      lockStore.close();
    }
  });

  it("strips spoofed identity headers, enforces Bearer path rules, serves /agent/install.md without auth, streams SSE, and relays WebSocket with bidirectional teardown", async () => {
    const home = await makeTempHome();
    const store = await AccountStore.open(home, {
      initialKey: INITIAL_KEY,
      keySource: "configured-password",
    });
    const admin = store.findAdminAccount()!;

    let sseUpstreamClosed = false;
    let resolveSseClosed!: () => void;
    const sseClosedPromise = new Promise<void>((done) => {
      resolveSseClosed = done;
    });
    let capturedHeaders: Record<string, string | string[] | undefined> = {};

    const upstream = await startUpstreamSocketServer(home, (req, res) => {
      capturedHeaders = { ...req.headers };
      if (req.url === "/agent/install.md") {
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
        res.end("# Install SciRetriever Agent\n");
        return;
      }
      if (req.url === "/api/sse") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
        });
        res.write("event: tick\ndata: first\n\n");
        res.once("close", () => {
          sseUpstreamClosed = true;
          resolveSseClosed();
        });
        // Hold stream open until client/session disconnects.
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          url: req.url,
          account: req.headers["x-sciretriever-account"] ?? null,
          role: req.headers["x-sciretriever-role"] ?? null,
          actor:
            typeof req.headers["x-sciretriever-actor"] === "string"
              ? decodePortalHeaderValue(req.headers["x-sciretriever-actor"])
              : null,
          session: req.headers["x-sciretriever-session"] ?? null,
          bearer: req.headers["x-sciretriever-bearer"] ?? null,
          tier: req.headers["x-sciretriever-key-tier"] ?? null,
          authorization: req.headers.authorization ?? null,
          cookie: req.headers.cookie ?? null,
          clientIdHeader: req.headers["x-sciretriever-client-id"] ?? null,
        }),
      );
    });

    // Attach a real WebSocketServer to the same Unix socket server.
    const wss = new WebSocketServer({ noServer: true });
    let wsUpstreamHeaders: Record<string, string | string[] | undefined> = {};
    let resolveWsUpstreamClosed!: () => void;
    const wsUpstreamClosedPromise = new Promise<void>((done) => {
      resolveWsUpstreamClosed = done;
    });
    upstream.server.on("upgrade", (req, socket, head) => {
      wsUpstreamHeaders = { ...req.headers };
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          ws.send(`echo:${data.toString()}`);
        });
        ws.once("close", () => {
          resolveWsUpstreamClosed();
        });
      });
    });

    const portal: PortalHttpServer = await startPortalHttp({
      home,
      host: "127.0.0.1",
      port: 0,
      store,
      adminKey: INITIAL_KEY,
      authAssets: AUTH_ASSETS,
      resolveLibrarySocket: async () => upstream.socketPath,
      verifyClient: async () => ({ ok: true }),
      onSessionRevoked: () => {},
    });

    try {
      // 1. /agent/install.md requires no auth and receives no identity headers.
      const install = await rawHttp(portal.origin, "/agent/install.md");
      expect(install.status).toBe(200);
      expect(install.text).toContain("Install SciRetriever Agent");
      expect(capturedHeaders["x-sciretriever-account"]).toBeUndefined();

      // 2. Bearer allowed on /mcp and /api/v1/intake/*, rejected on other paths.
      const mcpRes = await rawHttp(portal.origin, "/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INITIAL_KEY}`,
          "Content-Type": "application/json",
          "X-Sciretriever-Account": "spoofed-account",
          "X-Sciretriever-Role": "member",
          "X-Sciretriever-Actor": "spoofed-actor",
          "X-Sciretriever-Key-Tier": "read",
        },
        body: "{}",
      });
      expect(mcpRes.status).toBe(200);
      expect(JSON.parse(mcpRes.text)).toEqual({
        url: "/mcp",
        account: admin.account_id,
        role: "admin",
        actor: `account:${admin.account_id}/agent:${ADMIN_LEGACY_KEY_NAME}`,
        session: null,
        bearer: "1",
        tier: "network-process",
        authorization: null,
        cookie: null,
        clientIdHeader: null,
      });

      const intakeRes = await rawHttp(portal.origin, "/api/v1/intake/batches", {
        headers: { Authorization: `Bearer ${INITIAL_KEY}` },
      });
      expect(intakeRes.status).toBe(200);
      expect(JSON.parse(intakeRes.text).bearer).toBe("1");

      const forbiddenBearer = await rawHttp(portal.origin, "/api/view", {
        headers: { Authorization: `Bearer ${INITIAL_KEY}` },
      });
      expect(forbiddenBearer.status).toBe(403);
      expect(JSON.parse(forbiddenBearer.text)).toEqual({
        protocol_version: 1,
        code: "bearer-not-allowed",
      });

      // Credential in URL rejected before routing.
      const credInUrl = await rawHttp(portal.origin, "/api/view?token=abc");
      expect(credInUrl.status).toBe(400);
      expect(JSON.parse(credInUrl.text)).toEqual({
        protocol_version: 1,
        code: "credential-in-url",
      });

      // 3. Session forwarding: spoofed identity headers stripped, auth cookie stripped,
      //    workbench cookie and legitimate x-sciretriever-client-id preserved.
      const logged = await login(portal.origin, "admin", INITIAL_KEY);
      expect(logged.status).toBe(200);
      const authCookie = cookieHeader(logged);
      const sessionEcho = await rawHttp(portal.origin, "/api/echo", {
        headers: {
          Cookie: `${authCookie}; sr_workbench_test=keepme`,
          "X-Sciretriever-Account": "fake-account",
          "X-Sciretriever-Role": "member",
          "X-Sciretriever-Actor": "fake-actor",
          "X-Sciretriever-Session": "fake-session",
          "X-Sciretriever-Bearer": "1",
          "X-Sciretriever-Client-Id": "real-tab-1",
        },
      });
      expect(sessionEcho.status).toBe(200);
      const echo = JSON.parse(sessionEcho.text) as Record<
        string,
        string | null
      >;
      expect(echo.account).toBe(admin.account_id);
      expect(echo.role).toBe("admin");
      expect(echo.session).toMatch(/^[0-9a-f-]{36}$/);
      expect(echo.actor).toBe(
        `account:${admin.account_id}/web-session:${echo.session}`,
      );
      expect(echo.bearer).toBeNull();
      expect(echo.cookie).toBe("sr_workbench_test=keepme");
      expect(echo.clientIdHeader).toBe("real-tab-1");

      // 4. SSE streams chunks immediately without buffering, and client disconnect tears down upstream.
      const firstChunk = await new Promise<string>((done, fail) => {
        const req = httpRequest(
          `${portal.origin}/api/sse`,
          { headers: { Cookie: authCookie } },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.once("data", (chunk: Buffer) => {
              const text = chunk.toString("utf8");
              req.destroy();
              done(text);
            });
          },
        );
        req.on("error", (err) => {
          // Ignore ECONNRESET caused by intentional req.destroy() after receiving first chunk.
          if (!sseUpstreamClosed) fail(err);
        });
        req.end();
      });
      expect(firstChunk).toContain("event: tick");
      expect(firstChunk).toContain("data: first");
      await sseClosedPromise;
      expect(sseUpstreamClosed).toBe(true);

      // 5. WebSocket upgrade forwards identity headers, relays frames, and disconnects upstream on close.
      const ws = new WebSocket(
        `${portal.origin.replace("http://", "ws://")}/api/screencast`,
        {
          headers: {
            Origin: portal.origin,
            Cookie: `${authCookie}; sr_workbench_test=keepws`,
            "X-Sciretriever-Account": "spoofed-ws",
          },
        },
      );
      const reply = await new Promise<string>((done, fail) => {
        ws.once("error", fail);
        ws.once("open", () => {
          ws.send("hello-ws");
        });
        ws.once("message", (data) => done(data.toString()));
      });
      expect(reply).toBe("echo:hello-ws");
      expect(wsUpstreamHeaders["x-sciretriever-account"]).toBe(
        admin.account_id,
      );
      expect(wsUpstreamHeaders["x-sciretriever-session"]).toBe(echo.session);
      expect(wsUpstreamHeaders.cookie).toBe("sr_workbench_test=keepws");

      ws.close();
      await wsUpstreamClosedPromise;
    } finally {
      wss.close();
      await portal.close();
      await upstream.close();
      store.close();
    }
  });

  it("allows cross-site top-level browser page navigations through portal and library worker while keeping API, auth, write, host, and bearer checks strict", async () => {
    const home = await makeTempHome();
    const store = await AccountStore.open(home, {
      initialKey: INITIAL_KEY,
      keySource: "configured-password",
    });
    const admin = store.findAdminAccount()!;
    const socketPath = join(home, "admin.sock");
    const session = new ProductionWorkbenchSession(null, undefined);
    const workerAssets = new Map([
      [
        "/",
        {
          contentType: "text/html; charset=utf-8",
          body: "<html>portal workbench shell</html>",
        },
      ],
      [
        "/live.js",
        {
          contentType: "text/javascript; charset=utf-8",
          body: "// worker asset",
        },
      ],
    ]);
    const worker = await startWorkbenchHttp({
      session,
      assets: workerAssets,
      portal: {
        accountId: admin.account_id,
        role: "admin",
        socketPath,
        externalHost: "127.0.0.1",
        externalPort: 4174,
      },
    });
    const portal: PortalHttpServer = await startPortalHttp({
      host: "127.0.0.1",
      port: 0,
      home,
      store,
      adminKey: INITIAL_KEY,
      authAssets: AUTH_ASSETS,
      resolveLibrarySocket: async () => socketPath,
      verifyClient: async () => ({ ok: true }),
      onSessionRevoked: () => {},
    });
    const crossSiteNav = {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    };

    try {
      // Unauthenticated cross-site page navigation redirects to /auth?next=..., and /auth returns 200 shell.
      const unauthRoot = await rawHttp(portal.origin, "/?view=lib", {
        headers: crossSiteNav,
      });
      expect(unauthRoot.status).toBe(303);
      expect(unauthRoot.headers.location).toBe("/auth?next=%2F%3Fview%3Dlib");
      const unauthLogin = await rawHttp(
        portal.origin,
        unauthRoot.headers.location!,
        { headers: crossSiteNav },
      );
      expect(unauthLogin.status).toBe(200);
      expect(unauthLogin.text).toBe("<main>login</main>");
      const headLogin = await rawHttp(portal.origin, "/auth", {
        method: "HEAD",
        headers: crossSiteNav,
      });
      expect(headLogin.status).toBe(200);
      expect(headLogin.text).toBe("");

      // Authenticated cross-site GET/HEAD page navigation is forwarded to the library worker and returns 200 HTML shell.
      const logged = await login(portal.origin, "admin", INITIAL_KEY);
      expect(logged.status).toBe(200);
      const authCookie = cookieHeader(logged);
      const page = await rawHttp(portal.origin, "/?view=lib", {
        headers: { Cookie: authCookie, ...crossSiteNav },
      });
      expect(page.status).toBe(200);
      expect(page.text).toBe("<html>portal workbench shell</html>");
      const pageHead = await rawHttp(portal.origin, "/?view=lib", {
        method: "HEAD",
        headers: { Cookie: authCookie, ...crossSiteNav },
      });
      expect(pageHead.status).toBe(200);
      expect(pageHead.text).toBe("");

      // Static assets referenced by the shell load under same-origin rules.
      const shellCookie = `${authCookie}; ${cookieHeader(page)}`;
      expect(
        (
          await rawHttp(portal.origin, "/auth.js", {
            headers: { "Sec-Fetch-Site": "same-origin" },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await rawHttp(portal.origin, "/live.js", {
            headers: {
              Cookie: shellCookie,
              "Sec-Fetch-Site": "same-origin",
            },
          })
        ).status,
      ).toBe(200);

      // Same cross-site navigate headers with POST are rejected with 403 origin-not-allowed.
      const crossPost = await rawHttp(portal.origin, "/", {
        method: "POST",
        headers: { Cookie: authCookie, ...crossSiteNav },
      });
      expect(crossPost.status).toBe(403);
      expect(JSON.parse(crossPost.text)).toEqual({
        code: "origin-not-allowed",
      });

      // Cross-site API/auth GET (Sec-Fetch-Dest: empty or navigate/document) is rejected with 403 origin-not-allowed.
      for (const [path, headers] of [
        [
          "/api/view",
          {
            Cookie: shellCookie,
            "Sec-Fetch-Site": "cross-site",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Dest": "empty",
          },
        ],
        ["/api/view", { Cookie: shellCookie, ...crossSiteNav }],
        ["/api/account", { Cookie: authCookie, ...crossSiteNav }],
        ["/auth/status", crossSiteNav],
      ] as const) {
        const res = await rawHttp(portal.origin, path, { headers });
        expect(res.status, path).toBe(403);
        expect(JSON.parse(res.text), path).toEqual({
          code: "origin-not-allowed",
        });
      }

      // Foreign Origin on API request is rejected with 403 origin-not-allowed.
      const evilOrigin = await rawHttp(portal.origin, "/api/account", {
        headers: {
          Cookie: authCookie,
          Origin: "http://evil.example",
        },
      });
      expect(evilOrigin.status).toBe(403);
      expect(JSON.parse(evilOrigin.text)).toEqual({
        code: "origin-not-allowed",
      });

      // Invalid Host on cross-site page navigation is rejected with 403 origin-not-allowed.
      const badHost = await rawHttp(portal.origin, "/", {
        headers: {
          Host: "evil.example",
          Cookie: authCookie,
          ...crossSiteNav,
        },
      });
      expect(badHost.status).toBe(403);
      expect(JSON.parse(badHost.text)).toEqual({
        code: "origin-not-allowed",
      });

      // Cross-site page navigation carrying Authorization is rejected with 403 bearer-not-allowed.
      const withAuth = await rawHttp(portal.origin, "/", {
        headers: {
          Authorization: `Bearer ${INITIAL_KEY}`,
          ...crossSiteNav,
        },
      });
      expect(withAuth.status).toBe(403);
      expect(JSON.parse(withAuth.text)).toEqual({
        protocol_version: 1,
        code: "bearer-not-allowed",
      });
    } finally {
      await portal.close();
      await worker.close();
      await session.close();
      store.close();
    }
  });

  it("accounts reset-password resets offline, guards lock/errors, and audits", async () => {
    const home = await makeTempHome();
    const o = { initialKey: INITIAL_KEY, keySource: "web-key-file" } as const;
    const s = await AccountStore.open(home, o);
    const id = s.findAdminAccount()!.account_id;
    const sess = s.createSession({ accountId: id, browser: null, os: null });
    const bob = randomUUID();
    await s.createAccount({
      accountId: bob,
      username: "bob",
      usernameKey: "bob",
      displayName: "Bob",
      role: "member",
      libraryHome: join(home, "bob"),
      initialPassword: "bob-init-password",
      actorAccountId: id,
    });
    s.disableAccount({ targetAccountId: bob, actorAccountId: id });
    s.close();
    const base = ["accounts", "reset-password"];
    const run = async (args: string[], input = "") => {
      let out = "",
        err = "";
      const { code } = await runCli([...args, "--json"], {
        home,
        stdin: Readable.from([input]),
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
      });
      return { code, out, err };
    };
    const held = await openLockedAccountStore(home, o);
    try {
      const busy = await run([...base, "admin"], "valid-new-pass\n");
      expect(busy.code).toBe(3);
      expect(JSON.parse(busy.err).code).toBe("portal-running");
      expect(busy.err).toContain("停服务");
    } finally {
      held.store.close();
      await held.lock.release();
    }
    for (const [args, input, code, errCode] of [
      [[...base, "nobody"], "valid-pass-1\n", 4, "account-not-found"],
      [[...base, "bob"], "valid-pass-1\n", 3, "account-disabled"],
      [[...base, "admin"], "short\n", 2, "password-invalid"],
      [[...base, "admin"], "ADMIN\n", 2, "password-invalid"],
      [[...base, "admin", "extra"], "", 2, "invalid-command-input"],
    ] as [string[], string, number, string][]) {
      const r = await run(args, input);
      expect([r.code, JSON.parse(r.err).code]).toEqual([code, errCode]);
    }
    expect((await run(["--account", "admin", ...base, "admin"])).code).toBe(2);
    const pw = "new-admin-pass-2026";
    const ok = await run([...base, "admin"], `${pw}\r\n`);
    expect([ok.code, (ok.out + ok.err).includes(pw)]).toEqual([0, false]);
    expect(JSON.parse(ok.out).revoked_sessions).toBe(1);
    const c = await AccountStore.open(home, o);
    try {
      const u = c.findAccountById(id)!;
      expect(u.must_change_password).toBe(true);
      expect(await c.verifyAccountPassword(u, INITIAL_KEY)).toBe(false);
      expect(await c.verifyAccountPassword(u, pw)).toBe(true);
      expect(c.lookupSession(sess.ok ? sess.token : "").state).toBe("missing");
      const a = c.listAuditForAccount(id);
      const item = a.ok ? a.page.items[0] : undefined;
      expect(item?.action).toBe("account.reset-password");
      expect(item?.actor_name).toBeTruthy();
      expect(item?.detail).toMatchObject({ revoked_sessions: 1, via: "cli" });
      expect(typeof item?.detail.os_user).toBe("string");
    } finally {
      c.close();
    }
  });
});
