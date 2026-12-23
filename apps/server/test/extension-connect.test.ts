import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  attachPortalClient as attachClient,
  loginAndChangeInitialPassword,
} from "./portal-client-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
/** The version the service carries: from source, the extension's manifest. */
const CURRENT = (
  JSON.parse(
    await readFile(
      new URL("../../browser-extension/src/manifest.json", import.meta.url),
      "utf8",
    ),
  ) as { version: string }
).version;

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeSecretPair(): {
  readonly secret: string;
  readonly request: string;
} {
  const secret = randomBytes(32).toString("base64url");
  const request = createHash("sha256")
    .update(secret, "utf8")
    .digest("base64url");
  return { secret, request };
}

function rawGet(
  urlString: string,
  headers: Record<string, string>,
): Promise<{
  readonly status: number;
  readonly contentType: string;
  readonly text: string;
}> {
  const target = new URL(urlString);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () =>
          resolveReq({
            status: res.statusCode ?? 0,
            contentType: String(res.headers["content-type"] ?? ""),
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

function claimRequest(
  origin: string,
  secret: string,
  extraHeaders: Record<string, string> = {},
) {
  return fetch(`${origin}/api/v1/intake/connect/claim`, {
    method: "POST",
    headers: {
      Origin: "chrome-extension://test-extension-id",
      "Content-Type": "application/json",
      "X-Sciretriever-Protocol-Version": "1",
      ...extraHeaders,
    },
    body: JSON.stringify({ protocol_version: 1, request: { secret } }),
  });
}

function intakePost(
  origin: string,
  path: string,
  bearer: string,
  request: unknown = {},
  extraHeaders: Record<string, string> = {},
) {
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
      "X-Sciretriever-Protocol-Version": "1",
      ...extraHeaders,
    },
    body: JSON.stringify({ protocol_version: 1, request }),
  });
}

describe("browser extension web connect (technical 10 §9.6)", () => {
  it("grants, claims once, dedupes names, enforces expiry/limit/revocation, checks version, and rate-limits in multi-account portal", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-ext-portal-home-"));
    const dataRoot = await mkdtemp(
      join(tmpdir(), "sciretriever-ext-portal-data-"),
    );
    cleanups.push(async () => {
      await rm(home, { recursive: true, force: true });
      await rm(dataRoot, { recursive: true, force: true });
    });
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      [
        "[paths]",
        `catalog_path = ${JSON.stringify(join(home, ".sciretriever", "catalog.sqlite"))}`,
        `artifact_root = ${JSON.stringify(join(home, ".sciretriever", "artifacts"))}`,
        "[execution]",
        "max_concurrency = 1",
        "[sources.acquisition]",
        'mode = "custom"',
        "providers = []",
        "[accounts]",
        `data_root = ${JSON.stringify(dataRoot)}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    let nowMs = new Date(2026, 11, 15, 10, 0, 0).getTime();
    const server: WebSupervisor = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      now: () => new Date(nowMs),
    });
    cleanups.push(() => server.close());
    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    // Cross-site navigation to /connect/extension returns the auth page shell.
    const page = await rawGet(
      `${origin}/connect/extension?request=${makeSecretPair().request}&browser=Chrome`,
      {
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Site": "cross-site",
      },
    );
    expect(page.status).toBe(200);
    expect(page.contentType).toContain("text/html");

    // Unauthenticated grant is refused with 401.
    expect(
      (
        await fetch(`${origin}/api/extension/grant`, {
          method: "POST",
          headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify({
            request: makeSecretPair().request,
            browser: "Chrome",
          }),
        })
      ).status,
    ).toBe(401);

    // Create a member account and attach a Web client.
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);
    const createdMember = await admin.call("/api/accounts", {
      username: "alice",
      display_name: "爱丽丝",
      role: "member",
      initial_password: "alice-init-pass-1",
    });
    expect(createdMember.status).toBe(201);
    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-pass-1",
      "alice-real-pass-1",
    );
    const alice = await attachClient(origin, aliceCookie);

    // Missing client_id is 401; missing CSRF is 403; malformed request is 400.
    expect(
      (
        await fetch(`${origin}/api/extension/grant`, {
          method: "POST",
          headers: {
            Cookie: alice.cookie,
            Origin: origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            request: makeSecretPair().request,
            browser: "Chrome",
          }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(
          `${origin}/api/extension/grant?client_id=${alice.grant.client_id}`,
          {
            method: "POST",
            headers: {
              Cookie: alice.cookie,
              Origin: origin,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              request: makeSecretPair().request,
              browser: "Chrome",
            }),
          },
        )
      ).status,
    ).toBe(403);
    const badReq = await alice.call("/api/extension/grant", {
      request: "not-a-43-char-hash",
      browser: "Chrome",
    });
    expect(badReq.status).toBe(400);
    expect(await badReq.json()).toEqual({ code: "extension-grant-invalid" });

    // Happy path grant -> claim once -> works on intake routes.
    const pair1 = makeSecretPair();
    const grant1 = await alice.call("/api/extension/grant", {
      request: pair1.request,
      browser: "Chrome",
    });
    expect(grant1.status).toBe(200);
    const grant1Body = (await grant1.json()) as {
      granted: boolean;
      key_name: string | null;
      expires_at: string;
    };
    expect(grant1Body.granted).toBe(true);
    expect(grant1Body.key_name).toBe("浏览器扩展 · Chrome · 12月15日");
    expect(grant1Body.expires_at).toBe(
      new Date(nowMs + 10 * 60 * 1000).toISOString(),
    );

    // Re-granting the same request R is refused with 409 extension-request-used.
    const dupBefore = await alice.call("/api/extension/grant", {
      request: pair1.request,
      browser: "Chrome",
    });
    expect(dupBefore.status).toBe(409);
    expect(await dupBefore.json()).toEqual({ code: "extension-request-used" });

    // Claim with secret S (no auth header, chrome-extension Origin).
    const claim1 = await claimRequest(origin, pair1.secret);
    expect(claim1.status).toBe(200);
    const claim1Body = (await claim1.json()) as {
      protocol_version: number;
      result: {
        key: string;
        account: { display_name: string; username: string } | null;
      };
    };
    expect(claim1Body.protocol_version).toBe(1);
    expect(claim1Body.result.key).toMatch(/^sra_[A-Za-z0-9_-]{43}$/);
    expect(claim1Body.result.account).toEqual({
      display_name: "爱丽丝",
      username: "alice",
    });
    const claimedKey = claim1Body.result.key;

    // Second claim with same S -> 404 extension-request-unknown.
    const claim1Again = await claimRequest(origin, pair1.secret);
    expect(claim1Again.status).toBe(404);
    expect(await claim1Again.json()).toEqual({
      protocol_version: 1,
      code: "extension-request-unknown",
    });

    // Re-granting R even after claim is still 409 extension-request-used.
    expect(
      (
        await alice.call("/api/extension/grant", {
          request: pair1.request,
          browser: "Chrome",
        })
      ).status,
    ).toBe(409);

    // Audit records the extension key creation and NEVER includes the plaintext key.
    const auditRes = await alice.call("/api/account/audit?limit=10");
    expect(auditRes.status).toBe(200);
    const auditText = await auditRes.text();
    expect(auditText).not.toContain(claimedKey);
    const auditJson = JSON.parse(auditText) as {
      items: { action: string; detail: Record<string, unknown> }[];
    };
    const grantAudit = auditJson.items.find(
      (item) => item.action === "account.extension-grant",
    );
    expect(grantAudit?.detail.summary).toBe(
      "为浏览器扩展建钥匙 浏览器扩展 · Chrome · 12月15日",
    );

    // Extension version comparison & Protocol 1 compatibility (no extension header).
    for (const [header, expectedUpdate] of [
      ["0.0.9", "suggested"],
      [CURRENT, "none"],
      ["99.0.0", "none"],
      [undefined, "none"],
    ] as const) {
      const res = await intakePost(
        origin,
        "/api/v1/intake/account",
        claimedKey,
        {},
        header ? { "X-Sciretriever-Extension-Version": header } : {},
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        protocol_version: 1,
        result: {
          account: { display_name: "爱丽丝", username: "alice" },
          extension: { current: CURRENT, update: expectedUpdate },
          tier: "network-process",
        },
      });
    }
    // Protocol 1 compatibility on ordinary intake routes (no extension version header)
    // works for both the claimed Agent key and the admin Web key.
    expect(
      (await intakePost(origin, "/api/v1/intake/folders", claimedKey, {}))
        .status,
    ).toBe(200);
    expect(
      (
        await intakePost(
          origin,
          "/api/v1/intake/account",
          WORKBENCH_TEST_PASSWORD,
          {},
        )
      ).status,
    ).toBe(200);

    // Same-day same-browser dedup suffix " (2)" and invalid-browser fallback to "浏览器".
    const pair2 = makeSecretPair();
    const grant2 = await alice.call("/api/extension/grant", {
      request: pair2.request,
      browser: "Chrome",
    });
    expect(grant2.status).toBe(200);
    expect(((await grant2.json()) as { key_name: string }).key_name).toBe(
      "浏览器扩展 · Chrome · 12月15日 (2)",
    );

    const pair3 = makeSecretPair();
    const grant3 = await alice.call("/api/extension/grant", {
      request: pair3.request,
      browser: "Bad\u0007Name",
    });
    expect(grant3.status).toBe(200);
    expect(((await grant3.json()) as { key_name: string }).key_name).toBe(
      "浏览器扩展 · 浏览器 · 12月15日",
    );

    // Expiry: after 10 minutes, claim returns 404 extension-request-unknown.
    const pairExpired = makeSecretPair();
    expect(
      (
        await alice.call("/api/extension/grant", {
          request: pairExpired.request,
          browser: "Firefox",
        })
      ).status,
    ).toBe(200);
    nowMs += 10 * 60 * 1000 + 1;
    const expiredClaim = await claimRequest(origin, pairExpired.secret);
    expect(expiredClaim.status).toBe(404);
    expect(await expiredClaim.json()).toEqual({
      protocol_version: 1,
      code: "extension-request-unknown",
    });

    // 20-key cap: fill remaining keys (4 already created above) then expect 409 agent-key-limit.
    for (let i = 0; i < 16; i++) {
      const k = await alice.call("/api/account/keys", { name: `k-${i}` });
      expect(k.status).toBe(201);
    }
    const atLimit = await alice.call("/api/extension/grant", {
      request: makeSecretPair().request,
      browser: "Edge",
    });
    expect(atLimit.status).toBe(409);
    expect(await atLimit.json()).toEqual({ code: "agent-key-limit" });

    // Revoking the granted key causes subsequent intake calls to fail with 401.
    const listKeys = (await (await alice.call("/api/account/keys")).json()) as {
      keys: { key_id: string | null; name: string }[];
    };
    const firstExtKey = listKeys.keys.find(
      (k) => k.name === "浏览器扩展 · Chrome · 12月15日",
    );
    expect(firstExtKey?.key_id).toBeTruthy();
    expect(
      (await alice.call(`/api/account/keys/${firstExtKey!.key_id}/revoke`, {}))
        .status,
    ).toBe(200);
    expect(
      (await intakePost(origin, "/api/v1/intake/account", claimedKey, {}))
        .status,
    ).toBe(401);

    // Rate limiting on claim shares login failure buckets (10 failures -> 429).
    // Two failed claims already happened above (claim1Again + expiredClaim).
    let limitedStatus = 0;
    let limitedBody: unknown;
    let retryAfter: string | null = null;
    for (let i = 0; i < 12; i++) {
      const res = await claimRequest(origin, makeSecretPair().secret);
      if (res.status === 429) {
        limitedStatus = res.status;
        retryAfter = res.headers.get("retry-after");
        limitedBody = await res.json();
        break;
      }
      expect(res.status).toBe(404);
    }
    expect(limitedStatus).toBe(429);
    expect(retryAfter).toBe("60");
    expect(limitedBody).toEqual({
      protocol_version: 1,
      code: "login-rate-limited",
    });
  }, 60_000);

  it("hands out the current web key in single-library mode, enforces expiry and rate limit, and keeps protocol 1 compatible", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-ext-single-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      importSessions: { maintain: false },
    });
    cleanups.push(() => app.close());

    let nowMs = new Date(2026, 11, 15, 12, 0, 0).getTime();
    const server = await startWorkbenchHttp({
      session: new ProductionWorkbenchSession(null, undefined),
      assets: new Map([
        ["/", { contentType: "text/html", body: "workbench" }],
        ["/auth", { contentType: "text/html", body: "auth-shell" }],
      ]),
      access: { host: "127.0.0.1", home },
      now: () => new Date(nowMs),
      machine: { routes: machineBusinessRoutes(app) },
    });
    cleanups.push(() => server.close());
    expect(server.apiKey).toBeTruthy();
    const expectedWebKey = server.apiKey!;

    // Cross-site navigation to /connect/extension serves /auth HTML shell.
    const page = await rawGet(
      `${server.origin}/connect/extension?request=${makeSecretPair().request}&browser=Edge`,
      {
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Site": "cross-site",
      },
    );
    expect(page.status).toBe(200);
    expect(page.text).toBe("auth-shell");

    // Log in with generated web-key and attach a Web client.
    const authCookie = await workbenchLogin(server.origin, expectedWebKey);
    const webClient = await attachClient(server.origin, authCookie);

    const pair1 = makeSecretPair();
    const grantRes = await webClient.call("/api/extension/grant", {
      request: pair1.request,
      browser: "Edge",
    });
    expect(grantRes.status).toBe(200);
    expect(await grantRes.json()).toEqual({
      granted: true,
      key_name: null,
      expires_at: new Date(nowMs + 10 * 60 * 1000).toISOString(),
    });

    // Duplicate R -> 409 extension-request-used.
    expect(
      (
        await webClient.call("/api/extension/grant", {
          request: pair1.request,
          browser: "Edge",
        })
      ).status,
    ).toBe(409);

    // Claim hands out the exact web key with account: null.
    const claim = await claimRequest(server.origin, pair1.secret);
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({
      protocol_version: 1,
      result: { key: expectedWebKey, account: null },
    });

    // Second claim -> 404 extension-request-unknown.
    expect((await claimRequest(server.origin, pair1.secret)).status).toBe(404);

    // Version comparison & Protocol 1 compatibility on single-library /api/v1/intake/account & /folders.
    const oldExt = await intakePost(
      server.origin,
      "/api/v1/intake/account",
      expectedWebKey,
      {},
      { "X-Sciretriever-Extension-Version": "0.0.1" },
    );
    expect(oldExt.status).toBe(200);
    expect(await oldExt.json()).toEqual({
      protocol_version: 1,
      result: {
        account: null,
        extension: { current: CURRENT, update: "suggested" },
        tier: "network-process",
      },
    });
    const legacyExt = await intakePost(
      server.origin,
      "/api/v1/intake/account",
      expectedWebKey,
      {},
    );
    expect(legacyExt.status).toBe(200);
    expect(await legacyExt.json()).toEqual({
      protocol_version: 1,
      result: {
        account: null,
        extension: { current: CURRENT, update: "none" },
        tier: "network-process",
      },
    });
    expect(
      (
        await intakePost(
          server.origin,
          "/api/v1/intake/folders",
          expectedWebKey,
          {},
        )
      ).status,
    ).toBe(200);

    // Expiry in single-library mode.
    const pair2 = makeSecretPair();
    expect(
      (
        await webClient.call("/api/extension/grant", {
          request: pair2.request,
          browser: "Chrome",
        })
      ).status,
    ).toBe(200);
    nowMs += 10 * 60 * 1000 + 1;
    expect((await claimRequest(server.origin, pair2.secret)).status).toBe(404);

    // Rate limiting on single-library claim (10 failed claims -> 429).
    let limited = false;
    for (let i = 0; i < 12; i++) {
      const res = await claimRequest(server.origin, makeSecretPair().secret);
      if (res.status === 429) {
        expect(res.headers.get("retry-after")).toBe("60");
        expect(await res.json()).toEqual({
          protocol_version: 1,
          code: "login-rate-limited",
        });
        limited = true;
        break;
      }
      expect(res.status).toBe(404);
    }
    expect(limited).toBe(true);
  }, 30_000);
});
