import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

async function startFixture(options: { withArtifacts?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-machine-access-"));
  const artifact = join(home, "artifacts");
  if (options.withArtifacts !== false) {
    await mkdir(artifact, { recursive: true });
    await writeFile(join(artifact, "install.md"), "# Install fixture\n");
    await writeFile(
      join(artifact, "connection.py"),
      "#!/usr/bin/env python3\n# connection fixture\n",
    );
    await writeFile(
      join(artifact, "agent-guide.md"),
      "# Agent guide fixture\n",
    );
    await writeFile(
      join(artifact, "skill.zip"),
      Buffer.from("PK\x03\x04skill"),
    );
    await writeFile(
      join(artifact, "browser-extension.zip"),
      Buffer.from("PK\x03\x04ext"),
    );
  }
  const artifactUrl = pathToFileURL(artifact + "/");
  const app = await createApplication(home, { indexRefreshIntervalMs: null });
  const query = await createQueryApplication(home);
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    artifactDirectory: artifactUrl,
    assets: new Map([
      ["/", { contentType: "text/html", body: "<html></html>" }],
    ]),
    machine: {
      routes: machineBusinessRoutes(app, query, artifactUrl),
    },
  });
  return {
    home,
    artifact,
    app,
    query,
    session,
    server,
    async webClient() {
      const auth = await workbenchLogin(server.origin);
      const entry = await fetch(`${server.origin}/`, {
        headers: { Cookie: auth },
      });
      const workbench = entry.headers
        .getSetCookie()
        .map((value) => value.split(";")[0]!)
        .join("; ");
      const cookie = [auth, workbench].filter(Boolean).join("; ");
      const attached = await fetch(`${server.origin}/api/clients`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: server.origin,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const grant = (await attached.json()) as {
        client_id: string;
        csrf: string;
      };
      return { cookie, clientId: grant.client_id, csrf: grant.csrf };
    },
    async close() {
      await server.close();
      await session.close();
      await query.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it("serves /agent/install.md without auth, ignores bogus Authorization, and protects neighbor paths", async () => {
  const fixture = await startFixture();
  try {
    const plain = await fetch(`${fixture.server.origin}/agent/install.md`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(plain.headers.get("cache-control")).toBe("no-store");
    expect(await plain.text()).toBe("# Install fixture\n");

    const head = await fetch(`${fixture.server.origin}/agent/install.md`, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const post = await fetch(`${fixture.server.origin}/agent/install.md`, {
      method: "POST",
    });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");

    // Repeated bogus Authorization headers on /agent/install.md must not count as login failures.
    for (let i = 0; i < 12; i += 1) {
      const response = await fetch(
        `${fixture.server.origin}/agent/install.md`,
        {
          headers: { Authorization: "Bearer totally-wrong-key" },
        },
      );
      expect(response.status).toBe(200);
    }
    const stillWorks = await fetch(
      `${fixture.server.origin}/api/v1/intake/instructions`,
      {
        headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
      },
    );
    expect(stillWorks.status).toBe(200);

    // Neighbor paths under /agent/ are not public.
    const neighbor = await fetch(`${fixture.server.origin}/agent/other.md`, {
      redirect: "manual",
    });
    expect([303, 401, 404]).toContain(neighbor.status);

    // /agent/connection.py follows the exact same public artifact boundary as /agent/install.md.
    const conn = await fetch(`${fixture.server.origin}/agent/connection.py`);
    expect(conn.status).toBe(200);
    expect(conn.headers.get("content-type")).toBe(
      "text/x-python; charset=utf-8",
    );
    expect(conn.headers.get("content-disposition")).toBe(
      'attachment; filename="connection.py"',
    );
    expect(conn.headers.get("cache-control")).toBe("no-store");
    expect(conn.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await conn.text()).toBe(
      "#!/usr/bin/env python3\n# connection fixture\n",
    );

    const connHead = await fetch(
      `${fixture.server.origin}/agent/connection.py`,
      { method: "HEAD" },
    );
    expect(connHead.status).toBe(200);
    expect(await connHead.text()).toBe("");

    const connPost = await fetch(
      `${fixture.server.origin}/agent/connection.py`,
      { method: "POST" },
    );
    expect(connPost.status).toBe(405);
    expect(connPost.headers.get("allow")).toBe("GET, HEAD");

    for (let i = 0; i < 12; i += 1) {
      const response = await fetch(
        `${fixture.server.origin}/agent/connection.py`,
        {
          headers: { Authorization: "Bearer another-wrong-key" },
        },
      );
      expect(response.status).toBe(200);
    }
    const stillWorksAfterConn = await fetch(
      `${fixture.server.origin}/api/v1/intake/instructions`,
      {
        headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
      },
    );
    expect(stillWorksAfterConn.status).toBe(200);

    // Built dist artifact matches source skills/sciretriever/scripts/connection.py byte-for-byte.
    const repoRoot = resolve(new URL("../../..", import.meta.url).pathname);
    const [sourceBytes, builtBytes] = await Promise.all([
      readFile(join(repoRoot, "skills/sciretriever/scripts/connection.py")),
      readFile(join(repoRoot, "apps/server/dist/agent-access/connection.py")),
    ]);
    expect(builtBytes.equals(sourceBytes)).toBe(true);
  } finally {
    await fixture.close();
  }
});

it("serves intake downloads to Web key and Web login, and reports 503 artifact-unavailable when missing", async () => {
  const fixture = await startFixture();
  try {
    const web = await fixture.webClient();
    for (const [path, expected] of [
      ["/api/v1/intake/agent-guide", "# Agent guide fixture\n"],
      ["/api/v1/intake/skill", "PK\x03\x04skill"],
      ["/api/v1/intake/extension", "PK\x03\x04ext"],
    ] as const) {
      const unauth = await fetch(`${fixture.server.origin}${path}`);
      expect(unauth.status).toBe(401);

      const viaKey = await fetch(`${fixture.server.origin}${path}`, {
        headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
      });
      expect(viaKey.status).toBe(200);
      expect(await viaKey.text()).toBe(expected);

      const viaWeb = await fetch(
        `${fixture.server.origin}${path}?client_id=${web.clientId}`,
        { headers: { Cookie: web.cookie } },
      );
      expect(viaWeb.status).toBe(200);
      expect(await viaWeb.text()).toBe(expected);
    }
  } finally {
    await fixture.close();
  }

  const missing = await startFixture({ withArtifacts: false });
  try {
    const install = await fetch(`${missing.server.origin}/agent/install.md`);
    expect(install.status).toBe(503);
    expect((await install.json()).code).toBe("artifact-unavailable");

    const connMissing = await fetch(
      `${missing.server.origin}/agent/connection.py`,
    );
    expect(connMissing.status).toBe(503);
    expect((await connMissing.json()).code).toBe("artifact-unavailable");

    const skill = await fetch(`${missing.server.origin}/api/v1/intake/skill`, {
      headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` },
    });
    expect(skill.status).toBe(503);
    expect((await skill.json()).code).toBe("artifact-unavailable");
  } finally {
    await missing.close();
  }
});

it("enforces Bearer boundaries: 403 bearer-not-allowed without counting failures, 400 credential-in-url, 401 login-failed for srd1_, 429 lockout, and 404 for retired device routes", async () => {
  const fixture = await startFixture();
  try {
    const web = await fixture.webClient();

    // Retired device-connection routes return 404 even with a valid Web login.
    const retiredList = await fetch(
      `${fixture.server.origin}/api/v1/device-connections?client_id=${web.clientId}`,
      { headers: { Cookie: web.cookie } },
    );
    expect(retiredList.status).toBe(404);

    // UI setting whitelist replaces "devices" with "agents".
    const agentsSetting = await fetch(
      `${fixture.server.origin}/?view=set&setting=agents`,
      { headers: { Cookie: web.cookie } },
    );
    expect(agentsSetting.status).toBe(200);
    const devicesSetting = await fetch(
      `${fixture.server.origin}/?view=set&setting=devices`,
      { headers: { Cookie: web.cookie } },
    );
    expect(devicesSetting.status).toBe(400);

    // Credentials in URL are rejected with 400 credential-in-url.
    for (const query of [
      "?token=secret",
      "?api_key=secret",
      "?access_token=secret",
      "?password=secret",
      "?x=srd1_legacytokenvalue",
    ]) {
      const response = await fetch(
        `${fixture.server.origin}/api/v1/intake/instructions${query}`,
        { headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` } },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe("credential-in-url");
    }

    // Bearer on disallowed paths returns 403 bearer-not-allowed WITHOUT verifying or spending attempts.
    const disallowedPaths = [
      "/api/v1/query/literatures",
      "/api/configuration",
      "/auth/login",
      "/api/v1/device-connections",
      "/api/v1/device-connections/exchange",
      "/api/v1/intake/batches/00000000-0000-4000-8000-000000000001/withdraw",
      "/api/v1/intake/batches/00000000-0000-4000-8000-000000000001/restore",
      "/api/workspace",
      "/api/configuration/read",
      "/api/v1/query/filters",
      "/api/v1/maintenance/filters",
    ];
    for (const path of disallowedPaths) {
      const response = await fetch(`${fixture.server.origin}${path}`, {
        method:
          path.endsWith("/withdraw") ||
          path.endsWith("/restore") ||
          path.endsWith("/login")
            ? "POST"
            : "GET",
        headers: { Authorization: "Bearer wrong-secret-should-not-count" },
      });
      expect(response.status, path).toBe(403);
      expect((await response.json()).code).toBe("bearer-not-allowed");
    }
    // Valid Web key still succeeds right after 11 disallowed-path calls with a wrong secret.
    const okAfterDisallowed = await fetch(
      `${fixture.server.origin}/api/v1/intake/instructions`,
      { headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` } },
    );
    expect(okAfterDisallowed.status).toBe(200);

    // Old srd1_ device token and wrong keys return 401 login-failed and share the 10-failure lockout.
    const legacyToken = await fetch(
      `${fixture.server.origin}/api/v1/intake/instructions`,
      {
        headers: { Authorization: "Bearer srd1_retired_device_token_example" },
      },
    );
    expect(legacyToken.status).toBe(401);
    expect((await legacyToken.json()).code).toBe("login-failed");

    const legacyMcp = await fetch(`${fixture.server.origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer srd1_retired_device_token_example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(legacyMcp.status).toBe(401);
    expect((await legacyMcp.json()).code).toBe("login-failed");

    for (let i = 0; i < 8; i += 1) {
      const bad = await fetch(
        `${fixture.server.origin}/api/v1/intake/instructions`,
        { headers: { Authorization: "Bearer wrong-web-key" } },
      );
      expect(bad.status).toBe(401);
      expect((await bad.json()).code).toBe("login-failed");
    }

    // 11th attempt is locked out with 429 login-rate-limited and Retry-After: 60.
    const locked = await fetch(
      `${fixture.server.origin}/api/v1/intake/instructions`,
      { headers: { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` } },
    );
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("60");
    expect((await locked.json()).code).toBe("login-rate-limited");
  } finally {
    await fixture.close();
  }
});
