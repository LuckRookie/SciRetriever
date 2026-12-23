import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  summarizeUserAgent,
  WEB_SESSION_TOUCH_WRITE_INTERVAL_MS,
  WEB_SESSION_TTL_MS,
  webSessionsPath,
  type WorkbenchWebSessionInfo,
} from "../src/workbench/access.js";
import { MachineRouteRegistry } from "../src/workbench/machine-http.js";

const PASSWORD = "synthetic-remember-browser-password";
const PASSWORD_NEXT = "synthetic-rotated-browser-password";

const assets = new Map([
  ["/", { contentType: "text/html", body: "private workspace" }],
  ["/auth", { contentType: "text/html", body: "login form" }],
  ["/auth.js", { contentType: "text/javascript", body: "// login" }],
]);

const tempHomes: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-web-sessions-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempHomes.length) {
    const dir = tempHomes.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function startServer(
  home: string,
  options: { password?: string; withMachineRoute?: boolean } = {},
) {
  const session = new ProductionWorkbenchSession(null, undefined);
  const routes = options.withMachineRoute
    ? new MachineRouteRegistry([
        {
          method: "GET",
          path: "/api/v1/intake/instructions",
          keyTier: "read",
          handleKey: async (_req, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          },
        },
      ])
    : undefined;
  const server = await startWorkbenchHttp({
    session,
    assets,
    ...(routes ? { machine: { routes } } : {}),
    access: {
      host: "127.0.0.1",
      home,
      ...(options.password !== undefined ? { password: options.password } : {}),
    },
  });
  return {
    ...server,
    async close() {
      await server.close();
      await session.close();
    },
  };
}

function httpCall(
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
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      origin + path,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

function cookiePair(
  response: Awaited<ReturnType<typeof httpCall>>,
  prefix: string,
): string {
  const hit = (response.headers["set-cookie"] ?? []).find((v) =>
    v.startsWith(prefix),
  );
  expect(hit).toBeDefined();
  return hit!.split(";")[0]!;
}

async function loginBrowser(
  origin: string,
  password: string,
  userAgent?: string,
) {
  const loginRes = await httpCall(origin, "/auth/login", {
    method: "POST",
    headers: {
      Origin: origin,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
      ...(userAgent ? { "User-Agent": userAgent } : {}),
    },
    body: JSON.stringify({ password }),
  });
  expect(loginRes.status).toBe(200);
  const rawSetCookie = (loginRes.headers["set-cookie"] ?? [])[0]!;
  expect(rawSetCookie).toContain("HttpOnly");
  expect(rawSetCookie).toContain("SameSite=Strict");
  expect(rawSetCookie).toContain("Path=/");
  expect(rawSetCookie).toContain(`Max-Age=${WEB_SESSION_TTL_MS / 1000}`);
  const authCookie = cookiePair(loginRes, "sr_auth_");
  const rawToken = authCookie.split("=")[1]!;
  const attached = await attachClient(origin, authCookie);
  return { ...attached, authCookie, rawToken, loginSetCookie: rawSetCookie };
}

async function attachClient(origin: string, authCookie: string) {
  const root = await httpCall(origin, "/", { headers: { Cookie: authCookie } });
  expect(root.status).toBe(200);
  const workbenchCookie = cookiePair(root, "sr_workbench_");
  const cookie = `${authCookie}; ${workbenchCookie}`;
  const clientRes = await httpCall(origin, "/api/clients", {
    method: "POST",
    headers: {
      Origin: origin,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: "{}",
  });
  expect(clientRes.status).toBe(201);
  const grant = JSON.parse(clientRes.text) as {
    client_id: string;
    csrf: string;
  };
  return { cookie, grant, rootHeaders: root.headers };
}

describe("Web session persistence and browser session management", () => {
  it("persists sessions with 0600 permissions, digests only, and survives server restarts", async () => {
    const home = await makeTempHome();
    const storeFile = webSessionsPath(home);
    const chromeUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    const server1 = await startServer(home, { password: PASSWORD });
    let authCookie = "";
    let rawToken = "";
    try {
      const browser = await loginBrowser(server1.origin, PASSWORD, chromeUa);
      authCookie = browser.authCookie;
      rawToken = browser.rawToken;

      const fileStat = await stat(storeFile);
      expect(fileStat.mode & 0o777).toBe(0o600);

      const rawText = await readFile(storeFile, "utf8");
      expect(rawText).not.toContain(rawToken);
      expect(rawText).not.toContain(PASSWORD);
      expect(rawText).not.toContain("AppleWebKit");
      expect(rawText).not.toContain("127.0.0.1");

      const parsed = JSON.parse(rawText) as {
        version: number;
        secret_fingerprint: { salt: string; digest: string };
        sessions: {
          id: string;
          token_sha256: string;
          actor: string;
          browser: string | null;
          os: string | null;
          created_at: string;
          last_used_at: string;
        }[];
      };
      expect(parsed.version).toBe(1);
      expect(parsed.secret_fingerprint.salt).toMatch(/^[0-9a-f]{32}$/u);
      expect(parsed.secret_fingerprint.digest).toMatch(/^[0-9a-f]{64}$/u);
      expect(parsed.sessions).toHaveLength(1);
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
      expect(parsed.sessions[0]!.token_sha256).toBe(tokenHash);
      expect(parsed.sessions[0]!.id).not.toBe(rawToken);
      expect(parsed.sessions[0]!.id).not.toBe(tokenHash);
      expect(parsed.sessions[0]!.browser).toBe("Chrome");
      expect(parsed.sessions[0]!.os).toBe("macOS");
    } finally {
      await server1.close();
    }

    // Restart with same home and same password: browser stays authenticated!
    const server2 = await startServer(home, { password: PASSWORD });
    try {
      const status = await httpCall(server2.origin, "/auth/status", {
        headers: { Cookie: authCookie },
      });
      expect(status.status).toBe(200);
      expect(JSON.parse(status.text)).toMatchObject({
        required: true,
        authenticated: true,
      });

      const reattached = await attachClient(server2.origin, authCookie);
      const list = await httpCall(
        server2.origin,
        `/api/auth/sessions?client_id=${reattached.grant.client_id}`,
        { headers: { Cookie: reattached.cookie } },
      );
      expect(list.status).toBe(200);
      const { sessions } = JSON.parse(list.text) as {
        sessions: WorkbenchWebSessionInfo[];
      };
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({
        browser: "Chrome",
        os: "macOS",
        current: true,
      });
    } finally {
      await server2.close();
    }
  });

  it("slides 30-day expiry on use, throttles last_used_at disk writes to once per hour, and expires after 30 days idle", async () => {
    const home = await makeTempHome();
    const storeFile = webSessionsPath(home);
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    let now = t0;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const server1 = await startServer(home, { password: PASSWORD });
    let authCookie = "";
    try {
      const browser = await loginBrowser(server1.origin, PASSWORD);
      authCookie = browser.authCookie;
      const before = await readFile(storeFile, "utf8");
      const beforeMtime = (await stat(storeFile)).mtimeMs;

      // Within 1 hour: repeated requests do NOT rewrite web-sessions.json or resend Set-Cookie.
      now = t0 + 15 * 60 * 1000;
      const res1 = await httpCall(
        server1.origin,
        `/api/view?client_id=${browser.grant.client_id}`,
        { headers: { Cookie: browser.cookie } },
      );
      expect(res1.status).toBe(200);
      expect(res1.headers["set-cookie"]).toBeUndefined();

      now = t0 + WEB_SESSION_TOUCH_WRITE_INTERVAL_MS - 1000;
      const res2 = await httpCall(
        server1.origin,
        `/api/view?client_id=${browser.grant.client_id}`,
        { headers: { Cookie: browser.cookie } },
      );
      expect(res2.status).toBe(200);
      expect(res2.headers["set-cookie"]).toBeUndefined();
      expect(await readFile(storeFile, "utf8")).toBe(before);
      expect((await stat(storeFile)).mtimeMs).toBe(beforeMtime);

      // Day 15 (>= 1 hour): request updates last_used_at on disk AND refreshes cookie Max-Age.
      const day15 = t0 + 15 * 24 * 60 * 60 * 1000;
      now = day15;
      const res3 = await httpCall(
        server1.origin,
        `/api/view?client_id=${browser.grant.client_id}`,
        { headers: { Cookie: browser.cookie } },
      );
      expect(res3.status).toBe(200);
      const refreshedCookies = res3.headers["set-cookie"] ?? [];
      expect(
        refreshedCookies.some(
          (c) =>
            c.startsWith(authCookie) &&
            c.includes(`Max-Age=${WEB_SESSION_TTL_MS / 1000}`),
        ),
      ).toBe(true);
      const persisted = JSON.parse(await readFile(storeFile, "utf8")) as {
        sessions: { last_used_at: string }[];
      };
      expect(persisted.sessions[0]!.last_used_at).toBe(
        new Date(day15).toISOString(),
      );
    } finally {
      await server1.close();
    }

    // Day 40 (past 30 days from login, within 30 days from Day 15): survives restart!
    now = t0 + 40 * 24 * 60 * 60 * 1000;
    const server2 = await startServer(home, { password: PASSWORD });
    try {
      const status = await httpCall(server2.origin, "/auth/status", {
        headers: { Cookie: authCookie },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: true });
    } finally {
      await server2.close();
    }

    // Day 71 (31 days after Day 40 without use): expired both on reload and in-process.
    now = t0 + 71 * 24 * 60 * 60 * 1000;
    const server3 = await startServer(home, { password: PASSWORD });
    try {
      const status = await httpCall(server3.origin, "/auth/status", {
        headers: { Cookie: authCookie },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: false });
      const persisted = JSON.parse(await readFile(storeFile, "utf8")) as {
        sessions: unknown[];
      };
      expect(persisted.sessions).toHaveLength(0);
    } finally {
      await server3.close();
    }
  });

  it("invalidates all sessions when password changes or web-key is removed, but preserves sessions across normal restarts", async () => {
    const home = await makeTempHome();

    const s1 = await startServer(home, { password: PASSWORD });
    let cookieA = "";
    try {
      cookieA = (await loginBrowser(s1.origin, PASSWORD)).authCookie;
    } finally {
      await s1.close();
    }

    // Restart with a different password -> invalidated and wiped on disk.
    const s2 = await startServer(home, { password: PASSWORD_NEXT });
    try {
      const status = await httpCall(s2.origin, "/auth/status", {
        headers: { Cookie: cookieA },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: false });
    } finally {
      await s2.close();
    }

    // Switching back to the old password must NOT resurrect the invalidated session.
    const s3 = await startServer(home, { password: PASSWORD });
    try {
      const status = await httpCall(s3.origin, "/auth/status", {
        headers: { Cookie: cookieA },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: false });
    } finally {
      await s3.close();
    }

    // Auto web-key mode (no fixed password): restart reuses ~/.sciretriever/web-key and preserves login.
    const homeAuto = await makeTempHome();
    const e1 = await startServer(homeAuto);
    let autoCookie = "";
    let firstKey = "";
    try {
      expect(e1.apiKey).toBeDefined();
      firstKey = e1.apiKey!;
      autoCookie = (await loginBrowser(e1.origin, firstKey)).authCookie;
    } finally {
      await e1.close();
    }
    const e2 = await startServer(homeAuto);
    try {
      expect(e2.apiKey).toBe(firstKey);
      const status = await httpCall(e2.origin, "/auth/status", {
        headers: { Cookie: autoCookie },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: true });
    } finally {
      await e2.close();
    }

    // Removing web-key rotates the key on restart and invalidates the saved session.
    await rm(join(homeAuto, ".sciretriever", "web-key"));
    const e3 = await startServer(homeAuto);
    try {
      expect(e3.apiKey).toBeDefined();
      expect(e3.apiKey).not.toBe(firstKey);
      const status = await httpCall(e3.origin, "/auth/status", {
        headers: { Cookie: autoCookie },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: false });
    } finally {
      await e3.close();
    }
  });

  it("handles corrupt or symlinked web-sessions.json gracefully without failing startup", async () => {
    const home = await makeTempHome();
    const storeFile = webSessionsPath(home);
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    await writeFile(storeFile, "{not valid json", { mode: 0o600 });

    const s1 = await startServer(home, { password: PASSWORD });
    try {
      const b = await loginBrowser(s1.origin, PASSWORD);
      const status = await httpCall(s1.origin, "/auth/status", {
        headers: { Cookie: b.authCookie },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: true });
    } finally {
      await s1.close();
    }

    // Symlink in place of web-sessions.json must be ignored on read and safely replaced on login.
    const homeSym = await makeTempHome();
    await mkdir(join(homeSym, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    const decoy = join(homeSym, "decoy.txt");
    await writeFile(decoy, "do-not-touch");
    await symlink(decoy, webSessionsPath(homeSym));
    const s2 = await startServer(homeSym, { password: PASSWORD });
    try {
      await loginBrowser(s2.origin, PASSWORD);
      expect(await readFile(decoy, "utf8")).toBe("do-not-touch");
      expect((await stat(webSessionsPath(homeSym))).mode & 0o777).toBe(0o600);
    } finally {
      await s2.close();
    }
  });

  it("lists sessions, revokes one or all sessions, enforces CSRF/Bearer 403, and keeps Web key Bearer working", async () => {
    const home = await makeTempHome();
    const server = await startServer(home, {
      password: PASSWORD,
      withMachineRoute: true,
    });
    try {
      const chrome = await loginBrowser(
        server.origin,
        PASSWORD,
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      );
      const firefox = await loginBrowser(
        server.origin,
        PASSWORD,
        "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
      );
      const safari = await loginBrowser(
        server.origin,
        PASSWORD,
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1",
      );

      // Bearer Web key MUST get 403 bearer-not-allowed on all session management routes.
      for (const [method, path, body] of [
        ["GET", "/api/auth/sessions", undefined],
        [
          "POST",
          "/api/auth/sessions/revoke",
          JSON.stringify({ id: "00000000-0000-0000-0000-000000000000" }),
        ],
        ["POST", "/api/auth/sessions/revoke-all", "{}"],
      ] as const) {
        const bearerRes = await httpCall(server.origin, path, {
          method,
          headers: {
            Authorization: `Bearer ${PASSWORD}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body } : {}),
        });
        expect(bearerRes.status).toBe(403);
        expect(JSON.parse(bearerRes.text)).toMatchObject({
          code: "bearer-not-allowed",
        });
      }

      // Existing Bearer route remains unaffected.
      const machineOk = await httpCall(
        server.origin,
        "/api/v1/intake/instructions",
        {
          headers: { Authorization: `Bearer ${PASSWORD}` },
        },
      );
      expect(machineOk.status).toBe(200);

      // List sessions from Chrome.
      const listRes = await httpCall(
        server.origin,
        `/api/auth/sessions?client_id=${chrome.grant.client_id}`,
        { headers: { Cookie: chrome.cookie } },
      );
      expect(listRes.status).toBe(200);
      const { sessions } = JSON.parse(listRes.text) as {
        sessions: WorkbenchWebSessionInfo[];
      };
      expect(sessions).toHaveLength(3);
      expect(sessions[0]).toMatchObject({
        browser: "Chrome",
        os: "macOS",
        current: true,
      });
      const firefoxEntry = sessions.find((s) => s.browser === "Firefox")!;
      const safariEntry = sessions.find((s) => s.browser === "Safari")!;
      expect(firefoxEntry).toMatchObject({ os: "Linux", current: false });
      expect(safariEntry).toMatchObject({ os: "iOS", current: false });
      for (const s of sessions) {
        expect(s.id).not.toBe(chrome.rawToken);
        expect(s.id).not.toBe(
          createHash("sha256").update(chrome.rawToken).digest("hex"),
        );
      }

      // Missing CSRF on revoke -> 403 csrf-required.
      const noCsrf = await httpCall(
        server.origin,
        `/api/auth/sessions/revoke?client_id=${chrome.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: server.origin,
            "Content-Type": "application/json",
            Cookie: chrome.cookie,
          },
          body: JSON.stringify({ id: firefoxEntry.id }),
        },
      );
      expect(noCsrf.status).toBe(403);
      expect(JSON.parse(noCsrf.text)).toEqual({ code: "csrf-required" });

      // Passing token_sha256 instead of public id -> 404 auth-session-not-found.
      const byHash = await httpCall(
        server.origin,
        `/api/auth/sessions/revoke?client_id=${chrome.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: server.origin,
            "X-Workbench-Csrf": chrome.grant.csrf,
            "Content-Type": "application/json",
            Cookie: chrome.cookie,
          },
          body: JSON.stringify({
            id: createHash("sha256").update(firefox.rawToken).digest("hex"),
          }),
        },
      );
      expect(byHash.status).toBe(404);
      expect(JSON.parse(byHash.text)).toEqual({
        code: "auth-session-not-found",
      });

      // Revoke Firefox from Chrome: Firefox loses access immediately; Chrome stays logged in.
      const revokeFirefox = await httpCall(
        server.origin,
        `/api/auth/sessions/revoke?client_id=${chrome.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: server.origin,
            "X-Workbench-Csrf": chrome.grant.csrf,
            "Content-Type": "application/json",
            Cookie: chrome.cookie,
          },
          body: JSON.stringify({ id: firefoxEntry.id }),
        },
      );
      expect(revokeFirefox.status).toBe(200);
      expect(JSON.parse(revokeFirefox.text)).toEqual({
        revoked: true,
        current: false,
      });
      expect(revokeFirefox.headers["set-cookie"]).toBeUndefined();
      expect(
        (
          await httpCall(
            server.origin,
            `/api/view?client_id=${firefox.grant.client_id}`,
            { headers: { Cookie: firefox.cookie } },
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await httpCall(
            server.origin,
            `/api/view?client_id=${chrome.grant.client_id}`,
            { headers: { Cookie: chrome.cookie } },
          )
        ).status,
      ).toBe(200);

      // Revoke all from Chrome: revokes both Chrome (clearing cookie) and Safari.
      const revokeAll = await httpCall(
        server.origin,
        `/api/auth/sessions/revoke-all?client_id=${chrome.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: server.origin,
            "X-Workbench-Csrf": chrome.grant.csrf,
            "Content-Type": "application/json",
            Cookie: chrome.cookie,
          },
          body: "{}",
        },
      );
      expect(revokeAll.status).toBe(200);
      expect(JSON.parse(revokeAll.text)).toEqual({
        revoked: 2,
        authenticated: false,
      });
      expect(
        (revokeAll.headers["set-cookie"] ?? []).some((c) =>
          c.includes("Max-Age=0"),
        ),
      ).toBe(true);

      for (const b of [chrome, safari]) {
        expect(
          (
            await httpCall(
              server.origin,
              `/api/view?client_id=${b.grant.client_id}`,
              { headers: { Cookie: b.cookie } },
            )
          ).status,
        ).toBe(401);
      }

      const persisted = JSON.parse(
        await readFile(webSessionsPath(home), "utf8"),
      ) as { sessions: unknown[] };
      expect(persisted.sessions).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("revokes only current session on self-revoke or /auth/logout while preserving other browsers across restarts", async () => {
    const home = await makeTempHome();
    const s1 = await startServer(home, { password: PASSWORD });
    let keepCookie = "";
    try {
      const first = await loginBrowser(s1.origin, PASSWORD);
      const second = await loginBrowser(s1.origin, PASSWORD);
      const third = await loginBrowser(s1.origin, PASSWORD);
      keepCookie = third.authCookie;

      // Self-revoke via /api/auth/sessions/revoke clears cookie and leaves second & third intact.
      const list = JSON.parse(
        (
          await httpCall(
            s1.origin,
            `/api/auth/sessions?client_id=${first.grant.client_id}`,
            { headers: { Cookie: first.cookie } },
          )
        ).text,
      ) as { sessions: WorkbenchWebSessionInfo[] };
      const selfEntry = list.sessions.find((s) => s.current)!;
      const selfRevoke = await httpCall(
        s1.origin,
        `/api/auth/sessions/revoke?client_id=${first.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: s1.origin,
            "X-Workbench-Csrf": first.grant.csrf,
            "Content-Type": "application/json",
            Cookie: first.cookie,
          },
          body: JSON.stringify({ id: selfEntry.id }),
        },
      );
      expect(selfRevoke.status).toBe(200);
      expect(JSON.parse(selfRevoke.text)).toEqual({
        revoked: true,
        current: true,
      });
      expect(
        (selfRevoke.headers["set-cookie"] ?? []).some((c) =>
          c.includes("Max-Age=0"),
        ),
      ).toBe(true);
      expect(
        (
          await httpCall(s1.origin, "/auth/status", {
            headers: { Cookie: first.authCookie },
          })
        ).text,
      ).toContain('"authenticated":false');

      // Existing /auth/logout removes only second and persists the change.
      const logout = await httpCall(s1.origin, "/auth/logout", {
        method: "POST",
        headers: {
          Origin: s1.origin,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
          Cookie: second.authCookie,
        },
        body: "{}",
      });
      expect(logout.status).toBe(200);
      expect(JSON.parse(logout.text)).toEqual({ authenticated: false });
      expect(
        (
          await httpCall(s1.origin, "/auth/status", {
            headers: { Cookie: second.authCookie },
          })
        ).text,
      ).toContain('"authenticated":false');
    } finally {
      await s1.close();
    }

    // After restart, only third remains persisted and valid.
    const s2 = await startServer(home, { password: PASSWORD });
    try {
      expect(
        JSON.parse(
          (
            await httpCall(s2.origin, "/auth/status", {
              headers: { Cookie: keepCookie },
            })
          ).text,
        ),
      ).toMatchObject({ authenticated: true });
      const persisted = JSON.parse(
        await readFile(webSessionsPath(home), "utf8"),
      ) as { sessions: unknown[] };
      expect(persisted.sessions).toHaveLength(1);
    } finally {
      await s2.close();
    }
  });

  it("summarizes User-Agent strings into bounded browser and OS labels only", () => {
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toEqual({ browser: "Edge", os: "Windows" });
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
      ),
    ).toEqual({ browser: "Chrome", os: "Android" });
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Safari/604.1",
      ),
    ).toEqual({ browser: "Safari", os: "iPadOS" });
    expect(summarizeUserAgent("curl/8.5.0")).toEqual({
      browser: null,
      os: null,
    });
    expect(summarizeUserAgent(undefined)).toEqual({ browser: null, os: null });
  });
});
